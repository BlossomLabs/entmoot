// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {IContractNamer} from "@ensv2/reverse-registrar/interfaces/IContractNamer.sol";
import {LabelStore} from "@ensv2/utils/LabelStore.sol";
import {PermissionedRegistry} from "@ensv2/registry/PermissionedRegistry.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {FixedPermissionedResolver} from "../src/l2/FixedPermissionedResolver.sol";
import {L2NamesFactory} from "../src/l2/L2NamesFactory.sol";
import {PackageController} from "../src/l2/PackageController.sol";

/// @notice Deploys the DAppNode package tree on Arbitrum One (spec §4, ruling R7):
///         the FixedPermissionedResolver implementation (its namer: the first namespace admin), a LabelStore
///         (naming delegated to that implementation), the L2NamesFactory, the root registry R, one
///         PackageController per namespace (`dnp`, `public`; base name `<namespace>.<baseName>`), each
///         registered in R as a reserved entry that never expires with subregistry = the controller's
///         registry and resolver = its `namespaceResolver()`; then R's root roles are renounced, so nobody
///         can add, repoint or remove a namespace. Config: script/l2names.json (override with env
///         L2NAMES_CONFIG, a project-relative path).
///         Dry runs write deployments/arbitrum.l2names.dryrun.json; only a real broadcast writes
///         deployments/arbitrum.l2names.json.
///
///   forge script script/DeployL2Names.s.sol --rpc-url $RPC_URL_ARB --account <keystore> --broadcast
contract DeployL2Names is Script {
    using stdJson for string;

    uint64 internal constant NEVER_EXPIRES = type(uint64).max;
    uint256 internal constant ROOT_ROLES = RegistryRolesLib.ROLE_REGISTRAR | RegistryRolesLib.ROLE_REGISTRAR_ADMIN;

    struct Deployment {
        L2NamesFactory factory;
        FixedPermissionedResolver resolverImplementation;
        LabelStore labelStore;
        PermissionedRegistry root;
        PackageController dnp;
        PackageController pub;
    }

    function run() external {
        require(
            block.chainid == 42161 || block.chainid == 31337,
            "DeployL2Names: chain must be Arbitrum One (42161) or a local anvil (31337)"
        );
        string memory cfg = vm.envOr("L2NAMES_CONFIG", string("/script/l2names.json"));
        vm.startBroadcast();
        (, address broadcaster,) = vm.readCallers();
        Deployment memory d = deploy(cfg, broadcaster);
        vm.stopBroadcast();

        string memory o = "deployment";
        vm.serializeAddress(o, "factory", address(d.factory));
        vm.serializeAddress(o, "resolverImplementation", address(d.resolverImplementation));
        vm.serializeAddress(o, "labelStore", address(d.labelStore));
        vm.serializeAddress(o, "root", address(d.root));
        vm.serializeAddress(o, "dnp", address(d.dnp));
        vm.serializeAddress(o, "dnpRegistry", address(d.dnp.registry()));
        vm.serializeAddress(o, "public", address(d.pub));
        vm.writeJson(vm.serializeAddress(o, "publicRegistry", address(d.pub.registry())), _deploymentPath());
    }

    /// @param caller the account sending the deployment transactions (the broadcaster): R's root roles are
    ///        granted to it to register the namespaces, then renounced.
    function deploy(string memory configPath, address caller) public returns (Deployment memory d) {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), configPath));
        string memory baseName = json.readString(".arb.baseName");
        address[] memory admins = json.readAddressArray(".arb.namespaceAdmins");
        require(admins.length > 0, "DeployL2Names: no namespace admins in script/l2names.json");
        for (uint256 i; i < admins.length; ++i) {
            require(
                admins[i] != address(0), "DeployL2Names: namespace admin is a placeholder; fill in script/l2names.json"
            );
        }

        d.resolverImplementation = new FixedPermissionedResolver(admins[0]);
        d.labelStore = new LabelStore(IContractNamer(address(d.resolverImplementation)));
        d.factory = new L2NamesFactory(d.labelStore, address(d.resolverImplementation));
        d.root = d.factory.newRegistry(caller, ROOT_ROLES);
        d.dnp = _namespace(d, "dnp", baseName, admins);
        d.pub = _namespace(d, "public", baseName, admins);
        d.root.revokeRootRoles(ROOT_ROLES, caller);
    }

    function _namespace(Deployment memory d, string memory label, string memory baseName, address[] memory admins)
        internal
        returns (PackageController c)
    {
        c = new PackageController(d.factory, NameCoder.encode(string.concat(label, ".", baseName)), admins);
        d.root
            .register(
                label, address(0), IRegistry(address(c.registry())), address(c.namespaceResolver()), 0, NEVER_EXPIRES
            );
    }

    function _deploymentPath() internal view returns (string memory) {
        bool live = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.isContext(VmSafe.ForgeContext.ScriptResume);
        return string.concat(vm.projectRoot(), "/deployments/arbitrum.l2names", live ? ".json" : ".dryrun.json");
    }
}
