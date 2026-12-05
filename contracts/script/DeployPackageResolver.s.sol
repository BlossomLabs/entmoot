// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {UnruggablePackageResolver} from "../src/packages/UnruggablePackageResolver.sol";
import {Namespace} from "../src/packages/PackageRequests.sol";

/// @notice Deploys UnruggablePackageResolver on Ethereum mainnet. The verifier is verifiers[0] of
///         deployments/mainnet.json (written by DeployVerifiers; override with env MAINNET_DEPLOYMENT),
///         the namespaces (label -> Arbitrum registry) come from script/packages.json (override with
///         env PACKAGES_CONFIG). Placeholders (zero addresses) are refused. Dry runs write
///         deployments/mainnet.packages.dryrun.json.
///
///   forge script script/DeployPackageResolver.s.sol --rpc-url $RPC_URL_MAINNET --account <keystore> --broadcast
contract DeployPackageResolver is Script {
    using stdJson for string;

    function run() external {
        string memory cfg = vm.envOr("PACKAGES_CONFIG", string("/script/packages.json"));
        string memory dep = vm.envOr("MAINNET_DEPLOYMENT", string("/deployments/mainnet.json"));
        vm.startBroadcast();
        UnruggablePackageResolver r = deploy(cfg, dep);
        vm.stopBroadcast();

        string memory o = "deployment";
        vm.serializeAddress(o, "verifier", address(r.verifier()));
        vm.writeJson(vm.serializeAddress(o, "resolver", address(r)), _deploymentPath());
    }

    function deploy(string memory configPath, string memory verifierDeploymentPath)
        public
        returns (UnruggablePackageResolver)
    {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), configPath));
        address verifier = vm.readFile(string.concat(vm.projectRoot(), verifierDeploymentPath)).readAddressArray(
            ".verifiers"
        )[0];
        require(verifier != address(0), "DeployPackageResolver: verifier missing in deployments/mainnet.json");

        uint256 n;
        while (json.keyExists(_path(n))) ++n;
        require(n != 0, "DeployPackageResolver: no namespaces");
        Namespace[] memory ns = new Namespace[](n);
        for (uint256 i; i < n; ++i) {
            ns[i].label = json.readString(string.concat(_path(i), ".label"));
            ns[i].registry = json.readAddress(string.concat(_path(i), ".registry"));
            require(
                ns[i].registry != address(0),
                "DeployPackageResolver: registry is a placeholder; fill in script/packages.json"
            );
        }
        return new UnruggablePackageResolver(IGatewayVerifier(verifier), ns);
    }

    function _path(uint256 i) private pure returns (string memory) {
        return string.concat("$.mainnet.namespaces[", vm.toString(i), "]");
    }

    function _deploymentPath() internal view returns (string memory) {
        bool live = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.isContext(VmSafe.ForgeContext.ScriptResume);
        return string.concat(vm.projectRoot(), "/deployments/mainnet.packages", live ? ".json" : ".dryrun.json");
    }
}
