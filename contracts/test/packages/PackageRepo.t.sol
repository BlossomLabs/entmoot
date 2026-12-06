// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {PackageRepo} from "../../src/packages/PackageRepo.sol";
import {PackageNames, InvalidTag} from "../../src/packages/PackageNames.sol";
import {VersionInput, VersionExists, UnknownVersion} from "../../src/packages/PackageTypes.sol";

contract PackageRepoTest is Test {
    PackageRepo impl;
    PackageRepo repo;
    address admin = address(0xA11CE);
    address pub = address(0xB0B);
    bytes constant C1 = hex"e30101701220aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    bytes constant C2 = hex"e30101701220bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    function _inputs() internal pure returns (VersionInput[] memory v) {
        v = new VersionInput[](2);
        v[0] = VersionInput("1.0.0", C1);
        v[1] = VersionInput("1.0.1", C2);
    }

    function setUp() public {
        impl = new PackageRepo();
        repo = PackageRepo(Clones.clone(address(impl)));
        repo.initialize(admin, pub, _inputs(), "1.0.1");
    }

    function test_initializePublishesAndTags() public view {
        assertEq(repo.getVersionsCount(), 2);
        (string memory v, bytes memory ch) = repo.getTag("latest");
        assertEq(v, "1.0.1");
        assertEq(ch, C2);
        assertEq(repo.registry(), address(this));
        (string memory v0,) = repo.getVersion(0);
        assertEq(v0, "1.0.0");
        assertEq(repo.getByVersion("1.0.0"), C1);
        assertEq(repo.getByVersion("9.9.9").length, 0);
    }

    function test_implementationCannotBeInitialized() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        impl.initialize(admin, pub, _inputs(), "");
    }

    function test_cloneInitializesOnce() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        repo.initialize(admin, pub, _inputs(), "");
    }

    function test_initializeUnknownLatestReverts() public {
        PackageRepo r = PackageRepo(Clones.clone(address(impl)));
        vm.expectRevert(abi.encodeWithSelector(UnknownVersion.selector, "3.0.0"));
        r.initialize(admin, pub, _inputs(), "3.0.0");
    }

    function test_newVersionRole() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, address(this), repo.CREATE_VERSION_ROLE()
            )
        );
        repo.newVersion("2.0.0", C1);
        vm.prank(pub);
        repo.newVersion("2.0.0", C1);
        assertEq(repo.getVersionsCount(), 3);
    }

    function test_duplicateLabelRejected() public {
        vm.startPrank(pub);
        repo.newVersion("2.0.0-beta.0", C1);
        vm.expectRevert(abi.encodeWithSelector(VersionExists.selector, "v2-0-0-beta-0"));
        repo.newVersion("2.0.0-beta-0", C2);
        vm.stopPrank();
        assertEq(repo.getByVersion("2.0.0-beta.0"), C1);
    }

    function test_noMutationPath() public {
        // The ABI exposes no setter for _versionOf/_contenthashOf; republishing is the only write path.
        vm.prank(pub);
        vm.expectRevert(abi.encodeWithSelector(VersionExists.selector, "v1-0-0"));
        repo.newVersion("1.0.0", C2);
        assertEq(repo.getByVersion("1.0.0"), C1);
    }

    function test_setTag() public {
        vm.startPrank(pub);
        repo.setTag("latest", "1.0.0");
        (string memory v,) = repo.getTag("latest");
        assertEq(v, "1.0.0");
        vm.expectRevert(abi.encodeWithSelector(InvalidTag.selector, "v1"));
        repo.setTag("v1", "1.0.0");
        vm.expectRevert(abi.encodeWithSelector(UnknownVersion.selector, "5.0.0"));
        repo.setTag("beta", "5.0.0");
        vm.stopPrank();
        (string memory u, bytes memory uc) = repo.getTag("nothing");
        assertEq(bytes(u).length, 0);
        assertEq(uc.length, 0);
    }

    function test_texts() public {
        vm.startPrank(admin);
        repo.setText("description", "hello");
        repo.setText("agent-endpoint[mcp]", "https://x");
        assertEq(repo.text("description"), "hello");
        assertEq(repo.text("agent-endpoint[mcp]"), "https://x");
        repo.setText("description", "");
        assertEq(repo.text("description"), "");
        vm.stopPrank();
    }

    function test_setText_publisher() public {
        vm.prank(pub);
        repo.setText("description", "by publisher");
        assertEq(repo.text("description"), "by publisher");
        vm.prank(address(0xBAD));
        vm.expectRevert();
        repo.setText("description", "no");
    }

    function test_versionText_slot6() public {
        vm.prank(pub);
        repo.newVersion("3.0.29", C1);
        vm.prank(pub);
        repo.setVersionText("3.0.29", "notes", "hi");
        bytes32 outer = keccak256(abi.encode(PackageNames.labelhash("v3-0-29"), uint256(6)));
        bytes32 w = vm.load(address(repo), keccak256(abi.encode(keccak256("notes"), outer)));
        assertEq(uint8(uint256(w) & 0xff), 4); // short string "hi": len*2
        assertEq(bytes2(w), bytes2("hi"));
        assertEq(repo.versionText("3.0.29", "notes"), "hi");
    }

    function test_setVersionText_roles() public {
        vm.prank(pub);
        repo.setVersionText("1.0.0", "notes", "a");
        vm.prank(admin);
        repo.setVersionText("1.0.1", "notes", "b");
        assertEq(repo.versionText("1.0.0", "notes"), "a");
        assertEq(repo.versionText("1.0.1", "notes"), "b");
        address stranger = address(0xBAD);
        bytes32 role = repo.CREATE_VERSION_ROLE();
        vm.prank(stranger);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, role)
        );
        repo.setVersionText("1.0.0", "notes", "x");
        vm.prank(pub);
        vm.expectRevert(abi.encodeWithSelector(UnknownVersion.selector, "9.9.9"));
        repo.setVersionText("9.9.9", "notes", "x");
    }

    function test_versionText_overwrite() public {
        vm.startPrank(pub);
        repo.setVersionText("1.0.0", "notes", "one");
        repo.setVersionText("1.0.0", "notes", "two");
        assertEq(repo.versionText("1.0.0", "notes"), "two");
        repo.setVersionText("1.0.0", "notes", "");
        assertEq(repo.versionText("1.0.0", "notes"), "");
        vm.stopPrank();
    }

    function test_storageLayout() public {
        vm.prank(pub);
        repo.newVersion("3.0.0", C1);
        vm.prank(admin);
        repo.setText("description", "x");
        bytes32 h = PackageNames.labelhash("v3-0-0");
        assertEq(uint256(vm.load(address(repo), keccak256(abi.encode(h, uint256(2))))), C1.length * 2 + 1);
        assertEq(
            vm.load(address(repo), keccak256(abi.encode(PackageNames.labelhash("latest"), uint256(3)))),
            PackageNames.labelhash("v1-0-1")
        );
        assertEq(address(uint160(uint256(vm.load(address(repo), bytes32(uint256(5)))))), address(this));
        assertEq(uint256(vm.load(address(repo), bytes32(uint256(0)))), 3);
        bytes32 ts = vm.load(address(repo), keccak256(abi.encode(keccak256("description"), uint256(4))));
        assertEq(uint8(uint256(ts) & 0xff), 2); // short string "x": len*2
    }
}
