// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {PackageRepo} from "../../src/packages/PackageRepo.sol";
import {PackageRegistry} from "../../src/packages/PackageRegistry.sol";
import {PackageRegistryFactory} from "../../src/packages/PackageRegistryFactory.sol";
import {PackageNames, InvalidPackageName} from "../../src/packages/PackageNames.sol";
import {VersionInput, PackageExists, NoSetStatusRole, UnknownPackage} from "../../src/packages/PackageTypes.sol";

contract PackageRegistryTest is Test {
    string constant NAME = "dnp.dappnode.blossomlabs.eth";
    PackageRegistryFactory factory;
    PackageRegistry reg;
    address admin = address(0xA11CE);
    address adder = address(0xADD);
    address pub = address(0xB0B);
    address dev = address(0xDEF);

    function _ch(uint8 i) internal pure returns (bytes memory) {
        return abi.encodePacked(hex"e30101701220", bytes32(uint256(i) + 1));
    }

    function _vers(uint256 n) internal pure returns (VersionInput[] memory v) {
        v = new VersionInput[](n);
        for (uint256 i; i < n; i++) {
            v[i] = VersionInput(string.concat("1.0.", vm.toString(i)), abi.encodePacked(hex"e30101701220", bytes32(i + 1)));
        }
    }

    function setUp() public {
        factory = new PackageRegistryFactory();
        reg = factory.deployRegistry(NAME, admin, adder);
    }

    function test_factoryDeploysInitializedRegistry() public {
        assertEq(reg.registryName(), NAME);
        assertEq(reg.repoImplementation(), factory.repoImplementation());
        assertEq(reg.bytesPerListItem(), 1);
        assertEq(reg.getPackageCount(), 0);
        assertTrue(reg.hasRole(reg.DEFAULT_ADMIN_ROLE(), admin));
        assertTrue(reg.hasRole(reg.SET_STATUS_ROLE(), admin));
        assertTrue(reg.hasRole(reg.SET_LIST_ROLE(), admin));
        assertTrue(reg.hasRole(reg.ADD_PACKAGE_ROLE(), adder));
        assertFalse(reg.hasRole(reg.ADD_PACKAGE_ROLE(), admin));
        assertFalse(reg.hasRole(reg.DEFAULT_ADMIN_ROLE(), address(factory)));
        PackageRegistry impl = PackageRegistry(factory.registryImplementation());
        PackageRepo repoImpl = PackageRepo(factory.repoImplementation());
        VersionInput[] memory none = new VersionInput[](0);
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        impl.initialize(NAME, address(1), admin, adder);
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        repoImpl.initialize(admin, pub, none, "");
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        reg.initialize(NAME, address(1), admin, adder);
    }

    function test_newPackageWithVersions() public {
        vm.prank(adder);
        PackageRepo repo = reg.newPackageWithVersions("prysm", dev, pub, 0, _vers(3), "1.0.2");
        assertEq(reg.repoByLabel(PackageNames.labelhash("prysm")), address(repo));
        assertEq(repo.getVersionsCount(), 3);
        (string memory v,) = repo.getTag("latest");
        assertEq(v, "1.0.2");
        assertEq(repo.registry(), address(reg));
        assertTrue(repo.hasRole(repo.DEFAULT_ADMIN_ROLE(), dev));
        assertTrue(repo.hasRole(repo.CREATE_VERSION_ROLE(), pub));
        assertEq(repo.getRoleMemberCount(repo.DEFAULT_ADMIN_ROLE()), 1);
        assertEq(repo.getRoleMemberCount(repo.CREATE_VERSION_ROLE()), 1);
        assertFalse(repo.hasRole(repo.DEFAULT_ADMIN_ROLE(), address(reg)));
        assertEq(reg.getPackageCount(), 1);
        assertEq(reg.getPackageIdx("prysm"), 1);
        PackageRegistry.Package memory p = reg.getPackage("prysm");
        assertEq(p.repo, address(repo));
        assertEq(p.name, "prysm");
    }

    function test_newPackage() public {
        vm.prank(adder);
        PackageRepo repo = reg.newPackage("geth", dev, pub, 0);
        assertEq(repo.getVersionsCount(), 0);
        assertEq(repo.getRoleMemberCount(repo.DEFAULT_ADMIN_ROLE()), 1);
        assertEq(reg.getPackageIdx("geth"), 1);
    }

    function test_unknownPackage() public {
        vm.expectRevert(abi.encodeWithSelector(UnknownPackage.selector, "nope"));
        reg.getPackageIdx("nope");
    }

    function test_duplicateName() public {
        vm.startPrank(adder);
        reg.newPackage("prysm", dev, pub, 0);
        vm.expectRevert(abi.encodeWithSelector(PackageExists.selector, "prysm"));
        reg.newPackage("prysm", dev, pub, 0);
        vm.expectRevert(abi.encodeWithSelector(PackageExists.selector, "prysm"));
        reg.newPackageWithVersions("prysm", dev, pub, 0, _vers(1), "");
        vm.stopPrank();
    }

    function test_invalidName() public {
        vm.startPrank(adder);
        vm.expectRevert(abi.encodeWithSelector(InvalidPackageName.selector, "telegram-mtpproto.dnp.dappnode.eth"));
        reg.newPackage("telegram-mtpproto.dnp.dappnode.eth", dev, pub, 0);
        vm.expectRevert(abi.encodeWithSelector(InvalidPackageName.selector, ""));
        reg.newPackageWithVersions("", dev, pub, 0, _vers(1), "");
        vm.stopPrank();
    }

    function test_flagsNeedStatusRole() public {
        vm.prank(adder);
        vm.expectRevert(NoSetStatusRole.selector);
        reg.newPackage("prysm", dev, pub, 1);
        bytes32 addRole = reg.ADD_PACKAGE_ROLE();
        vm.prank(admin);
        reg.grantRole(addRole, admin);
        vm.prank(admin);
        reg.newPackage("prysm", dev, pub, 3);
        assertEq(reg.getPackage("prysm").flags, 3);
        vm.prank(admin);
        reg.setPackageStatus(1, 5);
        assertEq(reg.getPackage("prysm").flags, 5);
        vm.prank(adder);
        vm.expectRevert();
        reg.setPackageStatus(1, 0);
    }

    function test_addPackageAnyAddress() public {
        address rando = address(0xBEEF);
        vm.prank(rando);
        vm.expectRevert();
        reg.newPackage("prysm", dev, pub, 0);
        vm.prank(rando);
        vm.expectRevert();
        reg.setAddPackageAnyAddress(true);
        vm.prank(admin);
        reg.setAddPackageAnyAddress(true);
        assertTrue(reg.addPackageAnyAddress());
        vm.prank(rando);
        reg.newPackage("prysm", dev, pub, 0);
        assertEq(reg.getPackageCount(), 1);
    }

    function test_setList() public {
        vm.prank(adder);
        vm.expectRevert();
        reg.setList(hex"01", 0);
        vm.startPrank(admin);
        reg.setList(hex"0102", 0);
        assertEq(reg.packageList(), hex"0102");
        assertEq(reg.bytesPerListItem(), 1);
        reg.setList(hex"00010002", 2);
        assertEq(reg.packageList(), hex"00010002");
        assertEq(reg.bytesPerListItem(), 2);
        vm.stopPrank();
    }

    function test_noRepoSetter() public {
        (bool ok, bytes memory ret) =
            address(reg).call(abi.encodeWithSignature("setPackageRepo(uint256,address)", 1, address(1)));
        assertFalse(ok);
        assertEq(ret.length, 0);
        (ok, ret) = address(reg).call(abi.encodeWithSignature("addPackage(string,address,uint64)", "x", address(1), 0));
        assertFalse(ok);
        assertEq(ret.length, 0);
    }

    function test_chunkedEqualsSingle() public {
        vm.startPrank(adder);
        PackageRepo a = reg.newPackageWithVersions("a", dev, address(this), 0, _vers(10), "1.0.9");
        PackageRepo b = reg.newPackageWithVersions("b", dev, address(this), 0, _vers(4), "1.0.3");
        vm.stopPrank();
        VersionInput[] memory all = _vers(10);
        VersionInput[] memory rest = new VersionInput[](6);
        for (uint256 i; i < 6; i++) rest[i] = all[4 + i];
        b.newVersions(rest);
        b.setTag("latest", "1.0.9");
        assertEq(a.getVersionsCount(), 10);
        assertEq(b.getVersionsCount(), 10);
        for (uint256 i; i < 10; i++) {
            (string memory va, bytes memory ca) = a.getVersion(i);
            (string memory vb, bytes memory cb) = b.getVersion(i);
            assertEq(va, vb);
            assertEq(ca, cb);
        }
        (string memory la, bytes memory lca) = a.getTag("latest");
        (string memory lb, bytes memory lcb) = b.getTag("latest");
        assertEq(la, lb);
        assertEq(lca, lcb);
    }

    function test_texts() public {
        vm.prank(adder);
        vm.expectRevert();
        reg.setText("description", "x");
        vm.prank(admin);
        reg.setText("description", "x");
        assertEq(reg.text("description"), "x");
    }

    function test_storageLayout() public {
        vm.prank(adder);
        PackageRepo repo = reg.newPackage("prysm", dev, pub, 0);
        vm.prank(admin);
        reg.setText("description", "x");
        assertEq(
            address(uint160(uint256(vm.load(address(reg), keccak256(abi.encode(PackageNames.labelhash("prysm"), uint256(6))))))),
            address(repo)
        );
        bytes32 ts = vm.load(address(reg), keccak256(abi.encode(keccak256("description"), uint256(7))));
        assertEq(uint8(uint256(ts) & 0xff), 2);
        // slot 0 registryName is a short string (len*2 in low byte)
        assertEq(uint8(uint256(vm.load(address(reg), bytes32(uint256(0)))) & 0xff), bytes(NAME).length * 2);
        // slot 1: repoImplementation | _nextIdx << 160 (packed); slot 2: bytesPerListItem
        assertEq(
            uint256(vm.load(address(reg), bytes32(uint256(1)))),
            uint256(uint160(reg.repoImplementation())) | (uint256(2) << 160)
        );
        assertEq(uint256(vm.load(address(reg), bytes32(uint256(2)))), 1);
    }
}
