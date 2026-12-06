import { parseAbi, parseAbiItem } from 'viem';

export const REGISTRY_ABI = parseAbi([
  'function identity() view returns (address)',
  'function attestation(bytes32 releaseHash, uint256 agentId) view returns ((uint256 agentId, uint8 verdict, uint64 timestamp, string reportURI))',
  'function reviewersOf(bytes32 releaseHash) view returns (uint256[])',
  'event Attested(bytes32 indexed releaseHash, uint256 indexed agentId, uint8 verdict, string reportURI, bytes contenthash)',
]);

export const POOL_ABI = parseAbi([
  'function usdc() view returns (address)',
  'function COVERAGE() view returns (uint256)',
  'function cap(uint8 severity) view returns (uint256)',
  'function missed(bytes32 releaseHash, uint256 agentId) view returns (bool)',
  'function closed(bytes32 releaseHash, uint256 agentId) view returns (bool)',
  'function pendingClaims(bytes32 releaseHash) view returns (uint256)',
  'function claimCount() view returns (uint256)',
  'function claims(uint256 claimId) view returns ((bytes32 releaseHash, address claimant, bytes32 evidenceHash, uint64 filedAt, uint8 status))',
  'function isApproved(uint256 agentId) view returns (bool)',
  'function isCovered(bytes32 releaseHash, uint256 agentId, uint256 at) view returns (bool)',
  'event FeedbackFailed(uint256 indexed claimId, uint256 indexed agentId)',
  'event CloseFeedbackFailed(bytes32 indexed releaseHash, uint256 indexed agentId)',
]);

export const IDENTITY_ABI = parseAbi([
  'function ownerOf(uint256 agentId) view returns (address)',
  'function tokenURI(uint256 agentId) view returns (string)',
]);

export const REPUTATION_ABI = parseAbi([
  'function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)',
]);

export const ERC20_ABI = parseAbi(['function balanceOf(address) view returns (uint256)']);

/** Pool `Severity` enum order. */
export const SEVERITY = { medium: 0, high: 1, critical: 2 } as const;
export const FEEDBACK_TAG = 'dappnode-review';

export const ATTESTED_EVENT = parseAbiItem(
  'event Attested(bytes32 indexed releaseHash, uint256 indexed agentId, uint8 verdict, string reportURI, bytes contenthash)',
);
export const FEEDBACK_FAILED_EVENT = parseAbiItem('event FeedbackFailed(uint256 indexed claimId, uint256 indexed agentId)');
export const CLAIM_FILED_EVENT = parseAbiItem(
  'event ClaimFiled(uint256 indexed claimId, bytes32 indexed releaseHash, address claimant, bytes32 evidenceHash)',
);
export const REVIEWER_APPROVAL_EVENT = parseAbiItem('event ReviewerApproval(uint256 indexed agentId, bool approved)');
