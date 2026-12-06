// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReviewRegistry} from "./ReviewRegistry.sol";
import {IReputationRegistry} from "./IERC8004.sol";

/// USDC bounty pool covering `Pass` attestations of approved reviewers for 90 days.
/// Owned by the Safe, which approves reviewers, sets severity caps and decides claims.
/// Feedback is written to the ERC-8004 Reputation registry with this contract as the client,
/// so the pool must never be authorised for any agent (ERC-8004 rejects self-feedback).
contract BountyPool is Ownable2Step {
    using SafeERC20 for IERC20;

    enum Severity {
        Medium,
        High,
        Critical
    }

    enum ClaimStatus {
        Pending,
        Accepted,
        Rejected
    }

    struct Claim {
        bytes32 releaseHash;
        address claimant;
        bytes32 evidenceHash;
        uint64 filedAt;
        ClaimStatus status;
    }

    /// Approval interval [from, to); to == 0 while still approved.
    struct Interval {
        uint64 from;
        uint64 to;
    }

    uint256 public constant COVERAGE = 90 days;
    string internal constant TAG = "dappnode-review";
    /// Gas given to each ERC-8004 `giveFeedback` call: base plus per byte of the report URI (which the
    /// attester chooses). Measured on the live Arbitrum One Reputation registry (Dec 2026): about 182k for the
    /// first feedback of a new client/agent pair with a short URI, about 9 gas per extra URI byte.
    uint256 public constant FEEDBACK_GAS = 300_000;
    uint256 public constant FEEDBACK_GAS_PER_BYTE = 16;
    /// Margin for encoding the call and everything after it, on top of the 64/63 EIP-150 reserve.
    uint256 internal constant FEEDBACK_OVERHEAD = 30_000;

    IERC20 public immutable usdc;
    ReviewRegistry public immutable reviews;
    IReputationRegistry public immutable reputation;

    mapping(Severity => uint256) public cap;
    mapping(bytes32 releaseHash => uint256) public pendingClaims;
    mapping(bytes32 releaseHash => mapping(uint256 agentId => bool)) public missed;
    mapping(bytes32 releaseHash => mapping(uint256 agentId => bool)) public closed;

    mapping(uint256 agentId => Interval[]) internal _intervals;
    /// Every agent ever approved, in first-approval order. Owner-controlled, so `claim` can scan it.
    uint256[] internal _everApproved;
    Claim[] internal _claims;

    error ApprovalUnchanged(uint256 agentId, bool approved);
    error NotCovered(bytes32 releaseHash);
    error EmptyEvidence();
    error UnknownClaim(uint256 claimId);
    error NotPending(uint256 claimId);
    error AboveCap(uint256 amount, uint256 cap);
    error InsufficientBalance(uint256 amount, uint256 balance);
    error AgentNotCovered(uint256 agentId);
    error DuplicateAgent(uint256 agentId);
    error WindowOpen(bytes32 releaseHash, uint256 agentId);
    error ClaimsPending(bytes32 releaseHash);
    error AgentMissed(bytes32 releaseHash, uint256 agentId);
    error AlreadyClosed(bytes32 releaseHash, uint256 agentId);
    error ZeroAmount();
    error ZeroAddress();
    error RenounceDisabled();
    /// Less gas left than a feedback call needs: the whole call reverts, so a gas estimate can never settle
    /// on a limit at which the payout or close succeeds while the feedback is starved and skipped.
    error InsufficientGasForFeedback();

    event ReviewerApproval(uint256 indexed agentId, bool approved);
    event ClaimFiled(uint256 indexed claimId, bytes32 indexed releaseHash, address claimant, bytes32 evidenceHash);
    event ClaimAccepted(uint256 indexed claimId, Severity severity, uint256 amount, uint256[] agentIds);
    event ClaimRejected(uint256 indexed claimId, string reasonURI);
    event Closed(bytes32 indexed releaseHash, uint256 indexed agentId);
    /// The Reputation registry rejected the -100 feedback for an accepted claim (e.g. self-feedback rule).
    event FeedbackFailed(uint256 indexed claimId, uint256 indexed agentId);
    /// The Reputation registry rejected the +100 "clean" feedback of a close.
    event CloseFeedbackFailed(bytes32 indexed releaseHash, uint256 indexed agentId);

    constructor(address owner_, IERC20 usdc_, ReviewRegistry reviews_, IReputationRegistry reputation_)
        Ownable(owner_)
    {
        usdc = usdc_;
        reviews = reviews_;
        reputation = reputation_;
    }

    /// The pool holds USDC and pending claims; renouncing would lock them forever.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    // ---- reviewers ----

    /// Opens (true) or closes (false) an approval interval. Reverts if the state would not change.
    /// Closing is not retroactive: attestations made while approved stay covered.
    function approveReviewer(uint256 agentId, bool approved) external onlyOwner {
        if (isApproved(agentId) == approved) revert ApprovalUnchanged(agentId, approved);
        Interval[] storage list = _intervals[agentId];
        if (approved) {
            if (list.length == 0) _everApproved.push(agentId);
            list.push(Interval(uint64(block.timestamp), 0));
        } else {
            list[list.length - 1].to = uint64(block.timestamp);
        }
        emit ReviewerApproval(agentId, approved);
    }

    function isApproved(uint256 agentId) public view returns (bool) {
        Interval[] storage list = _intervals[agentId];
        return list.length != 0 && list[list.length - 1].to == 0;
    }

    /// True if agentId's attestation of releaseHash is `Pass`, was made inside an approval interval,
    /// and `at` falls in its coverage window [timestamp, timestamp + COVERAGE].
    function isCovered(bytes32 releaseHash, uint256 agentId, uint256 at) public view returns (bool) {
        ReviewRegistry.Attestation memory a = reviews.attestation(releaseHash, agentId);
        if (a.timestamp == 0 || a.verdict != ReviewRegistry.Verdict.Pass) return false;
        if (at < a.timestamp || at > uint256(a.timestamp) + COVERAGE) return false;
        return _wasApprovedAt(agentId, a.timestamp);
    }

    function _wasApprovedAt(uint256 agentId, uint64 t) internal view returns (bool) {
        Interval[] storage list = _intervals[agentId];
        for (uint256 i; i < list.length; i++) {
            Interval memory iv = list[i];
            if (t >= iv.from && (iv.to == 0 || t < iv.to)) return true;
        }
        return false;
    }

    // ---- caps and funds ----

    function setCap(Severity severity, uint256 amount) external onlyOwner {
        cap[severity] = amount;
    }

    /// Anyone can top up; pulls `amount` USDC from the caller.
    function fund(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        usdc.safeTransferFrom(msg.sender, address(this), amount);
    }

    function withdraw(uint256 amount, address to) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        usdc.safeTransfer(to, amount);
    }

    // ---- claims ----

    /// Files a claim about a release. Requires at least one approved reviewer's attestation of it to be
    /// covered now. No deposit; the evidence itself is sent to the owner off-chain.
    function claim(bytes32 releaseHash, bytes32 evidenceHash) external returns (uint256 claimId) {
        if (evidenceHash == bytes32(0)) revert EmptyEvidence();
        if (!_anyCovered(releaseHash)) revert NotCovered(releaseHash);
        claimId = _claims.length;
        _claims.push(Claim(releaseHash, msg.sender, evidenceHash, uint64(block.timestamp), ClaimStatus.Pending));
        pendingClaims[releaseHash]++;
        emit ClaimFiled(claimId, releaseHash, msg.sender, evidenceHash);
    }

    /// Only agents that were ever approved can be covered, so scanning that owner-controlled list
    /// (rather than every attester of the release) keeps `claim` safe from attestation spam.
    function _anyCovered(bytes32 releaseHash) internal view returns (bool) {
        uint256 n = _everApproved.length;
        for (uint256 i; i < n; i++) {
            if (isCovered(releaseHash, _everApproved[i], block.timestamp)) return true;
        }
        return false;
    }

    /// Pays `amount` to the claimant and gives -100 feedback to each named agent. Each agent must have
    /// been covered when the claim was filed; the owner judges whether it actually missed the bug.
    function accept(uint256 claimId, Severity severity, uint256 amount, uint256[] calldata agentIds)
        external
        onlyOwner
    {
        Claim storage c = _pending(claimId);
        if (amount > cap[severity]) revert AboveCap(amount, cap[severity]);
        uint256 balance = usdc.balanceOf(address(this));
        if (amount > balance) revert InsufficientBalance(amount, balance);

        bytes32 releaseHash = c.releaseHash;
        for (uint256 i; i < agentIds.length; i++) {
            uint256 agentId = agentIds[i];
            for (uint256 j; j < i; j++) {
                if (agentIds[j] == agentId) revert DuplicateAgent(agentId);
            }
            if (!isCovered(releaseHash, agentId, c.filedAt)) revert AgentNotCovered(agentId);
            missed[releaseHash][agentId] = true;
        }
        c.status = ClaimStatus.Accepted;
        pendingClaims[releaseHash]--;

        usdc.safeTransfer(c.claimant, amount);
        string memory tag2 = _severityName(severity);
        for (uint256 i; i < agentIds.length; i++) {
            // An agent can make feedback revert by authorising the pool on the Identity registry
            // (ERC-8004 rejects self-feedback); the payout and missed flag must stand regardless.
            if (!_giveFeedback(agentIds[i], -100, tag2, _reportURI(releaseHash, agentIds[i]), c.evidenceHash)) {
                emit FeedbackFailed(claimId, agentIds[i]);
            }
        }
        emit ClaimAccepted(claimId, severity, amount, agentIds);
    }

    function reject(uint256 claimId, string calldata reasonURI) external onlyOwner {
        Claim storage c = _pending(claimId);
        c.status = ClaimStatus.Rejected;
        pendingClaims[c.releaseHash]--;
        emit ClaimRejected(claimId, reasonURI);
    }

    /// Anyone, once per (release, agent): after the covered attestation's window has ended, with no claim
    /// on the release pending and no accepted claim naming the agent, gives +100 "clean" feedback.
    function close(bytes32 releaseHash, uint256 agentId) external {
        ReviewRegistry.Attestation memory a = reviews.attestation(releaseHash, agentId);
        if (!isCovered(releaseHash, agentId, a.timestamp)) revert AgentNotCovered(agentId);
        if (block.timestamp <= uint256(a.timestamp) + COVERAGE) revert WindowOpen(releaseHash, agentId);
        if (pendingClaims[releaseHash] != 0) revert ClaimsPending(releaseHash);
        if (missed[releaseHash][agentId]) revert AgentMissed(releaseHash, agentId);
        if (closed[releaseHash][agentId]) revert AlreadyClosed(releaseHash, agentId);
        closed[releaseHash][agentId] = true;
        if (!_giveFeedback(agentId, 100, "clean", a.reportURI, bytes32(0))) {
            emit CloseFeedbackFailed(releaseHash, agentId);
        }
        emit Closed(releaseHash, agentId);
    }

    // ---- views ----

    function claims(uint256 claimId) external view returns (Claim memory) {
        if (claimId >= _claims.length) revert UnknownClaim(claimId);
        return _claims[claimId];
    }

    function claimCount() external view returns (uint256) {
        return _claims.length;
    }

    // ---- internal ----

    function _pending(uint256 claimId) internal view returns (Claim storage c) {
        if (claimId >= _claims.length) revert UnknownClaim(claimId);
        c = _claims[claimId];
        if (c.status != ClaimStatus.Pending) revert NotPending(claimId);
    }

    function _reportURI(bytes32 releaseHash, uint256 agentId) internal view returns (string memory) {
        return reviews.attestation(releaseHash, agentId).reportURI;
    }

    /// Calls `giveFeedback` with a fixed gas stipend; false if the registry reverted (e.g. self-feedback).
    /// Reverts the whole call when the stipend is not available (EIP-150 forwards at most 63/64 of what is
    /// left), so the feedback can't be skipped for lack of gas.
    function _giveFeedback(uint256 agentId, int128 value, string memory tag2, string memory uri, bytes32 hash)
        internal
        returns (bool)
    {
        uint256 stipend = FEEDBACK_GAS + FEEDBACK_GAS_PER_BYTE * bytes(uri).length;
        if (gasleft() < stipend * 64 / 63 + FEEDBACK_OVERHEAD) revert InsufficientGasForFeedback();
        try reputation.giveFeedback{gas: stipend}(agentId, value, 0, TAG, tag2, "", uri, hash) {
            return true;
        } catch {
            return false;
        }
    }

    function _severityName(Severity s) internal pure returns (string memory) {
        if (s == Severity.Critical) return "critical";
        if (s == Severity.High) return "high";
        return "medium";
    }
}
