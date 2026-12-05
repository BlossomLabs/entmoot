// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {PermissionedRegistry} from "@ensv2/registry/PermissionedRegistry.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {EACBaseRolesLib} from "@ensv2/access-control/libraries/EACBaseRolesLib.sol";
import {LabelStore} from "@ensv2/utils/LabelStore.sol";
import {ILabelStore} from "@ensv2/utils/interfaces/ILabelStore.sol";
import {IContractNamer} from "@ensv2/reverse-registrar/interfaces/IContractNamer.sol";

/// @dev Real ENSv2 PermissionedRegistry tree: root -> eth -> per-name user registries.
abstract contract ENSv2Fixture is Test {
    uint64 internal constant TTL = 365 days;
    /// roles a registrant holds on its own token
    uint256 internal constant OWNER_TOKEN_ROLES =
        RegistryRolesLib.ROLE_SET_RESOLVER | RegistryRolesLib.ROLE_SET_RESOLVER_ADMIN
        | RegistryRolesLib.ROLE_SET_SUBREGISTRY | RegistryRolesLib.ROLE_SET_SUBREGISTRY_ADMIN;

    ILabelStore internal labelStore;
    PermissionedRegistry internal root;
    PermissionedRegistry internal ethRegistry;
    /// root-role holder (registrar) of each user registry created by this fixture
    mapping(address => address) internal registryAdmin;

    function setUpENSv2() internal {
        labelStore = new LabelStore(IContractNamer(address(0)));
        root = new PermissionedRegistry(labelStore, address(this), EACBaseRolesLib.ALL_ROLES);
        ethRegistry = new PermissionedRegistry(labelStore, address(this), EACBaseRolesLib.ALL_ROLES);
        root.register("eth", makeAddr("ethTokenOwner"), ethRegistry, address(0), 0, uint64(block.timestamp) + 100 * TTL);
    }

    function registerEth(string memory label, address owner)
        internal
        returns (PermissionedRegistry userRegistry)
    {
        userRegistry = new PermissionedRegistry(labelStore, owner, EACBaseRolesLib.ALL_ROLES);
        registryAdmin[address(userRegistry)] = owner;
        ethRegistry.register(
            label, owner, userRegistry, address(0), OWNER_TOKEN_ROLES, uint64(block.timestamp) + TTL
        );
    }

    function registerSub(PermissionedRegistry parent, string memory label, address owner, uint256 roles)
        internal
        returns (PermissionedRegistry sub)
    {
        sub = new PermissionedRegistry(labelStore, owner, EACBaseRolesLib.ALL_ROLES);
        registryAdmin[address(sub)] = owner;
        vm.prank(registryAdmin[address(parent)]);
        parent.register(label, owner, sub, address(0), roles, uint64(block.timestamp) + TTL);
    }

    function expire(PermissionedRegistry reg, string memory label) internal {
        vm.warp(reg.getExpiry(uint256(keccak256(bytes(label))) ) + 1);
    }
}
