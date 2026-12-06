// keccak256 of a report file's raw bytes: the `reportHash` in a bounty claim's commitment
// (evidenceHash = keccak256(abi.encode(claimant, salt, reportHash)), reviews/evidence.ts).
// Works for any content and size; unlike `cast keccak < file`, a file that starts with "0x" is hashed as text.
//
// Usage: bun scripts/report-hash.ts <file>   (or: deno run --allow-read scripts/report-hash.ts <file>)
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { keccak256 } from 'viem';

export function reportHash(file: string): `0x${string}` {
  return keccak256(new Uint8Array(readFileSync(file)));
}

/** CLI body: prints the hash; exit code 0, 1 (unreadable file) or 2 (usage). */
export function runReportHash(args: string[], out: (l: string) => void = console.log, err: (l: string) => void = console.error): number {
  if (args.length !== 1) {
    err('usage: report-hash <file>');
    return 2;
  }
  try {
    out(reportHash(args[0]));
    return 0;
  } catch (e) {
    err(`report-hash: cannot read ${args[0]}: ${(e as NodeJS.ErrnoException)?.code ?? 'error'}`);
    return 1;
  }
}

if ((import.meta as ImportMeta & { main?: boolean }).main) process.exit(runReportHash(process.argv.slice(2)));
