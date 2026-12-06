// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test, console} from "forge-std/Test.sol";
import {ReviewRegistry} from "../../src/reviews/ReviewRegistry.sol";
import {IIdentityRegistry} from "../../src/reviews/IERC8004.sol";
import {MockIdentity} from "./mocks/MockIdentity.sol";

contract ReviewRegistryTest is Test {
    ReviewRegistry reg;
    MockIdentity id;
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    bytes ch = hex"e301017012201234";
    string uri = "ipfs://report";

    event Attested(
        bytes32 indexed releaseHash, uint256 indexed agentId, ReviewRegistry.Verdict verdict, string reportURI, bytes contenthash
    );

    function setUp() public {
        id = new MockIdentity();
        reg = new ReviewRegistry(IIdentityRegistry(address(id)));
        id.setAgent(1, alice);
        id.setAgent(2, bob);
    }

    function test_attest_stores() public {
        vm.warp(1234);
        bytes32 h = keccak256(ch);
        vm.expectEmit(true, true, false, true, address(reg));
        emit Attested(h, 1, ReviewRegistry.Verdict.Problems, uri, ch);
        vm.prank(alice);
        reg.attest(ch, 1, ReviewRegistry.Verdict.Problems, uri);
        ReviewRegistry.Attestation memory a = reg.attestation(h, 1);
        assertEq(a.agentId, 1);
        assertEq(uint8(a.verdict), uint8(ReviewRegistry.Verdict.Problems));
        assertEq(a.timestamp, 1234);
        assertEq(a.reportURI, uri);
    }

    function test_attest_operatorAllowed() public {
        id.setOperator(1, bob, true);
        vm.prank(bob);
        reg.attest(ch, 1, ReviewRegistry.Verdict.Pass, uri);
    }

    function test_attest_notAgent() public {
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(ReviewRegistry.NotAgent.selector, 1));
        reg.attest(ch, 1, ReviewRegistry.Verdict.Pass, uri);
    }

    /// Unknown agentId: the identity registry's own ERC721NonexistentToken error bubbles up.
    function test_attest_unknownAgent() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MockIdentity.ERC721NonexistentToken.selector, 99));
        reg.attest(ch, 99, ReviewRegistry.Verdict.Pass, uri);
    }

    function test_attest_twice() public {
        vm.startPrank(alice);
        reg.attest(ch, 1, ReviewRegistry.Verdict.Pass, uri);
        vm.expectRevert(abi.encodeWithSelector(ReviewRegistry.AlreadyAttested.selector, keccak256(ch), 1));
        reg.attest(ch, 1, ReviewRegistry.Verdict.Problems, "ipfs://other");
        vm.stopPrank();
        assertEq(uint8(reg.attestation(keccak256(ch), 1).verdict), uint8(ReviewRegistry.Verdict.Pass));
    }

    function test_attest_twoReviewers() public {
        vm.prank(bob);
        reg.attest(ch, 2, ReviewRegistry.Verdict.Pass, uri);
        vm.prank(alice);
        reg.attest(ch, 1, ReviewRegistry.Verdict.Problems, uri);
        uint256[] memory r = reg.reviewersOf(keccak256(ch));
        assertEq(r.length, 2);
        assertEq(r[0], 2);
        assertEq(r[1], 1);
    }

    function test_attest_emptyInputs() public {
        vm.startPrank(alice);
        vm.expectRevert(ReviewRegistry.EmptyContenthash.selector);
        reg.attest("", 1, ReviewRegistry.Verdict.Pass, uri);
        vm.expectRevert(ReviewRegistry.EmptyReportURI.selector);
        reg.attest(ch, 1, ReviewRegistry.Verdict.Pass, "");
        vm.stopPrank();
    }

    function test_releaseHash() public {
        vm.prank(alice);
        bytes32 h = reg.attest(ch, 1, ReviewRegistry.Verdict.Pass, uri);
        assertEq(h, keccak256(ch));
    }

    function test_attestation_noneIsZero() public view {
        assertEq(reg.attestation(keccak256(ch), 1).timestamp, 0);
    }
}

/// Arbitrum One fork against the real ERC-8004 Identity registry. Skipped unless RPC_URL_ARB is set.
contract ReviewRegistryForkTest is Test {
    address constant IDENTITY = 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432;

    function test_fork_realIdentity() public {
        string memory rpc = vm.envOr("RPC_URL_ARB", string(""));
        if (bytes(rpc).length == 0) {
            console.log("RPC_URL_ARB not set: skipping Arbitrum fork test");
            vm.skip(true);
        }
        vm.createSelectFork(rpc);
        ReviewRegistry reg = new ReviewRegistry(IIdentityRegistry(IDENTITY));
        address agent = makeAddr("freshAgent");
        address other = makeAddr("other");

        vm.prank(agent);
        (bool ok, bytes memory ret) = IDENTITY.call(abi.encodeWithSignature("register(string)", "ipfs://x"));
        require(ok, "register failed");
        uint256 agentId = abi.decode(ret, (uint256));

        bytes memory ch = hex"e301017012201234";
        vm.prank(other);
        vm.expectRevert(abi.encodeWithSelector(ReviewRegistry.NotAgent.selector, agentId));
        reg.attest(ch, agentId, ReviewRegistry.Verdict.Pass, "ipfs://r");

        vm.prank(agent);
        reg.attest(ch, agentId, ReviewRegistry.Verdict.Pass, "ipfs://r");
        assertGt(reg.attestation(keccak256(ch), agentId).timestamp, 0);
    }
}
