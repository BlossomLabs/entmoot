// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ILabelStore} from "@ensv2/utils/interfaces/ILabelStore.sol";
import {PermissionedRegistry} from "@ensv2/registry/PermissionedRegistry.sol";
import {FixedPermissionedResolver} from "./FixedPermissionedResolver.sol";

/// @notice Ownerless factory for stock ENSv2 `PermissionedRegistry`s and EIP-1167 clones of
/// `FixedPermissionedResolver`. No owner, no admin, nothing mutable: the label store and resolver
/// implementation are fixed at construction. One `LabelStore` is shared by every registry it creates.
/// The factory never holds a role on anything it creates.
contract L2NamesFactory {
    ILabelStore public immutable labelStore;
    address public immutable resolverImplementation;

    event RegistryCreated(address registry, address root);
    event ResolverCreated(address resolver, address admin);

    constructor(ILabelStore labelStore_, address resolverImplementation_) {
        labelStore = labelStore_;
        resolverImplementation = resolverImplementation_;
    }

    /// @notice Deploys a registry whose root roles are `rootRoles`, held only by `rootAccount`.
    function newRegistry(address rootAccount, uint256 rootRoles) external returns (PermissionedRegistry reg) {
        reg = new PermissionedRegistry(labelStore, rootAccount, rootRoles);
        emit RegistryCreated(address(reg), rootAccount);
    }

    /// @notice Clones the resolver implementation and initialises it in the same call.
    function newResolver(address admin, uint256 roleBitmap, bytes[] calldata setters)
        external
        returns (FixedPermissionedResolver res)
    {
        res = FixedPermissionedResolver(Clones.clone(resolverImplementation));
        res.initialize(admin, roleBitmap, setters);
        emit ResolverCreated(address(res), admin);
    }
}
