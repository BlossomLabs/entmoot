// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {DeployReviews} from "../../script/DeployReviews.s.sol";
import {ReviewRegistry} from "../../src/reviews/ReviewRegistry.sol";
import {BountyPool} from "../../src/reviews/BountyPool.sol";

contract DeployReviewsTest is Test {
    using stdJson for string;

    string constant OK = "/test/fixtures/reviews-test.json";
    string constant PLACEHOLDER = "/test/fixtures/reviews-placeholder.json";
    address constant OWNER = 0x00000000000000000000000000000000000000A1;
    address constant IDENTITY = 0x00000000000000000000000000000000000081D0;
    address constant REPUTATION = 0x00000000000000000000000000000000000081E0;
    address constant USDC = 0x00000000000000000000000000000000000000C0;

    function test_deploysBothWithConfiguredAddresses_notOwner() public {
        DeployReviews d = new DeployReviews();
        (ReviewRegistry r, BountyPool p, bool configured) = d.deploy(OK, address(0xB0B));
        assertFalse(configured);
        assertEq(address(r.identity()), IDENTITY);
        assertEq(p.owner(), OWNER);
        assertEq(address(p.reviews()), address(r));
        assertEq(address(p.reputation()), REPUTATION);
        assertEq(address(p.usdc()), USDC);
        // nothing configured: the Safe does it
        assertEq(p.cap(BountyPool.Severity.Critical), 0);
    }

    function test_ownerBroadcasterSetsCapsAndApprovals() public {
        // place the script at the owner address so its own calls to the pool are owner calls
        deployCodeTo("DeployReviews.s.sol:DeployReviews", OWNER);
        DeployReviews d = DeployReviews(OWNER);
        (, BountyPool p, bool configured) = d.deploy(OK, OWNER);
        assertTrue(configured);
        assertEq(p.cap(BountyPool.Severity.Critical), 30_000_000);
        assertEq(p.cap(BountyPool.Severity.High), 10_000_000);
        assertEq(p.cap(BountyPool.Severity.Medium), 3_000_000);
        assertTrue(p.isApproved(7));
        assertTrue(p.isApproved(9));
        assertFalse(p.isApproved(8));
    }

    function test_safeBatchJson() public {
        DeployReviews d = new DeployReviews();
        DeployReviews.Config memory c;
        c.reviewers = new uint256[](1);
        c.reviewers[0] = 7;
        c.caps = [uint256(3_000_000), 10_000_000, 30_000_000];
        string memory j = d.safeBatch(address(0xBEEF), c);
        assertEq(j.readString(".version"), "1.0");
        assertEq(j.readString(".chainId"), "31337");
        assertEq(j.readString(".transactions[0].contractMethod.name"), "setCap");
        assertEq(j.readString(".transactions[0].contractInputsValues.severity"), "2");
        assertEq(j.readString(".transactions[0].contractInputsValues.amount"), "30000000");
        assertEq(j.readString(".transactions[2].contractInputsValues.amount"), "3000000");
        assertEq(j.readString(".transactions[3].contractMethod.name"), "approveReviewer");
        assertEq(j.readString(".transactions[3].contractInputsValues.agentId"), "7");
        assertEq(j.readAddress(".transactions[3].to"), address(0xBEEF));
    }

    function test_refusesPlaceholderOwner() public {
        DeployReviews d = new DeployReviews();
        vm.expectRevert(bytes("DeployReviews: owner is a placeholder; fill in script/reviews.json"));
        d.deploy(PLACEHOLDER, address(this));
    }

    function test_runRefusesOtherChains() public {
        vm.setEnv("REVIEWS_CONFIG", OK);
        uint256[3] memory wrong = [uint256(1), 10, 421614];
        for (uint256 i; i < wrong.length; i++) {
            vm.chainId(wrong[i]);
            DeployReviews d = new DeployReviews();
            vm.expectRevert(bytes("DeployReviews: chain must be Arbitrum One (42161) or a local anvil (31337)"));
            d.run();
        }
    }

    function test_shippedConfigDeploysWithConfiguredOwnerAndDependencies() public {
        string memory j = vm.readFile(string.concat(vm.projectRoot(), "/script/reviews.json"));
        DeployReviews d = new DeployReviews();
        (ReviewRegistry r, BountyPool p,) = d.deploy("/script/reviews.json", address(this));
        assertEq(p.owner(), j.readAddress(".arbitrum.owner"));
        assertEq(address(r.identity()), j.readAddress(".arbitrum.identity"));
        assertEq(address(p.reputation()), j.readAddress(".arbitrum.reputation"));
        assertEq(address(p.usdc()), j.readAddress(".arbitrum.usdc"));
        assertEq(address(p.reviews()), address(r));
    }
}
