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

/// @dev A record an override targets. ADDR: `key == ""` (addr(bytes32) is coin 60);
///      TEXT: `coinType == 0`; CONTENTHASH: both empty. ABI records are never overridden.
enum RecordKind {
    ADDR,
    TEXT,
    CONTENTHASH
}

struct RecordRef {
    RecordKind kind;
    uint256 coinType;
    string key;
}

/// @dev Which path set an override. ENSV2-origin overrides can't be touched by the holder path
///      while active.
enum Origin {
    NONE,
    ENSV2,
    HOLDER
}

/// @dev `value` is raw record bytes: ADDR = address bytes (as `addr(node,coin)` returns),
///      TEXT = UTF-8, CONTENTHASH = raw contenthash.
struct OverrideWrite {
    RecordRef record;
    bytes value;
}

/// @dev Active iff `expiresAt > block.timestamp` and `generation` equals the current generation
///      of the config node now covering the name (so config changes retire overrides).
struct Override {
    bytes value;
    uint64 expiresAt;
    Origin origin;
    address setBy;
    uint64 generation;
}

error Unauthorized(bytes name);
error UnknownChain(uint256 chainKey);
error NoConfig(bytes name);
error ZeroRegistry();
error UnsupportedResolverProfile(bytes4 selector);
error BaseNodeMismatch(bytes32 baseNode);
error TooManyRecords();
error InvalidRecordRef();
error InvalidOverrideValue();
error InvalidExpiry(uint64 expiresAt);
error OverrideLocked(bytes32 recordKey);
error NotHolder(address owner);
error NotCovered(bytes name);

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
event OverrideSet(
    bytes32 indexed node,
    bytes32 indexed recordKey,
    RecordRef record,
    bytes value,
    uint64 expiresAt,
    Origin origin,
    address setBy
);
event OverrideCleared(bytes32 indexed node, bytes32 indexed recordKey, Origin origin, address by);
