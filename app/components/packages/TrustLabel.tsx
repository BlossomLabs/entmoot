// How far a fact on screen has been checked (spec §5). Every screen labels its data with one of these:
//   verified        — Colibri proved the Ethereum answer and our resolver accepted the Arbitrum storage proof;
//   content-checked — bytes fetched from IPFS and hashed against the CID they were asked for;
//   not-yet-proven  — anything else: Entmoot's index, plain Arbitrum reads, a reviewer server's own answers.
// Nothing from /api is ever "verified". The label carries text, not just colour.
import type { ReactNode } from 'react';

export type TrustKind = 'verified' | 'content-checked' | 'not-yet-proven';

const LABELS: Record<TrustKind, { text: string; title: string; className: string; icon: string }> = {
  verified: {
    text: 'Verified',
    title: 'Checked on Ethereum by the Colibri light client in your browser, through the resolver’s storage proof',
    className: 'bg-[#E3F6EC] text-[#0B5A33] dark:bg-[#0B3D24] dark:text-[#B7EFCF]',
    icon: '✓',
  },
  'content-checked': {
    text: 'Content-checked',
    title: 'Fetched from IPFS and checked against its content address (CID) in your browser',
    className: 'bg-[#E6F7FD] text-[#004E7A] dark:bg-[#06324A] dark:text-[#BDEBFF]',
    icon: '✓',
  },
  'not-yet-proven': {
    text: 'Not yet proven',
    title: 'Not yet proven: a copy that your browser has not checked',
    className: 'bg-[#F1F1F1] text-[#3D3D3D] dark:bg-[#2A2A2A] dark:text-[#D0D0D0]',
    icon: '○',
  },
};

export default function TrustLabel({ kind, children }: { kind: TrustKind; children?: ReactNode }) {
  const l = LABELS[kind];
  return (
    <span
      data-trust={kind}
      title={l.title}
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold ${l.className}`}
    >
      <span aria-hidden="true">{l.icon}</span>
      <span>{children ?? l.text}</span>
    </span>
  );
}
