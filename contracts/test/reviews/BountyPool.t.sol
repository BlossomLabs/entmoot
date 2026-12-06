// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {BountyPool} from "../../src/reviews/BountyPool.sol";
import {ReviewRegistry} from "../../src/reviews/ReviewRegistry.sol";
import {IIdentityRegistry, IReputationRegistry} from "../../src/reviews/IERC8004.sol";
import {MockIdentity} from "./mocks/MockIdentity.sol";
import {MockReputation} from "./mocks/MockReputation.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";

contract BountyPoolTest is Test {
    BountyPool pool;
    ReviewRegistry reg;
    MockIdentity id;
    MockReputation rep;
    MockUSDC usdc;

    address safe = makeAddr("safe");
    address alice = makeAddr("alice"); // agent 1
    address bob = makeAddr("bob"); // agent 2
    address carol = makeAddr("carol"); // agent 3
    address hunter = makeAddr("hunter");
    address funder = makeAddr("funder");

    bytes ch = hex"e301017012201234";
    bytes ch2 = hex"e301017012205678";
    bytes32 rh;
    bytes32 rh2;
    bytes32 ev = keccak256("evidence");

    uint256 constant T0 = 1_000_000;
    uint256 constant USDC = 1e6;

    event ReviewerApproval(uint256 indexed agentId, bool approved);
    event ClaimFiled(uint256 indexed claimId, bytes32 indexed releaseHash, address claimant, bytes32 evidenceHash);
    event ClaimAccepted(uint256 indexed claimId, BountyPool.Severity severity, uint256 amount, uint256[] agentIds);
    event ClaimRejected(uint256 indexed claimId, string reasonURI);
    event Closed(bytes32 indexed releaseHash, uint256 indexed agentId);
    event FeedbackFailed(uint256 indexed claimId, uint256 indexed agentId);
    event CloseFeedbackFailed(bytes32 indexed releaseHash, uint256 indexed agentId);

    function setUp() public {
        vm.warp(T0);
        id = new MockIdentity();
        rep = new MockReputation();
        usdc = new MockUSDC();
        reg = new ReviewRegistry(IIdentityRegistry(address(id)));
        pool = new BountyPool(safe, IERC20(address(usdc)), reg, IReputationRegistry(address(rep)));
        id.setAgent(1, alice);
        id.setAgent(2, bob);
        id.setAgent(3, carol);
        rh = keccak256(ch);
        rh2 = keccak256(ch2);

        vm.startPrank(safe);
        pool.setCap(BountyPool.Severity.Critical, 30 * USDC);
        pool.setCap(BountyPool.Severity.High, 10 * USDC);
        pool.setCap(BountyPool.Severity.Medium, 3 * USDC);
        vm.stopPrank();

        usdc.mint(funder, 50 * USDC);
        vm.startPrank(funder);
        usdc.approve(address(pool), type(uint256).max);
        pool.fund(50 * USDC);
        vm.stopPrank();
    }

    // ---- helpers ----

    function _approve(uint256 agentId, bool ok) internal {
        vm.prank(safe);
        pool.approveReviewer(agentId, ok);
    }

    function _attest(bytes memory c, uint256 agentId, ReviewRegistry.Verdict v) internal {
        address who = agentId == 1 ? alice : agentId == 2 ? bob : carol;
        vm.prank(who);
        reg.attest(c, agentId, v, string.concat("ipfs://report-", vm.toString(agentId)));
    }

    function _claim(bytes32 r) internal returns (uint256) {
        vm.prank(hunter);
        return pool.claim(r, ev);
    }

    function _ids(uint256 a) internal pure returns (uint256[] memory x) {
        x = new uint256[](1);
        x[0] = a;
    }

    function _ids(uint256 a, uint256 b) internal pure returns (uint256[] memory x) {
        x = new uint256[](2);
        x[0] = a;
        x[1] = b;
    }

    // ---- approval ----

    function test_approveReviewer_onlyOwner() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        pool.approveReviewer(1, true);
    }

    function test_approveReviewer_events_and_isApproved() public {
        assertFalse(pool.isApproved(1));
        vm.expectEmit(true, false, false, true, address(pool));
        emit ReviewerApproval(1, true);
        _approve(1, true);
        assertTrue(pool.isApproved(1));
        vm.expectEmit(true, false, false, true, address(pool));
        emit ReviewerApproval(1, false);
        _approve(1, false);
        assertFalse(pool.isApproved(1));
    }

    /// Chosen behaviour: a call that would not change the approval state reverts.
    function test_approveReviewer_unchangedReverts() public {
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.ApprovalUnchanged.selector, 1, false));
        pool.approveReviewer(1, false);
        _approve(1, true);
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.ApprovalUnchanged.selector, 1, true));
        pool.approveReviewer(1, true);
    }

    // ---- coverage ----

    function test_coverage_approval_intervals() public {
        // attested before any approval: not covered
        _attest(ch2, 1, ReviewRegistry.Verdict.Pass);
        vm.warp(T0 + 5);
        _approve(1, true);
        assertFalse(pool.isCovered(rh2, 1, block.timestamp));

        // attested while approved: covered
        vm.warp(T0 + 10);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        assertTrue(pool.isCovered(rh, 1, block.timestamp));

        // revoked: still covered (not retroactive)
        vm.warp(T0 + 20);
        _approve(1, false);
        assertTrue(pool.isCovered(rh, 1, block.timestamp));

        // attested after revoke: not covered
        vm.warp(T0 + 30);
        bytes memory ch3 = hex"e30101701220aaaa";
        _attest(ch3, 1, ReviewRegistry.Verdict.Pass);
        assertFalse(pool.isCovered(keccak256(ch3), 1, block.timestamp));

        // re-approved: a new attestation is covered, the one made while revoked still isn't
        vm.warp(T0 + 40);
        _approve(1, true);
        vm.warp(T0 + 50);
        bytes memory ch4 = hex"e30101701220bbbb";
        _attest(ch4, 1, ReviewRegistry.Verdict.Pass);
        assertTrue(pool.isCovered(keccak256(ch4), 1, block.timestamp));
        assertFalse(pool.isCovered(keccak256(ch3), 1, block.timestamp));
        assertTrue(pool.isCovered(rh, 1, block.timestamp));
    }

    /// Interval is [from, to): an attestation in the approval block is covered, one in the revocation block isn't.
    function test_coverage_intervalBoundaries() public {
        _approve(1, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        assertTrue(pool.isCovered(rh, 1, block.timestamp));
        vm.warp(T0 + 5);
        _approve(1, false);
        _attest(ch2, 1, ReviewRegistry.Verdict.Pass);
        assertFalse(pool.isCovered(rh2, 1, block.timestamp));
    }

    function test_coverage_problems_notCovered() public {
        _approve(1, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Problems);
        assertFalse(pool.isCovered(rh, 1, block.timestamp));
        vm.prank(hunter);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.NotCovered.selector, rh));
        pool.claim(rh, ev);
    }

    function test_coverage_noAttestation() public {
        _approve(1, true);
        assertFalse(pool.isCovered(rh, 1, block.timestamp));
        vm.prank(hunter);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.NotCovered.selector, rh));
        pool.claim(rh, ev);
    }

    // ---- claims ----

    function test_claim_window() public {
        _approve(1, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        uint256 t = block.timestamp;

        vm.warp(t + 90 days);
        vm.expectEmit(true, true, false, true, address(pool));
        emit ClaimFiled(0, rh, hunter, ev);
        uint256 cid = _claim(rh);
        assertEq(cid, 0);
        assertEq(pool.claimCount(), 1);
        assertEq(pool.pendingClaims(rh), 1);
        BountyPool.Claim memory c = pool.claims(cid);
        assertEq(c.releaseHash, rh);
        assertEq(c.claimant, hunter);
        assertEq(c.evidenceHash, ev);
        assertEq(c.filedAt, t + 90 days);
        assertEq(uint8(c.status), uint8(BountyPool.ClaimStatus.Pending));

        vm.warp(t + 90 days + 1);
        vm.prank(hunter);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.NotCovered.selector, rh));
        pool.claim(rh, ev);

        // filed in time, accepted after the window
        vm.warp(t + 200 days);
        vm.prank(safe);
        pool.accept(cid, BountyPool.Severity.Medium, 3 * USDC, _ids(1));
        assertEq(usdc.balanceOf(hunter), 3 * USDC);
    }

    function test_claim_anyCoveredReviewer() public {
        // agent 2 attests unapproved, agent 1 approved: claim allowed through agent 1
        _approve(1, true);
        _attest(ch, 2, ReviewRegistry.Verdict.Pass);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        _claim(rh);
        assertEq(pool.pendingClaims(rh), 1);
    }

    function test_claim_emptyEvidence() public {
        _approve(1, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        vm.prank(hunter);
        vm.expectRevert(BountyPool.EmptyEvidence.selector);
        pool.claim(rh, bytes32(0));
    }

    function test_claims_unknown() public {
        vm.expectRevert(abi.encodeWithSelector(BountyPool.UnknownClaim.selector, 0));
        pool.claims(0);
    }

    // ---- accept ----

    function test_accept_pays_and_feedback() public {
        _approve(1, true);
        _approve(2, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        _attest(ch, 2, ReviewRegistry.Verdict.Pass);
        _attest(ch, 3, ReviewRegistry.Verdict.Pass); // never approved
        uint256 cid = _claim(rh);

        // non-owner
        vm.prank(hunter);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, hunter));
        pool.accept(cid, BountyPool.Severity.High, 10 * USDC, _ids(1, 2));

        vm.startPrank(safe);
        // above cap
        vm.expectRevert(abi.encodeWithSelector(BountyPool.AboveCap.selector, 10 * USDC + 1, 10 * USDC));
        pool.accept(cid, BountyPool.Severity.High, 10 * USDC + 1, _ids(1, 2));
        // uncovered agent
        vm.expectRevert(abi.encodeWithSelector(BountyPool.AgentNotCovered.selector, 3));
        pool.accept(cid, BountyPool.Severity.High, 10 * USDC, _ids(1, 3));
        // duplicate agent
        vm.expectRevert(abi.encodeWithSelector(BountyPool.DuplicateAgent.selector, 1));
        pool.accept(cid, BountyPool.Severity.High, 10 * USDC, _ids(1, 1));
        // unknown claim
        vm.expectRevert(abi.encodeWithSelector(BountyPool.UnknownClaim.selector, 7));
        pool.accept(7, BountyPool.Severity.High, 10 * USDC, _ids(1));
        // above balance
        pool.setCap(BountyPool.Severity.Critical, 100 * USDC);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.InsufficientBalance.selector, 51 * USDC, 50 * USDC));
        pool.accept(cid, BountyPool.Severity.Critical, 51 * USDC, _ids(1, 2));

        vm.expectEmit(true, false, false, true, address(pool));
        emit ClaimAccepted(cid, BountyPool.Severity.High, 10 * USDC, _ids(1, 2));
        pool.accept(cid, BountyPool.Severity.High, 10 * USDC, _ids(1, 2));
        vm.stopPrank();

        assertEq(usdc.balanceOf(hunter), 10 * USDC);
        assertEq(usdc.balanceOf(address(pool)), 40 * USDC);
        assertEq(uint8(pool.claims(cid).status), uint8(BountyPool.ClaimStatus.Accepted));
        assertEq(pool.pendingClaims(rh), 0);
        assertTrue(pool.missed(rh, 1));
        assertTrue(pool.missed(rh, 2));
        assertFalse(pool.missed(rh, 3));

        assertEq(rep.callCount(), 2);
        for (uint256 i; i < 2; i++) {
            MockReputation.Call memory f = rep.calls(i);
            assertEq(f.client, address(pool));
            assertEq(f.agentId, i + 1);
            assertEq(f.value, -100);
            assertEq(f.valueDecimals, 0);
            assertEq(f.tag1, "dappnode-review");
            assertEq(f.tag2, "high");
            assertEq(f.endpoint, "");
            assertEq(f.feedbackURI, string.concat("ipfs://report-", vm.toString(i + 1)));
            assertEq(f.feedbackHash, ev);
        }
    }

    function test_accept_severityNames() public {
        _approve(1, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        uint256 a = _claim(rh);
        uint256 b = _claim(rh);
        vm.startPrank(safe);
        pool.accept(a, BountyPool.Severity.Critical, 30 * USDC, _ids(1));
        pool.accept(b, BountyPool.Severity.Medium, 3 * USDC, _ids(1));
        vm.stopPrank();
        assertEq(rep.calls(0).tag2, "critical");
        assertEq(rep.calls(1).tag2, "medium");
        assertEq(usdc.balanceOf(hunter), 33 * USDC);
    }

    /// Coverage is checked at filedAt: an agent revoked after the claim was filed is still nameable,
    /// an agent whose attestation came after the claim is not.
    function test_accept_coverageAtFiledAt() public {
        _approve(1, true);
        _approve(2, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        uint256 cid = _claim(rh);
        vm.warp(T0 + 1);
        _attest(ch, 2, ReviewRegistry.Verdict.Pass);
        _approve(1, false);
        vm.startPrank(safe);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.AgentNotCovered.selector, 2));
        pool.accept(cid, BountyPool.Severity.Medium, 1, _ids(2));
        pool.accept(cid, BountyPool.Severity.Medium, 1, _ids(1));
        vm.stopPrank();
    }

    function test_accept_twice() public {
        _approve(1, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        uint256 cid = _claim(rh);
        vm.startPrank(safe);
        pool.accept(cid, BountyPool.Severity.Medium, 3 * USDC, _ids(1));
        vm.expectRevert(abi.encodeWithSelector(BountyPool.NotPending.selector, cid));
        pool.accept(cid, BountyPool.Severity.Medium, 3 * USDC, _ids(1));
        vm.expectRevert(abi.encodeWithSelector(BountyPool.NotPending.selector, cid));
        pool.reject(cid, "ipfs://why");
        vm.stopPrank();
        assertEq(usdc.balanceOf(hunter), 3 * USDC);
    }

    // ---- reject ----

    function test_reject() public {
        _approve(1, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        uint256 cid = _claim(rh);

        vm.prank(hunter);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, hunter));
        pool.reject(cid, "ipfs://why");

        vm.expectEmit(true, false, false, true, address(pool));
        emit ClaimRejected(cid, "ipfs://why");
        vm.prank(safe);
        pool.reject(cid, "ipfs://why");

        assertEq(uint8(pool.claims(cid).status), uint8(BountyPool.ClaimStatus.Rejected));
        assertEq(pool.pendingClaims(rh), 0);
        assertFalse(pool.missed(rh, 1));
        assertEq(rep.callCount(), 0);
        assertEq(usdc.balanceOf(address(pool)), 50 * USDC);

        vm.startPrank(safe);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.NotPending.selector, cid));
        pool.reject(cid, "ipfs://why");
        vm.expectRevert(abi.encodeWithSelector(BountyPool.NotPending.selector, cid));
        pool.accept(cid, BountyPool.Severity.Medium, 1, _ids(1));
        vm.stopPrank();
    }

    // ---- close ----

    function test_close() public {
        _approve(1, true);
        _approve(2, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        _attest(ch, 2, ReviewRegistry.Verdict.Pass);
        uint256 t = block.timestamp;

        // before window end (the window includes t + 90 days)
        vm.warp(t + 90 days);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.WindowOpen.selector, rh, 1));
        pool.close(rh, 1);

        // claim filed on the last second; pending blocks close after the window
        uint256 cid = _claim(rh);
        vm.warp(t + 90 days + 1);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.ClaimsPending.selector, rh));
        pool.close(rh, 2);

        vm.prank(safe);
        pool.accept(cid, BountyPool.Severity.High, 10 * USDC, _ids(1));

        // missed agent refused
        vm.expectRevert(abi.encodeWithSelector(BountyPool.AgentMissed.selector, rh, 1));
        pool.close(rh, 1);

        // other agent of the same release succeeds, from anyone
        vm.expectEmit(true, true, false, true, address(pool));
        emit Closed(rh, 2);
        vm.prank(hunter);
        pool.close(rh, 2);
        assertTrue(pool.closed(rh, 2));
        assertFalse(pool.closed(rh, 1));

        MockReputation.Call memory f = rep.calls(rep.callCount() - 1);
        assertEq(f.client, address(pool));
        assertEq(f.agentId, 2);
        assertEq(f.value, 100);
        assertEq(f.valueDecimals, 0);
        assertEq(f.tag1, "dappnode-review");
        assertEq(f.tag2, "clean");
        assertEq(f.endpoint, "");
        assertEq(f.feedbackURI, "ipfs://report-2");
        assertEq(f.feedbackHash, bytes32(0));

        // twice
        vm.expectRevert(abi.encodeWithSelector(BountyPool.AlreadyClosed.selector, rh, 2));
        pool.close(rh, 2);
    }

    function test_close_uncovered() public {
        _approve(1, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Problems);
        _attest(ch, 2, ReviewRegistry.Verdict.Pass); // never approved
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.AgentNotCovered.selector, 1));
        pool.close(rh, 1);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.AgentNotCovered.selector, 2));
        pool.close(rh, 2);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.AgentNotCovered.selector, 3));
        pool.close(rh, 3);
        assertEq(rep.callCount(), 0);
    }

    // ---- feedback rejected by the registry ----

    /// An agent that makes its own -100 feedback revert can't block the payout or escape `missed`.
    function test_accept_feedbackFails_stillPaysAndMarksMissed() public {
        _approve(1, true);
        _approve(2, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        _attest(ch, 2, ReviewRegistry.Verdict.Pass);
        uint256 t = block.timestamp;
        uint256 cid = _claim(rh);
        rep.setFailFor(1, true);

        vm.expectEmit(true, true, false, true, address(pool));
        emit FeedbackFailed(cid, 1);
        vm.expectEmit(true, false, false, true, address(pool));
        emit ClaimAccepted(cid, BountyPool.Severity.High, 10 * USDC, _ids(1, 2));
        vm.prank(safe);
        pool.accept(cid, BountyPool.Severity.High, 10 * USDC, _ids(1, 2));

        assertEq(usdc.balanceOf(hunter), 10 * USDC);
        assertEq(uint8(pool.claims(cid).status), uint8(BountyPool.ClaimStatus.Accepted));
        assertEq(pool.pendingClaims(rh), 0);
        assertTrue(pool.missed(rh, 1));
        assertTrue(pool.missed(rh, 2));
        // only agent 2's feedback landed
        assertEq(rep.callCount(), 1);
        assertEq(rep.calls(0).agentId, 2);

        // after the window, the agent (now accepting feedback again) still can't get "clean"
        rep.setFailFor(1, false);
        vm.warp(t + 90 days + 1);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.AgentMissed.selector, rh, 1));
        pool.close(rh, 1);
    }

    // ---- gas: the feedback call can't be starved (EIP-150 63/64) ----

    /// Lowest gas limit at which `from` calling `target` with `data` succeeds, found the way eth_estimateGas does
    /// (binary search on success). State is restored after each try.
    function _minGas(address target, bytes memory data, address from) internal returns (uint256 lo) {
        lo = 30_000;
        uint256 hi = 10_000_000;
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            uint256 snap = vm.snapshotState();
            vm.prank(from);
            (bool ok,) = target.call{gas: mid}(data);
            vm.revertToState(snap);
            if (ok) hi = mid;
            else lo = mid + 1;
        }
    }

    function test_accept_atEstimatedGas_feedbackLands() public {
        _approve(1, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        uint256 cid = _claim(rh);
        bytes memory data = abi.encodeCall(BountyPool.accept, (cid, BountyPool.Severity.High, 10 * USDC, _ids(1)));
        uint256 g = _minGas(address(pool), data, safe);
        vm.prank(safe);
        (bool ok,) = address(pool).call{gas: g}(data);
        assertTrue(ok);
        assertEq(rep.callCount(), 1, "feedback skipped at the estimated gas limit");
        assertEq(rep.calls(0).value, -100);
    }

    function test_close_atEstimatedGas_feedbackLands() public {
        _approve(1, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        vm.warp(block.timestamp + 90 days + 1);
        bytes memory data = abi.encodeCall(BountyPool.close, (rh, 1));
        uint256 g = _minGas(address(pool), data, hunter);
        vm.prank(hunter);
        (bool ok,) = address(pool).call{gas: g}(data);
        assertTrue(ok);
        assertEq(rep.callCount(), 1, "feedback skipped at the estimated gas limit");
        assertEq(rep.calls(0).value, 100);
    }

    /// Just below the lowest working limit the call reverts as a whole (never pays while skipping feedback).
    function test_accept_barelyInsufficientGas_reverts() public {
        _approve(1, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        uint256 cid = _claim(rh);
        bytes memory data = abi.encodeCall(BountyPool.accept, (cid, BountyPool.Severity.High, 10 * USDC, _ids(1)));
        uint256 g = _minGas(address(pool), data, safe);
        vm.prank(safe);
        (bool ok, bytes memory ret) = address(pool).call{gas: g - 1}(data);
        assertFalse(ok);
        assertEq(bytes4(ret), BountyPool.InsufficientGasForFeedback.selector);
        assertEq(uint8(pool.claims(cid).status), uint8(BountyPool.ClaimStatus.Pending));
        assertEq(usdc.balanceOf(hunter), 0);
    }

    function test_close_feedbackFails_stillMarksClosed() public {
        _approve(1, true);
        _attest(ch, 1, ReviewRegistry.Verdict.Pass);
        vm.warp(block.timestamp + 90 days + 1);
        rep.setFailFor(1, true);

        vm.expectEmit(true, true, false, true, address(pool));
        emit CloseFeedbackFailed(rh, 1);
        vm.expectEmit(true, true, false, true, address(pool));
        emit Closed(rh, 1);
        pool.close(rh, 1);
        assertTrue(pool.closed(rh, 1));
        assertEq(rep.callCount(), 0);

        rep.setFailFor(1, false);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.AlreadyClosed.selector, rh, 1));
        pool.close(rh, 1);
    }

    // ---- funds ----

    function test_fund_withdraw() public {
        assertEq(usdc.balanceOf(address(pool)), 50 * USDC);
        usdc.mint(hunter, 5 * USDC);
        vm.startPrank(hunter);
        usdc.approve(address(pool), 5 * USDC);
        pool.fund(5 * USDC);
        vm.stopPrank();
        assertEq(usdc.balanceOf(address(pool)), 55 * USDC);

        vm.prank(hunter);
        vm.expectRevert(BountyPool.ZeroAmount.selector);
        pool.fund(0);

        vm.prank(hunter);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, hunter));
        pool.withdraw(1, hunter);

        vm.startPrank(safe);
        vm.expectRevert(BountyPool.ZeroAddress.selector);
        pool.withdraw(1, address(0));
        pool.withdraw(20 * USDC, funder);
        vm.stopPrank();
        assertEq(usdc.balanceOf(funder), 20 * USDC);
        assertEq(usdc.balanceOf(address(pool)), 35 * USDC);
    }

    function test_setCap() public {
        assertEq(pool.cap(BountyPool.Severity.Critical), 30 * USDC);
        assertEq(pool.cap(BountyPool.Severity.High), 10 * USDC);
        assertEq(pool.cap(BountyPool.Severity.Medium), 3 * USDC);
        vm.prank(hunter);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, hunter));
        pool.setCap(BountyPool.Severity.Medium, 1);
    }

    function test_renounceOwnership_disabled() public {
        vm.prank(safe);
        vm.expectRevert(BountyPool.RenounceDisabled.selector);
        pool.renounceOwnership();
        assertEq(pool.owner(), safe);
        vm.prank(hunter);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, hunter));
        pool.renounceOwnership();
    }

    function test_ownable2Step() public {
        assertEq(pool.owner(), safe);
        assertEq(pool.COVERAGE(), 90 days);
        vm.prank(safe);
        pool.transferOwnership(alice);
        assertEq(pool.owner(), safe);
        vm.prank(alice);
        pool.acceptOwnership();
        assertEq(pool.owner(), alice);
    }
}

/// Arbitrum One fork against the real ERC-8004 Identity and Reputation registries.
/// Skipped unless RPC_URL_ARB is set.
contract BountyPoolForkTest is Test {
    address constant IDENTITY = 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432;
    address constant REPUTATION = 0x8004BAa17C55a88189AE136b182e5fdA19dE9b63;

    function test_fork_realReputation() public {
        string memory rpc = vm.envOr("RPC_URL_ARB", string(""));
        if (bytes(rpc).length == 0) {
            console.log("RPC_URL_ARB not set: skipping Arbitrum fork test");
            vm.skip(true);
        }
        vm.createSelectFork(rpc);

        address safe = makeAddr("safe");
        address agent = makeAddr("freshAgent");
        address hunter = makeAddr("hunter");
        MockUSDC usdc = new MockUSDC();
        ReviewRegistry reg = new ReviewRegistry(IIdentityRegistry(IDENTITY));
        BountyPool pool = new BountyPool(safe, IERC20(address(usdc)), reg, IReputationRegistry(REPUTATION));
        usdc.mint(address(pool), 50e6);

        // the agent registers from its own address; the pool is never authorised for it
        vm.prank(agent);
        uint256 agentId = IIdentityRegistry(IDENTITY).register("ipfs://agent");
        assertFalse(IIdentityRegistry(IDENTITY).isAuthorizedOrOwner(address(pool), agentId));

        vm.startPrank(safe);
        pool.setCap(BountyPool.Severity.High, 10e6);
        pool.approveReviewer(agentId, true);
        vm.stopPrank();

        bytes memory ch = hex"e301017012201234";
        bytes memory ch2 = hex"e301017012205678";
        vm.startPrank(agent);
        reg.attest(ch, agentId, ReviewRegistry.Verdict.Pass, "ipfs://r1");
        reg.attest(ch2, agentId, ReviewRegistry.Verdict.Pass, "ipfs://r2");
        vm.stopPrank();

        vm.prank(hunter);
        uint256 cid = pool.claim(keccak256(ch), keccak256("evidence"));
        uint256[] memory ids = new uint256[](1);
        ids[0] = agentId;
        vm.prank(safe);
        pool.accept(cid, BountyPool.Severity.High, 10e6, ids);
        assertEq(usdc.balanceOf(hunter), 10e6);

        address[] memory clients = new address[](1);
        clients[0] = address(pool);
        (uint64 count, int128 value, uint8 dec) =
            IReputationRegistry(REPUTATION).getSummary(agentId, clients, "dappnode-review", "");
        assertEq(count, 1);
        assertEq(value, -100);
        assertEq(dec, 0);

        vm.warp(block.timestamp + 90 days + 1);
        pool.close(keccak256(ch2), agentId);
        (count,,) = IReputationRegistry(REPUTATION).getSummary(agentId, clients, "dappnode-review", "");
        assertEq(count, 2);
        (count, value,) = IReputationRegistry(REPUTATION).getSummary(agentId, clients, "dappnode-review", "clean");
        assertEq(count, 1);
        assertEq(value, 100);
    }

    /// Lowest gas limit at which the call succeeds (eth_estimateGas's binary search).
    function _lowestGas(address target, bytes memory data, address from) internal returns (uint256 lo) {
        lo = 30_000;
        uint256 hi = 10_000_000;
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            uint256 snap = vm.snapshotState();
            vm.prank(from);
            (bool ok,) = target.call{gas: mid}(data);
            vm.revertToState(snap);
            if (ok) hi = mid;
            else lo = mid + 1;
        }
    }

    /// At the lowest gas limit that works (what eth_estimateGas returns) the real registry records the -100.
    function test_fork_estimatedGas_feedbackLands() public {
        _forkEstimatedGas("ipfs://r1");
    }

    /// The stipend grows with the report URI, which the attester chooses: a long URI can't starve its own -100.
    function test_fork_estimatedGas_longReportURI_feedbackLands() public {
        bytes memory uri = new bytes(20_000);
        for (uint256 i; i < uri.length; i++) {
            uri[i] = "a";
        }
        _forkEstimatedGas(string(uri));
    }

    function _forkEstimatedGas(string memory reportURI) internal {
        string memory rpc = vm.envOr("RPC_URL_ARB", string(""));
        if (bytes(rpc).length == 0) {
            console.log("RPC_URL_ARB not set: skipping Arbitrum fork test");
            vm.skip(true);
        }
        vm.createSelectFork(rpc);

        address safe = makeAddr("safe");
        address agent = makeAddr("freshAgent");
        address hunter = makeAddr("hunter");
        MockUSDC usdc = new MockUSDC();
        ReviewRegistry reg = new ReviewRegistry(IIdentityRegistry(IDENTITY));
        BountyPool pool = new BountyPool(safe, IERC20(address(usdc)), reg, IReputationRegistry(REPUTATION));
        usdc.mint(address(pool), 50e6);
        vm.prank(agent);
        uint256 agentId = IIdentityRegistry(IDENTITY).register("ipfs://agent");
        vm.startPrank(safe);
        pool.setCap(BountyPool.Severity.High, 10e6);
        pool.approveReviewer(agentId, true);
        vm.stopPrank();
        bytes memory ch = hex"e301017012201234";
        vm.prank(agent);
        reg.attest(ch, agentId, ReviewRegistry.Verdict.Pass, reportURI);
        vm.prank(hunter);
        uint256 cid = pool.claim(keccak256(ch), keccak256("evidence"));
        uint256[] memory ids = new uint256[](1);
        ids[0] = agentId;
        bytes memory data = abi.encodeCall(BountyPool.accept, (cid, BountyPool.Severity.High, 10e6, ids));

        uint256 g = _lowestGas(address(pool), data, safe);
        vm.prank(safe);
        (bool done,) = address(pool).call{gas: g}(data);
        assertTrue(done);
        address[] memory clients = new address[](1);
        clients[0] = address(pool);
        (uint64 count, int128 value,) =
            IReputationRegistry(REPUTATION).getSummary(agentId, clients, "dappnode-review", "");
        assertEq(count, 1);
        assertEq(value, -100);
    }

    /// The agent owner ERC-721-approves the pool so the real registry rejects feedback as self-feedback;
    /// accept still pays and marks the agent missed, and close stays blocked for it.
    function test_fork_selfFeedbackVeto() public {
        string memory rpc = vm.envOr("RPC_URL_ARB", string(""));
        if (bytes(rpc).length == 0) {
            console.log("RPC_URL_ARB not set: skipping Arbitrum fork test");
            vm.skip(true);
        }
        vm.createSelectFork(rpc);

        address safe = makeAddr("safe");
        address agent = makeAddr("freshAgent");
        address hunter = makeAddr("hunter");
        MockUSDC usdc = new MockUSDC();
        ReviewRegistry reg = new ReviewRegistry(IIdentityRegistry(IDENTITY));
        BountyPool pool = new BountyPool(safe, IERC20(address(usdc)), reg, IReputationRegistry(REPUTATION));
        usdc.mint(address(pool), 50e6);

        vm.prank(agent);
        uint256 agentId = IIdentityRegistry(IDENTITY).register("ipfs://agent");
        vm.startPrank(safe);
        pool.setCap(BountyPool.Severity.High, 10e6);
        pool.approveReviewer(agentId, true);
        vm.stopPrank();
        bytes memory ch = hex"e301017012201234";
        vm.prank(agent);
        reg.attest(ch, agentId, ReviewRegistry.Verdict.Pass, "ipfs://r1");
        vm.prank(hunter);
        uint256 cid = pool.claim(keccak256(ch), keccak256("evidence"));

        vm.prank(agent);
        (bool ok,) = IDENTITY.call(abi.encodeWithSignature("approve(address,uint256)", address(pool), agentId));
        require(ok, "approve failed");
        assertTrue(IIdentityRegistry(IDENTITY).isAuthorizedOrOwner(address(pool), agentId));

        uint256[] memory ids = new uint256[](1);
        ids[0] = agentId;
        vm.expectEmit(true, true, false, true, address(pool));
        emit BountyPool.FeedbackFailed(cid, agentId);
        vm.prank(safe);
        pool.accept(cid, BountyPool.Severity.High, 10e6, ids);
        assertEq(usdc.balanceOf(hunter), 10e6);
        assertTrue(pool.missed(keccak256(ch), agentId));

        address[] memory clients = new address[](1);
        clients[0] = address(pool);
        (uint64 count,,) = IReputationRegistry(REPUTATION).getSummary(agentId, clients, "dappnode-review", "");
        assertEq(count, 0);

        vm.warp(block.timestamp + 90 days + 1);
        vm.expectRevert(abi.encodeWithSelector(BountyPool.AgentMissed.selector, keccak256(ch), agentId));
        pool.close(keccak256(ch), agentId);
    }
}
