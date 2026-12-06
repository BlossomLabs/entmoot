// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";

struct Chain {
    uint64 chainId;
    IGatewayVerifier verifier;
}

/// @dev Serves the configured name and (with `wildcard`) the names below it from an ENSv2 tree on L2.
///      `rootRegistry`: the tree root (`PermissionedRegistry`) holding the labels directly below the
///      configured name; stored `rootRegistry == 0` means no config.
///      `apexResolver`: resolver holding the configured name's own records (0 = it has none).
///      `l2BaseName`: DNS-encoded name the tree's records are keyed under on L2; a name
///      `<labels>.<configured name>` reads the L2 node `namehash(<labels>.<l2BaseName>)`.
///      `verifier == 0` means the chain default.
///      A stored config is effective only while `setter` can still redirect its name
///      (ENSv2Auth.canRedirect); otherwise lookups treat it as absent.
struct Config {
    uint64 chainKey;
    address rootRegistry;
    address apexResolver;
    bytes l2BaseName;
    bool wildcard;
    IGatewayVerifier verifier;
    address setter;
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

/// @dev Active iff all of:
///      - `expiresAt > block.timestamp`;
///      - `configGeneration` equals the current generation of the config node now covering the
///        name (generations are globally unique, so this pins both the node and its version);
///      - no node from the name up to and including the covering config node has a generation
///        above `generation` (the global generation counter when written), so setting or
///        clearing any config on that path after the write retires the override for good;
///      - for ENSV2 origin: `setBy` can still redirect the name (ENSv2Auth.canRedirect).
struct Override {
    bytes value;
    uint64 expiresAt;
    Origin origin;
    address setBy;
    uint64 generation;
    uint64 configGeneration;
}

error Unauthorized(bytes name);
error UnknownChain(uint256 chainKey);
error InvalidChain(uint256 index);
error NoConfig(bytes name);
error ZeroRegistry();
error UnsupportedResolverProfile(bytes4 selector);
error InvalidBaseName();
/// @dev A lookup answered with an L1 time (`l1Now`, the build-time `block.timestamp`) more than
///      `UnruggableEnsResolver.MAX_CLOCK_SKEW` in the future or older than `MAX_LOOKUP_AGE`.
error LookupTimeOutOfRange(uint64 l1Now);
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
    address rootRegistry,
    address apexResolver,
    bytes l2BaseName,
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
