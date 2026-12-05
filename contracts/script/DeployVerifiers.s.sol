// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IVerifierHooks} from "@unruggable/gateways/IVerifierHooks.sol";
import {EthVerifierHooks} from "@unruggable/gateways/eth/EthVerifierHooks.sol";
import {OPFaultVerifier} from "@unruggable/gateways/op/OPFaultVerifier.sol";
import {OPFaultGameFinder} from "@unruggable/gateways/op/OPFaultGameFinder.sol";
import {IOPFaultGameFinder, IAnchorStateRegistry, OPFaultParams} from "@unruggable/gateways/op/OPInterfaces.sol";
import {ArbitrumVerifier} from "@unruggable/gateways/arbitrum/ArbitrumVerifier.sol";

/// @notice Deploys our own ownerless Unruggable verifiers (OP fault-proof + Arbitrum BoLD) for one L1.
///         Parameters come from script/chains.json; gateway URLs from env GATEWAY_URL_<CHAIN>.
///         Every verifier calls renounceOwnership() in the same script, freezing URLs and params.
///
///   L1=sepolia forge script script/DeployVerifiers.s.sol --rpc-url $RPC --account <keystore> --broadcast
contract DeployVerifiers is Script {
    using stdJson for string;

    function run() external {
        string memory l1 = vm.envOr("L1", string("sepolia"));
        vm.startBroadcast();
        address[2] memory v = deploy(l1);
        vm.stopBroadcast();
        _write(l1, v);
    }

    /// @dev Deploys without broadcasting; usable in-process (fork tests). Returns [OP, Arbitrum] verifiers.
    function deploy(string memory l1) public returns (address[2] memory v) {
        return deploy(l1, "/script/chains.json");
    }

    /// @dev Same as deploy(l1), reading parameters from `chainsPath` (relative to the project root).
    function deploy(string memory l1, string memory chainsPath) public returns (address[2] memory v) {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), chainsPath));
        string memory base = string.concat("$.", l1);
        require(json.keyExists(base), "DeployVerifiers: unknown L1");

        require(
            json.readAddress(string.concat(base, ".rootRegistry")) != address(0),
            "DeployVerifiers: rootRegistry is a placeholder; fill in script/chains.json"
        );

        EthVerifierHooks hooks = new EthVerifierHooks();
        OPFaultGameFinder finder = new OPFaultGameFinder();

        // chainKey order: index 0 = OP, 1 = Arbitrum
        for (uint256 i; i < 2; ++i) {
            string memory p = string.concat(base, ".l2[", vm.toString(i), "]");
            require(json.readUint(string.concat(p, ".chainKey")) == i, "DeployVerifiers: chainKey order");
            string[] memory urls = new string[](1);
            urls[0] = _gatewayUrl(json.readString(string.concat(p, ".gatewayEnv")));
            uint256 window = json.readUint(string.concat(p, ".window"));
            uint256 minAge = json.readUint(string.concat(p, ".minAge"));
            address rollup = json.readAddress(string.concat(p, ".rollupAddress"));
            string memory kind = json.readString(string.concat(p, ".kind"));

            if (keccak256(bytes(kind)) == keccak256("op-fault")) {
                require(i == 0, "DeployVerifiers: op-fault must be chainKey 0");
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
                v[0] = address(op);
            } else if (keccak256(bytes(kind)) == keccak256("arb-bold")) {
                require(i == 1, "DeployVerifiers: arb-bold must be chainKey 1");
                ArbitrumVerifier arb =
                    new ArbitrumVerifier(urls, window, IVerifierHooks(address(hooks)), rollup, minAge, true);
                arb.renounceOwnership();
                v[1] = address(arb);
            } else {
                revert("DeployVerifiers: unknown kind");
            }
        }
    }

    function _gatewayUrl(string memory envKey) internal view returns (string memory url) {
        url = vm.envOr(envKey, string(""));
        require(bytes(url).length != 0, string.concat("DeployVerifiers: env ", envKey, " is unset"));
    }

    function _write(string memory l1, address[2] memory v) internal {
        string memory o = "deployment";
        vm.serializeAddress(o, "opVerifier", v[0]);
        vm.serializeAddress(o, "arbVerifier", v[1]);
        string memory out = vm.serializeAddress(o, "resolver", address(0));
        vm.writeJson(out, string.concat(vm.projectRoot(), "/deployments/", l1, ".json"));
    }
}
