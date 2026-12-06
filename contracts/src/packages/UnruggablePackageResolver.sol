// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {IERC7996} from "@ens/contracts/utils/IERC7996.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {GatewayFetchTarget} from "@unruggable/gateways/GatewayFetchTarget.sol";
import {IExtendedResolver} from "@ens/contracts/resolvers/profiles/IExtendedResolver.sol";
import {IAddrResolver} from "@ens/contracts/resolvers/profiles/IAddrResolver.sol";
import {IAddressResolver} from "@ens/contracts/resolvers/profiles/IAddressResolver.sol";
import {ITextResolver} from "@ens/contracts/resolvers/profiles/ITextResolver.sol";
import {IContentHashResolver} from "@ens/contracts/resolvers/profiles/IContentHashResolver.sol";
import {IABIResolver} from "@ens/contracts/resolvers/profiles/IABIResolver.sol";
import {IMulticallable} from "@ens/contracts/resolvers/IMulticallable.sol";
import {Kind, Query, UnsupportedResolverProfile, TooManyRecords} from "../ResolverTypes.sol";
import {PackageRequests, Namespace, NameKind} from "./PackageRequests.sol";

/// @notice Bad constructor input: namespace `i` has a zero registry, an empty label or a label
///         already used; `i == type(uint256).max` means the verifier is zero.
error InvalidNamespace(uint256 i);

/// @notice Admin-less L1 resolver for DAppNode packages stored on Arbitrum. Names are
///         `<version-or-tag>.<package>.<namespace>.<any parent…>`; the namespace table and the
///         verifier are fixed at construction. No owner, no setters, no storage writes after
///         construction. Records are read by storage proof (Unruggable Gateways, CCIP-Read).
/// @dev Labels are hashed as-is and never validated: an unknown or malformed label just reads
///      empty storage.
contract UnruggablePackageResolver is GatewayFetchTarget, IExtendedResolver, IERC7996 {
    /// @dev Max outputs (including the repo output) in one request.
    uint256 internal constant MAX_OUTPUTS = 32;

    IGatewayVerifier public immutable verifier;
    mapping(bytes32 labelhash => address) public registryOf;

    constructor(IGatewayVerifier verifier_, Namespace[] memory namespaces_) {
        if (address(verifier_) == address(0)) revert InvalidNamespace(type(uint256).max);
        verifier = verifier_;
        for (uint256 i; i < namespaces_.length; ++i) {
            Namespace memory n = namespaces_[i];
            bytes32 h = keccak256(bytes(n.label));
            if (n.registry == address(0) || bytes(n.label).length == 0 || registryOf[h] != address(0)) {
                revert InvalidNamespace(i);
            }
            registryOf[h] = n.registry;
        }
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

    /// @notice Classifies `name` by its right-most label that is a known namespace: 0 labels
    ///         before it = NAMESPACE, 1 = PACKAGE, 2 = VERSION; more, or no namespace, = NONE.
    /// @return kind The name kind.
    /// @return registry The namespace's registry (zero for NONE).
    /// @return packageHash Labelhash of the package label (PACKAGE, VERSION).
    /// @return labelHash Labelhash of the version-or-tag label (VERSION).
    function parse(bytes calldata name)
        public
        view
        returns (NameKind kind, address registry, bytes32 packageHash, bytes32 labelHash)
    {
        return _parse(name);
    }

    function _parse(bytes memory name)
        internal
        view
        returns (NameKind kind, address registry, bytes32 packageHash, bytes32 labelHash)
    {
        bytes32 h0; // first label
        bytes32 h1; // second label
        uint256 found = type(uint256).max; // index of the right-most namespace label
        uint256 offset;
        for (uint256 i;; ++i) {
            (bytes32 h, uint256 next) = NameCoder.readLabel(name, offset);
            if (next == offset + 1) break; // root (empty) label
            if (i == 0) h0 = h;
            else if (i == 1) h1 = h;
            address reg = registryOf[h];
            if (reg != address(0)) (found, registry) = (i, reg);
            offset = next;
        }
        if (found == 0) return (NameKind.NAMESPACE, registry, 0, 0);
        if (found == 1) return (NameKind.PACKAGE, registry, h0, 0);
        if (found == 2) return (NameKind.VERSION, registry, h1, h0);
        return (NameKind.NONE, address(0), 0, 0);
    }

    // ------------------------------------------------------------------ resolution

    /// @notice ENSIP-10 entry point. Answers empty records without a lookup when nothing needs
    ///         reading (see `PackageRequests.outputCount`); otherwise reverts `OffchainLookup`
    ///         for a storage-proof read on Arbitrum.
    /// @dev The node argument inside `data` is ignored; the name decides.
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory) {
        (bool multi, Query[] memory qs) = _decodeQueries(data);
        (NameKind kind, address registry, bytes32 packageHash, bytes32 labelHash) = _parse(name);
        uint256 lookups;
        for (uint256 i; i < qs.length; ++i) {
            lookups += PackageRequests.outputCount(kind, qs[i]);
        }
        if (lookups == 0) return _emptyResults(multi, qs);
        if (PackageRequests.totalOutputs(kind, qs) > MAX_OUTPUTS) revert TooManyRecords();
        bool isVersionLabel = _isVersionLabel(name);
        fetch(
            verifier,
            kind == NameKind.NAMESPACE
                ? PackageRequests.forNamespace(registry, qs)
                : PackageRequests.forPackage(registry, packageHash, labelHash, isVersionLabel, qs),
            this.resolveCallback.selector,
            abi.encode(kind, data),
            new string[](0)
        );
    }

    /// @notice Called (via `fetchCallback`) with the verified request outputs.
    /// @dev For PACKAGE/VERSION `values[0]` is the repo address; the queries' outputs follow in
    ///      request order. Exit code `EXIT_UNKNOWN_PACKAGE` (no repo) answers every query empty.
    function resolveCallback(bytes[] memory values, uint8 exitCode, bytes memory carry)
        external
        pure
        returns (bytes memory)
    {
        (NameKind kind, bytes memory data) = abi.decode(carry, (NameKind, bytes));
        (bool multi, Query[] memory qs) = _decodeQueries(data);
        if (exitCode == PackageRequests.EXIT_UNKNOWN_PACKAGE) return _emptyResults(multi, qs);
        bytes[] memory results = new bytes[](qs.length);
        uint256 pos = kind == NameKind.NAMESPACE ? 0 : 1;
        for (uint256 i; i < qs.length; ++i) {
            Query memory q = qs[i];
            uint256 n = PackageRequests.outputCount(kind, q);
            if (n == 0) {
                results[i] = _emptyResult(q);
            } else if (q.kind == Kind.TEXT) {
                results[i] = abi.encode(string(values[pos]));
            } else {
                // CONTENTHASH: first non-empty of its outputs (version, then tag)
                bytes memory v = values[pos];
                if (v.length == 0 && n == 2) v = values[pos + 1];
                results[i] = abi.encode(v);
            }
            pos += n;
        }
        return _wrap(multi, results);
    }

    // ------------------------------------------------------------------ helpers

    // (decode / wrap / empty encodings copied from UnruggableDurinResolver)

    /// @dev Whether the first label of the DNS-encoded `name` is `v` followed by a digit (a version
    ///      label; `PackageNames.checkTag` keeps tags from looking like this).
    function _isVersionLabel(bytes calldata name) internal pure returns (bool) {
        return name.length > 2 && uint8(name[0]) >= 2 && name[1] == "v" && name[2] >= "0" && name[2] <= "9";
    }

    function _emptyResults(bool multi, Query[] memory qs) internal pure returns (bytes memory) {
        bytes[] memory empty = new bytes[](qs.length);
        for (uint256 i; i < qs.length; ++i) {
            empty[i] = _emptyResult(qs[i]);
        }
        return _wrap(multi, empty);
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
}
