// The claim commitment shared by Entmoot's claim form and the hunter (ruling R17).
import { describe, expect, it } from 'vitest';
import { keccak256, toBytes } from 'viem';
import { commitmentOfReportHash, evidenceCommitment, newSalt } from '../../reviews/evidence.ts';

describe('evidenceCommitment', () => {
  it('is keccak256(abi.encode(claimant, salt, keccak256(report))) (vector from cast)', () => {
    // cast keccak $(cast abi-encode "f(address,bytes32,bytes32)" <claimant> 0x11…11 $(cast keccak hello))
    const salt = `0x${'11'.repeat(32)}` as const;
    expect(evidenceCommitment('0x70997970C51812dc3A010C7d01b50e0d17dc79C8', salt, toBytes('hello'))).toBe(
      '0xedadf0a3b9aed8481f6b546465fedd4400fa1460120011ce5de5b8f8672e0065',
    );
  });

  it('binds the claimant and the salt', () => {
    const salt = newSalt();
    const a = evidenceCommitment('0x70997970C51812dc3A010C7d01b50e0d17dc79C8', salt, toBytes('r'));
    expect(evidenceCommitment('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC', salt, toBytes('r'))).not.toBe(a);
    expect(evidenceCommitment('0x70997970C51812dc3A010C7d01b50e0d17dc79C8', newSalt(), toBytes('r'))).not.toBe(a);
    expect(a).not.toBe(keccak256(toBytes('r')));
    expect(commitmentOfReportHash('0x70997970C51812dc3A010C7d01b50e0d17dc79C8', salt, keccak256(toBytes('r')))).toBe(a);
  });

  it('newSalt gives 32 random bytes', () => {
    const s = newSalt();
    expect(s).toMatch(/^0x[0-9a-f]{64}$/);
    expect(newSalt()).not.toBe(s);
  });
});
