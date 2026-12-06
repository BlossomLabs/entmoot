// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {GatewayRequest} from "@unruggable/gateways/GatewayRequest.sol";
import {Query} from "./ResolverTypes.sol";
import {EnsV2Requests} from "./EnsV2Requests.sol";

/// @notice `EnsV2Requests`' builders and decoders as external functions, so `UnruggableEnsResolver` links
///         them (one deployed library) instead of inlining them, which keeps it under EIP-170. A library
///         has no state, owner or upgrade path: linking it changes nothing in the trust model. Each function
///         is exactly the `EnsV2Requests` function of the same name (see there for outputs and reverts).
library EnsV2RequestsLinked {
    function forRecords(
        address rootRegistry,
        bytes memory labelsBelowConfig,
        bytes32 l2Node,
        Query[] memory qs,
        uint64 l1Now
    ) external pure returns (GatewayRequest memory) {
        return EnsV2Requests.forRecords(rootRegistry, labelsBelowConfig, l2Node, qs, l1Now);
    }

    function forResolverRecords(address resolver, bytes32 l2Node, Query[] memory qs, uint64 l1Now)
        external
        pure
        returns (GatewayRequest memory)
    {
        return EnsV2Requests.forResolverRecords(resolver, l2Node, qs, l1Now);
    }

    function forHolder(address rootRegistry, bytes memory labelsBelowConfig, uint64 l1Now)
        external
        pure
        returns (GatewayRequest memory)
    {
        return EnsV2Requests.forHolder(rootRegistry, labelsBelowConfig, l1Now);
    }

    function decodeRecords(bytes[] memory values, Query[] memory qs, uint64 l1Now)
        external
        pure
        returns (bytes[] memory)
    {
        return EnsV2Requests.decodeRecords(values, qs, l1Now);
    }

    function decodeHolder(bytes[] memory values, uint64 l1Now) external pure returns (address) {
        return EnsV2Requests.decodeHolder(values, l1Now);
    }

    function outputCount(Query[] memory qs) external pure returns (uint256) {
        return EnsV2Requests.outputCount(qs);
    }
}
