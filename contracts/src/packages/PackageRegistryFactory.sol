// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {PackageRepo} from "./PackageRepo.sol";
import {PackageRegistry} from "./PackageRegistry.sol";

/// @notice Deploys non-upgradeable PackageRegistry clones sharing one PackageRepo implementation.
contract PackageRegistryFactory {
    address public immutable repoImplementation;
    address public immutable registryImplementation;

    event RegistryDeployed(string registryName, address registry, address admin);

    constructor() {
        repoImplementation = address(new PackageRepo());
        registryImplementation = address(new PackageRegistry());
    }

    function deployRegistry(string calldata registryName, address admin, address adder)
        external
        returns (PackageRegistry registry)
    {
        registry = PackageRegistry(Clones.clone(registryImplementation));
        registry.initialize(registryName, repoImplementation, admin, adder);
        emit RegistryDeployed(registryName, address(registry), admin);
    }
}
