// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {ENSv2Auth} from "./ENSv2Auth.sol";
import {
    Chain,
    Config,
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
contract UnruggableDurinResolver {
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

    function _auth(bytes calldata name) internal view {
        if (!ENSv2Auth.canRedirect(root, name, msg.sender)) revert Unauthorized(name);
    }
}
