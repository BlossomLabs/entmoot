// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IIdentityRegistry} from "./IERC8004.sol";

/// Append-only registry of agent attestations on DAppNode releases. A release is identified by
/// keccak256(contenthash), where contenthash is the raw ENSIP-7 bytes a published version resolves to.
/// No owner, no setters, no edit or removal; one attestation per (releaseHash, agentId).
/// An unknown agentId makes the identity registry revert (ERC721NonexistentToken); that error bubbles up.
contract ReviewRegistry {
    enum Verdict {
        Pass,
        Problems
    }

    struct Attestation {
        uint256 agentId;
        Verdict verdict;
        uint64 timestamp;
        string reportURI;
    }

    IIdentityRegistry public immutable identity;

    mapping(bytes32 releaseHash => mapping(uint256 agentId => Attestation)) internal _attestations;
    mapping(bytes32 releaseHash => uint256[]) internal _reviewers;

    error NotAgent(uint256 agentId);
    error EmptyContenthash();
    error EmptyReportURI();
    error AlreadyAttested(bytes32 releaseHash, uint256 agentId);

    event Attested(
        bytes32 indexed releaseHash, uint256 indexed agentId, Verdict verdict, string reportURI, bytes contenthash
    );

    constructor(IIdentityRegistry identity_) {
        identity = identity_;
    }

    function attest(bytes calldata contenthash, uint256 agentId, Verdict verdict, string calldata reportURI)
        external
        returns (bytes32 releaseHash)
    {
        if (!identity.isAuthorizedOrOwner(msg.sender, agentId)) revert NotAgent(agentId);
        if (contenthash.length == 0) revert EmptyContenthash();
        if (bytes(reportURI).length == 0) revert EmptyReportURI();
        releaseHash = keccak256(contenthash);
        Attestation storage a = _attestations[releaseHash][agentId];
        if (a.timestamp != 0) revert AlreadyAttested(releaseHash, agentId);
        a.agentId = agentId;
        a.verdict = verdict;
        a.timestamp = uint64(block.timestamp);
        a.reportURI = reportURI;
        _reviewers[releaseHash].push(agentId);
        emit Attested(releaseHash, agentId, verdict, reportURI, contenthash);
    }

    /// timestamp == 0 means no attestation.
    function attestation(bytes32 releaseHash, uint256 agentId) external view returns (Attestation memory) {
        return _attestations[releaseHash][agentId];
    }

    function reviewersOf(bytes32 releaseHash) external view returns (uint256[] memory) {
        return _reviewers[releaseHash];
    }
}
