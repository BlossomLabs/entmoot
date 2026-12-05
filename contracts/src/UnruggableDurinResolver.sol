// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {BytesUtils} from "@ens/contracts/utils/BytesUtils.sol";
import {IERC7996} from "@ens/contracts/utils/IERC7996.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {GatewayRequest} from "@unruggable/gateways/GatewayRequest.sol";
import {GatewayFetchTarget} from "@unruggable/gateways/GatewayFetchTarget.sol";
import {IExtendedResolver} from "@ens/contracts/resolvers/profiles/IExtendedResolver.sol";
import {IAddrResolver} from "@ens/contracts/resolvers/profiles/IAddrResolver.sol";
import {IAddressResolver} from "@ens/contracts/resolvers/profiles/IAddressResolver.sol";
import {ITextResolver} from "@ens/contracts/resolvers/profiles/ITextResolver.sol";
import {IContentHashResolver} from "@ens/contracts/resolvers/profiles/IContentHashResolver.sol";
import {IABIResolver} from "@ens/contracts/resolvers/profiles/IABIResolver.sol";
import {IMulticallable} from "@ens/contracts/resolvers/IMulticallable.sol";
import {ENSv2Auth} from "./ENSv2Auth.sol";
import {DurinRequests} from "./DurinRequests.sol";
import {
    Chain,
    Config,
    Kind,
    Query,
    UnsupportedResolverProfile,
    BaseNodeMismatch,
    TooManyRecords,
    RecordKind,
    RecordRef,
    Origin,
    OverrideWrite,
    Override,
    InvalidRecordRef,
    InvalidOverrideValue,
    InvalidExpiry,
    OverrideLocked,
    NotHolder,
    NotCovered,
    OverrideSet,
    OverrideCleared,
    Unauthorized,
    UnknownChain,
    InvalidChain,
    NoConfig,
    ZeroRegistry,
    ConfigSet,
    ConfigCleared,
    GatewayURLsSet
} from "./ResolverTypes.sol";

/// @notice Admin-less L1 resolver for Durin L2 subname records. No owner, no upgrade path;
///         every write is authorized by ENSv2 roles of msg.sender.
contract UnruggableDurinResolver is GatewayFetchTarget, IExtendedResolver, IERC7996 {
    /// @dev Max record outputs (excluding the baseNode output) in one request.
    uint256 internal constant MAX_RECORD_OUTPUTS = 32;
    /// @notice Longest an override may live per write (renewable any number of times).
    uint64 public constant MAX_OVERRIDE = 7 days;

    IRegistry public immutable root;
    Chain[] public chains;

    mapping(bytes32 node => Config) internal _configs;
    mapping(bytes32 node => string[]) internal _gatewayURLs;
    mapping(bytes32 node => mapping(bytes32 recordKey => Override)) internal _overrides;
    /// @dev Generation of each config node, bumped on every setConfig/clearConfig of it (never
    ///      reset, also kept after clearConfig). Values come from one global counter
    ///      (`_lastGeneration`), so a generation identifies both the node and its version.
    ///      An override records the covering node's generation and the counter at write time; it
    ///      stays active only while that same node+version still covers the name and no node on
    ///      the path from the name up to it was set or cleared since (see `Override`). So an
    ///      override can't be revived by re-setting, switching, or setting-then-clearing any
    ///      config on that path. (A config becoming ineffective, see `Config`, bumps nothing; the
    ///      covering-node pin is what stops its overrides moving to an ancestor config.)
    mapping(bytes32 node => uint64) internal _generations;
    uint64 internal _lastGeneration;

    /// @dev What an override must match to be active for one name (see `Override`).
    struct Scope {
        uint64 configGeneration;
        uint64 pathGeneration;
    }

    /// @param chains_ Chain table; each `chainId` and `verifier` non-zero, chainIds unique.
    constructor(IRegistry rootRegistry, Chain[] memory chains_) {
        root = rootRegistry;
        for (uint256 i; i < chains_.length; ++i) {
            Chain memory c = chains_[i];
            if (c.chainId == 0 || address(c.verifier) == address(0)) revert InvalidChain(i);
            for (uint256 j; j < i; ++j) {
                if (chains_[j].chainId == c.chainId) revert InvalidChain(i);
            }
            chains.push(c);
        }
    }

    function chainCount() external view returns (uint256) {
        return chains.length;
    }

    function setConfig(
        bytes calldata name,
        uint64 chainKey,
        address l2Registry,
        bool wildcard,
        IGatewayVerifier verifier
    ) external {
        _auth(name);
        if (chainKey >= chains.length) revert UnknownChain(chainKey);
        if (l2Registry == address(0)) revert ZeroRegistry();
        bytes32 node = NameCoder.namehash(name, 0);
        Config storage old = _configs[node];
        // per-name gateway URLs belong to the previous chain / setter: drop them
        if (
            old.l2Registry != address(0) && (old.chainKey != chainKey || old.setBy != msg.sender)
                && _gatewayURLs[node].length != 0
        ) {
            delete _gatewayURLs[node];
            emit GatewayURLsSet(node, new string[](0));
        }
        _configs[node] = Config(chainKey, wildcard, l2Registry, verifier, msg.sender);
        _bumpGeneration(node);
        emit ConfigSet(node, name, chainKey, l2Registry, wildcard, address(verifier));
    }

    function clearConfig(bytes calldata name) external {
        _auth(name);
        bytes32 node = NameCoder.namehash(name, 0);
        delete _configs[node];
        delete _gatewayURLs[node];
        _bumpGeneration(node);
        emit ConfigCleared(node);
    }

    function setGatewayURLs(bytes calldata name, string[] calldata urls) external {
        _auth(name);
        bytes32 node = NameCoder.namehash(name, 0);
        if (_configs[node].l2Registry == address(0)) revert NoConfig(name);
        delete _gatewayURLs[node];
        for (uint256 i; i < urls.length; ++i) {
            _gatewayURLs[node].push(urls[i]);
        }
        emit GatewayURLsSet(node, urls);
    }

    function getConfig(bytes32 node) external view returns (Config memory) {
        return _configs[node];
    }

    function gatewayURLs(bytes32 node) external view returns (string[] memory) {
        return _gatewayURLs[node];
    }

    /// @notice Nearest ancestor-or-self of `name` with an effective config (zero values if none):
    ///         one whose `setBy` can still redirect the config's name. Ineffective configs are
    ///         skipped as if absent.
    /// @return configNode Namehash of the config holder.
    /// @return configOffset Byte offset into `name` of the config holder (0 = exact name).
    /// @return cfg The config.
    /// @return covers True if `name` is covered: wildcard config, or exact match.
    function findConfig(bytes memory name)
        public
        view
        returns (bytes32 configNode, uint256 configOffset, Config memory cfg, bool covers)
    {
        uint256 offset;
        while (true) {
            (uint8 size, uint256 next) = NameCoder.nextLabel(name, offset);
            if (size == 0) break; // never look up the root node
            bytes32 node = NameCoder.namehash(name, offset);
            Config memory c = _configs[node];
            if (
                c.l2Registry != address(0)
                    && ENSv2Auth.canRedirect(
                        root, offset == 0 ? name : BytesUtils.substring(name, offset, name.length - offset), c.setBy
                    )
            ) {
                return (node, offset, c, c.wildcard || offset == 0);
            }
            offset = next;
        }
    }

    function effectiveVerifier(Config memory cfg) public view returns (IGatewayVerifier) {
        if (address(cfg.verifier) != address(0)) return cfg.verifier;
        return chains[cfg.chainKey].verifier;
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == type(IExtendedResolver).interfaceId || interfaceId == type(IERC7996).interfaceId
            || interfaceId == 0x01ffc9a7; // ERC-165
    }

    /// @notice ERC-7996: no features. Advertising the interface makes UniversalResolverV2 call
    ///         single profiles directly (no batch gateway); multicalls are still split by it.
    function supportsFeature(bytes4) external pure returns (bool) {
        return false;
    }

    // ------------------------------------------------------------------ resolution

    /// @notice ENSIP-10 entry point. Uncovered names resolve to empty records without a lookup;
    ///         covered names revert `OffchainLookup` for a storage-proof read of the L2Registry.
    /// @dev The node argument inside `data` is ignored; the node is `namehash(name)`.
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory) {
        return _resolve(name, data);
    }

    function _resolve(bytes memory name, bytes memory data) internal view returns (bytes memory) {
        (bool multi, Query[] memory qs) = _decodeQueries(data);
        (bytes32 configNode, uint256 configOffset, Config memory cfg, bool covers) = findConfig(name);
        if (!covers) {
            bytes[] memory empty = new bytes[](qs.length);
            for (uint256 i; i < qs.length; ++i) {
                empty[i] = _emptyResult(qs[i]);
            }
            return _wrap(multi, empty);
        }
        bytes32 node = NameCoder.namehash(name, 0);
        bytes[] memory overridden = _overriddenResults(name, node, _scope(name, configOffset, configNode), qs);
        Query[] memory pending = _pending(qs, overridden);
        if (pending.length == 0) return _wrap(multi, overridden);
        _lookup(
            cfg,
            DurinRequests.forRecords(cfg.l2Registry, node, pending),
            abi.encode(name, configOffset, data, overridden),
            configNode
        );
    }

    /// @dev One entry per record; non-empty = already-encoded answer from an active override,
    ///      which skips the L2 read (an empty override value still encodes non-empty).
    function _overriddenResults(bytes memory name, bytes32 node, Scope memory scope, Query[] memory qs)
        internal
        view
        returns (bytes[] memory overridden)
    {
        overridden = new bytes[](qs.length);
        for (uint256 i; i < qs.length; ++i) {
            overridden[i] = _overriddenResult(name, node, scope, qs[i]);
        }
    }

    /// @dev Profile-encoded answer from an active override for `q`, or empty if none.
    function _overriddenResult(bytes memory name, bytes32 node, Scope memory scope, Query memory q)
        internal
        view
        returns (bytes memory result)
    {
        RecordRef memory ref;
        if (q.kind == Kind.ADDR) {
            ref = RecordRef(RecordKind.ADDR, DurinRequests.COIN_TYPE_ETH, "");
        } else if (q.kind == Kind.ADDR_COIN) {
            ref = RecordRef(RecordKind.ADDR, q.coinType, "");
        } else if (q.kind == Kind.TEXT) {
            ref = RecordRef(RecordKind.TEXT, 0, q.key);
        } else if (q.kind == Kind.CONTENTHASH) {
            ref = RecordRef(RecordKind.CONTENTHASH, 0, "");
        } else {
            return ""; // ABI is never overridden
        }
        Override storage o = _overrides[node][recordKey(ref)];
        if (_isActive(o, scope, name)) {
            bytes[] memory values = new bytes[](1);
            values[0] = o.value;
            (result, ) = _encodeResult(q, values, 0);
        }
    }

    function _lookup(Config memory cfg, GatewayRequest memory req, bytes memory carry, bytes32 configNode)
        internal
        view
    {
        fetch(effectiveVerifier(cfg), req, this.resolveCallback.selector, carry, _gatewayURLs[configNode]);
    }

    /// @notice Called (via `fetchCallback`) with the verified request outputs.
    /// @dev `values[0]` is the registry's `baseNode`; the rest are the pending records' outputs
    ///      in request order. Results are merged with `overridden` in call order.
    function resolveCallback(bytes[] memory values, uint8, bytes memory carry)
        external
        pure
        returns (bytes memory)
    {
        (bytes memory name, uint256 configOffset, bytes memory data, bytes[] memory overridden) =
            abi.decode(carry, (bytes, uint256, bytes, bytes[]));
        _checkBaseNode(name, configOffset, _word(values[0]));
        if (values.length > MAX_RECORD_OUTPUTS + 1) revert TooManyRecords();
        (bool multi, Query[] memory qs) = _decodeQueries(data);
        bytes[] memory results = new bytes[](qs.length);
        uint256 pos = 1;
        for (uint256 i; i < qs.length; ++i) {
            if (overridden[i].length != 0) {
                results[i] = overridden[i];
            } else {
                (results[i], pos) = _encodeResult(qs[i], values, pos);
            }
        }
        return _wrap(multi, results);
    }

    /// @dev Queries still to be read from L2 (those without an overridden answer), bounded.
    function _pending(Query[] memory qs, bytes[] memory overridden) internal pure returns (Query[] memory p) {
        uint256 n;
        for (uint256 i; i < qs.length; ++i) {
            if (overridden[i].length == 0) ++n;
        }
        p = new Query[](n);
        n = 0;
        for (uint256 i; i < qs.length; ++i) {
            if (overridden[i].length == 0) p[n++] = qs[i];
        }
        if (DurinRequests.outputCount(p) > MAX_RECORD_OUTPUTS) revert TooManyRecords();
    }

    /// @dev The registry's baseNode must be the config holder or one of its ancestors (not root).
    function _checkBaseNode(bytes memory name, uint256 configOffset, bytes32 baseNode) internal pure {
        uint256 offset = configOffset;
        while (true) {
            (uint8 size, uint256 next) = NameCoder.nextLabel(name, offset);
            if (size == 0) break;
            if (NameCoder.namehash(name, offset) == baseNode) return;
            offset = next;
        }
        revert BaseNodeMismatch(baseNode);
    }

    function _encodeResult(Query memory q, bytes[] memory values, uint256 pos)
        internal
        pure
        returns (bytes memory result, uint256 next)
    {
        if (q.kind == Kind.ABI) {
            next = pos;
            for (uint256 ct = 1; ct <= 8; ct <<= 1) {
                if (q.contentType & ct != 0) {
                    bytes memory v = values[next++];
                    if (result.length == 0 && v.length != 0) result = abi.encode(ct, v);
                }
            }
            if (result.length == 0) result = abi.encode(uint256(0), bytes(""));
            return (result, next);
        }
        bytes memory value = values[pos];
        next = pos + 1;
        if (q.kind == Kind.ADDR) {
            // Durin: empty -> address(0), else the 20-byte address (coin 60 only ever holds 0 or 20 bytes)
            address a;
            if (value.length == 20) a = address(bytes20(value));
            result = abi.encode(a);
        } else if (q.kind == Kind.TEXT) {
            result = abi.encode(string(value));
        } else {
            // ADDR_COIN and CONTENTHASH return raw bytes
            result = abi.encode(value);
        }
    }

    function _emptyResult(Query memory q) internal pure returns (bytes memory) {
        if (q.kind == Kind.ADDR) return abi.encode(address(0));
        if (q.kind == Kind.TEXT) return abi.encode("");
        if (q.kind == Kind.ABI) return abi.encode(uint256(0), bytes(""));
        return abi.encode(bytes(""));
    }

    function _wrap(bool multi, bytes[] memory results) internal pure returns (bytes memory) {
        return multi ? abi.encode(results) : results[0];
    }

    /// @dev Decodes a single profile call or a `multicall(bytes[])` of them (not nested).
    function _decodeQueries(bytes memory data) internal pure returns (bool multi, Query[] memory qs) {
        if (bytes4(data) == IMulticallable.multicall.selector) {
            bytes[] memory calls = abi.decode(_args(data), (bytes[]));
            qs = new Query[](calls.length);
            for (uint256 i; i < calls.length; ++i) {
                qs[i] = _decodeQuery(calls[i]);
            }
            return (true, qs);
        }
        qs = new Query[](1);
        qs[0] = _decodeQuery(data);
    }

    function _decodeQuery(bytes memory data) internal pure returns (Query memory q) {
        bytes4 selector = bytes4(data);
        if (selector == IAddrResolver.addr.selector) {
            q.kind = Kind.ADDR;
        } else if (selector == IAddressResolver.addr.selector) {
            q.kind = Kind.ADDR_COIN;
            (, q.coinType) = abi.decode(_args(data), (bytes32, uint256));
        } else if (selector == ITextResolver.text.selector) {
            q.kind = Kind.TEXT;
            (, q.key) = abi.decode(_args(data), (bytes32, string));
        } else if (selector == IContentHashResolver.contenthash.selector) {
            q.kind = Kind.CONTENTHASH;
        } else if (selector == IABIResolver.ABI.selector) {
            q.kind = Kind.ABI;
            (, q.contentType) = abi.decode(_args(data), (bytes32, uint256));
        } else {
            revert UnsupportedResolverProfile(selector);
        }
    }

    /// @dev `data[4:]` for memory bytes (reverts if shorter than a selector).
    function _args(bytes memory data) internal pure returns (bytes memory v) {
        uint256 n = data.length - 4;
        v = new bytes(n);
        assembly {
            mcopy(add(v, 32), add(data, 36), n)
        }
    }

    // ------------------------------------------------------------------ overrides

    function recordKey(RecordRef memory r) public pure returns (bytes32) {
        return keccak256(abi.encode(r.kind, r.coinType, r.key));
    }

    /// @notice Current generation of a config node (see `Override` for how overrides use it).
    function configGeneration(bytes32 node) external view returns (uint64) {
        return _generations[node];
    }

    function _bumpGeneration(bytes32 node) internal {
        _generations[node] = ++_lastGeneration;
    }

    /// @notice The stored override for `name`'s `record` and whether resolution would use it now.
    function activeOverride(bytes calldata name, RecordRef calldata record)
        external
        view
        returns (Override memory o, bool active)
    {
        (bytes32 configNode, uint256 configOffset, , bool covers) = findConfig(name);
        Override storage stored = _overrides[NameCoder.namehash(name, 0)][recordKey(record)];
        o = stored;
        active = covers && _isActive(stored, _scope(name, configOffset, configNode), name);
    }

    function getOverride(bytes32 node, RecordRef calldata record) external view returns (Override memory) {
        return _overrides[node][recordKey(record)];
    }

    /// @notice ENSv2 path: anyone who could already redirect `name`. May overwrite any origin.
    function setOverrides(bytes calldata name, OverrideWrite[] calldata writes, uint64 expiresAt) external {
        (bytes32 configNode, , , ) = _requireCovered(name);
        _auth(name);
        _checkExpiry(expiresAt);
        bytes32 node = NameCoder.namehash(name, 0);
        uint64 coverGeneration = _generations[configNode];
        for (uint256 i; i < writes.length; ++i) {
            _write(node, _validWrite(writes[i]), writes[i], expiresAt, Origin.ENSV2, coverGeneration);
        }
    }

    /// @notice ENSv2 path: clears overrides of any origin.
    function clearOverrides(bytes calldata name, RecordRef[] calldata records) external {
        _requireCovered(name);
        _auth(name);
        bytes32 node = NameCoder.namehash(name, 0);
        for (uint256 i; i < records.length; ++i) {
            _clear(node, records[i]);
        }
    }

    /// @notice Holder path: the L2 token owner of `name`, proven against the verifier's latest
    ///         context. Can't overwrite an active ENSv2-origin override.
    function setOverridesAsHolder(
        bytes calldata name,
        OverrideWrite[] calldata writes,
        uint64 expiresAt,
        bytes calldata proof
    ) external {
        (bytes32 node, Scope memory scope) = _authHolder(name, proof);
        _checkExpiry(expiresAt);
        for (uint256 i; i < writes.length; ++i) {
            bytes32 key = _validWrite(writes[i]);
            if (_lockedForHolder(name, node, key, scope)) revert OverrideLocked(key);
            _write(node, key, writes[i], expiresAt, Origin.HOLDER, scope.configGeneration);
        }
    }

    /// @notice Holder path: clears HOLDER-origin overrides only; reverts on active ENSv2 ones,
    ///         and leaves anything else (none, inactive ENSv2) untouched.
    function clearOverridesAsHolder(bytes calldata name, RecordRef[] calldata records, bytes calldata proof)
        external
    {
        (bytes32 node, Scope memory scope) = _authHolder(name, proof);
        for (uint256 i; i < records.length; ++i) {
            bytes32 key = _validRecordKey(records[i]);
            if (_lockedForHolder(name, node, key, scope)) revert OverrideLocked(key);
            if (_overrides[node][key].origin == Origin.HOLDER) _clear(node, records[i]);
        }
    }

    /// @notice What the app asks the gateway to prove for the holder path (prove it against the
    ///         verifier's latest context).
    function holderRequest(bytes calldata name)
        external
        view
        returns (IGatewayVerifier verifier, GatewayRequest memory req, string[] memory urls)
    {
        (bytes32 configNode, , Config memory cfg, ) = _requireCovered(name);
        verifier = effectiveVerifier(cfg);
        req = DurinRequests.forOwner(cfg.l2Registry, NameCoder.namehash(name, 0));
        urls = _gatewayURLs[configNode];
        if (urls.length == 0) urls = verifier.gatewayURLs();
    }

    function _requireCovered(bytes calldata name)
        internal
        view
        returns (bytes32 configNode, uint256 configOffset, Config memory cfg, bool covers)
    {
        (configNode, configOffset, cfg, covers) = findConfig(name);
        if (!covers) revert NotCovered(name);
    }

    function _checkExpiry(uint64 expiresAt) internal view {
        if (expiresAt <= block.timestamp || expiresAt > block.timestamp + MAX_OVERRIDE) {
            revert InvalidExpiry(expiresAt);
        }
    }

    /// @dev Proves msg.sender owns `name`'s token in the covering config's L2Registry, using the
    ///      verifier's latest context (never a caller-supplied one).
    /// @return node `namehash(name)`.
    /// @return scope Override scope of `name` under its covering config.
    function _authHolder(bytes calldata name, bytes calldata proof)
        internal
        view
        returns (bytes32 node, Scope memory scope)
    {
        (bytes32 configNode, uint256 configOffset, Config memory cfg, ) = _requireCovered(name);
        node = NameCoder.namehash(name, 0);
        scope = _scope(name, configOffset, configNode);
        IGatewayVerifier verifier = effectiveVerifier(cfg);
        (bytes[] memory values, ) = verifier.getStorageValues(
            verifier.getLatestContext(), DurinRequests.forOwner(cfg.l2Registry, node), proof
        );
        _checkBaseNode(name, configOffset, _word(values[0]));
        address owner = address(uint160(uint256(_word(values[1]))));
        if (owner != msg.sender) revert NotHolder(owner);
    }

    function _lockedForHolder(bytes memory name, bytes32 node, bytes32 key, Scope memory scope)
        internal
        view
        returns (bool)
    {
        Override storage o = _overrides[node][key];
        return o.origin == Origin.ENSV2 && _isActive(o, scope, name);
    }

    /// @dev `name` is covered by the config at `configOffset` (`configNode`). Collects the covering
    ///      node's generation and the highest generation of any node from `name` up to it.
    function _scope(bytes memory name, uint256 configOffset, bytes32 configNode)
        internal
        view
        returns (Scope memory s)
    {
        s.configGeneration = _generations[configNode];
        uint256 offset;
        while (true) {
            uint64 g = _generations[NameCoder.namehash(name, offset)];
            if (g > s.pathGeneration) s.pathGeneration = g;
            if (offset >= configOffset) break;
            (, offset) = NameCoder.nextLabel(name, offset);
        }
    }

    /// @dev See `Override` for the rules. `name` is the overridden name.
    function _isActive(Override storage o, Scope memory scope, bytes memory name) internal view returns (bool) {
        return o.expiresAt > block.timestamp && o.configGeneration == scope.configGeneration
            && o.generation >= scope.pathGeneration
            && (o.origin != Origin.ENSV2 || ENSv2Auth.canRedirect(root, name, o.setBy));
    }

    function _validRecordKey(RecordRef calldata r) internal pure returns (bytes32) {
        bool ok;
        if (r.kind == RecordKind.ADDR) ok = bytes(r.key).length == 0;
        else if (r.kind == RecordKind.TEXT) ok = r.coinType == 0;
        else ok = r.coinType == 0 && bytes(r.key).length == 0;
        if (!ok) revert InvalidRecordRef();
        return recordKey(r);
    }

    /// @dev Validates the record ref and value; returns the record key.
    function _validWrite(OverrideWrite calldata w) internal pure returns (bytes32 key) {
        key = _validRecordKey(w.record);
        // addr(bytes32) reads coin 60 as an address: only empty or 20 bytes are meaningful
        if (
            w.record.kind == RecordKind.ADDR && w.record.coinType == DurinRequests.COIN_TYPE_ETH
                && w.value.length != 0 && w.value.length != 20
        ) revert InvalidOverrideValue();
    }

    /// @dev `key` must come from `_validWrite(w)`; `coverGeneration` is the covering config
    ///      node's current generation.
    function _write(
        bytes32 node,
        bytes32 key,
        OverrideWrite calldata w,
        uint64 expiresAt,
        Origin origin,
        uint64 coverGeneration
    ) internal {
        _overrides[node][key] = Override(w.value, expiresAt, origin, msg.sender, _lastGeneration, coverGeneration);
        emit OverrideSet(node, key, w.record, w.value, expiresAt, origin, msg.sender);
    }

    function _clear(bytes32 node, RecordRef calldata r) internal {
        bytes32 key = _validRecordKey(r);
        Origin origin = _overrides[node][key].origin;
        if (origin == Origin.NONE) return;
        delete _overrides[node][key];
        emit OverrideCleared(node, key, origin, msg.sender);
    }

    /// @dev First 32 bytes of a verifier output word (zero-padded if shorter).
    function _word(bytes memory v) internal pure returns (bytes32) {
        return bytes32(v);
    }

    function _auth(bytes calldata name) internal view {
        if (!ENSv2Auth.canRedirect(root, name, msg.sender)) revert Unauthorized(name);
    }
}
