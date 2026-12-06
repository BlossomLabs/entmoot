// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {DeployEnsResolver} from "../script/DeployEnsResolver.s.sol";
import {UnruggableEnsResolver} from "../src/UnruggableEnsResolver.sol";

/// Offline: the mainnet config (script/chains.json, Arbitrum only) with a stand-in verifier.
contract DeployEnsResolverTest is Test {
    function test_runNeedsL1Set() public {
        vm.setEnv("L1", "");
        DeployEnsResolver d = new DeployEnsResolver();
        vm.expectRevert(bytes("DeployEnsResolver: set L1 (mainnet or sepolia) explicitly"));
        d.run();
    }

    function test_runRefusesL1ThatIsNotTheChain() public {
        vm.setEnv("L1", "mainnet");
        vm.chainId(11155111);
        DeployEnsResolver d = new DeployEnsResolver();
        vm.expectRevert(bytes("DeployEnsResolver: L1 does not match the RPC's chain id"));
        d.run();
        vm.setEnv("L1", "sepolia");
        vm.chainId(1);
        vm.expectRevert(bytes("DeployEnsResolver: L1 does not match the RPC's chain id"));
        d.run();
        vm.setEnv("L1", "holesky");
        vm.expectRevert(bytes("DeployEnsResolver: unknown L1"));
        d.run();
    }

    function test_deployEnsResolver_mainnetLinkedAndSized() public {
        address[] memory v = new address[](1);
        v[0] = address(0xB1);
        UnruggableEnsResolver r = new DeployEnsResolver().deploy("mainnet", v);
        assertEq(r.chainCount(), 1);
        (uint64 chainId, IGatewayVerifier verifier) = r.chains(0);
        assertEq(chainId, 42161);
        assertEq(address(verifier), address(0xB1));
        assertEq(address(r.root()), 0x2553c09bE6447BeFfdB86FA622ad41fB8f77A91e);
        // deployed with EnsV2RequestsLinked linked in, under EIP-170
        assertGt(address(r).code.length, 0);
        assertLe(address(r).code.length, 24_576);
    }
}
