// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {IContractNamer} from "@ensv2/reverse-registrar/interfaces/IContractNamer.sol";
import {LabelStore} from "@ensv2/utils/LabelStore.sol";
import {PermissionedRegistry} from "@ensv2/registry/PermissionedRegistry.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {EACBaseRolesLib} from "@ensv2/access-control/libraries/EACBaseRolesLib.sol";
import {IEnhancedAccessControl} from "@ensv2/access-control/interfaces/IEnhancedAccessControl.sol";
import {PermissionedResolverLib} from "@ensv2/resolver/libraries/PermissionedResolverLib.sol";
import {FixedPermissionedResolver} from "../../src/l2/FixedPermissionedResolver.sol";
import {L2NamesFactory} from "../../src/l2/L2NamesFactory.sol";
import {RoleAsserts} from "./helpers/RoleAsserts.sol";

contract L2NamesFactoryTest is RoleAsserts {
    event RegistryCreated(address registry, address root);
    event ResolverCreated(address resolver, address admin);

    L2NamesFactory factory;
    LabelStore labelStore;
    FixedPermissionedResolver impl;
    address root = makeAddr("root");
    address admin = makeAddr("admin");
    address stranger = makeAddr("stranger");

    function setUp() public {
        startRoleRecording();
        labelStore = new LabelStore(IContractNamer(makeAddr("namer")));
        impl = new FixedPermissionedResolver(makeAddr("namer"));
        factory = new L2NamesFactory(labelStore, address(impl));
    }

    function _arr(address a) internal pure returns (address[] memory r) {
        r = new address[](1);
        r[0] = a;
    }

    function test_newRegistry_rootRolesOnlyToRoot() public {
        uint256 roles = RegistryRolesLib.ROLE_REGISTRAR | RegistryRolesLib.ROLE_SET_RESOLVER;
        vm.prank(stranger);
        PermissionedRegistry reg = factory.newRegistry(root, roles);
        assertEq(reg.roles(reg.ROOT_RESOURCE(), root), roles);
        assertEq(address(reg.LABEL_STORE()), address(labelStore));
        assertNoForeignRootRoles(IEnhancedAccessControl(address(reg)), _arr(root));
        // the factory and the caller hold nothing
        assertEq(reg.roles(reg.ROOT_RESOURCE(), address(factory)), 0);
        assertEq(reg.roles(reg.ROOT_RESOURCE(), stranger), 0);
    }

    function test_assertHelper_catchesForeignHolder() public {
        PermissionedRegistry reg = factory.newRegistry(root, EACBaseRolesLib.ALL_ROLES);
        vm.prank(root);
        reg.grantRootRoles(RegistryRolesLib.ROLE_REGISTRAR, stranger);
        (bool ok,) = address(this).call(
            abi.encodeCall(this.externalAssert, (IEnhancedAccessControl(address(reg)), _arr(root)))
        );
        assertFalse(ok, "helper must flag a granted foreign holder");
    }

    function externalAssert(IEnhancedAccessControl reg, address[] memory allowed) external {
        assertNoForeignRootRoles(reg, allowed);
    }

    function test_newResolver_isCloneAndInitialised() public {
        bytes[] memory setters = new bytes[](0);
        FixedPermissionedResolver r = factory.newResolver(admin, EACBaseRolesLib.ALL_ROLES, setters);
        assertEq(address(r).code, abi.encodePacked(hex"363d3d373d3d3d363d73", address(impl), hex"5af43d82803e903d91602b57fd5bf3"));
        assertEq(r.roles(r.ROOT_RESOURCE(), admin), EACBaseRolesLib.ALL_ROLES);
        assertNoForeignRootRoles(IEnhancedAccessControl(address(r)), _arr(admin));
    }

    function test_newResolver_cannotReinitialise() public {
        FixedPermissionedResolver r = factory.newResolver(admin, EACBaseRolesLib.ALL_ROLES, new bytes[](0));
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        r.initialize(stranger, EACBaseRolesLib.ALL_ROLES, new bytes[](0));
    }

    function test_factoryHasNoOwner() public {
        (bool ok,) = address(factory).call(abi.encodeWithSignature("owner()"));
        assertFalse(ok);
        assertEq(factory.resolverImplementation(), address(impl));
        assertEq(address(factory.labelStore()), address(labelStore));
    }

    function test_events() public {
        vm.recordLogs();
        PermissionedRegistry reg = factory.newRegistry(root, EACBaseRolesLib.ALL_ROLES);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        Vm.Log memory last = logs[logs.length - 1];
        assertEq(last.emitter, address(factory));
        assertEq(last.topics[0], RegistryCreated.selector);
        (address a, address b) = abi.decode(last.data, (address, address));
        assertEq(a, address(reg));
        assertEq(b, root);

        vm.recordLogs();
        FixedPermissionedResolver r = factory.newResolver(admin, EACBaseRolesLib.ALL_ROLES, new bytes[](0));
        logs = vm.getRecordedLogs();
        last = logs[logs.length - 1];
        assertEq(last.emitter, address(factory));
        assertEq(last.topics[0], ResolverCreated.selector);
        (a, b) = abi.decode(last.data, (address, address));
        assertEq(a, address(r));
        assertEq(b, admin);
    }
}
