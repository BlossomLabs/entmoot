// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {ERC165Checker} from "@openzeppelin/contracts/utils/introspection/ERC165Checker.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {IPermissionedRegistry} from "@ensv2/registry/interfaces/IPermissionedRegistry.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {LibRegistry} from "@ensv2/universalResolver/libraries/LibRegistry.sol";

/// @notice Decides whether `caller` could already redirect `name` through ENSv2 roles.
/// @dev Counts ROLE_SET_RESOLVER / ROLE_SET_SUBREGISTRY and their ADMIN variants. The
///      unregister + re-register path (ROLE_UNREGISTER / ROLE_REGISTRAR) is intentionally NOT
///      counted: a known false negative, which errs in the safe direction.
library ENSv2Auth {
    uint256 private constant ROOT_RESOURCE = 0;
    /// @dev An admin can grant itself the base role, so admin variants count too.
    uint256 private constant RESOLVER_MASK =
        RegistryRolesLib.ROLE_SET_RESOLVER | RegistryRolesLib.ROLE_SET_RESOLVER_ADMIN;
    uint256 private constant SUBREGISTRY_MASK =
        RegistryRolesLib.ROLE_SET_SUBREGISTRY | RegistryRolesLib.ROLE_SET_SUBREGISTRY_ADMIN;

    /// @param root ENSv2 root registry.
    /// @param name DNS-encoded name.
    /// @param caller Account to test.
    function canRedirect(IRegistry root, bytes memory name, address caller)
        internal
        view
        returns (bool)
    {
        IRegistry[] memory regs = LibRegistry.findRegistries(root, name, 0);
        uint256 n = regs.length - 1; // number of labels
        bool resolverBelow;
        // i = n-1 is the TLD entry in root: never considered
        for (uint256 i; i + 1 < n; ++i) {
            IRegistry parent = regs[i + 1];
            if (address(parent) == address(0)) continue;
            (string memory label, ) = NameCoder.extractLabel(name, _labelOffset(name, i));
            if (
                ERC165Checker.supportsInterface(
                    address(parent),
                    type(IPermissionedRegistry).interfaceId
                )
            ) {
                IPermissionedRegistry reg = IPermissionedRegistry(address(parent));
                uint256 r = reg.roles(uint256(keccak256(bytes(label))), caller);
                // operators of the .eth registry itself are excluded at the 2LD level
                if (i + 2 < n) r |= reg.roles(ROOT_RESOURCE, caller);
                if (!resolverBelow && r & RESOLVER_MASK != 0) return true;
                if (i > 0 && r & SUBREGISTRY_MASK != 0) return true;
            }
            if (parent.getResolver(label) != address(0)) resolverBelow = true;
        }
        return false;
    }

    function _labelOffset(bytes memory name, uint256 index) private pure returns (uint256 offset) {
        for (uint256 k; k < index; ++k) {
            offset += 1 + uint8(name[offset]);
        }
    }
}
