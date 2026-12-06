// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {GatewayRequest} from "@unruggable/gateways/GatewayRequest.sol";
import {GatewayFetcher} from "@unruggable/gateways/GatewayFetcher.sol";
import {ENSIP19} from "@ens/contracts/utils/ENSIP19.sol";
import {Kind, Query, TooManyRecords} from "./ResolverTypes.sol";
import {EnsV2Layout} from "./l2/EnsV2Layout.sol";

/// @dev More than `EnsV2Requests.MAX_DEPTH` labels below the configured name.
error TooDeep(uint256 depth);
/// @dev `labelsBelowConfig` is not a sequence of DNS-encoded labels (optionally `0`-terminated).
error InvalidLabels();
/// @dev The values don't have the shape of the matching request's outputs.
error InvalidOutputs();
/// @dev The decoder was given another L1 time than the request was built with.
error L1TimeMismatch(uint64 requested, uint64 given);
/// @dev An ABI query asks for a content type above 8 (only 1, 2, 4 and 8 are read).
error UnsupportedContentType(uint256 contentTypes);

/// @notice GatewayRequest builders and decoders that prove, by storage slot, what an ENSv2 registry
///         tree on L2 (`PermissionedRegistry` + `FixedPermissionedResolver`) answers for a name
///         (spec §7.1) or who holds it (spec §7.2). Slots come only from `EnsV2Layout`.
///
/// Mechanism: one request, no exit codes. Labels are known when the request is built, so the walk is
/// unrolled: one sub-program per label, each run with `EVAL` only while the previous level's
/// (effective) subregistry is non-zero. Each level reads both words of `_entries[withVersion(labelhash,
/// 0)]` in the current registry into its own output and computes `alive = expiry > l1Now`, where
/// `l1Now` is the L1 `block.timestamp` the request was built with (a constant in the request). Like
/// ENSv2's `getResolver`/`getSubregistry`, an entry that isn't alive has resolver and subregistry 0
/// (`r * alive`, `sub * alive`): so the walk stops at expired or unregistered entries (which keep their
/// old resolver/subregistry in storage) exactly where `LibRegistry.findResolver` stops. The VM stack
/// keeps the deepest non-zero effective resolver (`res' = r + res * (r == 0)`). Then, if `res != 0`, a
/// records sub-program reads `_versions[node]` and the requested fields of `_records[node][version]`.
/// The result equals ENSv2's own resolution at `l1Now` on the proven L2 state.
///
/// The request echoes `l1Now` as an output, and the decoders require it to equal theirs, so a caller
/// can't decode outputs proven for one time as if they were for another. Callers carry `l1Now` from
/// build to decode (and bound its age).
///
/// Walking labels: `labelsBelowConfig` is `l_k … l_1` DNS-encoded (the part of the L1 name below the
/// configured name, with or without the `0` terminator), each label hashed as raw bytes like
/// `LibLabel.id`; the walk starts at `rootRegistry` with `l_1`. Every registry on the path and the
/// resolver are read with the layouts above: a user who points their name at another contract only
/// affects names below their own.
library EnsV2Requests {
    using GatewayFetcher for GatewayRequest;

    /// @notice Labels below the configured name a request may walk.
    uint256 internal constant MAX_DEPTH = 8;

    uint256 internal constant COIN_TYPE_ETH = 60;
    /// @dev ENSIP-19 default EVM coin type: `addr(node, coin)` falls back to it for EVM coins.
    uint256 internal constant COIN_TYPE_DEFAULT = 1 << 31;
    /// @dev ABI content types read: bits 0..3 (1, 2, 4, 8), the ones ENSIP-4 defines.
    uint256 internal constant ABI_TYPES_MASK = 15;

    /// @dev One level output: both words of an `Entry`.
    uint256 private constant ENTRY_BYTES = 64;

    // ------------------------------------------------------------------ building

    /// @notice Request outputs: `0..k-1` = the `Entry` (64 bytes, words 0 and 1) of each label walked,
    ///         `l_1` first, empty once the walk has stopped; `k` = `l1Now` (32-byte word); then, per query
    ///         in order, its record outputs (see `outputCount`), read from the deepest resolver of an
    ///         entry alive at `l1Now`; all empty if none.
    /// @param l2Node The namehash the L2 records are keyed under.
    /// @param l1Now The L1 `block.timestamp` at build time; pass the same value to `decodeRecords`.
    /// @dev Reverts `TooDeep` above `MAX_DEPTH` labels, `UnsupportedContentType` for ABI types above 8 and
    ///      `TooManyRecords` above 255 outputs.
    function forRecords(
        address rootRegistry,
        bytes memory labelsBelowConfig,
        bytes32 l2Node,
        Query[] memory qs,
        uint64 l1Now
    ) internal pure returns (GatewayRequest memory req) {
        uint256[] memory keys = _keys(labelsBelowConfig);
        uint256 total = keys.length + 1 + outputCount(qs);
        if (total > type(uint8).max) revert TooManyRecords();
        req = GatewayFetcher.newRequest(uint8(total));
        _walk(req, rootRegistry, keys, l1Now, false);
        // stack: [res]
        req.push(_recordsProgram(l2Node, qs, uint8(keys.length + 1))).dup(1).evalIf();
    }

    /// @notice Records of a given `resolver` for `l2Node`, without a walk: the outputs of a zero-label
    ///         `forRecords` (`0` = `l1Now`, then each query's record outputs; all empty if `resolver` is 0),
    ///         so `decodeRecords(…, qs, l1Now)` decodes them. For a name whose resolver is fixed outside
    ///         the tree (the configured name's apex resolver).
    /// @dev Reverts like `forRecords`.
    function forResolverRecords(address resolver, bytes32 l2Node, Query[] memory qs, uint64 l1Now)
        internal
        pure
        returns (GatewayRequest memory req)
    {
        uint256 total = 1 + outputCount(qs);
        if (total > type(uint8).max) revert TooManyRecords();
        req = GatewayFetcher.newRequest(uint8(total));
        req.push(uint256(l1Now)).setOutput(0);
        req.push(resolver); // [res]
        req.push(_recordsProgram(l2Node, qs, 1)).dup(1).evalIf();
    }

    /// @notice Request outputs: `0..k` as in `forRecords`; `k+1` = `_owners[tokenId]` (32-byte word) in
    ///         the registry holding `l_k`, with `tokenId = withVersion(labelhash, tokenVersionId)` as
    ///         `_constructTokenId` builds it, zeroed if `l_k` isn't alive at `l1Now`; empty if the walk
    ///         stopped before `l_k`.
    function forHolder(address rootRegistry, bytes memory labelsBelowConfig, uint64 l1Now)
        internal
        pure
        returns (GatewayRequest memory req)
    {
        uint256[] memory keys = _keys(labelsBelowConfig);
        req = GatewayFetcher.newRequest(uint8(keys.length + 2));
        _walk(req, rootRegistry, keys, l1Now, true);
    }

    /// @notice Number of record outputs `q` occupies in a `forRecords` request.
    /// @dev Reverts `UnsupportedContentType` for an ABI query with a bit above 8.
    function outputCount(Query memory q) internal pure returns (uint256) {
        if (q.kind == Kind.ABI) {
            if (q.contentType & ~ABI_TYPES_MASK != 0) revert UnsupportedContentType(q.contentType);
            return _popcount4(q.contentType);
        }
        if (q.kind == Kind.ADDR) return 2;
        if (q.kind == Kind.ADDR_COIN) return _hasDefault(q.coinType) ? 2 : 1;
        return 1;
    }

    function outputCount(Query[] memory qs) internal pure returns (uint256 n) {
        for (uint256 i; i < qs.length; ++i) {
            n += outputCount(qs[i]);
        }
    }

    // ------------------------------------------------------------------ decoding

    /// @notice One result per query, as the resolver itself would answer on L2 at `l1Now`: ADDR /
    ///         ADDR_COIN = raw address bytes (with the ENSIP-19 default-address fallback for EVM coins),
    ///         TEXT = UTF-8 bytes, CONTENTHASH = raw bytes, ABI = `abi.encode(contentType, data)` of the
    ///         lowest requested type that is set, else `abi.encode(0, "")`. Absent = empty (ABI:
    ///         `abi.encode(0, "")`).
    /// @param values The verified outputs of `forRecords(…, qs, l1Now)`.
    function decodeRecords(bytes[] memory values, Query[] memory qs, uint64 l1Now)
        internal
        pure
        returns (bytes[] memory results)
    {
        uint256 n = outputCount(qs);
        if (values.length < n + 1 || values.length - n - 1 > MAX_DEPTH) revert InvalidOutputs();
        uint256 k = values.length - n - 1;
        _checkWalk(values, k, l1Now);
        results = new bytes[](qs.length);
        uint256 pos = k + 1;
        for (uint256 i; i < qs.length; ++i) {
            (results[i], pos) = _result(qs[i], values, pos);
        }
    }

    /// @notice The name's holder (ENSv2 `findOwner` at `l1Now`), or zero if the walk stopped before the
    ///         name, the name or an ancestor isn't alive, the name is reserved, or no labels were given.
    /// @param values The verified outputs of `forHolder(…, l1Now)`.
    function decodeHolder(bytes[] memory values, uint64 l1Now) internal pure returns (address) {
        if (values.length < 2 || values.length - 2 > MAX_DEPTH) revert InvalidOutputs();
        uint256 k = values.length - 2;
        _checkWalk(values, k, l1Now);
        bytes memory owner = values[k + 1];
        if (owner.length == 0) return address(0); // walk stopped before l_k (or k == 0)
        if (owner.length != 32) revert InvalidOutputs();
        return address(uint160(uint256(bytes32(owner))));
    }

    // ------------------------------------------------------------------ walk

    /// @dev Outputs `l1Now` at `k`; leaves `[res]` on the stack: the deepest non-zero resolver of an
    ///      entry alive at `l1Now` on the walked path (0 if none).
    function _walk(GatewayRequest memory req, address rootRegistry, uint256[] memory keys, uint64 l1Now, bool owner)
        private
        pure
    {
        uint8 k = uint8(keys.length);
        req.push(uint256(l1Now)).setOutput(k);
        req.push(uint256(0)).push(rootRegistry); // [res = 0, registry]
        for (uint256 i; i < k; ++i) {
            bool last = owner && i == k - 1;
            // run level i only while the registry to read is non-zero
            req.push(_levelProgram(keys[i], uint8(i), l1Now, last, k + 1)).dup(1).evalIf();
        }
        req.pop(); // [res]
    }

    /// @dev Stack in: `[res, registry]` (registry != 0). Stack out: `[res', subregistry']`, where an entry
    ///      not alive at `l1Now` contributes neither resolver nor subregistry.
    function _levelProgram(uint256 key, uint8 out, uint64 l1Now, bool readOwner, uint8 ownerOut)
        private
        pure
        returns (GatewayRequest memory p)
    {
        p = GatewayFetcher.newCommand();
        p.target(); // [res]
        p.setSlot(EnsV2Layout.REGISTRY_ENTRIES_SLOT).push(key).follow().read(2); // [res, E]
        p.dup().setOutput(out);
        _pushField(
            p.dup(),
            EnsV2Layout.ENTRY_EXPIRY_WORD,
            EnsV2Layout.ENTRY_EXPIRY_OFFSET_BITS,
            EnsV2Layout.ENTRY_EXPIRY_WIDTH_BITS
        );
        p.push(uint256(l1Now)).gt(); // [res, E, alive = expiry > l1Now]
        if (readOwner) {
            // _owners[key | tokenVersionId] in this registry, zeroed unless alive (ENSv2 getOwner)
            _pushField(
                p.dup(1),
                EnsV2Layout.ENTRY_TOKEN_VERSION_ID_WORD,
                EnsV2Layout.ENTRY_TOKEN_VERSION_ID_OFFSET_BITS,
                EnsV2Layout.ENTRY_TOKEN_VERSION_ID_WIDTH_BITS
            ); // [res, E, alive, tokenVersionId]
            p.push(key).plus(); // key has its low 32 bits zero
            p.setSlot(EnsV2Layout.REGISTRY_OWNERS_SLOT).follow().read(); // [res, E, alive, owner]
            p.dup(1).times().setOutput(ownerOut); // [res, E, alive]
        }
        _pushField(
            p.dup(1),
            EnsV2Layout.ENTRY_RESOLVER_WORD,
            EnsV2Layout.ENTRY_RESOLVER_OFFSET_BITS,
            EnsV2Layout.ENTRY_RESOLVER_WIDTH_BITS
        );
        p.dup(1).times(); // [res, E, alive, r = resolver * alive]
        p.dup().isZero().dup(4).times().plus(); // [res, E, alive, r + res * (r == 0)]
        p.swap(3).pop(); // [res', E, alive]
        p.swap(1); // [res', alive, E]
        _pushField(
            p,
            EnsV2Layout.ENTRY_SUBREGISTRY_WORD,
            EnsV2Layout.ENTRY_SUBREGISTRY_OFFSET_BITS,
            EnsV2Layout.ENTRY_SUBREGISTRY_WIDTH_BITS
        );
        p.times(); // [res', subregistry * alive]
    }

    /// @dev Replaces the 64-byte entry on top of the stack with one of its packed fields. Uses DIVIDE and
    ///      AND (operand order explicit in GatewayVM) rather than shifts.
    function _pushField(GatewayRequest memory p, uint256 word, uint256 offsetBits, uint256 widthBits) private pure {
        p.slice(word << 5, 32).push(uint256(1) << offsetBits).divide().push((uint256(1) << widthBits) - 1).and();
    }

    // ------------------------------------------------------------------ records

    /// @dev Stack in: `[res]` (res != 0). Reads `_versions[node]`, then each query's fields of
    ///      `_records[node][version]` into outputs from `out`.
    function _recordsProgram(bytes32 node, Query[] memory qs, uint8 out)
        private
        pure
        returns (GatewayRequest memory p)
    {
        p = GatewayFetcher.newCommand();
        p.target(); // []
        p.setSlot(EnsV2Layout.RESOLVER_VERSIONS_SLOT).push(node).follow().read(); // [version]
        for (uint256 i; i < qs.length; ++i) {
            Query memory q = qs[i];
            if (q.kind == Kind.ADDR || q.kind == Kind.ADDR_COIN) {
                uint256 coin = q.kind == Kind.ADDR ? COIN_TYPE_ETH : q.coinType;
                _mapped(p, node, EnsV2Layout.RECORD_ADDRESSES_OFFSET, coin).setOutput(out++);
                if (_hasDefault(coin)) {
                    _mapped(p, node, EnsV2Layout.RECORD_ADDRESSES_OFFSET, COIN_TYPE_DEFAULT).setOutput(out++);
                }
            } else if (q.kind == Kind.TEXT) {
                _record(p, node, EnsV2Layout.RECORD_TEXTS_OFFSET).push(q.key).follow().readBytes().setOutput(out++);
            } else if (q.kind == Kind.CONTENTHASH) {
                _record(p, node, EnsV2Layout.RECORD_CONTENTHASH_OFFSET).readBytes().setOutput(out++);
            } else {
                for (uint256 ct = 1; ct <= 8; ct <<= 1) {
                    if (q.contentType & ct != 0) {
                        _mapped(p, node, EnsV2Layout.RECORD_ABIS_OFFSET, ct).setOutput(out++);
                    }
                }
            }
        }
    }

    /// @dev Pushes the `bytes` at `_records[node][version].<mapping at offset>[key]` (uint256 key).
    function _mapped(GatewayRequest memory p, bytes32 node, uint256 offset, uint256 key)
        private
        pure
        returns (GatewayRequest memory)
    {
        return _record(p, node, offset).push(key).follow().readBytes();
    }

    /// @dev Sets the slot to `_records[node][version] + offset`, with `version` duplicated from the
    ///      top of the stack.
    function _record(GatewayRequest memory p, bytes32 node, uint256 offset)
        private
        pure
        returns (GatewayRequest memory)
    {
        return p.setSlot(EnsV2Layout.RESOLVER_RECORDS_SLOT).push(node).follow().dup().follow().offset(offset);
    }

    // ------------------------------------------------------------------ decoding helpers

    /// @dev Level outputs are 64 bytes or empty; output `k` is the request's `l1Now`.
    function _checkWalk(bytes[] memory values, uint256 k, uint64 l1Now) private pure {
        for (uint256 i; i < k; ++i) {
            uint256 len = values[i].length;
            if (len != 0 && len != ENTRY_BYTES) revert InvalidOutputs();
        }
        bytes memory t = values[k];
        if (t.length != 32) revert InvalidOutputs();
        uint256 requested = uint256(bytes32(t));
        if (requested != l1Now) revert L1TimeMismatch(uint64(requested), l1Now);
    }

    function _result(Query memory q, bytes[] memory values, uint256 pos)
        private
        pure
        returns (bytes memory result, uint256 next)
    {
        next = pos + outputCount(q);
        if (q.kind == Kind.ABI) {
            uint256 at = pos;
            for (uint256 ct = 1; ct <= 8; ct <<= 1) {
                if (q.contentType & ct != 0) {
                    bytes memory v = values[at++];
                    if (v.length != 0) return (abi.encode(ct, v), next);
                }
            }
            return (abi.encode(uint256(0), bytes("")), next);
        }
        result = values[pos];
        if (result.length == 0 && next - pos == 2) result = values[pos + 1]; // default EVM address
    }

    /// @dev `addr(node, coin)` falls back to `COIN_TYPE_DEFAULT` for these (FixedPermissionedResolver).
    function _hasDefault(uint256 coinType) private pure returns (bool) {
        return ENSIP19.chainFromCoinType(coinType) > 0;
    }

    function _popcount4(uint256 x) private pure returns (uint256 n) {
        x &= ABI_TYPES_MASK;
        while (x != 0) {
            n += x & 1;
            x >>= 1;
        }
    }

    // ------------------------------------------------------------------ labels

    /// @dev `_entries` keys (labelhash with its low 32 bits zeroed) in walk order: `l_1` first.
    function _keys(bytes memory labels) private pure returns (uint256[] memory keys) {
        uint256 len = labels.length;
        uint256[] memory hashes = new uint256[](len);
        uint256 n;
        uint256 i;
        while (i < len) {
            uint256 size = uint8(labels[i]);
            if (size == 0) {
                if (i + 1 != len) revert InvalidLabels(); // terminator only at the end
                break;
            }
            if (i + 1 + size > len) revert InvalidLabels();
            uint256 h;
            assembly {
                h := keccak256(add(add(labels, 33), i), size)
            }
            hashes[n++] = h;
            i += 1 + size;
        }
        if (n > MAX_DEPTH) revert TooDeep(n);
        keys = new uint256[](n);
        for (uint256 j; j < n; ++j) {
            uint256 h = hashes[n - 1 - j];
            keys[j] = h ^ uint32(h); // LibLabel.withVersion(labelhash, 0)
        }
    }
}
