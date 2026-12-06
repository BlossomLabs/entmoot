// The evidence hash a bounty claim carries (ruling R17): a commitment to the report bound to the claimant and a
// random salt, so a claim cannot be front-run or copied by someone who sees the report or the hash:
//   evidenceHash = keccak256(abi.encode(address claimant, bytes32 salt, keccak256(report)))
// The claimant keeps the salt (with the report) and sends both privately to the security contact after filing;
// the pool owner checks the commitment against the on-chain claim before accepting (docs/reviews-runbook.md).
// Shared by Entmoot's claim form and the hunter agent.
import { type Address, type Hex, bytesToHex, encodeAbiParameters, keccak256 } from 'viem';

export function evidenceCommitment(claimant: Address, salt: Hex, report: Uint8Array): Hex {
  return commitmentOfReportHash(claimant, salt, keccak256(report));
}

/** The same commitment from keccak256(report), for callers that hashed the report once already. */
export function commitmentOfReportHash(claimant: Address, salt: Hex, reportHash: Hex): Hex {
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }, { type: 'bytes32' }], [claimant, salt, reportHash]));
}

/** 32 random bytes from the platform's CSPRNG. */
export function newSalt(): Hex {
  return bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}
