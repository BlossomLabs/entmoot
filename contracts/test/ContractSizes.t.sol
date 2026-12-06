// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {LabelStore} from "@ensv2/utils/LabelStore.sol";
import {IContractNamer} from "@ensv2/reverse-registrar/interfaces/IContractNamer.sol";
import {UnruggableEnsResolver} from "../src/UnruggableEnsResolver.sol";
import {Chain as ResolverChain} from "../src/ResolverTypes.sol";
import {FixedPermissionedResolver} from "../src/l2/FixedPermissionedResolver.sol";
import {L2NamesFactory} from "../src/l2/L2NamesFactory.sol";
import {PackageController} from "../src/l2/PackageController.sol";
import {NamesController} from "../src/l2/NamesController.sol";
import {ReviewRegistry} from "../src/reviews/ReviewRegistry.sol";
import {BountyPool} from "../src/reviews/BountyPool.sol";
import {IIdentityRegistry, IReputationRegistry} from "../src/reviews/IERC8004.sol";

/// @notice Every contract we deploy fits EIP-170 (runtime code <= 24,576 bytes), measured on the deployed
///         (library-linked) code.
contract ContractSizesTest is Test {
    uint256 constant EIP170 = 24_576;

    function _check(string memory what, address a) internal view {
        _checkSize(what, a.code.length);
    }

    function _checkSize(string memory what, uint256 size) internal pure {
        assertGt(size, 0, what);
        assertLe(size, EIP170, what);
    }

    function test_deployableContractsFitEip170() public {
        _check("UnruggableEnsResolver", address(new UnruggableEnsResolver(IRegistry(address(1)), new ResolverChain[](0))));
        // the library the resolver links (its artifact's runtime code: same length as when deployed)
        _checkSize(
            "EnsV2RequestsLinked", vm.getDeployedCode("EnsV2RequestsLinked.sol:EnsV2RequestsLinked").length
        );

        FixedPermissionedResolver impl = new FixedPermissionedResolver(makeAddr("namer"));
        _check("FixedPermissionedResolver", address(impl));
        L2NamesFactory factory = new L2NamesFactory(new LabelStore(IContractNamer(makeAddr("namer"))), address(impl));
        _check("L2NamesFactory", address(factory));
        address[] memory admins = new address[](1);
        admins[0] = makeAddr("admin");
        _check("PackageController", address(new PackageController(factory, hex"03646e700365746800", admins)));
        _check(
            "NamesController",
            address(new NamesController(factory, hex"076578616d706c650365746800", admins, makeAddr("apex")))
        );

        ReviewRegistry reviews = new ReviewRegistry(IIdentityRegistry(makeAddr("identity")));
        _check("ReviewRegistry", address(reviews));
        _check(
            "BountyPool",
            address(
                new BountyPool(
                    makeAddr("owner"), IERC20(makeAddr("usdc")), reviews, IReputationRegistry(makeAddr("reputation"))
                )
            )
        );
    }
}
