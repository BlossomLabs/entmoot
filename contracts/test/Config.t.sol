// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {UnruggableEnsResolver} from "../src/UnruggableEnsResolver.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {
    Chain as ResolverChain,
    Config,
    Unauthorized,
    UnknownChain,
    NoConfig,
    ZeroRegistry,
    InvalidChain,
    GatewayURLsSet,
    ConfigSet,
    InvalidBaseName
} from "../src/ResolverTypes.sol";
import {ENSv2Fixture} from "./helpers/ENSv2Fixture.sol";

contract ConfigTest is ENSv2Fixture {
    address alice = makeAddr("alice");
    address stranger = makeAddr("stranger");
    address l2Reg = makeAddr("l2Reg");
    IGatewayVerifier defaultVerifier = IGatewayVerifier(makeAddr("defaultVerifier"));
    IGatewayVerifier altVerifier = IGatewayVerifier(makeAddr("altVerifier"));
    UnruggableEnsResolver r;
    bytes BASE = NameCoder.encode("example.eth");

    function setUp() public {
        setUpENSv2();
        registerEth("example", alice);
        ResolverChain[] memory cs = new ResolverChain[](1);
        cs[0] = ResolverChain(8453, defaultVerifier);
        r = new UnruggableEnsResolver(root, cs);
    }

    function _enc(string memory n) internal pure returns (bytes memory) {
        return NameCoder.encode(n);
    }

    function _node(string memory n) internal pure returns (bytes32) {
        return NameCoder.namehash(NameCoder.encode(n), 0);
    }

    function test_ownerSetsAndReadsConfig() public {
        vm.prank(alice);
        r.setConfig(_enc("example.eth"), 0, l2Reg, address(0), BASE, true, IGatewayVerifier(address(0)));
        Config memory c = r.getConfig(_node("example.eth"));
        assertEq(c.rootRegistry, l2Reg);
        assertTrue(c.wildcard);
        assertEq(c.chainKey, 0);
        assertEq(c.setter, alice);
        assertEq(r.chainCount(), 1);
        (uint64 id, ) = r.chains(0);
        assertEq(id, 8453);
    }

    function test_configStoresTreeApexAndBaseName() public {
        address apex = makeAddr("apex");
        bytes memory base = _enc("dappnode.blossomlabs.eth");
        vm.expectEmit(address(r));
        emit ConfigSet(_node("example.eth"), _enc("example.eth"), 0, l2Reg, apex, base, true, address(altVerifier));
        vm.prank(alice);
        r.setConfig(_enc("example.eth"), 0, l2Reg, apex, base, true, altVerifier);
        Config memory c = r.getConfig(_node("example.eth"));
        assertEq(c.rootRegistry, l2Reg);
        assertEq(c.apexResolver, apex);
        assertEq(c.l2BaseName, base);
        assertEq(address(c.verifier), address(altVerifier));
        assertEq(c.setter, alice);
    }

    function test_invalidBaseNameReverts() public {
        bytes memory n = _enc("example.eth");
        vm.startPrank(alice);
        vm.expectRevert(InvalidBaseName.selector);
        r.setConfig(n, 0, l2Reg, address(0), "", true, IGatewayVerifier(address(0)));
        vm.expectRevert(InvalidBaseName.selector);
        r.setConfig(n, 0, l2Reg, address(0), hex"00", true, IGatewayVerifier(address(0)));
        // malformed DNS encoding (label runs past the end, junk after the terminator)
        vm.expectRevert(abi.encodeWithSelector(NameCoder.DNSDecodingFailed.selector, hex"0565"));
        r.setConfig(n, 0, l2Reg, address(0), hex"0565", true, IGatewayVerifier(address(0)));
        vm.expectRevert(abi.encodeWithSelector(NameCoder.DNSDecodingFailed.selector, hex"03657468000000"));
        r.setConfig(n, 0, l2Reg, address(0), hex"03657468000000", true, IGatewayVerifier(address(0)));
        vm.stopPrank();
    }

    function test_strangerCannotSetConfig() public {
        bytes memory n = _enc("example.eth");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector, n));
        r.setConfig(n, 0, l2Reg, address(0), BASE, true, IGatewayVerifier(address(0)));
    }

    function test_unknownChainReverts() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UnknownChain.selector, 5));
        r.setConfig(_enc("example.eth"), 5, l2Reg, address(0), BASE, true, IGatewayVerifier(address(0)));
    }

    function test_zeroRegistryReverts() public {
        vm.prank(alice);
        vm.expectRevert(ZeroRegistry.selector);
        r.setConfig(_enc("example.eth"), 0, address(0), address(0), BASE, true, IGatewayVerifier(address(0)));
    }

    function test_setGatewayURLsRequiresConfig() public {
        string[] memory urls = new string[](1);
        urls[0] = "https://gw";
        bytes memory n = _enc("example.eth");
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(NoConfig.selector, n));
        r.setGatewayURLs(n, urls);
    }

    function test_clearConfigRemovesUrls() public {
        bytes memory n = _enc("example.eth");
        string[] memory urls = new string[](1);
        urls[0] = "https://gw";
        vm.startPrank(alice);
        r.setConfig(n, 0, l2Reg, address(0), BASE, true, IGatewayVerifier(address(0)));
        r.setGatewayURLs(n, urls);
        assertEq(r.gatewayURLs(_node("example.eth")).length, 1);
        r.clearConfig(n);
        vm.stopPrank();
        assertEq(r.gatewayURLs(_node("example.eth")).length, 0);
        assertEq(r.getConfig(_node("example.eth")).rootRegistry, address(0));
    }

    function test_clearConfigUnauthorized() public {
        bytes memory n = _enc("example.eth");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector, n));
        r.clearConfig(n);
    }

    function test_findConfigNearestAncestor() public {
        vm.startPrank(alice);
        r.setConfig(_enc("example.eth"), 0, l2Reg, address(0), BASE, true, IGatewayVerifier(address(0)));
        r.setConfig(_enc("pay.example.eth"), 0, l2Reg, address(0), BASE, false, IGatewayVerifier(address(0)));
        vm.stopPrank();

        (bytes32 n1, uint256 o1, , bool c1) = r.findConfig(_enc("a.pay.example.eth"));
        assertEq(n1, _node("pay.example.eth"));
        assertEq(o1, 2);
        assertFalse(c1);

        (bytes32 n2, , , bool c2) = r.findConfig(_enc("bob.example.eth"));
        assertEq(n2, _node("example.eth"));
        assertTrue(c2);

        (bytes32 n3, uint256 o3, , bool c3) = r.findConfig(_enc("pay.example.eth"));
        assertEq(n3, _node("pay.example.eth"));
        assertEq(o3, 0);
        assertTrue(c3);
    }

    function test_findConfigNone() public view {
        (bytes32 n, , Config memory c, bool covers) = r.findConfig(_enc("nothing.eth"));
        assertEq(n, bytes32(0));
        assertEq(c.rootRegistry, address(0));
        assertFalse(covers);
    }

    function test_alternativeVerifierUsed() public {
        vm.startPrank(alice);
        r.setConfig(_enc("example.eth"), 0, l2Reg, address(0), BASE, true, IGatewayVerifier(address(0)));
        r.setConfig(_enc("pay.example.eth"), 0, l2Reg, address(0), BASE, true, altVerifier);
        vm.stopPrank();
        assertEq(address(r.effectiveVerifier(r.getConfig(_node("example.eth")))), address(defaultVerifier));
        assertEq(address(r.effectiveVerifier(r.getConfig(_node("pay.example.eth")))), address(altVerifier));
    }

    function test_noAdminSurface() public view {
        (bool ok, ) = address(r).staticcall(abi.encodeWithSignature("owner()"));
        assertFalse(ok);
    }

    // ------------------------------------------------------------------ stale configs

    function test_configDeadAfterOwnerLosesName() public {
        address dave = makeAddr("dave");
        vm.prank(alice);
        r.setConfig(_enc("pay.example.eth"), 0, l2Reg, address(0), BASE, false, IGatewayVerifier(address(0)));
        (bytes32 n0, , , bool c0) = r.findConfig(_enc("pay.example.eth"));
        assertEq(n0, _node("pay.example.eth"));
        assertTrue(c0);

        // example.eth expires and dave registers it
        expire(ethRegistry, "example");
        registerEth("example", dave);
        (bytes32 n1, , Config memory cfg1, bool c1) = r.findConfig(_enc("pay.example.eth"));
        assertEq(n1, bytes32(0));
        assertEq(cfg1.rootRegistry, address(0));
        assertFalse(c1);

        // dave's own wildcard config on example.eth now covers pay.example.eth
        address daveReg = makeAddr("daveReg");
        vm.prank(dave);
        r.setConfig(_enc("example.eth"), 0, daveReg, address(0), BASE, true, IGatewayVerifier(address(0)));
        (bytes32 n2, uint256 o2, Config memory cfg2, bool c2) = r.findConfig(_enc("pay.example.eth"));
        assertEq(n2, _node("example.eth"));
        assertEq(o2, 4);
        assertEq(cfg2.rootRegistry, daveReg);
        assertEq(cfg2.setter, dave);
        assertTrue(c2);
    }

    function test_configDeadAfterOperatorRevoked() public {
        address op = makeAddr("op");
        uint256 id = uint256(keccak256("example"));
        vm.prank(alice);
        ethRegistry.grantRoles(id, RegistryRolesLib.ROLE_SET_RESOLVER, op);
        vm.prank(op);
        r.setConfig(_enc("example.eth"), 0, l2Reg, address(0), BASE, true, IGatewayVerifier(address(0)));
        (bytes32 n0, , Config memory c, bool c0) = r.findConfig(_enc("bob.example.eth"));
        assertEq(n0, _node("example.eth"));
        assertEq(c.setter, op);
        assertTrue(c0);

        vm.prank(alice);
        ethRegistry.revokeRoles(id, RegistryRolesLib.ROLE_SET_RESOLVER, op);
        (bytes32 n1, , , bool c1) = r.findConfig(_enc("bob.example.eth"));
        assertEq(n1, bytes32(0));
        assertFalse(c1);
        // the record stays stored (and readable), it is just not effective
        assertEq(r.getConfig(_node("example.eth")).setter, op);
    }

    function test_deadCloserConfigFallsThroughToAncestor() public {
        address op = makeAddr("op");
        uint256 id = uint256(keccak256("example"));
        vm.prank(alice);
        r.setConfig(_enc("example.eth"), 0, l2Reg, address(0), BASE, true, IGatewayVerifier(address(0)));
        vm.prank(alice);
        ethRegistry.grantRoles(id, RegistryRolesLib.ROLE_SET_RESOLVER, op);
        vm.prank(op);
        r.setConfig(_enc("pay.example.eth"), 0, makeAddr("opReg"), address(0), BASE, false, IGatewayVerifier(address(0)));
        vm.prank(alice);
        ethRegistry.revokeRoles(id, RegistryRolesLib.ROLE_SET_RESOLVER, op);
        (bytes32 n, , Config memory c, bool covers) = r.findConfig(_enc("pay.example.eth"));
        assertEq(n, _node("example.eth"));
        assertEq(c.rootRegistry, l2Reg);
        assertTrue(covers);
    }

    // ------------------------------------------------------------------ gateway URLs on chain change

    function test_chainKeyChangeClearsGatewayURLs() public {
        ResolverChain[] memory cs = new ResolverChain[](2);
        cs[0] = ResolverChain(8453, defaultVerifier);
        cs[1] = ResolverChain(10, altVerifier);
        r = new UnruggableEnsResolver(root, cs);
        bytes memory n = _enc("example.eth");
        string[] memory urls = new string[](1);
        urls[0] = "https://gw";
        vm.startPrank(alice);
        r.setConfig(n, 0, l2Reg, address(0), BASE, true, IGatewayVerifier(address(0)));
        r.setGatewayURLs(n, urls);
        // same chain: URLs kept
        r.setConfig(n, 0, makeAddr("otherReg"), address(0), BASE, true, IGatewayVerifier(address(0)));
        assertEq(r.gatewayURLs(_node("example.eth")).length, 1);
        // chain changes: URLs cleared, with an event
        vm.expectEmit(address(r));
        emit GatewayURLsSet(_node("example.eth"), new string[](0));
        r.setConfig(n, 1, l2Reg, address(0), BASE, true, IGatewayVerifier(address(0)));
        vm.stopPrank();
        assertEq(r.gatewayURLs(_node("example.eth")).length, 0);
    }

    function test_newSetterClearsGatewayURLs() public {
        address dave = makeAddr("dave");
        bytes memory n = _enc("example.eth");
        string[] memory urls = new string[](1);
        urls[0] = "https://alice.gw";
        vm.startPrank(alice);
        r.setConfig(n, 0, l2Reg, address(0), BASE, true, IGatewayVerifier(address(0)));
        r.setGatewayURLs(n, urls);
        vm.stopPrank();
        expire(ethRegistry, "example");
        registerEth("example", dave);
        vm.prank(dave);
        r.setConfig(n, 0, makeAddr("daveReg"), address(0), BASE, true, IGatewayVerifier(address(0)));
        assertEq(r.gatewayURLs(_node("example.eth")).length, 0);
    }

    // ------------------------------------------------------------------ chain table validation

    function _deployChains(uint64 id0, address v0, uint64 id1, address v1) internal returns (UnruggableEnsResolver) {
        ResolverChain[] memory cs = new ResolverChain[](2);
        cs[0] = ResolverChain(id0, IGatewayVerifier(v0));
        cs[1] = ResolverChain(id1, IGatewayVerifier(v1));
        return new UnruggableEnsResolver(root, cs);
    }

    function test_constructorRejectsZeroVerifier() public {
        vm.expectRevert(abi.encodeWithSelector(InvalidChain.selector, 1));
        _deployChains(8453, address(defaultVerifier), 10, address(0));
    }

    function test_constructorRejectsZeroChainId() public {
        vm.expectRevert(abi.encodeWithSelector(InvalidChain.selector, 0));
        _deployChains(0, address(defaultVerifier), 10, address(altVerifier));
    }

    function test_constructorRejectsDuplicateChainId() public {
        vm.expectRevert(abi.encodeWithSelector(InvalidChain.selector, 1));
        _deployChains(10, address(defaultVerifier), 10, address(altVerifier));
    }

    function test_constructorAcceptsValidTable() public {
        UnruggableEnsResolver ok = _deployChains(8453, address(defaultVerifier), 10, address(altVerifier));
        assertEq(ok.chainCount(), 2);
    }
}
