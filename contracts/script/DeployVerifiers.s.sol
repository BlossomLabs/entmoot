// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IVerifierHooks} from "@unruggable/gateways/IVerifierHooks.sol";
import {EthVerifierHooks} from "@unruggable/gateways/eth/EthVerifierHooks.sol";
import {OPFaultVerifier} from "@unruggable/gateways/op/OPFaultVerifier.sol";
import {OPFaultGameFinder} from "@unruggable/gateways/op/OPFaultGameFinder.sol";
import {IOPFaultGameFinder, IAnchorStateRegistry, OPFaultParams} from "@unruggable/gateways/op/OPInterfaces.sol";
import {ArbitrumVerifier} from "@unruggable/gateways/arbitrum/ArbitrumVerifier.sol";
import {ChainsConfig} from "./ChainsConfig.sol";

/// @notice Deploys our own ownerless Unruggable verifiers for the ENABLED L2s of one L1, in chains.json
///         order (that order is the resolver's chainKey order). Parameters come from script/chains.json;
///         gateway URLs from env GATEWAY_URL_<CHAIN>. Every verifier calls renounceOwnership() in the
///         same script, freezing URLs and params.
///
///   L1=sepolia forge script script/DeployVerifiers.s.sol --rpc-url $RPC --account <keystore> --broadcast
contract DeployVerifiers is Script {
    using stdJson for string;

    function run() external {
        string memory l1 = vm.envOr("L1", string("sepolia"));
        vm.startBroadcast();
        address[] memory v = deploy(l1);
        vm.stopBroadcast();
        _write(l1, v);
    }

    /// @dev Deploys without broadcasting; usable in-process (fork tests). Returns one verifier per
    ///      enabled L2, index = chainKey.
    function deploy(string memory l1) public returns (address[] memory v) {
        return deploy(l1, "/script/chains.json");
    }

    /// @dev Same as deploy(l1), reading parameters from `chainsPath` (relative to the project root).
    function deploy(string memory l1, string memory chainsPath) public returns (address[] memory v) {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), chainsPath));
        string memory base = string.concat("$.", l1);
        require(json.keyExists(base), "DeployVerifiers: unknown L1");
        require(
            json.readAddress(string.concat(base, ".rootRegistry")) != address(0),
            "DeployVerifiers: rootRegistry is a placeholder; fill in script/chains.json"
        );

        string[] memory paths = ChainsConfig.enabledL2s(json, l1);
        v = new address[](paths.length);
        EthVerifierHooks hooks = new EthVerifierHooks();
        OPFaultGameFinder finder; // deployed only if an OP chain is enabled

        for (uint256 i; i < paths.length; ++i) {
            string memory p = paths[i];
            string[] memory urls = new string[](1);
            urls[0] = _gatewayUrl(json.readString(string.concat(p, ".gatewayEnv")));
            uint256 window = json.readUint(string.concat(p, ".window"));
            uint256 minAge = json.readUint(string.concat(p, ".minAge"));
            address rollup = json.readAddress(string.concat(p, ".rollupAddress"));
            bytes32 kind = keccak256(bytes(json.readString(string.concat(p, ".kind"))));

            if (kind == keccak256("op-fault")) {
                if (address(finder) == address(0)) finder = new OPFaultGameFinder();
                OPFaultVerifier op = new OPFaultVerifier(
                    urls,
                    window,
                    IVerifierHooks(address(hooks)),
                    IOPFaultGameFinder(address(finder)),
                    OPFaultParams({
                        asr: IAnchorStateRegistry(rollup),
                        minAgeSec: minAge,
                        allowedGameTypes: new uint256[](0),
                        allowedProposers: new address[](0)
                    })
                );
                op.renounceOwnership();
                v[i] = address(op);
            } else if (kind == keccak256("arb-bold")) {
                ArbitrumVerifier arb =
                    new ArbitrumVerifier(urls, window, IVerifierHooks(address(hooks)), rollup, minAge, true);
                arb.renounceOwnership();
                v[i] = address(arb);
            } else {
                revert("DeployVerifiers: unknown kind");
            }
        }
    }

    function _gatewayUrl(string memory envKey) internal view returns (string memory url) {
        url = vm.envOr(envKey, string(""));
        require(bytes(url).length != 0, string.concat("DeployVerifiers: env ", envKey, " is unset"));
    }

    function _write(string memory l1, address[] memory v) internal {
        string memory o = "deployment";
        vm.serializeAddress(o, "verifiers", v);
        string memory out = vm.serializeAddress(o, "resolver", address(0));
        vm.writeJson(out, _deploymentPath(l1));
    }

    /// @dev deployments/<l1>.json only for a real broadcast; dry runs write deployments/<l1>.dryrun.json
    ///      so simulated addresses are never mistaken for deployed ones.
    function _deploymentPath(string memory l1) internal view returns (string memory) {
        bool live = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.isContext(VmSafe.ForgeContext.ScriptResume);
        return string.concat(vm.projectRoot(), "/deployments/", l1, live ? ".json" : ".dryrun.json");
    }
}
