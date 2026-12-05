// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";

struct Chain {
    uint64 chainId;
    IGatewayVerifier verifier;
}

/// @dev `verifier == 0` means the chain default. Stored `l2Registry == 0` means no config.
struct Config {
    uint64 chainKey;
    bool wildcard;
    address l2Registry;
    IGatewayVerifier verifier;
}

/// @dev A single record lookup decoded from resolver calldata.
enum Kind {
    ADDR,
    ADDR_COIN,
    TEXT,
    CONTENTHASH,
    ABI
}

/// @dev ADDR_COIN uses `coinType`; TEXT uses `key`; ABI uses `contentType` (the requested bitmask).
struct Query {
    Kind kind;
    uint256 coinType;
    string key;
    uint256 contentType;
}

error Unauthorized(bytes name);
error UnknownChain(uint256 chainKey);
error NoConfig(bytes name);
error ZeroRegistry();
error UnsupportedResolverProfile(bytes4 selector);
error BaseNodeMismatch(bytes32 baseNode);
error TooManyRecords();

event ConfigSet(
    bytes32 indexed node,
    bytes name,
    uint64 chainKey,
    address l2Registry,
    bool wildcard,
    address verifier
);
event ConfigCleared(bytes32 indexed node);
event GatewayURLsSet(bytes32 indexed node, string[] urls);
