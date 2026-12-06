// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {UnruggableEnsResolver} from "../src/UnruggableEnsResolver.sol";
import {Chain as ResolverChain} from "../src/ResolverTypes.sol";
import {ChainsConfig} from "./ChainsConfig.sol";

/// @notice Deploys UnruggableEnsResolver for one L1 using verifiers from deployments/<l1>.json
///         (written by DeployVerifiers) and the root registry and enabled L2s from script/chains.json.
///         chainKey i = i-th enabled L2. The chain table is immutable: enabling another L2 later
///         means a new resolver deployment.
///
///         The resolver links the external library `EnsV2RequestsLinked` (stateless, no owner; it keeps the
///         resolver under EIP-170). forge deploys it in the same run: one CREATE2 transaction through the
///         deterministic deployment proxy (so its address is the same on every chain), before the resolver,
///         whose bytecode it links. The simulation lists both; `libraries` in broadcast/…/run-latest.json
///         records the linked address.
///
///   L1=sepolia forge script script/DeployEnsResolver.s.sol --rpc-url $RPC --account <keystore> --broadcast
contract DeployEnsResolver is Script {
    using stdJson for string;

    function run() external {
        string memory l1 = vm.envOr("L1", string(""));
        require(bytes(l1).length != 0, "DeployEnsResolver: set L1 (mainnet or sepolia) explicitly");
        bytes32 l1Hash = keccak256(bytes(l1));
        require(l1Hash == keccak256("mainnet") || l1Hash == keccak256("sepolia"), "DeployEnsResolver: unknown L1");
        require(
            block.chainid == (l1Hash == keccak256("mainnet") ? 1 : 11155111),
            "DeployEnsResolver: L1 does not match the RPC's chain id"
        );
        string memory path = _deploymentPath(l1);
        address[] memory v = vm.readFile(path).readAddressArray(".verifiers");
        vm.startBroadcast();
        UnruggableEnsResolver r = deploy(l1, v);
        vm.stopBroadcast();

        string memory o = "deployment";
        vm.serializeAddress(o, "verifiers", v);
        vm.writeJson(vm.serializeAddress(o, "resolver", address(r)), path);
    }

    function deploy(string memory l1, address[] memory v) public returns (UnruggableEnsResolver) {
        return deploy(l1, v, "/script/chains.json");
    }

    /// @dev Same as deploy(l1, v), reading parameters from `chainsPath` (relative to the project root).
    function deploy(string memory l1, address[] memory v, string memory chainsPath)
        public
        returns (UnruggableEnsResolver)
    {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), chainsPath));
        string memory base = string.concat("$.", l1);
        require(json.keyExists(base), "DeployEnsResolver: unknown L1");
        address root = json.readAddress(string.concat(base, ".rootRegistry"));
        require(root != address(0), "DeployEnsResolver: rootRegistry is a placeholder; fill in script/chains.json");

        string[] memory paths = ChainsConfig.enabledL2s(json, l1);
        require(v.length == paths.length, "DeployEnsResolver: verifier count != enabled L2s");
        ResolverChain[] memory chains = new ResolverChain[](paths.length);
        for (uint256 i; i < paths.length; ++i) {
            require(v[i] != address(0), "DeployEnsResolver: missing verifier");
            chains[i] = ResolverChain({
                chainId: uint64(json.readUint(string.concat(paths[i], ".chainId"))), verifier: IGatewayVerifier(v[i])
            });
        }
        return new UnruggableEnsResolver(IRegistry(root), chains);
    }

    /// @dev deployments/<l1>.json only for a real broadcast; dry runs write deployments/<l1>.dryrun.json
    ///      so simulated addresses are never mistaken for deployed ones.
    function _deploymentPath(string memory l1) internal view returns (string memory) {
        bool live = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.isContext(VmSafe.ForgeContext.ScriptResume);
        return string.concat(vm.projectRoot(), "/deployments/", l1, live ? ".json" : ".dryrun.json");
    }
}
