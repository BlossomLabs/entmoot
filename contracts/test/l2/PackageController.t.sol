// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IContractNamer} from "@ensv2/reverse-registrar/interfaces/IContractNamer.sol";
import {LabelStore} from "@ensv2/utils/LabelStore.sol";
import {LibLabel} from "@ensv2/utils/LibLabel.sol";
import {PermissionedRegistry} from "@ensv2/registry/PermissionedRegistry.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {IRegistryURIRenderer} from "@ensv2/registry/interfaces/IRegistryURIRenderer.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {EACBaseRolesLib} from "@ensv2/access-control/libraries/EACBaseRolesLib.sol";
import {IEnhancedAccessControl} from "@ensv2/access-control/interfaces/IEnhancedAccessControl.sol";
import {PermissionedResolverLib} from "@ensv2/resolver/libraries/PermissionedResolverLib.sol";
import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {FixedPermissionedResolver} from "../../src/l2/FixedPermissionedResolver.sol";
import {L2NamesFactory} from "../../src/l2/L2NamesFactory.sol";
import {InvalidVersion, InvalidTag, InvalidPackageName, InvalidContenthash} from "../../src/l2/PackageLabels.sol";
import {PackageController, VersionInput} from "../../src/l2/PackageController.sol";
import {RoleAsserts} from "./helpers/RoleAsserts.sol";
import {ReentrantAdmin} from "./helpers/ReentrantAdmin.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

contract PackageControllerTest is RoleAsserts {
    event PackageCreated(string name, address admin, PermissionedRegistry versions, FixedPermissionedResolver resolver);
    event VersionPublished(string pkg, uint256 index, string version, bytes contenthash, address publisher);
    event TagSet(string pkg, string tag, string version, address publisher);
    event PublisherSet(string pkg, address publisher, bool enabled);
    event PackageRecovered(string pkg, address oldAdmin, address newAdmin);
    event PackageEmancipated(string pkg);
    event NamespaceAdminSet(address account, bool enabled);
    event OpenAddingSet(bool open);

    string constant BASE = "dnp.dappnode.blossomlabs.eth";
    bytes constant CH1 = hex"e3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f";
    bytes constant CH2 = hex"e30101701220aaaad17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f";
    bytes constant CH3 = hex"e40101fa011b200000000000000000000000000000000000000000000000000000000000000003";
    bytes constant EVIL = hex"e3010170122066666666666666666666666666666666666666666666666666666666666666ee";

    L2NamesFactory factory;
    PackageController ctl;
    PermissionedRegistry ns;

    address nsAdmin = makeAddr("nsAdmin");
    address nsAdmin2 = makeAddr("nsAdmin2");
    address admin = makeAddr("admin");
    address pub = makeAddr("pub");
    address pub2 = makeAddr("pub2");
    address newAdmin = makeAddr("newAdmin");
    address stranger = makeAddr("stranger");

    string[] created;

    function setUp() public {
        startRoleRecording();
        LabelStore labelStore = new LabelStore(IContractNamer(makeAddr("namer")));
        FixedPermissionedResolver impl = new FixedPermissionedResolver(makeAddr("namer"));
        factory = new L2NamesFactory(labelStore, address(impl));
        ctl = new PackageController(factory, NameCoder.encode(BASE), _arr(nsAdmin));
        ns = ctl.registry();
    }

    // ------------------------------------------------------------------ helpers

    function _arr(address a) internal pure returns (address[] memory r) {
        r = new address[](1);
        r[0] = a;
    }

    function _node(string memory pkg) internal pure returns (bytes32) {
        return NameCoder.namehash(NameCoder.encode(string.concat(pkg, ".", BASE)), 0);
    }

    function _sub(string memory label, string memory pkg) internal pure returns (bytes32) {
        return NameCoder.namehash(NameCoder.encode(string.concat(label, ".", pkg, ".", BASE)), 0);
    }

    function _create(string memory pkg) internal {
        vm.prank(nsAdmin);
        ctl.createPackage(pkg, admin, _arr(pub));
        created.push(pkg);
        _checkRoles();
    }

    function _publish(string memory pkg, string memory version, bytes memory ch) internal {
        vm.prank(pub);
        ctl.publish(pkg, version, ch);
        _checkRoles();
    }

    function _versions(string memory pkg) internal view returns (PermissionedRegistry v) {
        (v,,,) = ctl.packageOf(pkg);
    }

    function _res(string memory pkg) internal view returns (FixedPermissionedResolver r) {
        (, r,,) = ctl.packageOf(pkg);
    }

    function _admin(string memory pkg) internal view returns (address a) {
        (,, a,) = ctl.packageOf(pkg);
    }

    /// Review Focus 5: after every controller action, nobody but the controller holds roles on the
    /// namespace registry, any versions registry, any package resolver, or the namespace resolver; the
    /// controller holds no admin bits anywhere (so it cannot grant to anyone either); the package admin
    /// holds only the transfer role on its token.
    function _checkRoles() internal {
        address[] memory only = _arr(address(ctl));
        assertNoForeignRootRoles(IEnhancedAccessControl(address(ns)), only);
        assertEq(ns.roles(0, address(ctl)) >> 128, 0, "controller holds admin bits on namespace");
        _checkResolver(ctl.namespaceResolver());
        assertEq(ctl.namespaceResolver().roleCount(PermissionedResolverLib.resource(ctl.baseNode(), 0)), 0);
        for (uint256 i; i < created.length; ++i) {
            string memory pkg = created[i];
            PermissionedRegistry v = _versions(pkg);
            assertNoForeignRootRoles(IEnhancedAccessControl(address(v)), only);
            assertEq(v.roles(0, address(ctl)) >> 128, 0, "controller holds admin bits on Vpkg");
            FixedPermissionedResolver r = _res(pkg);
            _checkResolver(r);
            assertEq(r.roleCount(PermissionedResolverLib.resource(_node(pkg), 0)), 0, "role on package node");
            uint256 n = ctl.versionCount(pkg);
            for (uint256 j; j < n; ++j) {
                (string memory ver,) = ctl.versionAt(pkg, j);
                bytes32 vn = _sub(_vlabel(ver), pkg);
                assertEq(r.roleCount(PermissionedResolverLib.resource(vn, 0)), 0, "role on version node");
            }
            uint256 tok = ns.getTokenId(LibLabel.id(pkg));
            address a = ns.getOwner(tok);
            assertEq(ns.roles(tok, a), RegistryRolesLib.ROLE_CAN_TRANSFER_ADMIN, "package admin token roles");
            assertEq(ns.roleCount(tok), RegistryRolesLib.ROLE_CAN_TRANSFER_ADMIN, "foreign token role holder");
        }
    }

    function _checkResolver(FixedPermissionedResolver r) internal {
        assertNoForeignRootRoles(IEnhancedAccessControl(address(r)), _arr(address(ctl)));
        assertEq(
            r.roles(0, address(ctl)),
            PermissionedResolverLib.ROLE_SET_CONTENTHASH | PermissionedResolverLib.ROLE_SET_TEXT,
            "controller resolver roles"
        );
    }

    function _vlabel(string memory v) internal pure returns (string memory) {
        bytes memory b = bytes(v);
        bytes memory out = new bytes(b.length + 1);
        out[0] = "v";
        for (uint256 i; i < b.length; i++) {
            out[i + 1] = b[i] == "." ? bytes1("-") : b[i];
        }
        return string(out);
    }

    // ------------------------------------------------------------------ construction

    function test_constructor() public view {
        assertTrue(ctl.isNamespaceAdmin(nsAdmin));
        assertFalse(ctl.isNamespaceAdmin(stranger));
        assertFalse(ctl.openAdding());
        assertEq(ctl.baseName(), NameCoder.encode(BASE));
        assertEq(ctl.baseNode(), NameCoder.namehash(NameCoder.encode(BASE), 0));
        assertEq(ns.roles(0, address(ctl)), RegistryRolesLib.ROLE_REGISTRAR | RegistryRolesLib.ROLE_UNREGISTER);
        assertEq(ns.roles(0, nsAdmin), 0);
        assertEq(ns.roles(0, address(factory)), 0);
    }

    function test_constructor_rolesClean() public {
        _checkRoles();
    }

    function test_constructor_rejectsEmptyOrRootBaseName() public {
        vm.expectRevert(PackageController.InvalidBaseName.selector);
        new PackageController(factory, "", _arr(nsAdmin));
        vm.expectRevert(PackageController.InvalidBaseName.selector);
        new PackageController(factory, hex"00", _arr(nsAdmin));
    }

    function test_lastNamespaceAdminCannotBeRemoved() public {
        vm.prank(nsAdmin);
        vm.expectRevert(PackageController.LastNamespaceAdmin.selector);
        ctl.setNamespaceAdmin(nsAdmin, false);
        assertTrue(ctl.isNamespaceAdmin(nsAdmin));
        // removing a non-admin or re-adding an admin doesn't skew the count
        vm.startPrank(nsAdmin);
        ctl.setNamespaceAdmin(stranger, false);
        ctl.setNamespaceAdmin(nsAdmin, true);
        vm.expectRevert(PackageController.LastNamespaceAdmin.selector);
        ctl.setNamespaceAdmin(nsAdmin, false);
        // handover: add the new admin first, then remove the old one
        ctl.setNamespaceAdmin(nsAdmin2, true);
        ctl.setNamespaceAdmin(nsAdmin, false);
        vm.stopPrank();
        assertEq(ctl.namespaceAdminCount(), 1);
        vm.prank(nsAdmin2);
        vm.expectRevert(PackageController.LastNamespaceAdmin.selector);
        ctl.setNamespaceAdmin(nsAdmin2, false);
    }

    function test_constructor_duplicateAdminsCountedOnce() public {
        address[] memory two = new address[](2);
        two[0] = nsAdmin;
        two[1] = nsAdmin;
        PackageController c = new PackageController(factory, NameCoder.encode(BASE), two);
        assertEq(c.namespaceAdminCount(), 1);
        vm.prank(nsAdmin);
        vm.expectRevert(PackageController.LastNamespaceAdmin.selector);
        c.setNamespaceAdmin(nsAdmin, false);
    }

    function test_constructor_requiresAdmins() public {
        vm.expectRevert(PackageController.NoNamespaceAdmins.selector);
        new PackageController(factory, NameCoder.encode(BASE), new address[](0));
    }

    // ------------------------------------------------------------------ happy paths

    function test_createPackage() public {
        vm.expectEmit(false, false, false, false);
        emit PackageCreated("prysm", admin, PermissionedRegistry(address(0)), FixedPermissionedResolver(address(0)));
        _create("prysm");
        (PermissionedRegistry v, FixedPermissionedResolver r, address a, bool rec) = ctl.packageOf("prysm");
        assertTrue(address(v) != address(0) && address(r) != address(0));
        assertEq(a, admin);
        assertTrue(rec);
        assertEq(address(ns.getSubregistry("prysm")), address(v));
        assertEq(ns.getResolver("prysm"), address(r));
        assertEq(ns.getExpiry(LibLabel.id("prysm")), type(uint64).max);
        assertEq(ns.findOwner("prysm"), admin);
        assertTrue(ctl.isPublisher("prysm", pub));
        assertFalse(ctl.isPublisher("prysm", admin));
        assertEq(ctl.versionCount("prysm"), 0);
    }

    function test_createPackage_onlyNamespaceAdminUnlessOpen() public {
        vm.prank(stranger);
        vm.expectRevert(PackageController.NotNamespaceAdmin.selector);
        ctl.createPackage("prysm", admin, new address[](0));

        vm.prank(nsAdmin);
        ctl.setOpenAdding(true);
        vm.prank(stranger);
        ctl.createPackage("prysm", stranger, new address[](0));
        created.push("prysm");
        assertEq(_admin("prysm"), stranger);
        _checkRoles();
    }

    function test_createPackage_rejects() public {
        _create("prysm");
        vm.startPrank(nsAdmin);
        vm.expectRevert(abi.encodeWithSelector(PackageController.PackageExists.selector, "prysm"));
        ctl.createPackage("prysm", admin, new address[](0));
        vm.expectRevert(PackageController.ZeroAddress.selector);
        ctl.createPackage("geth", address(0), new address[](0));
        string[6] memory bad = ["", "telegram-mtpproto.dnp.dappnode.eth", "Geth", "xn--prysm", "ab--", "a b"];
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(InvalidPackageName.selector, bad[i]));
            ctl.createPackage(bad[i], admin, new address[](0));
        }
        vm.stopPrank();
    }

    function test_publish() public {
        _create("prysm");
        vm.expectEmit();
        emit VersionPublished("prysm", 0, "1.0.0", CH1, pub);
        _publish("prysm", "1.0.0", CH1);
        vm.prank(admin);
        ctl.publish("prysm", "1.0.1", CH2);
        _checkRoles();

        PermissionedRegistry v = _versions("prysm");
        FixedPermissionedResolver r = _res("prysm");
        assertEq(v.getResolver("v1-0-0"), address(r));
        assertEq(address(v.getSubregistry("v1-0-0")), address(0));
        assertEq(v.findOwner("v1-0-0"), address(0)); // no token: nobody holds anything on a version
        assertEq(v.getExpiry(LibLabel.id("v1-0-0")), type(uint64).max);
        assertEq(r.contenthash(_sub("v1-0-0", "prysm")), CH1);
        assertEq(r.contenthash(_sub("v1-0-1", "prysm")), CH2);
        assertEq(ctl.versionCount("prysm"), 2);
        (string memory ver, bytes memory ch) = ctl.versionAt("prysm", 1);
        assertEq(ver, "1.0.1");
        assertEq(ch, CH2);
    }

    function test_publish_onlyAdminOrPublisher() public {
        _create("prysm");
        address[3] memory nope = [stranger, nsAdmin, newAdmin];
        for (uint256 i; i < nope.length; i++) {
            vm.prank(nope[i]);
            vm.expectRevert(PackageController.NotAdminOrPublisher.selector);
            ctl.publish("prysm", "1.0.0", CH1);
        }
        vm.prank(pub);
        vm.expectRevert(abi.encodeWithSelector(PackageController.UnknownPackage.selector, "geth"));
        ctl.publish("geth", "1.0.0", CH1);
    }

    function test_publish_rejectsBadInput() public {
        _create("prysm");
        string[5] memory bad = ["", "v1.0.0", "1.0.0+build", "1.0.A", "1.-a"];
        vm.startPrank(pub);
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(InvalidVersion.selector, bad[i]));
            ctl.publish("prysm", bad[i], CH1);
        }
        vm.expectRevert(InvalidContenthash.selector);
        ctl.publish("prysm", "1.0.0", hex"e301");
        vm.expectRevert(InvalidContenthash.selector);
        ctl.publish("prysm", "1.0.0", hex"e50101000000");
        vm.stopPrank();
    }

    function test_publishBatch_64() public {
        _create("prysm");
        VersionInput[] memory vs = new VersionInput[](64);
        for (uint256 i; i < 64; i++) {
            vs[i] = VersionInput(string.concat("1.0.", vm.toString(i)), abi.encodePacked(hex"e30101", bytes32(i + 1)));
        }
        vm.prank(pub);
        ctl.publishBatch("prysm", vs);
        _checkRoles();
        assertEq(ctl.versionCount("prysm"), 64);
        FixedPermissionedResolver r = _res("prysm");
        for (uint256 i; i < 64; i++) {
            (string memory ver, bytes memory ch) = ctl.versionAt("prysm", i);
            assertEq(ver, vs[i].version);
            assertEq(ch, vs[i].contenthash);
            assertEq(r.contenthash(_sub(_vlabel(ver), "prysm")), vs[i].contenthash);
        }
    }

    function test_publishBatch_atomicOnDuplicate() public {
        _create("prysm");
        VersionInput[] memory vs = new VersionInput[](2);
        vs[0] = VersionInput("1.0.0", CH1);
        vs[1] = VersionInput("1.0.0", CH2);
        vm.prank(pub);
        vm.expectRevert(abi.encodeWithSelector(PackageController.VersionExists.selector, "v1-0-0"));
        ctl.publishBatch("prysm", vs);
        assertEq(ctl.versionCount("prysm"), 0);
    }

    function test_setTag_latestSetsPackageContenthash() public {
        _create("prysm");
        _publish("prysm", "1.0.0", CH1);
        _publish("prysm", "1.0.1", CH2);
        vm.expectEmit();
        emit TagSet("prysm", "latest", "1.0.0", pub);
        vm.prank(pub);
        ctl.setTag("prysm", "latest", "1.0.0");
        _checkRoles();
        FixedPermissionedResolver r = _res("prysm");
        PermissionedRegistry v = _versions("prysm");
        assertEq(v.getResolver("latest"), address(r));
        assertEq(r.contenthash(_sub("latest", "prysm")), CH1);
        assertEq(r.text(_sub("latest", "prysm"), "version"), "1.0.0");
        assertEq(r.contenthash(_node("prysm")), CH1);

        // move the tag (admin may too)
        vm.expectEmit();
        emit TagSet("prysm", "latest", "1.0.1", admin);
        vm.prank(admin);
        ctl.setTag("prysm", "latest", "1.0.1");
        _checkRoles();
        assertEq(r.contenthash(_sub("latest", "prysm")), CH2);
        assertEq(r.text(_sub("latest", "prysm"), "version"), "1.0.1");
        assertEq(r.contenthash(_node("prysm")), CH2);
        // the versions themselves are untouched
        assertEq(r.contenthash(_sub("v1-0-0", "prysm")), CH1);
        assertEq(r.contenthash(_sub("v1-0-1", "prysm")), CH2);
    }

    function test_setTag_otherTagLeavesPackageContenthash() public {
        _create("prysm");
        _publish("prysm", "1.0.0", CH1);
        vm.prank(pub);
        ctl.setTag("prysm", "quickbeam", "1.0.0");
        _checkRoles();
        FixedPermissionedResolver r = _res("prysm");
        assertEq(r.contenthash(_sub("quickbeam", "prysm")), CH1);
        assertEq(r.contenthash(_node("prysm")).length, 0);
    }

    function test_setTag_rejects() public {
        _create("prysm");
        _publish("prysm", "1.0.0", CH1);
        vm.startPrank(pub);
        vm.expectRevert(abi.encodeWithSelector(PackageController.UnknownVersion.selector, "2.0.0"));
        ctl.setTag("prysm", "latest", "2.0.0");
        string[5] memory bad = ["", "v1", "v1-0-0", "Latest", "xn--abc"];
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(InvalidTag.selector, bad[i]));
            ctl.setTag("prysm", bad[i], "1.0.0");
        }
        vm.stopPrank();
        vm.prank(stranger);
        vm.expectRevert(PackageController.NotAdminOrPublisher.selector);
        ctl.setTag("prysm", "latest", "1.0.0");
    }

    function test_texts() public {
        _create("prysm");
        _publish("prysm", "1.0.0", CH1);
        vm.startPrank(pub);
        ctl.setTag("prysm", "latest", "1.0.0");
        ctl.setText("prysm", "description", "Prysm beacon");
        ctl.setVersionText("prysm", "1.0.0", "security", "CVE-1");
        ctl.setTagText("prysm", "latest", "note", "hello");
        vm.stopPrank();
        vm.prank(admin);
        ctl.setText("prysm", "url", "https://x");
        _checkRoles();
        FixedPermissionedResolver r = _res("prysm");
        assertEq(r.text(_node("prysm"), "description"), "Prysm beacon");
        assertEq(r.text(_node("prysm"), "url"), "https://x");
        assertEq(r.text(_sub("v1-0-0", "prysm"), "security"), "CVE-1");
        assertEq(r.text(_sub("latest", "prysm"), "note"), "hello");

        // version texts stay editable (security notices), contenthash never moves
        vm.prank(admin);
        ctl.setVersionText("prysm", "1.0.0", "security", "");
        assertEq(r.text(_sub("v1-0-0", "prysm"), "security"), "");
        assertEq(r.contenthash(_sub("v1-0-0", "prysm")), CH1);
    }

    function test_texts_rejects() public {
        _create("prysm");
        vm.startPrank(pub);
        vm.expectRevert(abi.encodeWithSelector(PackageController.UnknownVersion.selector, "1.0.0"));
        ctl.setVersionText("prysm", "1.0.0", "k", "v");
        vm.expectRevert(abi.encodeWithSelector(PackageController.UnknownTag.selector, "latest"));
        ctl.setTagText("prysm", "latest", "k", "v");
        vm.expectRevert(abi.encodeWithSelector(InvalidTag.selector, "v1-0-0"));
        ctl.setTagText("prysm", "v1-0-0", "k", "v");
        vm.stopPrank();
        _publish("prysm", "1.0.0", CH1);
        vm.prank(pub);
        ctl.setTag("prysm", "latest", "1.0.0");
        _checkRoles();
        vm.startPrank(pub);
        vm.expectRevert(abi.encodeWithSelector(PackageController.ReservedTextKey.selector, "version"));
        ctl.setTagText("prysm", "latest", "version", "9.9.9");
        vm.stopPrank();
        assertEq(_res("prysm").text(_sub("latest", "prysm"), "version"), "1.0.0");
        address[2] memory nope = [stranger, nsAdmin];
        for (uint256 i; i < nope.length; i++) {
            vm.startPrank(nope[i]);
            vm.expectRevert(PackageController.NotAdminOrPublisher.selector);
            ctl.setText("prysm", "k", "v");
            vm.expectRevert(PackageController.NotAdminOrPublisher.selector);
            ctl.setVersionText("prysm", "1.0.0", "k", "v");
            vm.expectRevert(PackageController.NotAdminOrPublisher.selector);
            ctl.setTagText("prysm", "latest", "k", "v");
            vm.stopPrank();
        }
    }

    function test_publishers() public {
        _create("prysm");
        vm.expectEmit();
        emit PublisherSet("prysm", pub2, true);
        vm.prank(admin);
        ctl.addPublisher("prysm", pub2);
        _checkRoles();
        assertTrue(ctl.isPublisher("prysm", pub2));
        vm.prank(pub2);
        ctl.publish("prysm", "1.0.0", CH1);

        vm.expectEmit();
        emit PublisherSet("prysm", pub2, false);
        vm.prank(admin);
        ctl.removePublisher("prysm", pub2);
        _checkRoles();
        assertFalse(ctl.isPublisher("prysm", pub2));
        vm.prank(pub2);
        vm.expectRevert(PackageController.NotAdminOrPublisher.selector);
        ctl.publish("prysm", "1.0.1", CH2);

        // only the package admin manages publishers: not publishers, not namespace admins
        address[3] memory nope = [pub, nsAdmin, stranger];
        for (uint256 i; i < nope.length; i++) {
            vm.startPrank(nope[i]);
            vm.expectRevert(PackageController.NotPackageAdmin.selector);
            ctl.addPublisher("prysm", stranger);
            vm.expectRevert(PackageController.NotPackageAdmin.selector);
            ctl.removePublisher("prysm", pub);
            vm.stopPrank();
        }
    }

    function test_manyPublishers_noCap() public {
        _create("prysm");
        vm.startPrank(admin);
        for (uint256 i; i < 20; i++) {
            ctl.addPublisher("prysm", address(uint160(0x1000 + i)));
        }
        vm.stopPrank();
        vm.prank(address(uint160(0x1000 + 19)));
        ctl.publish("prysm", "1.0.0", CH1);
        _checkRoles();
    }

    function test_adminIsTokenOwner_transferMovesAdmin() public {
        _create("prysm");
        uint256 tok = ns.getTokenId(LibLabel.id("prysm"));
        vm.prank(admin);
        ns.safeTransferFrom(admin, newAdmin, tok, 1, "");
        _checkRoles();
        assertEq(_admin("prysm"), newAdmin);
        vm.prank(admin);
        vm.expectRevert(PackageController.NotAdminOrPublisher.selector);
        ctl.publish("prysm", "1.0.0", CH1);
        vm.prank(newAdmin);
        ctl.publish("prysm", "1.0.0", CH1);
        vm.prank(admin);
        vm.expectRevert(PackageController.NotPackageAdmin.selector);
        ctl.addPublisher("prysm", stranger);
        vm.prank(newAdmin);
        ctl.addPublisher("prysm", stranger);
        _checkRoles();
    }

    function test_namespaceTextAndAdmins() public {
        vm.prank(nsAdmin);
        ctl.setNamespaceText("description", "DAppNode packages");
        _checkRoles();
        assertEq(ctl.namespaceResolver().text(ctl.baseNode(), "description"), "DAppNode packages");

        vm.prank(stranger);
        vm.expectRevert(PackageController.NotNamespaceAdmin.selector);
        ctl.setNamespaceText("description", "evil");
        vm.prank(stranger);
        vm.expectRevert(PackageController.NotNamespaceAdmin.selector);
        ctl.setNamespaceAdmin(stranger, true);
        vm.prank(stranger);
        vm.expectRevert(PackageController.NotNamespaceAdmin.selector);
        ctl.setOpenAdding(true);

        // hand the role on
        vm.expectEmit();
        emit NamespaceAdminSet(nsAdmin2, true);
        vm.prank(nsAdmin);
        ctl.setNamespaceAdmin(nsAdmin2, true);
        vm.prank(nsAdmin2);
        ctl.setNamespaceAdmin(nsAdmin, false);
        assertFalse(ctl.isNamespaceAdmin(nsAdmin));
        assertTrue(ctl.isNamespaceAdmin(nsAdmin2));
        vm.prank(nsAdmin);
        vm.expectRevert(PackageController.NotNamespaceAdmin.selector);
        ctl.createPackage("prysm", admin, new address[](0));

        vm.expectEmit();
        emit OpenAddingSet(true);
        vm.prank(nsAdmin2);
        ctl.setOpenAdding(true);
        assertTrue(ctl.openAdding());
        _checkRoles();
    }

    // ------------------------------------------------------------------ recovery and emancipation

    function _withHistory() internal {
        _create("prysm");
        _publish("prysm", "1.0.0", CH1);
        _publish("prysm", "1.0.1", CH2);
        vm.startPrank(pub);
        ctl.setTag("prysm", "latest", "1.0.1");
        ctl.setTag("prysm", "quickbeam", "1.0.0");
        vm.stopPrank();
        _checkRoles();
        vm.prank(pub);
        ctl.setVersionText("prysm", "1.0.0", "security", "ok");
        _checkRoles();
    }

    function test_recoverPackage() public {
        _withHistory();
        (PermissionedRegistry v0, FixedPermissionedResolver r0,,) = ctl.packageOf("prysm");
        uint256 oldTok = ns.getTokenId(LibLabel.id("prysm"));

        vm.expectEmit();
        emit PackageRecovered("prysm", admin, newAdmin);
        vm.prank(nsAdmin);
        ctl.recoverPackage("prysm", newAdmin);
        _checkRoles();

        (PermissionedRegistry v, FixedPermissionedResolver r, address a, bool rec) = ctl.packageOf("prysm");
        assertEq(address(v), address(v0));
        assertEq(address(r), address(r0));
        assertEq(a, newAdmin);
        assertTrue(rec);
        assertEq(ns.findOwner("prysm"), newAdmin);
        assertEq(address(ns.getSubregistry("prysm")), address(v0));
        assertEq(ns.getResolver("prysm"), address(r0));
        assertTrue(ns.getTokenId(LibLabel.id("prysm")) != oldTok);
        assertEq(ns.ownerOf(oldTok), address(0));
        // every version and tag stays
        assertEq(ctl.versionCount("prysm"), 2);
        assertEq(r.contenthash(_sub("v1-0-0", "prysm")), CH1);
        assertEq(r.contenthash(_sub("v1-0-1", "prysm")), CH2);
        assertEq(r.contenthash(_sub("latest", "prysm")), CH2);
        assertEq(r.contenthash(_sub("quickbeam", "prysm")), CH1);
        assertEq(r.contenthash(_node("prysm")), CH2);
        assertEq(r.text(_sub("v1-0-0", "prysm"), "security"), "ok");
        assertEq(v.getResolver("v1-0-0"), address(r));
        // publishers cleared; old admin out
        assertFalse(ctl.isPublisher("prysm", pub));
        vm.prank(pub);
        vm.expectRevert(PackageController.NotAdminOrPublisher.selector);
        ctl.publish("prysm", "1.0.2", CH3);
        vm.prank(admin);
        vm.expectRevert(PackageController.NotAdminOrPublisher.selector);
        ctl.publish("prysm", "1.0.2", CH3);
        vm.prank(admin);
        vm.expectRevert(PackageController.NotPackageAdmin.selector);
        ctl.addPublisher("prysm", admin);
        vm.prank(admin);
        vm.expectRevert(PackageController.NotPackageAdmin.selector);
        ctl.emancipate("prysm");
        // new admin carries on
        vm.startPrank(newAdmin);
        ctl.addPublisher("prysm", pub2);
        ctl.publish("prysm", "1.0.2", CH3);
        ctl.setTag("prysm", "latest", "1.0.2");
        vm.stopPrank();
        assertEq(r.contenthash(_node("prysm")), CH3);
        _checkRoles();
    }

    function test_recoverPackage_rejects() public {
        _create("prysm");
        address[3] memory nope = [admin, pub, stranger];
        for (uint256 i; i < nope.length; i++) {
            vm.prank(nope[i]);
            vm.expectRevert(PackageController.NotNamespaceAdmin.selector);
            ctl.recoverPackage("prysm", nope[i]);
        }
        vm.startPrank(nsAdmin);
        vm.expectRevert(PackageController.ZeroAddress.selector);
        ctl.recoverPackage("prysm", address(0));
        vm.expectRevert(abi.encodeWithSelector(PackageController.UnknownPackage.selector, "geth"));
        ctl.recoverPackage("geth", newAdmin);
        vm.stopPrank();
    }

    function test_emancipate() public {
        _withHistory();
        address[3] memory nope = [nsAdmin, pub, stranger];
        for (uint256 i; i < nope.length; i++) {
            vm.prank(nope[i]);
            vm.expectRevert(PackageController.NotPackageAdmin.selector);
            ctl.emancipate("prysm");
        }
        vm.expectEmit();
        emit PackageEmancipated("prysm");
        vm.prank(admin);
        ctl.emancipate("prysm");
        _checkRoles();
        (,,, bool rec) = ctl.packageOf("prysm");
        assertFalse(rec);

        vm.prank(nsAdmin);
        vm.expectRevert(abi.encodeWithSelector(PackageController.NotRecoverable.selector, "prysm"));
        ctl.recoverPackage("prysm", newAdmin);
        assertEq(_admin("prysm"), admin);

        // irreversible: no function flips it back, even across a token transfer
        uint256 tok = ns.getTokenId(LibLabel.id("prysm"));
        vm.prank(admin);
        ns.safeTransferFrom(admin, newAdmin, tok, 1, "");
        vm.prank(newAdmin);
        ctl.emancipate("prysm");
        _checkRoles();
        (,,, rec) = ctl.packageOf("prysm");
        assertFalse(rec);
        vm.prank(nsAdmin);
        vm.expectRevert(abi.encodeWithSelector(PackageController.NotRecoverable.selector, "prysm"));
        ctl.recoverPackage("prysm", stranger);
    }

    // ------------------------------------------------------------------ immutability matrix (Review Focus 1)

    /// Every direct ENSv2 path an account could take against a published version, the package entry,
    /// or the namespace registry. All must revert; afterwards, nothing has moved.
    function _attackDirect(address who) internal {
        PermissionedRegistry v = _versions("prysm");
        FixedPermissionedResolver r = _res("prysm");
        bytes32 vn = _sub("v1-0-0", "prysm");
        uint256 vid = LibLabel.id("v1-0-0");
        uint256 pkgTok = ns.getTokenId(LibLabel.id("prysm"));
        uint256 all = EACBaseRolesLib.ALL_ROLES;

        bytes[] memory onPres = new bytes[](12);
        onPres[0] = abi.encodeCall(r.setContenthash, (vn, EVIL));
        onPres[1] = abi.encodeCall(r.setContenthash, (_node("prysm"), EVIL));
        onPres[2] = abi.encodeCall(r.setContenthash, (_sub("latest", "prysm"), EVIL));
        onPres[3] = abi.encodeCall(r.clearRecords, (vn));
        onPres[4] = abi.encodeCall(r.setText, (vn, "security", "pwned"));
        onPres[5] = abi.encodeCall(r.grantRootRoles, (all, who));
        onPres[6] = abi.encodeCall(r.grantRoles, (PermissionedResolverLib.resource(vn, 0), all, who));
        onPres[7] = abi.encodeCall(r.authorizeNameRoles, (NameCoder.encode(""), all, who, true));
        bytes[] memory inner = new bytes[](1);
        inner[0] = onPres[0];
        onPres[8] = abi.encodeCall(r.multicall, (inner));
        onPres[9] = abi.encodeCall(r.authorizeTextRoles, (NameCoder.encode(""), "version", who, true));
        onPres[10] = abi.encodeCall(
            r.authorizeTextRoles, (NameCoder.encode(string.concat("latest.prysm.", BASE)), "version", who, true)
        );
        onPres[11] = abi.encodeCall(r.setText, (_sub("latest", "prysm"), "version", "9.9.9"));
        for (uint256 i; i < onPres.length; i++) {
            vm.prank(who);
            (bool ok,) = address(r).call(onPres[i]);
            assertFalse(ok, string.concat("Pres call succeeded #", vm.toString(i)));
        }

        bytes[] memory onV = new bytes[](10);
        onV[0] = abi.encodeCall(v.register, ("v1-0-0", who, IRegistry(address(0)), who, all, type(uint64).max));
        onV[1] = abi.encodeCall(v.register, ("v9-9-9", who, IRegistry(address(0)), who, 0, type(uint64).max));
        onV[2] = abi.encodeCall(v.unregister, (vid));
        onV[3] = abi.encodeCall(v.setResolver, (vid, who));
        onV[4] = abi.encodeCall(v.setSubregistry, (vid, IRegistry(who)));
        onV[5] = abi.encodeCall(v.grantRootRoles, (all, who));
        onV[6] = abi.encodeCall(v.grantRoles, (vid, all, who));
        onV[7] = abi.encodeCall(v.renew, (vid, type(uint64).max));
        onV[8] = abi.encodeCall(v.setURI, ("x", IRegistryURIRenderer(address(0))));
        onV[9] = abi.encodeCall(v.revokeRootRoles, (RegistryRolesLib.ROLE_REGISTRAR, address(ctl)));
        for (uint256 i; i < onV.length; i++) {
            vm.prank(who);
            (bool ok,) = address(v).call(onV[i]);
            assertFalse(ok, string.concat("Vpkg call succeeded #", vm.toString(i)));
        }

        bytes[] memory onNs = new bytes[](14);
        onNs[0] = abi.encodeCall(ns.register, ("prysm", who, IRegistry(who), who, all, type(uint64).max));
        onNs[1] = abi.encodeCall(ns.register, ("geth", who, IRegistry(who), who, all, type(uint64).max));
        onNs[2] = abi.encodeCall(ns.unregister, (pkgTok));
        onNs[3] = abi.encodeCall(ns.setResolver, (pkgTok, who));
        onNs[4] = abi.encodeCall(ns.setSubregistry, (pkgTok, IRegistry(who)));
        onNs[5] = abi.encodeCall(ns.grantRootRoles, (all, who));
        onNs[6] = abi.encodeCall(ns.grantRoles, (pkgTok, RegistryRolesLib.ROLE_SET_RESOLVER, who));
        onNs[7] = abi.encodeCall(ns.grantRoles, (pkgTok, RegistryRolesLib.ROLE_SET_SUBREGISTRY, who));
        onNs[8] = abi.encodeCall(ns.grantRoles, (pkgTok, RegistryRolesLib.ROLE_UNREGISTER, who));
        onNs[9] = abi.encodeCall(ns.setParent, (IRegistry(who), "x"));
        onNs[10] = abi.encodeCall(ns.renew, (pkgTok, type(uint64).max));
        onNs[11] = abi.encodeCall(ns.setURI, ("x", IRegistryURIRenderer(address(0))));
        onNs[12] = abi.encodeCall(ns.revokeRootRoles, (RegistryRolesLib.ROLE_REGISTRAR, address(ctl)));
        onNs[13] = abi.encodeCall(ns.revokeRootRoles, (RegistryRolesLib.ROLE_UNREGISTER, address(ctl)));
        for (uint256 i; i < onNs.length; i++) {
            vm.prank(who);
            (bool ok,) = address(ns).call(onNs[i]);
            assertFalse(ok, string.concat("namespace call succeeded #", vm.toString(i)));
        }
        _assertUnchanged();
    }

    /// Every controller path an account could take to overwrite a published version.
    /// Every controller path an account could take to overwrite a published version. `publishes`: the caller
    /// is the package admin or a publisher; `nsAdmin_`: the caller is a namespace admin. Both are stated by
    /// each test and cross-checked against the controller's own view.
    function _attackController(address who, bool publishes, bool nsAdmin_) internal {
        assertEq(publishes, ctl.isPublisher("prysm", who) || _admin("prysm") == who, "caller premise: publishes");
        assertEq(nsAdmin_, ctl.isNamespaceAdmin(who), "caller premise: namespace admin");
        bytes memory exists = abi.encodeWithSelector(PackageController.VersionExists.selector, "v1-0-0");
        bytes memory denied = abi.encodeWithSelector(PackageController.NotAdminOrPublisher.selector);
        vm.startPrank(who);
        // republish, including a spelling that maps to the same label
        vm.expectRevert(publishes ? exists : denied);
        ctl.publish("prysm", "1.0.0", EVIL);
        vm.expectRevert(publishes ? exists : denied);
        ctl.publish("prysm", "1-0-0", EVIL);
        VersionInput[] memory vs = new VersionInput[](1);
        vs[0] = VersionInput("1.0.0", EVIL);
        vm.expectRevert(publishes ? exists : denied);
        ctl.publishBatch("prysm", vs);
        // a tag can never name a version node
        vm.expectRevert(publishes ? abi.encodeWithSelector(InvalidTag.selector, "v1-0-0") : denied);
        ctl.setTag("prysm", "v1-0-0", "1.0.1");
        // nor can a tag text rewrite the tag's version
        vm.expectRevert(
            publishes ? abi.encodeWithSelector(PackageController.ReservedTextKey.selector, "version") : denied
        );
        ctl.setTagText("prysm", "latest", "version", "9.9.9");
        // re-creating the package
        vm.expectRevert(
            nsAdmin_
                ? abi.encodeWithSelector(PackageController.PackageExists.selector, "prysm")
                : abi.encodeWithSelector(PackageController.NotNamespaceAdmin.selector)
        );
        ctl.createPackage("prysm", who, _arr(who));
        // texts are allowed for admin/publisher but must not touch contenthash
        if (!publishes) vm.expectRevert(denied);
        ctl.setVersionText("prysm", "1.0.0", "contenthash", "x");
        vm.stopPrank();
        assertEq(_res("prysm").text(_sub("v1-0-0", "prysm"), "contenthash"), publishes ? "x" : "");
        vm.prank(_admin("prysm"));
        ctl.setVersionText("prysm", "1.0.0", "contenthash", ""); // reset for the next caller
        _assertUnchanged();
        _checkRoles();
    }

    function _assertUnchanged() internal view {
        PermissionedRegistry v = _versions("prysm");
        FixedPermissionedResolver r = _res("prysm");
        assertEq(r.contenthash(_sub("v1-0-0", "prysm")), CH1, "version contenthash changed");
        assertEq(r.contenthash(_sub("v1-0-1", "prysm")), CH2, "version contenthash changed");
        assertEq(v.getResolver("v1-0-0"), address(r), "version resolver repointed");
        assertEq(address(v.getSubregistry("v1-0-0")), address(0));
        assertEq(v.getResolver("v9-9-9"), address(0));
        assertEq(ns.getResolver("prysm"), address(r), "package resolver repointed");
        assertEq(address(ns.getSubregistry("prysm")), address(v), "package versions repointed");
        assertEq(ns.getResolver("geth"), address(0));
        assertEq(r.contenthash(_sub("latest", "prysm")), CH2, "tag contenthash changed");
        assertEq(r.text(_sub("latest", "prysm"), "version"), "1.0.1", "tag version text changed");
        assertEq(ns.roles(0, address(ctl)), RegistryRolesLib.ROLE_REGISTRAR | RegistryRolesLib.ROLE_UNREGISTER);
        assertEq(v.roles(0, address(ctl)), RegistryRolesLib.ROLE_REGISTRAR);
    }

    function test_immutable_republishSameVersionReverts() public {
        _withHistory();
        vm.startPrank(pub);
        vm.expectRevert(abi.encodeWithSelector(PackageController.VersionExists.selector, "v1-0-0"));
        ctl.publish("prysm", "1.0.0", EVIL);
        vm.expectRevert(abi.encodeWithSelector(PackageController.VersionExists.selector, "v1-0-0"));
        ctl.publish("prysm", "1-0-0", EVIL);
        vm.stopPrank();
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(PackageController.VersionExists.selector, "v1-0-0"));
        ctl.publish("prysm", "1.0.0", CH1);
        _assertUnchanged();
    }

    function test_immutable_namespaceAdmin() public {
        _withHistory();
        _attackDirect(nsAdmin);
        _attackController(nsAdmin, false, true);
        // recovering to itself does not let it rewrite anything either
        vm.prank(nsAdmin);
        ctl.recoverPackage("prysm", nsAdmin);
        _checkRoles();
        _attackDirect(nsAdmin);
        _attackController(nsAdmin, true, true);
    }

    function test_immutable_packageAdmin() public {
        _withHistory();
        _attackDirect(admin);
        _attackController(admin, true, false);
    }

    function test_immutable_publisher() public {
        _withHistory();
        _attackDirect(pub);
        _attackController(pub, true, false);
    }

    function test_immutable_recoveredAdmin() public {
        _withHistory();
        vm.prank(nsAdmin);
        ctl.recoverPackage("prysm", newAdmin);
        _checkRoles();
        _attackDirect(newAdmin);
        _attackController(newAdmin, true, false);
        // and the old admin and old publisher after recovery
        _attackDirect(admin);
        _attackController(admin, false, false);
        _attackDirect(pub);
        _attackController(pub, false, false);
    }

    function test_immutable_stranger() public {
        _withHistory();
        _attackDirect(stranger);
        _attackController(stranger, false, false);
    }

    function test_immutable_factoryAndController() public {
        _withHistory();
        _attackDirect(address(factory));
        // the controller itself can't be made to register a version over an existing one: covered by
        // VersionExists; here, its direct registry powers exclude repointing
        _attackDirectAsController();
    }

    function _attackDirectAsController() internal {
        PermissionedRegistry v = _versions("prysm");
        uint256 vid = LibLabel.id("v1-0-0");
        uint256 pkgTok = ns.getTokenId(LibLabel.id("prysm"));
        FixedPermissionedResolver r = _res("prysm");
        bytes32 vn = _sub("v1-0-0", "prysm");
        vm.startPrank(address(ctl));
        vm.expectRevert();
        v.setResolver(vid, stranger);
        vm.expectRevert();
        v.unregister(vid);
        vm.expectRevert();
        ns.setResolver(pkgTok, stranger);
        vm.expectRevert();
        ns.setSubregistry(pkgTok, IRegistry(stranger));
        vm.expectRevert();
        r.clearRecords(vn);
        vm.stopPrank();
        _assertUnchanged();
    }

    function testFuzz_immutable_anyCaller(address who) public {
        vm.assume(who != address(ctl) && who != address(0));
        _withHistory();
        _attackDirect(who);
    }

    // ------------------------------------------------------------------ re-entrancy

    /// Review PoC (C1b): a namespace-admin contract creates a package for itself and, in the mint callback,
    /// recovers it to someone else; the outer register would grant the attacker token roles on the new
    /// resource.
    function test_reentrancy_createCallbackRecover() public {
        ReentrantAdmin evil = new ReentrantAdmin();
        vm.prank(nsAdmin);
        ctl.setNamespaceAdmin(address(evil), true);
        evil.arm(address(ctl), abi.encodeCall(ctl.recoverPackage, ("prysm", admin)));
        vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        evil.exec(address(ctl), abi.encodeCall(ctl.createPackage, ("prysm", address(evil), new address[](0))));
        assertEq(_admin("prysm"), address(0));
        _checkRoles();
    }

    function test_reentrancy_recoverCallbackRecover() public {
        _create("prysm");
        ReentrantAdmin evil = new ReentrantAdmin();
        vm.prank(nsAdmin);
        ctl.setNamespaceAdmin(address(evil), true);
        evil.arm(address(ctl), abi.encodeCall(ctl.recoverPackage, ("prysm", newAdmin)));
        vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        evil.exec(address(ctl), abi.encodeCall(ctl.recoverPackage, ("prysm", address(evil))));
        assertEq(_admin("prysm"), admin);
        _checkRoles();
    }

    /// Every state-changing entry point refuses re-entry from the mint callback.
    function test_reentrancy_everyEntryPointLocked() public {
        _withHistory();
        ReentrantAdmin evil = new ReentrantAdmin();
        vm.prank(nsAdmin);
        ctl.setNamespaceAdmin(address(evil), true);
        VersionInput[] memory batch = new VersionInput[](0);
        bytes[14] memory reentries = [
            abi.encodeCall(ctl.setNamespaceAdmin, (stranger, true)),
            abi.encodeCall(ctl.setOpenAdding, (true)),
            abi.encodeCall(ctl.setNamespaceText, ("k", "v")),
            abi.encodeCall(ctl.createPackage, ("geth", admin, new address[](0))),
            abi.encodeCall(ctl.addPublisher, ("evil", stranger)),
            abi.encodeCall(ctl.removePublisher, ("evil", stranger)),
            abi.encodeCall(ctl.recoverPackage, ("prysm", newAdmin)),
            abi.encodeCall(ctl.emancipate, ("evil")),
            abi.encodeCall(ctl.publish, ("prysm", "9.9.9", CH3)),
            abi.encodeCall(ctl.publishBatch, ("prysm", batch)),
            abi.encodeCall(ctl.setTag, ("prysm", "latest", "1.0.0")),
            abi.encodeCall(ctl.setText, ("prysm", "k", "v")),
            abi.encodeCall(ctl.setVersionText, ("prysm", "1.0.0", "k", "v")),
            abi.encodeCall(ctl.setTagText, ("prysm", "latest", "k", "v"))
        ];
        for (uint256 i; i < reentries.length; i++) {
            evil.arm(address(ctl), reentries[i]);
            vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
            evil.exec(address(ctl), abi.encodeCall(ctl.createPackage, ("evil", address(evil), new address[](0))));
        }
        _checkRoles();
    }
}
