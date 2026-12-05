// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {PermissionedRegistry} from "@ensv2/registry/PermissionedRegistry.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {EACBaseRolesLib} from "@ensv2/access-control/libraries/EACBaseRolesLib.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {ENSv2Auth} from "../src/ENSv2Auth.sol";
import {IPermissionedRegistry} from "@ensv2/registry/interfaces/IPermissionedRegistry.sol";
import {IEnhancedAccessControl} from "@ensv2/access-control/interfaces/IEnhancedAccessControl.sol";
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
        uint256 all = SET_RESOLVER | SET_SUBREGISTRY | RegistryRolesLib.ROLE_SET_RESOLVER_ADMIN
            | RegistryRolesLib.ROLE_SET_SUBREGISTRY_ADMIN;
        // step 1: drop her token roles on `example`; root roles on her registry alone still qualify
        vm.prank(alice);
        ethRegistry.revokeRoles(_id("example"), all, alice);
        assertTrue(_can("pay.example.eth", alice));
        // step 2: drop root roles (incl. admins) on her registry: fully emancipated
        vm.prank(alice);
        aliceReg.revokeRootRoles(all, alice);
        assertFalse(_can("pay.example.eth", alice));
        assertTrue(_can("pay.example.eth", bob));
    }

    /// @dev Registers `label.eth` whose token gives `holder` only `tokenRoles`; user registry roots belong to alice.
    function _registerWithTokenRoles(string memory label, address holder, uint256 tokenRoles) internal {
        PermissionedRegistry reg = new PermissionedRegistry(labelStore, alice, EACBaseRolesLib.ALL_ROLES);
        ethRegistry.register(label, holder, reg, address(0), tokenRoles, uint64(block.timestamp) + TTL);
    }

    function test_resolverAdminRoleQualifies() public {
        _registerWithTokenRoles("other", carol, RegistryRolesLib.ROLE_SET_RESOLVER_ADMIN);
        assertTrue(_can("other.eth", carol));
        assertFalse(_can("other.eth", bob));
    }

    function test_subregistryAdminOnAncestorQualifies() public {
        _registerWithTokenRoles("other", carol, RegistryRolesLib.ROLE_SET_SUBREGISTRY_ADMIN);
        assertTrue(_can("pay.other.eth", carol));
        assertFalse(_can("other.eth", carol));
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

    /// The live mainnet/Sepolia ETHRegistry answers roles(uint256,address) but does not advertise the
    /// IPermissionedRegistry / IEnhancedAccessControl interface ids of our pinned contracts-v2 (the
    /// deployed version differs). Authorization must not depend on those ids.
    function test_registryWithoutAdvertisedInterfaceStillAuthorizes() public {
        _hideInterfaces(address(ethRegistry));
        _hideInterfaces(address(aliceReg));
        assertTrue(_can("example.eth", alice));
        assertTrue(_can("bob.example.eth", alice));
        assertFalse(_can("example.eth", bob));
    }

    /// A registry in the path that has no roles() (reverts) grants nothing and does not revert.
    function test_registryWithoutRolesGrantsNothing() public {
        vm.mockCallRevert(address(ethRegistry), abi.encodeWithSelector(IEnhancedAccessControl.roles.selector), "");
        assertFalse(_can("example.eth", alice));
    }

    /// A registry answering roles() with fewer than 32 bytes grants nothing.
    function test_shortRolesReturnGrantsNothing() public {
        vm.mockCall(address(ethRegistry), abi.encodeWithSelector(IEnhancedAccessControl.roles.selector), hex"01");
        assertFalse(_can("example.eth", alice));
    }

    /// A huge roles() answer is not copied (only 32 bytes are read) and still decodes its first word.
    function test_hugeRolesReturnReadsFirstWord() public {
        bytes memory big = new bytes(200_000);
        bytes32 none;
        assembly { mstore(add(big, 0x20), none) }
        vm.mockCall(address(ethRegistry), abi.encodeWithSelector(IEnhancedAccessControl.roles.selector), big);
        assertFalse(_can("example.eth", alice));
    }

    /// A reverting roles() on an intermediate registry doesn't block authority from a deeper registry.
    function test_revertingIntermediateRegistryDoesNotBlockDeeper() public {
        registerSub(aliceReg, "pay", bob, SET_RESOLVER);
        vm.mockCallRevert(address(ethRegistry), abi.encodeWithSelector(IEnhancedAccessControl.roles.selector), "");
        assertTrue(_can("pay.example.eth", bob));
        assertFalse(_can("pay.example.eth", carol));
    }

    function _hideInterfaces(address reg) internal {
        vm.mockCall(
            reg,
            abi.encodeWithSignature("supportsInterface(bytes4)", type(IPermissionedRegistry).interfaceId),
            abi.encode(false)
        );
        vm.mockCall(
            reg,
            abi.encodeWithSignature("supportsInterface(bytes4)", type(IEnhancedAccessControl).interfaceId),
            abi.encode(false)
        );
    }
}
