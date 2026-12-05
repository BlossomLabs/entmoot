// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {PermissionedRegistry} from "@ensv2/registry/PermissionedRegistry.sol";
import {LabelStore} from "@ensv2/utils/LabelStore.sol";
import {ILabelStore} from "@ensv2/utils/interfaces/ILabelStore.sol";
import {IContractNamer} from "@ensv2/reverse-registrar/interfaces/IContractNamer.sol";
import {L2Registry} from "@durin/L2Registry.sol";
import {L2RegistryFactory} from "@durin/L2RegistryFactory.sol";
import {EthVerifierHooks} from "@unruggable/gateways/eth/EthVerifierHooks.sol";
import {SelfVerifier} from "@unruggable/gateways/SelfVerifier.sol";

contract SmokeTest is Test {
    function test_depsCompileAndDeploy() public {
        ILabelStore store = new LabelStore(IContractNamer(address(0)));
        PermissionedRegistry reg = new PermissionedRegistry(store, address(this), 0);
        assertTrue(address(reg) != address(0));

        L2RegistryFactory factory = new L2RegistryFactory(address(new L2Registry()));
        vm.prank(makeAddr("admin")); // admin receives the base-node ERC721, so must be an EOA
        address registry = factory.deployRegistry("example.eth");
        bytes32 node = NameCoder.namehash(NameCoder.encode("example.eth"), 0);
        assertEq(L2Registry(registry).baseNode(), node);
        // pins the storage slot the resolver reads via proofs
        assertEq(vm.load(registry, bytes32(uint256(11))), node);

        EthVerifierHooks hooks = new EthVerifierHooks();
        SelfVerifier verifier = new SelfVerifier(new string[](0), 1, hooks);
        assertTrue(address(verifier) != address(0));
    }
}
