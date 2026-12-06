// The live checks behind a release (spec §6.4): Colibri → resolver proof → IPFS content check.
// Status is text as well as colour. A failure stops the chain: later steps read "Not checked".
import type { VerifyStep } from '../../lib/packages';

const STEPS: Record<VerifyStep['id'], { title: string; body: string }> = {
  colibri: {
    title: 'Ethereum’s answer checked by a light client',
    body: 'Colibri ran the lookup in your browser and checked the result against Ethereum’s sync committee, so no RPC provider has to be trusted.',
  },
  proof: {
    title: 'Storage proof accepted by the resolver',
    body: 'The resolver on Ethereum checked an Arbitrum storage proof for this name’s contenthash and text records. A wrong proof fails, so the gateway that fetched it can’t lie.',
  },
  ipfs: {
    title: 'File list and manifest match IPFS',
    body: 'The release’s file list and manifest were fetched from IPFS and checked against their content addresses. Downloaded files are checked as they arrive.',
  },
};

/** The first failed step, or a failure that is not a step's (e.g. a malformed name). */
export function failureOf(steps: VerifyStep[], error?: string): string | undefined {
  const failed = steps.find((s) => s.status === 'failed');
  if (failed) return failed.detail ?? `${STEPS[failed.id].title}: failed`;
  return error;
}

export function CouldNotVerify({ detail, what }: { detail: string; what?: string }) {
  return (
    <div role="alert" className="flex flex-col gap-1 rounded-xl border border-[#F3B9B9] bg-[#FDECEC] px-5 py-4 text-[#002C41] dark:border-[#7A2A2A] dark:bg-[#3A1616] dark:text-[#F8E1E1]">
      <strong className="text-base">
        <span aria-hidden="true">✕ </span>Couldn't verify{what ? ` ${what}` : ''}
      </strong>
      <span className="break-words text-sm">{detail}</span>
    </div>
  );
}

const STATUS = {
  ok: { text: 'Passed', icon: '✓', className: 'bg-[#E3F6EC] text-[#0B5A33]' },
  pending: { text: 'Checking…', icon: '…', className: 'bg-[#E6F7FD] text-[#006BD6]' },
  failed: { text: 'Failed', icon: '✕', className: 'bg-[#FDECEC] text-[#B42318]' },
  skipped: { text: 'Not checked', icon: '–', className: 'bg-[#EEEEEE] text-[#3D3D3D]' },
} as const;

export default function VerifySteps({ steps, error }: { steps: VerifyStep[]; error?: string }) {
  const failure = failureOf(steps, error);
  return (
    <div className="flex flex-col gap-3">
      {failure && <CouldNotVerify detail={failure} />}
      <ol className="m-0 flex list-none flex-col gap-3 p-0">
        {steps.map((s) => {
          const skipped = s.status === 'pending' && !!failure;
          const st = STATUS[skipped ? 'skipped' : s.status];
          let { title, body } = STEPS[s.id];
          if (s.id === 'proof' && s.status !== 'ok') {
            title = 'Storage proof verification';
            body = 'The resolver on Ethereum must verify an Arbitrum storage proof for this name’s contenthash and text records before they can be used.';
          }
          if (s.id === 'ipfs' && s.status !== 'ok') {
            title = 'IPFS file verification';
            body = skipped
              ? 'IPFS checking has not started: the release lookup did not return a verified IPFS address. See the lookup result above.'
              : 'The release’s file list and manifest must be fetched from IPFS and checked against the verified content address before downloads are available.';
          }
          return (
            <li key={s.id} data-testid={`step-${s.id}`} className="grid grid-cols-[40px_minmax(0,1fr)] gap-3.5 rounded-xl bg-bg p-4">
              <span aria-hidden="true" className={`flex h-9 w-9 items-center justify-center rounded-full font-bold ${st.className}`}>
                {st.icon}
              </span>
              <span className="flex flex-col gap-1">
                <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <strong className="text-[15px]">{title}</strong>
                  <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${st.className}`}>{st.text}</span>
                </span>
                <span className="text-sm leading-normal text-muted">{body}</span>
                {s.status === 'failed' && s.detail && <span className="break-words text-sm text-[#B42318] dark:text-[#FF9C94]">{s.detail}</span>}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
