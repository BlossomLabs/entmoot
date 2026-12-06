// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {OPFaultVerifier} from "@unruggable/gateways/op/OPFaultVerifier.sol";
import {ArbitrumVerifier} from "@unruggable/gateways/arbitrum/ArbitrumVerifier.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {IStandardGatewayVerifier} from "@unruggable/gateways/IStandardGatewayVerifier.sol";
import {DeployVerifiers} from "../script/DeployVerifiers.s.sol";
import {DeployEnsResolver} from "../script/DeployEnsResolver.s.sol";
import {UnruggableEnsResolver} from "../src/UnruggableEnsResolver.sol";

/// Fork test of the Sepolia deploy scripts, run in-process (no broadcast).
/// Skipped unless SEPOLIA_RPC_URL is set.
contract DeployForkTest is Test {
    address constant SEPOLIA_ROOT = 0xB458D6a3a77919449d03e7A6903C26827c1eC43f;
    address constant ARB_SEPOLIA_ROLLUP = 0x042B2E6C5E99d4c521bd49beeD5E99651D9B0Cf4;
    address constant OP_SEPOLIA_ASR = 0xa1Cec548926eb5d69aa3B7B57d371EdBdD03e64b;

    function setUp() public {
        string memory rpc = vm.envOr("SEPOLIA_RPC_URL", string(""));
        if (bytes(rpc).length == 0) vm.skip(true);
        vm.createSelectFork(rpc);
        vm.setEnv("GATEWAY_URL_OP_SEPOLIA", "https://op-sepolia-gateway.test");
        vm.setEnv("GATEWAY_URL_ARB_SEPOLIA", "https://arb-sepolia-gateway.test");
    }

    function _assertArb(address a) internal view {
        ArbitrumVerifier arb = ArbitrumVerifier(a);
        assertEq(arb.owner(), address(0));
        assertEq(arb.minAgeBlocks(), 50);
        assertTrue(arb.isBoLD());
        assertEq(arb.rollup(), ARB_SEPOLIA_ROLLUP);
        assertEq(IStandardGatewayVerifier(a).getWindow(), 1800);
        assertEq(IGatewayVerifier(a).gatewayURLs()[0], "https://arb-sepolia-gateway.test");
        assertGt(arb.getLatestContext().length, 0); // live L1 state readable
    }

    /// The real config: Arbitrum Sepolia only (OP is on hold), chainKey 0 = Arbitrum Sepolia.
    function test_sepoliaDeployArbitrumOnly() public {
        address[] memory v = new DeployVerifiers().deploy("sepolia");
        assertEq(v.length, 1);
        _assertArb(v[0]);

        UnruggableEnsResolver r = new DeployEnsResolver().deploy("sepolia", v);
        assertEq(r.chainCount(), 1);
        (uint64 chainId, IGatewayVerifier verifier) = r.chains(0);
        assertEq(chainId, 421614);
        assertEq(address(verifier), v[0]);
        // canonical ENSv2 Sepolia RootRegistry (docs.ens.domains/learn/deployments)
        assertEq(address(r.root()), SEPOLIA_ROOT);
    }

    /// Keeps the OP path of the scripts tested for when OP is re-enabled (fixture with OP enabled).
    function test_sepoliaDeployWithOpEnabled() public {
        string memory f = "/test/fixtures/chains-op-enabled.json";
        address[] memory v = new DeployVerifiers().deploy("sepolia", f);
        assertEq(v.length, 2);
        OPFaultVerifier op = OPFaultVerifier(v[0]);
        assertEq(op.owner(), address(0));
        assertEq(op.minAgeSec(), 600);
        assertEq(op.allowedGameTypes().length, 0);
        assertEq(op.allowedProposers().length, 0);
        assertEq(address(op.anchorStateRegistry()), OP_SEPOLIA_ASR);
        assertEq(IStandardGatewayVerifier(v[0]).getWindow(), 21600);
        assertEq(IGatewayVerifier(v[0]).gatewayURLs()[0], "https://op-sepolia-gateway.test");
        // NOTE: this does NOT prove OP resolution works. OP games are currently respectedGameType 9
        // (no l2BlockNumber()), so findGameIndex succeeds but gameAtIndex / proofs revert.
        assertGt(op.getLatestContext().length, 0);
        _assertArb(v[1]);

        UnruggableEnsResolver r = new DeployEnsResolver().deploy("sepolia", v, f);
        assertEq(r.chainCount(), 2);
        (uint64 c0,) = r.chains(0);
        (uint64 c1,) = r.chains(1);
        assertEq(c0, 11155420);
        assertEq(c1, 421614);
    }

    function test_verifierCountMustMatchEnabledL2s() public {
        address[] memory v = new address[](2);
        v[0] = address(1);
        v[1] = address(2);
        DeployEnsResolver d = new DeployEnsResolver();
        vm.expectRevert(bytes("DeployEnsResolver: verifier count != enabled L2s"));
        d.deploy("sepolia", v);
    }

    /// The configured roots are the live ENSv2 roots: their "eth" subregistry is the ETHRegistry
    /// listed at docs.ens.domains/learn/deployments.
    function test_sepoliaRootIsLiveENSv2() public view {
        (bool ok, bytes memory ret) = SEPOLIA_ROOT.staticcall(abi.encodeWithSignature("getSubregistry(string)", "eth"));
        assertTrue(ok);
        assertEq(abi.decode(ret, (address)), 0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4);
    }

    function test_placeholderRootRefusesVerifierDeploy() public {
        vm.setEnv("GATEWAY_URL_ARB", "https://arb-gateway.test");
        DeployVerifiers d = new DeployVerifiers();
        vm.expectRevert(bytes("DeployVerifiers: rootRegistry is a placeholder; fill in script/chains.json"));
        d.deploy("mainnet", "/test/fixtures/chains-placeholder.json");
    }

    function test_placeholderRootRefusesResolverDeploy() public {
        address[] memory v = new address[](1);
        v[0] = address(1);
        DeployEnsResolver d = new DeployEnsResolver();
        vm.expectRevert(bytes("DeployEnsResolver: rootRegistry is a placeholder; fill in script/chains.json"));
        d.deploy("mainnet", v, "/test/fixtures/chains-placeholder.json");
    }
}
