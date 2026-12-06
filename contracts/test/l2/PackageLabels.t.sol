// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {
    PackageLabels,
    InvalidVersion,
    InvalidTag,
    InvalidPackageName,
    InvalidContenthash
} from "../../src/l2/PackageLabels.sol";

contract PackageLabelsHarness {
    function versionLabel(string memory v) external pure returns (string memory) {
        return PackageLabels.versionLabel(v);
    }

    function checkTag(string memory t) external pure {
        PackageLabels.checkTag(t);
    }

    function checkPackageName(string memory n) external pure {
        PackageLabels.checkPackageName(n);
    }

    function checkContenthash(bytes memory c) external pure {
        PackageLabels.checkContenthash(c);
    }
}

contract PackageLabelsTest is Test {
    PackageLabelsHarness h = new PackageLabelsHarness();

    function _rep(bytes1 c, uint256 n) internal pure returns (string memory) {
        bytes memory b = new bytes(n);
        for (uint256 i; i < n; i++) b[i] = c;
        return string(b);
    }

    function test_versionLabel() public view {
        assertEq(h.versionLabel("1.0.87"), "v1-0-87");
        assertEq(h.versionLabel("2.0.0-beta.0"), "v2-0-0-beta-0");
        assertEq(h.versionLabel("0"), "v0");
        assertEq(bytes(h.versionLabel(_rep("1", 60))).length, 61);
    }

    function test_versionLabel_rejects() public {
        string[9] memory bad = ["", "v1.0.0", ".1", "1.0.0+build", "1.0.0_rc", "1.0.A", _rep("1", 61), "1.-a", "1--0"];
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(InvalidVersion.selector, bad[i]));
            h.versionLabel(bad[i]);
        }
    }

    function test_hyphensAt2And3() public view {
        // ENSIP-15: '-' at index 2 and 3 of the label is invalid; elsewhere it is fine
        assertEq(h.versionLabel("1.0-a"), "v1-0-a");
        assertEq(h.versionLabel("10.-1"), "v10--1");
        h.checkTag("a--b");
        h.checkTag("abc--");
        h.checkPackageName("a--b");
        h.checkPackageName("abc--d");
        h.checkPackageName("--");
        h.checkPackageName("a--");
    }

    function test_checkTag() public {
        string[5] memory good = ["latest", "beta", "v", "vx", "stable-2"];
        for (uint256 i; i < good.length; i++) h.checkTag(good[i]);
        h.checkTag(_rep("a", 32));

        string[8] memory bad = ["", "v1", "v2-0", "Latest", "a.b", _rep("a", 33), "xn--abc", "ab--"];
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(InvalidTag.selector, bad[i]));
            h.checkTag(bad[i]);
        }
    }

    function test_checkPackageName() public {
        h.checkPackageName("prysm");
        h.checkPackageName("nethermind-xdai");
        h.checkPackageName(_rep("a", 63));

        string[6] memory bad = ["", "telegram-mtpproto.dnp.dappnode.eth", "Geth", _rep("a", 64), "xn--prysm", "ab--"];
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(InvalidPackageName.selector, bad[i]));
            h.checkPackageName(bad[i]);
        }
    }

    function test_checkContenthash() public {
        h.checkContenthash(hex"e3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f");
        h.checkContenthash(abi.encodePacked(hex"e40101fa011b20", bytes32(uint256(1))));

        bytes[4] memory bad = [bytes(hex""), hex"e301", hex"e50101", new bytes(129)];
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert(InvalidContenthash.selector);
            h.checkContenthash(bad[i]);
        }
        // 129 bytes with a valid prefix
        bytes memory long = new bytes(129);
        long[0] = 0xe3;
        long[1] = 0x01;
        vm.expectRevert(InvalidContenthash.selector);
        h.checkContenthash(long);
        // 6 bytes is the minimum
        h.checkContenthash(hex"e30101000000");
        vm.expectRevert(InvalidContenthash.selector);
        h.checkContenthash(hex"e301010000");
    }

    function test_labelhash() public pure {
        assertEq(PackageLabels.labelhash("latest"), keccak256("latest"));
    }
}
