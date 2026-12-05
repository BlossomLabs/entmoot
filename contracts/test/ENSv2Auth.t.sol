// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {PermissionedRegistry} from "@ensv2/registry/PermissionedRegistry.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {ENSv2Auth} from "../src/ENSv2Auth.sol";
import {ENSv2Fixture} from "./helpers/ENSv2Fixture.sol";

contract ENSv2AuthHarness {
    function canRedirect(IRegistry root, bytes memory name, address caller) external view returns (bool) {
        return ENSv2Auth.canRedirect(root, name, caller);
    }
}

contract ENSv2AuthTest is ENSv2Fixture {
    uint256 constant SET_RESOLVER = RegistryRolesLib.ROLE_SET_RESOLVER;
    uint256 constant SET_SUBREGISTRY = RegistryRolesLib.ROLE_SET_SUBREGISTRY;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    PermissionedRegistry aliceReg;
    ENSv2AuthHarness h;

    function setUp() public {
        setUpENSv2();
        h = new ENSv2AuthHarness();
        aliceReg = registerEth("example", alice);
    }

    function _can(string memory name, address who) internal view returns (bool) {
        return h.canRedirect(root, NameCoder.encode(name), who);
    }

    function _id(string memory label) internal pure returns (uint256) {
        return uint256(keccak256(bytes(label)));
    }

    function test_ownerCanRedirectOwnName() public view {
        assertTrue(_can("example.eth", alice));
        assertFalse(_can("example.eth", bob));
    }

    function test_ownerCanRedirectL2OnlySubname() public view {
        assertTrue(_can("bob.example.eth", alice));
        assertFalse(_can("bob.example.eth", bob));
    }

    function test_ownerCanRedirectRegisteredSubname() public {
        registerSub(aliceReg, "pay", bob, SET_RESOLVER);
        assertTrue(_can("pay.example.eth", alice));
        assertTrue(_can("pay.example.eth", bob));
        assertFalse(_can("pay.example.eth", carol));
    }

    function test_emancipatedParentLosesSubname() public {
        registerSub(aliceReg, "pay", bob, SET_RESOLVER);
        // alice gives up every redirect role: root roles on her registry and her token roles
        vm.startPrank(alice);
        aliceReg.revokeRootRoles(
            SET_RESOLVER | SET_SUBREGISTRY | RegistryRolesLib.ROLE_SET_RESOLVER_ADMIN
                | RegistryRolesLib.ROLE_SET_SUBREGISTRY_ADMIN,
            alice
        );
        ethRegistry.revokeRoles(_id("example"), SET_RESOLVER | SET_SUBREGISTRY, alice);
        vm.stopPrank();
        assertFalse(_can("pay.example.eth", alice));
        assertTrue(_can("pay.example.eth", bob));
    }

    function test_ancestorResolverRoleBlockedByDeeperResolver() public {
        registerSub(aliceReg, "pay", bob, SET_RESOLVER);
        vm.prank(alice);
        aliceReg.setResolver(_id("pay"), makeAddr("resolver"));
        vm.prank(alice);
        ethRegistry.grantRoles(_id("example"), SET_RESOLVER, carol);
        assertTrue(_can("example.eth", carol));
        assertFalse(_can("pay.example.eth", carol));
    }

    function test_subregistryRoleOnAncestorQualifies() public {
        registerSub(aliceReg, "pay", bob, SET_RESOLVER);
        vm.prank(alice);
        ethRegistry.grantRoles(_id("example"), SET_SUBREGISTRY, carol);
        assertTrue(_can("pay.example.eth", carol));
        assertFalse(_can("example.eth", carol));
    }

    function test_ethRegistryOperatorsExcluded() public view {
        // address(this) holds every root role on ethRegistry
        assertFalse(_can("example.eth", address(this)));
    }

    function test_operatorApprovalCounts() public {
        vm.prank(alice);
        ethRegistry.setApprovalForAll(carol, true);
        assertTrue(_can("example.eth", carol));
    }

    function test_expiredNameLosesAuthority() public {
        assertTrue(_can("example.eth", alice));
        expire(ethRegistry, "example");
        assertFalse(_can("example.eth", alice));
        assertFalse(_can("bob.example.eth", alice));
    }
}
