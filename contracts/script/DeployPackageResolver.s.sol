// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {UnruggablePackageResolver} from "../src/packages/UnruggablePackageResolver.sol";
import {Namespace} from "../src/packages/PackageRequests.sol";
import {ChainsConfig} from "./ChainsConfig.sol";

/// @notice Deploys UnruggablePackageResolver on Ethereum mainnet. The verifier is the Arbitrum entry of
///         deployments/mainnet.json `verifiers` (written by DeployVerifiers; override with env
///         MAINNET_DEPLOYMENT): its index is the position of the enabled `arb` L2 among the enabled
///         mainnet L2s of script/chains.json (override with env CHAINS_CONFIG),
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
        string memory chains = vm.envOr("CHAINS_CONFIG", string("/script/chains.json"));
        vm.startBroadcast();
        UnruggablePackageResolver r = deploy(cfg, dep, chains);
        vm.stopBroadcast();

        string memory o = "deployment";
        vm.serializeAddress(o, "verifier", address(r.verifier()));
        vm.writeJson(vm.serializeAddress(o, "resolver", address(r)), _deploymentPath());
    }

    function deploy(string memory configPath, string memory verifierDeploymentPath)
        public
        returns (UnruggablePackageResolver)
    {
        return deploy(configPath, verifierDeploymentPath, "/script/chains.json");
    }

    function deploy(string memory configPath, string memory verifierDeploymentPath, string memory chainsPath)
        public
        returns (UnruggablePackageResolver)
    {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), configPath));
        address verifier = _arbVerifier(verifierDeploymentPath, chainsPath);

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

    /// @dev DeployVerifiers writes one verifier per enabled mainnet L2, in chains.json order.
    function _arbVerifier(string memory verifierDeploymentPath, string memory chainsPath)
        private
        view
        returns (address verifier)
    {
        string memory chains = vm.readFile(string.concat(vm.projectRoot(), chainsPath));
        string[] memory l2s = ChainsConfig.enabledL2s(chains, "mainnet");
        uint256 idx = type(uint256).max;
        for (uint256 i; i < l2s.length; ++i) {
            if (keccak256(bytes(chains.readString(string.concat(l2s[i], ".name")))) == keccak256("arb")) idx = i;
        }
        require(idx != type(uint256).max, "DeployPackageResolver: arb is not an enabled mainnet L2 in chains.json");
        address[] memory vs =
            vm.readFile(string.concat(vm.projectRoot(), verifierDeploymentPath)).readAddressArray(".verifiers");
        require(vs.length != 0, "DeployPackageResolver: no verifiers in deployments/mainnet.json");
        require(idx < vs.length, "DeployPackageResolver: no arb verifier in deployments/mainnet.json");
        verifier = vs[idx];
        require(verifier != address(0), "DeployPackageResolver: verifier missing in deployments/mainnet.json");
    }

    function _path(uint256 i) private pure returns (string memory) {
        return string.concat("$.mainnet.namespaces[", vm.toString(i), "]");
    }

    function _deploymentPath() internal view returns (string memory) {
        bool live = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.isContext(VmSafe.ForgeContext.ScriptResume);
        return string.concat(vm.projectRoot(), "/deployments/mainnet.packages", live ? ".json" : ".dryrun.json");
    }
}
