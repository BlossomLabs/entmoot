// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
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
    Unauthorized,
    UnknownChain,
    NoConfig,
    ZeroRegistry,
    ConfigSet,
    ConfigCleared,
    GatewayURLsSet
} from "./ResolverTypes.sol";

/// @notice Admin-less L1 resolver for Durin L2 subname records. No owner, no upgrade path;
///         every write is authorized by ENSv2 roles of msg.sender.
contract UnruggableDurinResolver is GatewayFetchTarget, IExtendedResolver {
    /// @dev Max record outputs (excluding the baseNode output) in one request.
    uint256 internal constant MAX_RECORD_OUTPUTS = 32;

    IRegistry public immutable root;
    Chain[] public chains;

    mapping(bytes32 node => Config) internal _configs;
    mapping(bytes32 node => string[]) internal _gatewayURLs;

    constructor(IRegistry rootRegistry, Chain[] memory chains_) {
        root = rootRegistry;
        for (uint256 i; i < chains_.length; ++i) {
            chains.push(chains_[i]);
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
        _configs[node] = Config(chainKey, wildcard, l2Registry, verifier);
        emit ConfigSet(node, name, chainKey, l2Registry, wildcard, address(verifier));
    }

    function clearConfig(bytes calldata name) external {
        _auth(name);
        bytes32 node = NameCoder.namehash(name, 0);
        delete _configs[node];
        delete _gatewayURLs[node];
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

    /// @notice Nearest ancestor-or-self of `name` that has config (zero values if none).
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
            if (c.l2Registry != address(0)) {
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
        return interfaceId == type(IExtendedResolver).interfaceId || interfaceId == 0x01ffc9a7; // ERC-165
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
        // One entry per record; non-empty = already-encoded answer that skips the L2 read.
        // Always empty in this version (Task 5 fills it from overrides).
        bytes[] memory overridden = new bytes[](qs.length);
        _lookup(
            cfg,
            DurinRequests.forRecords(cfg.l2Registry, NameCoder.namehash(name, 0), _pending(qs, overridden)),
            abi.encode(name, configOffset, data, overridden),
            configNode
        );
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
        view
        returns (bytes memory)
    {
        (bytes memory name, uint256 configOffset, bytes memory data, bytes[] memory overridden) =
            abi.decode(carry, (bytes, uint256, bytes, bytes[]));
        _checkBaseNode(name, configOffset, bytes32(values[0]));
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

    function _auth(bytes calldata name) internal view {
        if (!ENSv2Auth.canRedirect(root, name, msg.sender)) revert Unauthorized(name);
    }
}
