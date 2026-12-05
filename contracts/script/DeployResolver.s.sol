// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {UnruggableDurinResolver} from "../src/UnruggableDurinResolver.sol";
import {Chain as ResolverChain} from "../src/ResolverTypes.sol";
import {ChainsConfig} from "./ChainsConfig.sol";

/// @notice Deploys UnruggableDurinResolver for one L1 using verifiers from deployments/<l1>.json
///         (written by DeployVerifiers) and the root registry and enabled L2s from script/chains.json.
///         chainKey i = i-th enabled L2. The chain table is immutable: enabling another L2 later
///         means a new resolver deployment.
///
///   L1=sepolia forge script script/DeployResolver.s.sol --rpc-url $RPC --account <keystore> --broadcast
contract DeployResolver is Script {
    using stdJson for string;

    function run() external {
        string memory l1 = vm.envOr("L1", string("sepolia"));
        string memory path = _deploymentPath(l1);
        address[] memory v = vm.readFile(path).readAddressArray(".verifiers");
        vm.startBroadcast();
        UnruggableDurinResolver r = deploy(l1, v);
        vm.stopBroadcast();

        string memory o = "deployment";
        vm.serializeAddress(o, "verifiers", v);
        vm.writeJson(vm.serializeAddress(o, "resolver", address(r)), path);
    }

    function deploy(string memory l1, address[] memory v) public returns (UnruggableDurinResolver) {
        return deploy(l1, v, "/script/chains.json");
    }

    /// @dev Same as deploy(l1, v), reading parameters from `chainsPath` (relative to the project root).
    function deploy(string memory l1, address[] memory v, string memory chainsPath)
        public
        returns (UnruggableDurinResolver)
    {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), chainsPath));
        string memory base = string.concat("$.", l1);
        require(json.keyExists(base), "DeployResolver: unknown L1");
        address root = json.readAddress(string.concat(base, ".rootRegistry"));
        require(root != address(0), "DeployResolver: rootRegistry is a placeholder; fill in script/chains.json");

        string[] memory paths = ChainsConfig.enabledL2s(json, l1);
        require(v.length == paths.length, "DeployResolver: verifier count != enabled L2s");
        ResolverChain[] memory chains = new ResolverChain[](paths.length);
        for (uint256 i; i < paths.length; ++i) {
            require(v[i] != address(0), "DeployResolver: missing verifier");
            chains[i] = ResolverChain({
                chainId: uint64(json.readUint(string.concat(paths[i], ".chainId"))),
                verifier: IGatewayVerifier(v[i])
            });
        }
        return new UnruggableDurinResolver(IRegistry(root), chains);
    }

    /// @dev deployments/<l1>.json only for a real broadcast; dry runs write deployments/<l1>.dryrun.json
    ///      so simulated addresses are never mistaken for deployed ones.
    function _deploymentPath(string memory l1) internal view returns (string memory) {
        bool live = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.isContext(VmSafe.ForgeContext.ScriptResume);
        return string.concat(vm.projectRoot(), "/deployments/", l1, live ? ".json" : ".dryrun.json");
    }
}
