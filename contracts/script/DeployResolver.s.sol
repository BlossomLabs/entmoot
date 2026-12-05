// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {UnruggableDurinResolver} from "../src/UnruggableDurinResolver.sol";
import {Chain as ResolverChain} from "../src/ResolverTypes.sol";

/// @notice Deploys UnruggableDurinResolver for one L1 using verifiers from deployments/<l1>.json
///         (written by DeployVerifiers) and the root registry from script/chains.json.
///
///   L1=sepolia forge script script/DeployResolver.s.sol --rpc-url $RPC --account <keystore> --broadcast
contract DeployResolver is Script {
    using stdJson for string;

    function run() external {
        string memory l1 = vm.envOr("L1", string("sepolia"));
        string memory path = string.concat(vm.projectRoot(), "/deployments/", l1, ".json");
        string memory dep = vm.readFile(path);
        address[2] memory v = [dep.readAddress(".opVerifier"), dep.readAddress(".arbVerifier")];
        vm.startBroadcast();
        UnruggableDurinResolver r = deploy(l1, v);
        vm.stopBroadcast();

        string memory o = "deployment";
        vm.serializeAddress(o, "opVerifier", v[0]);
        vm.serializeAddress(o, "arbVerifier", v[1]);
        vm.writeJson(vm.serializeAddress(o, "resolver", address(r)), path);
    }

    function deploy(string memory l1, address[2] memory v) public returns (UnruggableDurinResolver) {
        return deploy(l1, v, "/script/chains.json");
    }

    /// @dev Same as deploy(l1, v), reading parameters from `chainsPath` (relative to the project root).
    function deploy(string memory l1, address[2] memory v, string memory chainsPath)
        public
        returns (UnruggableDurinResolver)
    {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), chainsPath));
        string memory base = string.concat("$.", l1);
        require(json.keyExists(base), "DeployResolver: unknown L1");
        address root = json.readAddress(string.concat(base, ".rootRegistry"));
        require(root != address(0), "DeployResolver: rootRegistry is a placeholder; fill in script/chains.json");
        require(v[0] != address(0) && v[1] != address(0), "DeployResolver: missing verifier");

        ResolverChain[] memory chains = new ResolverChain[](2);
        for (uint256 i; i < 2; ++i) {
            string memory p = string.concat(base, ".l2[", vm.toString(i), "]");
            require(json.readUint(string.concat(p, ".chainKey")) == i, "DeployResolver: chainKey order");
            chains[i] = ResolverChain({chainId: uint64(json.readUint(string.concat(p, ".chainId"))), verifier: IGatewayVerifier(v[i])});
        }
        return new UnruggableDurinResolver(IRegistry(root), chains);
    }
}
