// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {OPFaultVerifier} from "@unruggable/gateways/op/OPFaultVerifier.sol";
import {ArbitrumVerifier} from "@unruggable/gateways/arbitrum/ArbitrumVerifier.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {IStandardGatewayVerifier} from "@unruggable/gateways/IStandardGatewayVerifier.sol";
import {DeployVerifiers} from "../script/DeployVerifiers.s.sol";
import {DeployResolver} from "../script/DeployResolver.s.sol";
import {UnruggableDurinResolver} from "../src/UnruggableDurinResolver.sol";

/// Fork test of the Sepolia deploy scripts, run in-process (no broadcast).
/// Skipped unless SEPOLIA_RPC_URL is set.
contract DeployForkTest is Test {
    function setUp() public {
        string memory rpc = vm.envOr("SEPOLIA_RPC_URL", string(""));
        if (bytes(rpc).length == 0) vm.skip(true);
        vm.createSelectFork(rpc);
        vm.setEnv("GATEWAY_URL_OP_SEPOLIA", "https://op-sepolia-gateway.test");
        vm.setEnv("GATEWAY_URL_ARB_SEPOLIA", "https://arb-sepolia-gateway.test");
    }

    function test_sepoliaDeploy() public {
        address[2] memory v = new DeployVerifiers().deploy("sepolia");
        OPFaultVerifier op = OPFaultVerifier(v[0]);
        ArbitrumVerifier arb = ArbitrumVerifier(v[1]);

        assertEq(op.owner(), address(0));
        assertEq(arb.owner(), address(0));
        assertEq(op.minAgeSec(), 600);
        assertEq(op.allowedGameTypes().length, 0);
        assertEq(op.allowedProposers().length, 0);
        assertEq(arb.minAgeBlocks(), 50);
        assertTrue(arb.isBoLD());
        assertEq(arb.rollup(), 0x042B2E6C5E99d4c521bd49beeD5E99651D9B0Cf4);
        assertEq(address(op.anchorStateRegistry()), 0xa1Cec548926eb5d69aa3B7B57d371EdBdD03e64b);
        assertEq(IStandardGatewayVerifier(v[0]).getWindow(), 21600);
        assertEq(IStandardGatewayVerifier(v[1]).getWindow(), 1800);
        assertEq(IGatewayVerifier(v[0]).gatewayURLs()[0], "https://op-sepolia-gateway.test");
        assertEq(IGatewayVerifier(v[1]).gatewayURLs()[0], "https://arb-sepolia-gateway.test");

        // live L1 state is readable through the deployed verifiers
        // NOTE: this does NOT prove OP resolution works. OP games are currently respectedGameType 9
        // (no l2BlockNumber()), so findGameIndex succeeds but gameAtIndex / proofs revert.
        assertGt(op.getLatestContext().length, 0);
        assertGt(arb.getLatestContext().length, 0);

        UnruggableDurinResolver r = new DeployResolver().deploy("sepolia", v);
        assertEq(r.chainCount(), 2);
    }

    function test_mainnetRootRegistryPlaceholderRefusesVerifierDeploy() public {
        vm.setEnv("GATEWAY_URL_OP", "https://op-gateway.test");
        vm.setEnv("GATEWAY_URL_ARB", "https://arb-gateway.test");
        DeployVerifiers d = new DeployVerifiers();
        vm.expectRevert(bytes("DeployVerifiers: rootRegistry is a placeholder; fill in script/chains.json"));
        d.deploy("mainnet");
    }

    function test_mainnetRootRegistryPlaceholderRefusesDeploy() public {
        vm.setEnv("GATEWAY_URL_OP", "https://op-gateway.test");
        vm.setEnv("GATEWAY_URL_ARB", "https://arb-gateway.test");
        address[2] memory v = [address(1), address(2)];
        DeployResolver d = new DeployResolver();
        vm.expectRevert(bytes("DeployResolver: mainnet rootRegistry is a placeholder; fill in script/chains.json"));
        d.deploy("mainnet", v);
    }
}
