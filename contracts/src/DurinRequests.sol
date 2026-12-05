// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {GatewayRequest} from "@unruggable/gateways/GatewayRequest.sol";
import {GatewayFetcher} from "@unruggable/gateways/GatewayFetcher.sol";
import {Kind, Query} from "./ResolverTypes.sol";

/// @notice GatewayRequest builders that read a Durin `L2Registry` (durin f19cd3e, unmodified)
///         by storage slot.
/// @dev Mapping slot rule used by GatewayVM `follow`: slot' = keccak(key ++ slot), with the key
///      popped from the top of the stack. Raw uint stack values are 32-byte words (matching
///      Solidity's encoding of value-type keys); `string` keys are pushed as unpadded bytes
///      (matching Solidity's encoding of `string` keys).
library DurinRequests {
    using GatewayFetcher for GatewayRequest;

    uint256 internal constant SLOT_OWNERS = 2; // mapping(uint256 => address)
    uint256 internal constant SLOT_RECORD_VERSIONS = 6; // mapping(bytes32 => uint64)
    uint256 internal constant SLOT_ABIS = 7; // mapping(uint64 => mapping(bytes32 => mapping(uint256 => bytes)))
    uint256 internal constant SLOT_ADDRESSES = 8; // mapping(uint64 => mapping(bytes32 => mapping(uint256 => bytes)))
    uint256 internal constant SLOT_HASHES = 9; // mapping(uint64 => mapping(bytes32 => bytes))
    uint256 internal constant SLOT_TEXTS = 10; // mapping(uint64 => mapping(bytes32 => mapping(string => string)))
    uint256 internal constant SLOT_BASE_NODE = 11; // bytes32

    uint256 internal constant COIN_TYPE_ETH = 60;
    /// @dev ABI content types considered: bits 0..3 (1, 2, 4, 8).
    uint256 internal constant ABI_TYPES_MASK = 15;

    /// @notice Number of outputs `q` occupies in a `forRecords` request (excluding output 0).
    function outputCount(Query memory q) internal pure returns (uint256) {
        if (q.kind == Kind.ABI) return _popcount4(q.contentType);
        return 1;
    }

    function outputCount(Query[] memory qs) internal pure returns (uint256 n) {
        for (uint256 i; i < qs.length; ++i) {
            n += outputCount(qs[i]);
        }
    }

    /// @notice Output 0 = baseNode; outputs 1..k = the queries' records, in order.
    /// @dev Caller bounds the total output count (must fit in uint8).
    function forRecords(address l2Registry, bytes32 node, Query[] memory qs)
        internal
        pure
        returns (GatewayRequest memory req)
    {
        req = GatewayFetcher.newRequest(uint8(1 + outputCount(qs)));
        req.setTarget(l2Registry);
        req.setSlot(SLOT_BASE_NODE).read().setOutput(0);
        // stack: [v] where v = recordVersions[node] (32-byte word); kept for every query via dup
        req.setSlot(SLOT_RECORD_VERSIONS).push(node).follow().read();
        uint8 out = 1;
        for (uint256 i; i < qs.length; ++i) {
            out = _appendQuery(req, node, qs[i], out);
        }
    }

    /// @dev Appends reads for `q` into outputs `out`, `out+1`, ...; returns the next free output.
    ///      Expects stack [v]; leaves it unchanged.
    function _appendQuery(GatewayRequest memory req, bytes32 node, Query memory q, uint8 out)
        private
        pure
        returns (uint8)
    {
        if (q.kind == Kind.ADDR || q.kind == Kind.ADDR_COIN) {
            // versionable_addresses[v][node][coin]
            uint256 coin = q.kind == Kind.ADDR ? COIN_TYPE_ETH : q.coinType;
            _versioned(req, SLOT_ADDRESSES, node).push(coin).follow().readBytes().setOutput(out++);
        } else if (q.kind == Kind.TEXT) {
            // versionable_texts[v][node][key]
            _versioned(req, SLOT_TEXTS, node).push(q.key).follow().readBytes().setOutput(out++);
        } else if (q.kind == Kind.CONTENTHASH) {
            // versionable_hashes[v][node]
            _versioned(req, SLOT_HASHES, node).readBytes().setOutput(out++);
        } else {
            // versionable_abis[v][node][contentType] for each requested type in 1,2,4,8
            for (uint256 ct = 1; ct <= 8; ct <<= 1) {
                if (q.contentType & ct != 0) {
                    _versioned(req, SLOT_ABIS, node).push(ct).follow().readBytes().setOutput(out++);
                }
            }
        }
        return out;
    }

    /// @notice Output 0 = baseNode; output 1 = `_owners[uint256(node)]` (32-byte word).
    function forOwner(address l2Registry, bytes32 node) internal pure returns (GatewayRequest memory req) {
        req = GatewayFetcher.newRequest(2);
        req.setTarget(l2Registry);
        req.setSlot(SLOT_BASE_NODE).read().setOutput(0);
        req.setSlot(SLOT_OWNERS).push(node).follow().read().setOutput(1);
    }

    /// @dev slot = map[v][node], with v duplicated from the bottom of the stack (top at call time).
    function _versioned(GatewayRequest memory req, uint256 mapSlot, bytes32 node)
        private
        pure
        returns (GatewayRequest memory)
    {
        return req.setSlot(mapSlot).dup().follow().push(node).follow();
    }

    function _popcount4(uint256 x) private pure returns (uint256 n) {
        x &= ABI_TYPES_MASK;
        while (x != 0) {
            n += x & 1;
            x >>= 1;
        }
    }
}
