// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IContractNamer} from "@ensv2/reverse-registrar/interfaces/IContractNamer.sol";
import {LabelStore} from "@ensv2/utils/LabelStore.sol";
import {LibLabel} from "@ensv2/utils/LibLabel.sol";
import {PermissionedRegistry} from "@ensv2/registry/PermissionedRegistry.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {IERC1155Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {IRegistryURIRenderer} from "@ensv2/registry/interfaces/IRegistryURIRenderer.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {EACBaseRolesLib} from "@ensv2/access-control/libraries/EACBaseRolesLib.sol";
import {IEnhancedAccessControl} from "@ensv2/access-control/interfaces/IEnhancedAccessControl.sol";
import {PermissionedResolverLib} from "@ensv2/resolver/libraries/PermissionedResolverLib.sol";
import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {FixedPermissionedResolver} from "../../src/l2/FixedPermissionedResolver.sol";
import {L2NamesFactory} from "../../src/l2/L2NamesFactory.sol";
import {NamesController} from "../../src/l2/NamesController.sol";
import {RoleAsserts} from "./helpers/RoleAsserts.sol";
import {ReentrantAdmin} from "./helpers/ReentrantAdmin.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

contract NamesControllerTest is RoleAsserts {
    event NameIssued(string label, address owner, FixedPermissionedResolver resolver, bool emancipated);
    event NameRecovered(string label, address oldOwner, address newOwner);
    event NameEmancipated(string label);
    event RegistrarSet(address registrar, bool enabled);
    event AppAdminSet(address account, bool enabled);
    event ResolverCreated(address resolver, address admin);
    event ApexAdminSet(address oldAdmin, address newAdmin);

    string constant BASE = "example.eth";
    bytes constant CH = hex"e3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f";

    uint256 constant RECORD_ROLES = PermissionedResolverLib.ROLE_SET_ADDR | PermissionedResolverLib.ROLE_SET_TEXT
        | PermissionedResolverLib.ROLE_SET_CONTENTHASH | PermissionedResolverLib.ROLE_SET_PUBKEY
        | PermissionedResolverLib.ROLE_SET_ABI | PermissionedResolverLib.ROLE_SET_INTERFACE
        | PermissionedResolverLib.ROLE_SET_NAME | PermissionedResolverLib.ROLE_CLEAR
        | PermissionedResolverLib.ROLE_SET_DATA;
    uint256 constant RECORD_ADMIN = RECORD_ROLES << 128;
    uint256 constant TOKEN_ROLES = RegistryRolesLib.ROLE_SET_RESOLVER | RegistryRolesLib.ROLE_SET_SUBREGISTRY
        | RegistryRolesLib.ROLE_CAN_TRANSFER_ADMIN;
    uint256 constant ALL = EACBaseRolesLib.ALL_ROLES;

    L2NamesFactory factory;
    NamesController ctl;
    PermissionedRegistry reg;

    address app = makeAddr("app");
    address app2 = makeAddr("app2");
    address apexAdmin = makeAddr("apexAdmin");
    address registrar = makeAddr("registrar");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address newOwner = makeAddr("newOwner");
    address mate = makeAddr("mate");
    address stranger = makeAddr("stranger");

    string[] issued;
    mapping(bytes32 => address) expectedHolder; // who should hold the user's record roles on the clone

    function setUp() public {
        startRoleRecording();
        LabelStore labelStore = new LabelStore(IContractNamer(makeAddr("namer")));
        FixedPermissionedResolver impl = new FixedPermissionedResolver(makeAddr("namer"));
        factory = new L2NamesFactory(labelStore, address(impl));
        ctl = new NamesController(factory, NameCoder.encode(BASE), _arr(app), apexAdmin);
        reg = ctl.registry();
    }

    // ------------------------------------------------------------------ helpers

    function _arr(address a) internal pure returns (address[] memory r) {
        r = new address[](1);
        r[0] = a;
    }

    function _arr(address a, address b) internal pure returns (address[] memory r) {
        r = new address[](2);
        r[0] = a;
        r[1] = b;
    }

    function _node(string memory label) internal pure returns (bytes32) {
        return NameCoder.namehash(NameCoder.encode(string.concat(label, ".", BASE)), 0);
    }

    function _baseNode() internal pure returns (bytes32) {
        return NameCoder.namehash(NameCoder.encode(BASE), 0);
    }

    function _text(bytes32 node, string memory key, string memory value) internal pure returns (bytes memory) {
        return abi.encodeCall(FixedPermissionedResolver.setText, (node, key, value));
    }

    function _one(bytes memory call) internal pure returns (bytes[] memory r) {
        r = new bytes[](1);
        r[0] = call;
    }

    function _setters(bytes32 node, address who) internal pure returns (bytes[] memory r) {
        r = new bytes[](2);
        r[0] = _text(node, "url", "https://example.com");
        r[1] = abi.encodeWithSignature("setAddr(bytes32,address)", node, who);
    }

    function _res(string memory label) internal view returns (FixedPermissionedResolver r) {
        (r,,) = ctl.nameOf(label);
    }

    function _issue(string memory label, address owner, bool emancipated)
        internal
        returns (FixedPermissionedResolver r)
    {
        vm.prank(app);
        r = ctl.issue(label, owner, _setters(_node(label), owner), emancipated);
        issued.push(label);
        expectedHolder[keccak256(bytes(label))] = owner;
        _checkRoles();
    }

    function _tok(string memory label) internal view returns (uint256) {
        return reg.getTokenId(LibLabel.id(label));
    }

    /// After every action: on the tree registry only the controller holds root roles (REGISTRAR and
    /// UNREGISTER, no admin bits); on the apex resolver see below; on each user clone, while connected, the controller holds record roles + their admin
    /// bits and the current record holder holds the record roles only; once emancipated, the controller
    /// holds nothing and the holder holds record roles + admin bits. Each token owner holds exactly the
    /// user token roles.
    function _checkRoles() internal {
        assertNoForeignRootRoles(IEnhancedAccessControl(address(reg)), _arr(address(ctl)));
        assertEq(reg.roles(0, address(ctl)), RegistryRolesLib.ROLE_REGISTRAR | RegistryRolesLib.ROLE_UNREGISTER);

        // apex: nobody at the root; on the base node only the controller (record roles + admin bits, to
        // rotate apexAdmin) and the current apexAdmin (record roles), and the count proves nobody else
        FixedPermissionedResolver apex = ctl.apexResolver();
        assertNoForeignRootRoles(IEnhancedAccessControl(address(apex)), new address[](0));
        uint256 baseRes = PermissionedResolverLib.resource(_baseNode(), 0);
        address apexA = ctl.apexAdmin();
        assertEq(apex.roles(baseRes, address(ctl)), RECORD_ROLES | RECORD_ADMIN, "controller apex roles");
        assertEq(apex.roles(baseRes, apexA), RECORD_ROLES, "apexAdmin apex roles");
        assertEq(apex.roleCount(baseRes), apex.roles(baseRes, address(ctl)) + RECORD_ROLES, "apex foreign holder");

        for (uint256 i; i < issued.length; ++i) {
            string memory label = issued[i];
            (FixedPermissionedResolver r, address owner, bool emancipated) = ctl.nameOf(label);
            address holder = expectedHolder[keccak256(bytes(label))];
            if (emancipated) {
                assertNoForeignRootRoles(IEnhancedAccessControl(address(r)), _arr(holder));
                assertEq(r.roles(0, address(ctl)), 0, "controller kept roles after emancipation");
                assertEq(r.roles(0, holder), RECORD_ROLES | RECORD_ADMIN, "emancipated holder roles");
            } else {
                assertNoForeignRootRoles(IEnhancedAccessControl(address(r)), _arr(address(ctl), holder));
                assertEq(r.roles(0, address(ctl)), RECORD_ROLES | RECORD_ADMIN, "controller clone roles");
                assertEq(r.roles(0, holder), RECORD_ROLES, "holder clone roles");
            }
            assertEq(r.roleCount(PermissionedResolverLib.resource(_node(label), 0)), 0, "role on name node");
            uint256 tok = _tok(label);
            assertEq(reg.roles(tok, owner), TOKEN_ROLES, "token roles");
            assertEq(reg.roleCount(tok), TOKEN_ROLES, "foreign token role holder");
        }
    }

    // ------------------------------------------------------------------ construction and admins

    function test_constructor() public {
        assertTrue(ctl.isAppAdmin(app));
        assertFalse(ctl.isAppAdmin(apexAdmin));
        assertEq(ctl.appAdminCount(), 1);
        assertEq(ctl.apexAdmin(), apexAdmin);
        assertEq(ctl.baseName(), NameCoder.encode(BASE));
        assertEq(ctl.baseNode(), _baseNode());
        assertEq(address(ctl.factory()), address(factory));
        assertTrue(address(ctl.apexResolver()) != address(0));
        assertEq(reg.roles(0, app), 0);
        assertEq(reg.roles(0, address(factory)), 0);
        _checkRoles();
    }

    function test_constructor_rejects() public {
        vm.expectRevert(NamesController.InvalidBaseName.selector);
        new NamesController(factory, "", _arr(app), apexAdmin);
        vm.expectRevert(NamesController.InvalidBaseName.selector);
        new NamesController(factory, hex"00", _arr(app), apexAdmin);
        vm.expectRevert(NamesController.NoAppAdmins.selector);
        new NamesController(factory, NameCoder.encode(BASE), new address[](0), apexAdmin);
        vm.expectRevert(NamesController.ZeroAddress.selector);
        new NamesController(factory, NameCoder.encode(BASE), _arr(address(0)), apexAdmin);
        vm.expectRevert(NamesController.ZeroAddress.selector);
        new NamesController(factory, NameCoder.encode(BASE), _arr(app), address(0));
    }

    function test_lastAppAdminCannotBeRemoved() public {
        vm.prank(app);
        vm.expectRevert(NamesController.LastAppAdmin.selector);
        ctl.setAppAdmin(app, false);
        vm.prank(stranger);
        vm.expectRevert(NamesController.NotAppAdmin.selector);
        ctl.setAppAdmin(stranger, true);
        vm.startPrank(app);
        // no-ops: no event, and a non-admin removal doesn't skew the count
        vm.expectEmit(address(ctl), 0);
        emit AppAdminSet(stranger, false);
        ctl.setAppAdmin(stranger, false);
        vm.expectEmit(address(ctl), 0);
        emit AppAdminSet(app, true);
        ctl.setAppAdmin(app, true);
        vm.expectRevert(NamesController.ZeroAddress.selector);
        ctl.setAppAdmin(address(0), true);
        vm.expectEmit();
        emit AppAdminSet(app2, true);
        ctl.setAppAdmin(app2, true);
        ctl.setAppAdmin(app, false);
        vm.stopPrank();
        assertEq(ctl.appAdminCount(), 1);
        vm.prank(app2);
        vm.expectRevert(NamesController.LastAppAdmin.selector);
        ctl.setAppAdmin(app2, false);
        // duplicates in the constructor count once
        NamesController c = new NamesController(factory, NameCoder.encode(BASE), _arr(app, app), apexAdmin);
        assertEq(c.appAdminCount(), 1);
    }

    // ------------------------------------------------------------------ apex

    function test_apexRecords() public {
        FixedPermissionedResolver apex = ctl.apexResolver();
        bytes32 base = _baseNode();
        vm.prank(apexAdmin);
        apex.setText(base, "description", "by apex admin");
        assertEq(apex.text(base, "description"), "by apex admin");

        vm.prank(app);
        ctl.setApexRecords(_one(_text(base, "description", "by app")));
        assertEq(apex.text(base, "description"), "by app");
        _checkRoles();

        vm.prank(stranger);
        vm.expectRevert(NamesController.NotAppAdmin.selector);
        ctl.setApexRecords(_one(_text(base, "description", "x")));
        vm.prank(stranger);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        apex.setText(base, "description", "x");
        // apexAdmin can't hand its roles on or strip the app
        vm.prank(apexAdmin);
        vm.expectPartialRevert(IEnhancedAccessControl.EACCannotGrantRoles.selector);
        apex.authorizeNameRoles(hex"00", RECORD_ROLES, stranger, true);
        vm.prank(apexAdmin);
        vm.expectPartialRevert(IEnhancedAccessControl.EACCannotRevokeRoles.selector);
        apex.authorizeNameRoles(hex"00", RECORD_ROLES, address(ctl), false);
        vm.prank(apexAdmin);
        vm.expectPartialRevert(IEnhancedAccessControl.EACCannotGrantRoles.selector);
        apex.authorizeNameRoles(NameCoder.encode(BASE), RECORD_ROLES, stranger, true);
        vm.prank(apexAdmin);
        vm.expectPartialRevert(IEnhancedAccessControl.EACCannotRevokeRoles.selector);
        apex.authorizeNameRoles(NameCoder.encode(BASE), RECORD_ROLES, address(ctl), false);
        // apexAdmin's roles cover the base name only, not other nodes in the apex clone
        vm.prank(apexAdmin);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        apex.setText(_node("alice"), "description", "x");
        vm.prank(apexAdmin);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        apex.setText(bytes32(0), "description", "x");
        // the app writes only the base name's records, and only record setters
        vm.startPrank(app);
        vm.expectRevert(abi.encodeWithSelector(NamesController.InvalidSetter.selector, 0));
        ctl.setApexRecords(_one(_text(_node("alice"), "description", "x")));
        vm.expectRevert(abi.encodeWithSelector(NamesController.InvalidSetter.selector, 0));
        ctl.setApexRecords(_one(abi.encodeCall(apex.authorizeNameRoles, (hex"00", RECORD_ROLES, app, true))));
        vm.stopPrank();
        _checkRoles();
    }

    // ------------------------------------------------------------------ issue

    function test_issue() public {
        uint256 nonce = vm.getNonce(address(factory));
        address predicted = vm.computeCreateAddress(address(factory), nonce);
        vm.expectEmit();
        emit NameIssued("alice", alice, FixedPermissionedResolver(predicted), false);
        FixedPermissionedResolver r = _issue("alice", alice, false);
        assertEq(address(r), predicted);
        (FixedPermissionedResolver r2, address owner, bool emancipated) = ctl.nameOf("alice");
        assertEq(address(r2), address(r));
        assertEq(owner, alice);
        assertFalse(emancipated);
        assertEq(reg.findOwner("alice"), alice);
        assertEq(reg.getResolver("alice"), address(r));
        assertEq(address(reg.getSubregistry("alice")), address(0));
        assertEq(reg.getExpiry(LibLabel.id("alice")), type(uint64).max);
        assertEq(r.text(_node("alice"), "url"), "https://example.com");
        assertEq(r.addr(_node("alice")), alice);
        // unknown names read as zeroes
        (r2, owner, emancipated) = ctl.nameOf("nobody");
        assertEq(address(r2), address(0));
        assertEq(owner, address(0));
        assertFalse(emancipated);
    }

    function test_issue_rejects() public {
        _issue("alice", alice, false);
        vm.prank(stranger);
        vm.expectRevert(NamesController.NotAppAdminOrRegistrar.selector);
        ctl.issue("bob", bob, new bytes[](0), false);
        vm.startPrank(app);
        vm.expectRevert(abi.encodeWithSelector(NamesController.NameExists.selector, "alice"));
        ctl.issue("alice", bob, new bytes[](0), false);
        vm.expectRevert(NamesController.InvalidOwner.selector);
        ctl.issue("bob", address(0), new bytes[](0), false);
        vm.expectRevert(NamesController.InvalidOwner.selector);
        ctl.issue("bob", address(ctl), new bytes[](0), false);
        vm.expectRevert(NameCoder.LabelIsEmpty.selector);
        ctl.issue("", bob, new bytes[](0), false);
        // initial records: record setters on the name's own node only
        vm.expectRevert(abi.encodeWithSelector(NamesController.InvalidSetter.selector, 1));
        ctl.issue("bob", bob, _arr2(_text(_node("bob"), "a", "b"), _text(_node("alice"), "a", "b")), false);
        vm.expectRevert(abi.encodeWithSelector(NamesController.InvalidSetter.selector, 0));
        ctl.issue(
            "bob",
            bob,
            _one(abi.encodeCall(FixedPermissionedResolver.authorizeNameRoles, (hex"00", ALL, app, true))),
            false
        );
        vm.stopPrank();
        _checkRoles();
    }

    function _arr2(bytes memory a, bytes memory b) internal pure returns (bytes[] memory r) {
        r = new bytes[](2);
        r[0] = a;
        r[1] = b;
    }

    // ------------------------------------------------------------------ user and app record power

    function test_userEditsOwnRecords() public {
        FixedPermissionedResolver r = _issue("alice", alice, false);
        bytes32 n = _node("alice");
        bytes32 deeper = NameCoder.namehash(NameCoder.encode(string.concat("pay.alice.", BASE)), 0);
        vm.startPrank(alice);
        r.setText(n, "avatar", "a.png");
        r.setContenthash(n, CH);
        r.setAddr(n, 60, abi.encodePacked(bob));
        r.setData(n, "k", hex"01");
        r.setText(deeper, "url", "deeper");
        r.clearRecords(deeper);
        vm.stopPrank();
        assertEq(r.text(n, "avatar"), "a.png");
        assertEq(r.contenthash(n), CH);
        assertEq(r.addr(n), bob);
        assertEq(r.text(deeper, "url"), "");
        _checkRoles();

        vm.prank(stranger);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        r.setText(n, "avatar", "x");
    }

    function test_userCannotEscalateOnResolverOrRegistry() public {
        FixedPermissionedResolver r = _issue("alice", alice, false);
        uint256 tok = _tok("alice");
        vm.startPrank(alice);
        vm.expectPartialRevert(IEnhancedAccessControl.EACCannotGrantRoles.selector);
        r.authorizeNameRoles(hex"00", PermissionedResolverLib.ROLE_SET_TEXT, mate, true);
        vm.expectPartialRevert(IEnhancedAccessControl.EACCannotGrantRoles.selector);
        r.authorizeTextRoles(NameCoder.encode(string.concat("alice.", BASE)), "url", mate, true);
        vm.expectPartialRevert(IEnhancedAccessControl.EACCannotRevokeRoles.selector);
        r.authorizeNameRoles(hex"00", RECORD_ROLES, address(ctl), false);
        vm.expectPartialRevert(IEnhancedAccessControl.EACCannotGrantRoles.selector);
        r.grantRootRoles(RECORD_ADMIN, alice);
        vm.expectPartialRevert(IEnhancedAccessControl.EACCannotGrantRoles.selector);
        reg.grantRoles(tok, RegistryRolesLib.ROLE_SET_RESOLVER, mate);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        reg.unregister(tok);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        reg.register("bob", alice, IRegistry(address(0)), address(0), ALL, type(uint64).max);
        vm.expectPartialRevert(IEnhancedAccessControl.EACCannotGrantRoles.selector);
        reg.grantRootRoles(RegistryRolesLib.ROLE_REGISTRAR, alice);
        vm.expectPartialRevert(IEnhancedAccessControl.EACCannotRevokeRoles.selector);
        reg.revokeRootRoles(RegistryRolesLib.ROLE_UNREGISTER, address(ctl));
        vm.stopPrank();
        _checkRoles();
    }

    function test_appEditsWhileConnected() public {
        FixedPermissionedResolver r = _issue("alice", alice, false);
        bytes32 n = _node("alice");
        vm.prank(alice);
        r.setText(n, "url", "mine");
        vm.prank(app);
        ctl.setRecordsAsApp("alice", _one(_text(n, "url", "app's")));
        assertEq(r.text(n, "url"), "app's");
        _checkRoles();

        address[3] memory nope = [registrar, alice, stranger];
        vm.prank(app);
        ctl.setRegistrar(registrar, true);
        for (uint256 i; i < nope.length; i++) {
            vm.prank(nope[i]);
            vm.expectRevert(NamesController.NotAppAdmin.selector);
            ctl.setRecordsAsApp("alice", _one(_text(n, "url", "x")));
        }
        vm.startPrank(app);
        vm.expectRevert(abi.encodeWithSelector(NamesController.UnknownName.selector, "nobody"));
        ctl.setRecordsAsApp("nobody", _one(_text(_node("nobody"), "url", "x")));
        // only the name's own node, only record setters: the app can't use the controller's admin bits
        bytes32 deeper = NameCoder.namehash(NameCoder.encode(string.concat("pay.alice.", BASE)), 0);
        vm.expectRevert(abi.encodeWithSelector(NamesController.InvalidSetter.selector, 0));
        ctl.setRecordsAsApp("alice", _one(_text(deeper, "url", "x")));
        bytes[4] memory bad = [
            abi.encodeCall(r.authorizeNameRoles, (hex"00", RECORD_ROLES, app, true)),
            abi.encodeCall(r.authorizeTextRoles, (NameCoder.encode(string.concat("alice.", BASE)), "url", app, true)),
            abi.encodeCall(r.multicall, (_one(_text(n, "url", "x")))),
            bytes(hex"10f13a8c") // setText selector, no node
        ];
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(NamesController.InvalidSetter.selector, 0));
            ctl.setRecordsAsApp("alice", _one(bad[i]));
        }
        vm.stopPrank();
        _checkRoles();
    }

    // ------------------------------------------------------------------ emancipation

    function test_emancipate() public {
        FixedPermissionedResolver r = _issue("alice", alice, false);
        bytes32 n = _node("alice");
        address[3] memory nope = [app, registrar, stranger];
        for (uint256 i; i < nope.length; i++) {
            vm.prank(nope[i]);
            vm.expectRevert(NamesController.NotNameOwner.selector);
            ctl.emancipate("alice");
        }
        vm.expectEmit();
        emit NameEmancipated("alice");
        vm.prank(alice);
        ctl.emancipate("alice");
        _checkRoles();
        (,, bool emancipated) = ctl.nameOf("alice");
        assertTrue(emancipated);

        // the app lost both powers, for good
        vm.startPrank(app);
        vm.expectRevert(abi.encodeWithSelector(NamesController.NotConnected.selector, "alice"));
        ctl.setRecordsAsApp("alice", _one(_text(n, "url", "x")));
        vm.expectRevert(abi.encodeWithSelector(NamesController.NotConnected.selector, "alice"));
        ctl.recoverName("alice", newOwner);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        r.setText(n, "url", "x");
        vm.stopPrank();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(NamesController.NotConnected.selector, "alice"));
        ctl.emancipate("alice");
        vm.expectRevert(abi.encodeWithSelector(NamesController.NotConnected.selector, "alice"));
        ctl.syncRecordHolder("alice");
        assertEq(reg.findOwner("alice"), alice);

        // the user now holds the record admin bits: full control, including delegation
        vm.startPrank(alice);
        r.setText(n, "url", "free");
        r.authorizeNameRoles(hex"00", PermissionedResolverLib.ROLE_SET_TEXT, mate, true);
        vm.stopPrank();
        vm.prank(mate);
        r.setText(n, "url", "mate");
        assertEq(r.text(n, "url"), "mate");
        vm.prank(alice);
        r.authorizeNameRoles(hex"00", PermissionedResolverLib.ROLE_SET_TEXT, mate, false);
        _checkRoles();
    }

    function test_issueEmancipated_appNeverHadPower() public {
        address predicted = vm.computeCreateAddress(address(factory), vm.getNonce(address(factory)));
        // the clone is initialised with the user as its only role holder: the controller is never granted
        vm.expectEmit(address(factory));
        emit ResolverCreated(predicted, alice);
        vm.expectEmit();
        emit NameIssued("alice", alice, FixedPermissionedResolver(predicted), true);
        FixedPermissionedResolver r = _issue("alice", alice, true);
        assertEq(r.roleCount(0), RECORD_ROLES | RECORD_ADMIN, "one holder only");
        assertEq(r.roles(0, address(ctl)), 0);
        assertEq(r.text(_node("alice"), "url"), "https://example.com");
        (,, bool emancipated) = ctl.nameOf("alice");
        assertTrue(emancipated);
        vm.startPrank(app);
        vm.expectRevert(abi.encodeWithSelector(NamesController.NotConnected.selector, "alice"));
        ctl.setRecordsAsApp("alice", _one(_text(_node("alice"), "url", "x")));
        vm.expectRevert(abi.encodeWithSelector(NamesController.NotConnected.selector, "alice"));
        ctl.recoverName("alice", newOwner);
        vm.stopPrank();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(NamesController.NotConnected.selector, "alice"));
        ctl.emancipate("alice");
        vm.prank(alice);
        r.setText(_node("alice"), "url", "mine");
        _checkRoles();
    }

    // ------------------------------------------------------------------ recovery (Review Focus 3)

    function test_recoverName() public {
        FixedPermissionedResolver r = _issue("alice", alice, false);
        bytes32 n = _node("alice");
        uint256 oldTok = _tok("alice");
        // alice uses her powers: records, an operator, a deeper tree, another resolver
        PermissionedRegistry sub = factory.newRegistry(alice, RegistryRolesLib.ROLE_REGISTRAR);
        vm.startPrank(alice);
        r.setText(n, "avatar", "a.png");
        reg.setApprovalForAll(mate, true);
        reg.setSubregistry(oldTok, IRegistry(address(sub)));
        reg.setResolver(oldTok, mate);
        vm.stopPrank();
        _checkRoles();

        vm.prank(stranger);
        vm.expectRevert(NamesController.NotAppAdmin.selector);
        ctl.recoverName("alice", newOwner);
        vm.expectEmit();
        emit NameRecovered("alice", alice, newOwner);
        vm.prank(app);
        ctl.recoverName("alice", newOwner);
        expectedHolder[keccak256("alice")] = newOwner;
        _checkRoles();

        // same resolver (restored), records kept, fresh token, no subregistry
        (FixedPermissionedResolver r2, address owner, bool emancipated) = ctl.nameOf("alice");
        assertEq(address(r2), address(r));
        assertEq(owner, newOwner);
        assertFalse(emancipated);
        assertEq(reg.getResolver("alice"), address(r));
        assertEq(address(reg.getSubregistry("alice")), address(0));
        assertEq(r.text(n, "avatar"), "a.png");
        uint256 tok = _tok("alice");
        assertTrue(tok != oldTok);
        assertEq(reg.ownerOf(oldTok), address(0));
        assertEq(reg.findOwner("alice"), newOwner);

        // old owner (and her operator) lost every power over the records and the name
        address[2] memory gone = [alice, mate];
        for (uint256 i; i < gone.length; i++) {
            vm.startPrank(gone[i]);
            vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
            r.setText(n, "avatar", "x");
            vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
            r.clearRecords(n);
            vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
            reg.setResolver(tok, gone[i]);
            vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
            reg.setSubregistry(tok, IRegistry(gone[i]));
            vm.expectPartialRevert(IERC1155Errors.ERC1155MissingApprovalForAll.selector);
            reg.safeTransferFrom(newOwner, gone[i], tok, 1, "");
            vm.expectRevert(NamesController.NotNameOwner.selector);
            ctl.emancipate("alice");
            vm.stopPrank();
        }
        assertEq(r.roles(0, alice), 0);
        assertEq(reg.roles(tok, alice), 0);

        // the new owner has the full user powers
        vm.startPrank(newOwner);
        r.setText(n, "avatar", "b.png");
        reg.setSubregistry(tok, IRegistry(address(sub)));
        reg.setResolver(tok, address(r));
        ctl.emancipate("alice");
        vm.stopPrank();
        assertEq(r.text(n, "avatar"), "b.png");
        _checkRoles();
    }

    function test_recoverName_rejects() public {
        _issue("alice", alice, false);
        vm.prank(app);
        ctl.setRegistrar(registrar, true);
        address[3] memory nope = [registrar, alice, stranger];
        for (uint256 i; i < nope.length; i++) {
            vm.prank(nope[i]);
            vm.expectRevert(NamesController.NotAppAdmin.selector);
            ctl.recoverName("alice", nope[i]);
        }
        vm.startPrank(app);
        vm.expectRevert(NamesController.InvalidOwner.selector);
        ctl.recoverName("alice", address(0));
        vm.expectRevert(NamesController.InvalidOwner.selector);
        ctl.recoverName("alice", address(ctl));
        vm.expectRevert(abi.encodeWithSelector(NamesController.UnknownName.selector, "nobody"));
        ctl.recoverName("nobody", newOwner);
        vm.stopPrank();
        _checkRoles();
    }

    // ------------------------------------------------------------------ transfer

    function test_transfer_syncRecordHolder() public {
        FixedPermissionedResolver r = _issue("alice", alice, false);
        bytes32 n = _node("alice");
        uint256 tok = _tok("alice");
        vm.prank(alice);
        reg.safeTransferFrom(alice, bob, tok, 1, "");
        (, address owner,) = ctl.nameOf("alice");
        assertEq(owner, bob);
        // record roles live on the clone, keyed by account: they follow the token only on sync
        vm.prank(bob);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        r.setText(n, "url", "bob");
        _checkRoles();
        vm.prank(stranger); // permissionless: it only ever moves power to the token owner
        ctl.syncRecordHolder("alice");
        expectedHolder[keccak256("alice")] = bob;
        _checkRoles();
        vm.prank(bob);
        r.setText(n, "url", "bob");
        vm.prank(alice);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        r.setText(n, "url", "alice");
        ctl.syncRecordHolder("alice"); // no-op
        _checkRoles();
        vm.expectRevert(abi.encodeWithSelector(NamesController.UnknownName.selector, "nobody"));
        ctl.syncRecordHolder("nobody");
    }

    function test_transfer_emancipateMovesRecordPower() public {
        FixedPermissionedResolver r = _issue("alice", alice, false);
        uint256 tok = _tok("alice");
        vm.prank(alice);
        reg.safeTransferFrom(alice, bob, tok, 1, "");
        vm.prank(bob);
        ctl.emancipate("alice");
        expectedHolder[keccak256("alice")] = bob;
        _checkRoles();
        assertEq(r.roles(0, alice), 0);
    }

    // ------------------------------------------------------------------ registrars

    function test_registrars() public {
        vm.prank(stranger);
        vm.expectRevert(NamesController.NotAppAdmin.selector);
        ctl.setRegistrar(registrar, true);
        vm.prank(app);
        vm.expectRevert(NamesController.ZeroAddress.selector);
        ctl.setRegistrar(address(0), true);
        vm.expectEmit();
        emit RegistrarSet(registrar, true);
        vm.prank(app);
        ctl.setRegistrar(registrar, true);
        assertTrue(ctl.isRegistrar(registrar));
        vm.expectEmit(address(ctl), 0); // no-op: no event
        emit RegistrarSet(registrar, true);
        vm.prank(app);
        ctl.setRegistrar(registrar, true);

        vm.prank(registrar);
        ctl.issue("alice", alice, _setters(_node("alice"), alice), false);
        issued.push("alice");
        expectedHolder[keccak256("alice")] = alice;
        _checkRoles();
        // a registrar issues, nothing more
        vm.startPrank(registrar);
        vm.expectRevert(NamesController.NotAppAdmin.selector);
        ctl.setRegistrar(stranger, true);
        vm.expectRevert(NamesController.NotAppAdmin.selector);
        ctl.recoverName("alice", registrar);
        vm.expectRevert(NamesController.NotAppAdmin.selector);
        ctl.setRecordsAsApp("alice", _one(_text(_node("alice"), "url", "x")));
        vm.stopPrank();

        vm.prank(app);
        ctl.setRegistrar(registrar, false);
        assertFalse(ctl.isRegistrar(registrar));
        vm.prank(registrar);
        vm.expectRevert(NamesController.NotAppAdminOrRegistrar.selector);
        ctl.issue("bob", bob, new bytes[](0), false);
        _checkRoles();
    }

    // ------------------------------------------------------------------ nested names

    /// Owners build deeper names themselves: a registry from the factory, then their token's subregistry.
    function test_nestedNames_noControllerInvolvement() public {
        _issue("alice", alice, false);
        vm.startPrank(alice);
        PermissionedRegistry sub = factory.newRegistry(alice, RegistryRolesLib.ROLE_REGISTRAR);
        FixedPermissionedResolver payRes = factory.newResolver(bob, RECORD_ROLES, new bytes[](0));
        reg.setSubregistry(_tok("alice"), IRegistry(address(sub)));
        sub.register("pay", bob, IRegistry(address(0)), address(payRes), TOKEN_ROLES, type(uint64).max);
        vm.stopPrank();
        assertEq(address(reg.getSubregistry("alice")), address(sub));
        assertEq(sub.findOwner("pay"), bob);
        assertEq(sub.getResolver("pay"), address(payRes));
        _checkRoles();
    }

    // ------------------------------------------------------------------ app admin direct attacks

    /// An app admin can't reach past the controller: every direct ENSv2 path reverts.
    function test_appAdminDirectPathsRevert() public {
        FixedPermissionedResolver r = _issue("alice", alice, false);
        uint256 tok = _tok("alice");
        bytes32 n = _node("alice");
        vm.startPrank(app);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        r.setText(n, "url", "x");
        vm.expectPartialRevert(IEnhancedAccessControl.EACCannotGrantRoles.selector);
        r.authorizeNameRoles(hex"00", RECORD_ROLES, app, true);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        reg.unregister(tok);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        reg.setResolver(tok, app);
        vm.expectPartialRevert(IERC1155Errors.ERC1155MissingApprovalForAll.selector);
        reg.safeTransferFrom(alice, app, tok, 1, "");
        vm.expectPartialRevert(IEnhancedAccessControl.EACCannotGrantRoles.selector);
        reg.grantRootRoles(ALL, app);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        reg.setURI("x", IRegistryURIRenderer(address(0)));
        vm.stopPrank();
        _checkRoles();
    }

    // ------------------------------------------------------------------ apexAdmin rotation (M2)

    function test_setApexAdmin() public {
        FixedPermissionedResolver apex = ctl.apexResolver();
        bytes32 base = _baseNode();
        address[3] memory nope = [apexAdmin, registrar, stranger];
        for (uint256 i; i < nope.length; i++) {
            vm.prank(nope[i]);
            vm.expectRevert(NamesController.NotAppAdmin.selector);
            ctl.setApexAdmin(nope[i]);
        }
        vm.startPrank(app);
        vm.expectRevert(NamesController.ZeroAddress.selector);
        ctl.setApexAdmin(address(0));
        vm.expectRevert(NamesController.ZeroAddress.selector);
        ctl.setApexAdmin(address(ctl));
        vm.expectEmit();
        emit ApexAdminSet(apexAdmin, mate);
        ctl.setApexAdmin(mate);
        vm.stopPrank();
        assertEq(ctl.apexAdmin(), mate);
        _checkRoles();
        vm.prank(apexAdmin);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        apex.setText(base, "description", "old");
        vm.prank(mate);
        apex.setText(base, "description", "new");
        assertEq(apex.text(base, "description"), "new");
        vm.prank(app);
        ctl.setApexAdmin(mate); // same admin: roles unchanged
        _checkRoles();
        vm.prank(app);
        ctl.setApexRecords(_one(_text(base, "description", "app")));
        assertEq(apex.text(base, "description"), "app");
    }

    // ------------------------------------------------------------------ recovery edge cases (M3)

    function test_recoverName_afterTransferWithoutSync() public {
        FixedPermissionedResolver r = _issue("alice", alice, false);
        uint256 tok = _tok("alice");
        vm.prank(alice);
        reg.safeTransferFrom(alice, bob, tok, 1, "");
        _checkRoles(); // alice still the record holder, bob the token owner
        vm.prank(app);
        ctl.recoverName("alice", newOwner);
        expectedHolder[keccak256("alice")] = newOwner;
        _checkRoles();
        assertEq(r.roles(0, alice), 0, "stale holder kept record roles");
        assertEq(r.roles(0, bob), 0);
        vm.prank(alice);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        r.setText(_node("alice"), "url", "x");
        vm.prank(newOwner);
        r.setText(_node("alice"), "url", "ok");
    }

    function test_recoverName_dropsDelegatedTransferBit() public {
        _issue("alice", alice, false);
        uint256 tok = _tok("alice");
        uint256 transferBit = RegistryRolesLib.ROLE_CAN_TRANSFER_ADMIN >> 128;
        vm.prank(alice);
        reg.grantRoles(tok, transferBit, mate);
        tok = _tok("alice"); // regenerated
        assertEq(reg.roles(tok, mate), transferBit);
        vm.prank(app);
        ctl.recoverName("alice", newOwner);
        expectedHolder[keccak256("alice")] = newOwner;
        tok = _tok("alice");
        assertEq(reg.roles(tok, mate), 0);
        _checkRoles();
    }

    // ------------------------------------------------------------------ re-entrancy (C1)

    /// Review PoC: an app-admin contract issues a name to itself and, in the mint callback, recovers it to a
    /// victim; the outer register would then grant the attacker token roles on the victim's resource.
    function test_reentrancy_issueCallbackRecover() public {
        ReentrantAdmin evil = new ReentrantAdmin();
        vm.prank(app);
        ctl.setAppAdmin(address(evil), true);
        evil.arm(address(ctl), abi.encodeCall(ctl.recoverName, ("alice", alice)));
        vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        evil.exec(address(ctl), abi.encodeCall(ctl.issue, ("alice", address(evil), new bytes[](0), false)));
        (FixedPermissionedResolver r,,) = ctl.nameOf("alice");
        assertEq(address(r), address(0));
        _checkRoles();
    }

    /// Same through recoverName(newOwner = the attacker contract).
    function test_reentrancy_recoverCallbackRecover() public {
        _issue("alice", alice, false);
        ReentrantAdmin evil = new ReentrantAdmin();
        vm.prank(app);
        ctl.setAppAdmin(address(evil), true);
        evil.arm(address(ctl), abi.encodeCall(ctl.recoverName, ("alice", bob)));
        vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        evil.exec(address(ctl), abi.encodeCall(ctl.recoverName, ("alice", address(evil))));
        assertEq(reg.findOwner("alice"), alice);
        _checkRoles();
    }

    /// Every state-changing entry point refuses re-entry from the mint callback.
    function test_reentrancy_everyEntryPointLocked() public {
        _issue("alice", alice, false);
        ReentrantAdmin evil = new ReentrantAdmin();
        vm.prank(app);
        ctl.setAppAdmin(address(evil), true);
        bytes[8] memory reentries = [
            abi.encodeCall(ctl.issue, ("bob", bob, new bytes[](0), false)),
            abi.encodeCall(ctl.recoverName, ("alice", bob)),
            abi.encodeCall(ctl.emancipate, ("evil")),
            abi.encodeCall(ctl.syncRecordHolder, ("alice")),
            abi.encodeCall(ctl.setRecordsAsApp, ("alice", new bytes[](0))),
            abi.encodeCall(ctl.setApexRecords, (new bytes[](0))),
            abi.encodeCall(ctl.setRegistrar, (stranger, true)),
            abi.encodeCall(ctl.setAppAdmin, (stranger, true))
        ];
        for (uint256 i; i < reentries.length; i++) {
            evil.arm(address(ctl), reentries[i]);
            vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
            evil.exec(address(ctl), abi.encodeCall(ctl.issue, ("evil", address(evil), new bytes[](0), false)));
        }
        evil.arm(address(ctl), abi.encodeCall(ctl.setApexAdmin, (stranger)));
        vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        evil.exec(address(ctl), abi.encodeCall(ctl.issue, ("evil", address(evil), new bytes[](0), false)));
        _checkRoles();
    }
}
