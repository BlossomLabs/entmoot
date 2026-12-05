// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {UnruggableDurinResolver} from "../src/UnruggableDurinResolver.sol";
import {Chain as ResolverChain, Config, Unauthorized, UnknownChain, NoConfig, ZeroRegistry} from "../src/ResolverTypes.sol";
import {ENSv2Fixture} from "./helpers/ENSv2Fixture.sol";

contract ConfigTest is ENSv2Fixture {
    address alice = makeAddr("alice");
    address stranger = makeAddr("stranger");
    address l2Reg = makeAddr("l2Reg");
    IGatewayVerifier defaultVerifier = IGatewayVerifier(makeAddr("defaultVerifier"));
    IGatewayVerifier altVerifier = IGatewayVerifier(makeAddr("altVerifier"));
    UnruggableDurinResolver r;

    function setUp() public {
        setUpENSv2();
        registerEth("example", alice);
        ResolverChain[] memory cs = new ResolverChain[](1);
        cs[0] = ResolverChain(8453, defaultVerifier);
        r = new UnruggableDurinResolver(root, cs);
    }

    function _enc(string memory n) internal pure returns (bytes memory) {
        return NameCoder.encode(n);
    }

    function _node(string memory n) internal pure returns (bytes32) {
        return NameCoder.namehash(NameCoder.encode(n), 0);
    }

    function test_ownerSetsAndReadsConfig() public {
        vm.prank(alice);
        r.setConfig(_enc("example.eth"), 0, l2Reg, true, IGatewayVerifier(address(0)));
        Config memory c = r.getConfig(_node("example.eth"));
        assertEq(c.l2Registry, l2Reg);
        assertTrue(c.wildcard);
        assertEq(c.chainKey, 0);
        assertEq(r.chainCount(), 1);
        (uint64 id, ) = r.chains(0);
        assertEq(id, 8453);
    }

    function test_strangerCannotSetConfig() public {
        bytes memory n = _enc("example.eth");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector, n));
        r.setConfig(n, 0, l2Reg, true, IGatewayVerifier(address(0)));
    }

    function test_unknownChainReverts() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UnknownChain.selector, 5));
        r.setConfig(_enc("example.eth"), 5, l2Reg, true, IGatewayVerifier(address(0)));
    }

    function test_zeroRegistryReverts() public {
        vm.prank(alice);
        vm.expectRevert(ZeroRegistry.selector);
        r.setConfig(_enc("example.eth"), 0, address(0), true, IGatewayVerifier(address(0)));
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
        r.setConfig(n, 0, l2Reg, true, IGatewayVerifier(address(0)));
        r.setGatewayURLs(n, urls);
        assertEq(r.gatewayURLs(_node("example.eth")).length, 1);
        r.clearConfig(n);
        vm.stopPrank();
        assertEq(r.gatewayURLs(_node("example.eth")).length, 0);
        assertEq(r.getConfig(_node("example.eth")).l2Registry, address(0));
    }

    function test_clearConfigUnauthorized() public {
        bytes memory n = _enc("example.eth");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector, n));
        r.clearConfig(n);
    }

    function test_findConfigNearestAncestor() public {
        vm.startPrank(alice);
        r.setConfig(_enc("example.eth"), 0, l2Reg, true, IGatewayVerifier(address(0)));
        r.setConfig(_enc("pay.example.eth"), 0, l2Reg, false, IGatewayVerifier(address(0)));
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
        assertEq(c.l2Registry, address(0));
        assertFalse(covers);
    }

    function test_alternativeVerifierUsed() public {
        vm.startPrank(alice);
        r.setConfig(_enc("example.eth"), 0, l2Reg, true, IGatewayVerifier(address(0)));
        r.setConfig(_enc("pay.example.eth"), 0, l2Reg, true, altVerifier);
        vm.stopPrank();
        assertEq(address(r.effectiveVerifier(r.getConfig(_node("example.eth")))), address(defaultVerifier));
        assertEq(address(r.effectiveVerifier(r.getConfig(_node("pay.example.eth")))), address(altVerifier));
    }

    function test_noAdminSurface() public view {
        (bool ok, ) = address(r).staticcall(abi.encodeWithSignature("owner()"));
        assertFalse(ok);
    }
}
