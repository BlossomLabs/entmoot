// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {PackageRegistryFactory} from "../src/packages/PackageRegistryFactory.sol";
import {PackageRegistry} from "../src/packages/PackageRegistry.sol";

/// @notice Deploys the DAppNode package contracts on Arbitrum One: the factory (with its two
///         implementations) and the `dnp` and `public` registries. admin/adder come from
///         script/packages.json (override the file with env PACKAGES_CONFIG, a project-relative path).
///         Dry runs write deployments/arbitrum.packages.dryrun.json; only a real broadcast writes
///         deployments/arbitrum.packages.json.
///
///   forge script script/DeployPackages.s.sol --rpc-url $RPC_URL_ARB --account <keystore> --broadcast
contract DeployPackages is Script {
    using stdJson for string;

    string internal constant SUFFIX = ".dappnode.blossomlabs.eth";

    function run() external {
        string memory cfg = vm.envOr("PACKAGES_CONFIG", string("/script/packages.json"));
        vm.startBroadcast();
        (PackageRegistryFactory f, PackageRegistry dnp, PackageRegistry pub) = deploy(cfg);
        vm.stopBroadcast();

        string memory o = "deployment";
        vm.serializeAddress(o, "factory", address(f));
        vm.serializeAddress(o, "dnp", address(dnp));
        vm.writeJson(vm.serializeAddress(o, "public", address(pub)), _deploymentPath());
    }

    function deploy(string memory configPath)
        public
        returns (PackageRegistryFactory f, PackageRegistry dnp, PackageRegistry pub)
    {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), configPath));
        address admin = json.readAddress(".arb.admin");
        address adder = json.readAddress(".arb.adder");
        require(
            admin != address(0) && adder != address(0),
            "DeployPackages: admin/adder is a placeholder; fill in script/packages.json"
        );
        f = new PackageRegistryFactory();
        dnp = f.deployRegistry(string.concat("dnp", SUFFIX), admin, adder);
        pub = f.deployRegistry(string.concat("public", SUFFIX), admin, adder);
    }

    function _deploymentPath() internal view returns (string memory) {
        bool live = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.isContext(VmSafe.ForgeContext.ScriptResume);
        return string.concat(vm.projectRoot(), "/deployments/arbitrum.packages", live ? ".json" : ".dryrun.json");
    }
}
