// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {IEnhancedAccessControl} from "@ensv2/access-control/interfaces/IEnhancedAccessControl.sol";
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
            {
                uint256 r = _roles(address(parent), uint256(keccak256(bytes(label))), caller);
                // operators of the .eth registry itself are excluded at the 2LD level
                if (i + 2 < n) r |= _roles(address(parent), ROOT_RESOURCE, caller);
                if (!resolverBelow && r & RESOLVER_MASK != 0) return true;
                if (i > 0 && r & SUBREGISTRY_MASK != 0) return true;
            }
            if (parent.getResolver(label) != address(0)) resolverBelow = true;
        }
        return false;
    }

    /// @dev `IEnhancedAccessControl.roles(resource, account)`, or 0 if `reg` doesn't answer with >= 32 bytes.
    ///      Deliberately NOT gated on ERC-165: the deployed ENSv2 registries answer `roles` with the same
    ///      semantics as our pinned contracts-v2 source but advertise different interface ids (functions
    ///      were added). Trusting the answer is no weaker than trusting an advertised id: every registry
    ///      queried here is on the name's ENSv2 path below the TLD, installed by whoever already controls
    ///      the names under it, and is only asked about names in its own subtree. A registry that answers
    ///      junk can only grant power over its own subtree. Only 32 bytes of return data are copied.
    function _roles(address reg, uint256 resource, address account) private view returns (uint256 r) {
        bytes memory data = abi.encodeCall(IEnhancedAccessControl.roles, (resource, account));
        assembly ("memory-safe") {
            let ok := staticcall(gas(), reg, add(data, 0x20), mload(data), 0, 0x20)
            if and(ok, iszero(lt(returndatasize(), 0x20))) { r := mload(0) }
        }
    }

    function _labelOffset(bytes memory name, uint256 index) private pure returns (uint256 offset) {
        for (uint256 k; k < index; ++k) {
            offset += 1 + uint8(name[offset]);
        }
    }
}
