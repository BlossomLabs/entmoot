// "Get this release" (spec §6.4): per-file browser downloads, streamed and CID-checked by downloadFile, and
// the `npx entmoot pull` command. Files are passed in only after the release CID was verified and the file
// list was checked against it; until then there is nothing to download. Downloads stop on Cancel and on unmount.
import { useEffect, useRef, useState } from 'react';
import { type ReleaseFile, downloadFile } from '../../lib/release';

type FileState =
  | { kind: 'idle' }
  | { kind: 'running'; done: number; total: number }
  | { kind: 'cancelling' }
  | { kind: 'saved' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; message: string };

/** Docker image archives: 100–200 MB, better pulled with the CLI (spec §10). */
const isImage = (name: string) => /\.(txz|tar\.xz|tar\.gz|tgz|tar)$/i.test(name);

export function formatBytes(n: number): string {
  if (n < 1000) return `${n} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let v = n;
  let u = -1;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return `${v >= 100 ? Math.round(v) : Number(v.toFixed(1))} ${units[u]}`;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const btn = 'inline-flex min-h-10 cursor-pointer items-center justify-center rounded-lg px-4 text-sm font-semibold';

function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = () => {
    navigator.clipboard?.writeText(command).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  return (
    <div className="flex items-center justify-between gap-3">
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap py-1 font-mono text-sm">
        <span aria-hidden="true" className="text-[#06D4E7]">
          ${' '}
        </span>
        {command}
      </code>
      <button
        type="button"
        aria-label="Copy command"
        onClick={copy}
        className="min-h-9 flex-none cursor-pointer rounded-md border border-[#4A6B7C] bg-transparent px-3 text-[13px] text-[#F8F8F8]"
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

function FileRow({
  file,
  state,
  command,
  onDownload,
  onCancel,
}: {
  file: ReleaseFile;
  state: FileState;
  command: string;
  onDownload: () => void;
  onCancel: () => void;
}) {
  const running = state.kind === 'running';
  return (
    <li data-testid={`file-${file.name}`} className="flex flex-col gap-2 rounded-xl bg-bg p-3.5">
      <div className="flex flex-wrap items-center gap-3">
        <span className="min-w-0 flex-[1_1_220px] break-all font-mono text-[13px]">{file.name}</span>
        <span className="text-[13px] text-muted">{formatBytes(file.size)}</span>
        {running ? (
          <button
            type="button"
            aria-label={`Cancel download of ${file.name}`}
            onClick={onCancel}
            className={`${btn} border border-[#C2C2C2] bg-surface text-ink`}
          >
            Cancel
          </button>
        ) : (
          <button
            type="button"
            aria-label={`Download ${file.name}`}
            onClick={onDownload}
            className={`${btn} bg-primary text-white hover:bg-primary-hover`}
          >
            Download
          </button>
        )}
      </div>
      {running && (
        <div className="flex items-center gap-3">
          <progress
            value={state.done}
            max={state.total || undefined}
            aria-label={`${file.name} download`}
            className="h-2 flex-1 accent-[#006BD6]"
          />
          <span className="w-12 text-right text-[13px] text-muted">
            {state.total > 0 ? `${Math.floor((state.done / state.total) * 100)}%` : '…'}
          </span>
        </div>
      )}
      <span aria-live="polite" className="text-[13px]">
        {state.kind === 'saved' && <span className="text-[#0B5A33] dark:text-[#B7EFCF]">Saved, checked against its IPFS address</span>}
        {state.kind === 'cancelling' && <span className="text-muted">Cancelling…</span>}
        {state.kind === 'cancelled' && <span className="text-muted">Cancelled</span>}
        {state.kind === 'failed' && <span className="text-[#B42318] dark:text-[#FF9C94]">Download failed: {state.message}</span>}
      </span>
      {isImage(file.name) && (
        <span className="text-[13px] text-muted">
          Docker image: for large images the CLI is recommended, {command} (once the CLI is published).
        </span>
      )}
    </li>
  );
}

export default function GetRelease({ ensName, title, files }: { ensName: string; title: string; files: ReleaseFile[] | undefined }) {
  const command = `npx entmoot pull ${ensName}`;
  const [states, setStates] = useState<Record<string, FileState>>({});
  const controllers = useRef(new Map<string, AbortController>());

  useEffect(() => {
    const running = controllers.current;
    return () => {
      for (const c of running.values()) c.abort();
      running.clear();
    };
  }, []);

  const set = (name: string, s: FileState) => setStates((prev) => ({ ...prev, [name]: s }));

  // Called straight from the click: downloadFile opens the save picker before awaiting anything.
  // Each run owns its controller; a run that is no longer the file's current one (cancelled and replaced, or
  // unmounted) never touches the state again, so a late progress report or rejection can't overwrite a newer run.
  const start = (file: ReleaseFile) => {
    controllers.current.get(file.name)?.abort();
    const ctl = new AbortController();
    controllers.current.set(file.name, ctl);
    const current = () => controllers.current.get(file.name) === ctl;
    const finish = (s: FileState) => {
      if (!current()) return;
      controllers.current.delete(file.name);
      set(file.name, s);
    };
    set(file.name, { kind: 'running', done: 0, total: file.size });
    downloadFile(
      file.cid,
      file.name,
      (done, total) => {
        if (current() && !ctl.signal.aborted) set(file.name, { kind: 'running', done, total });
      },
      ctl.signal,
    ).then(
      () => finish({ kind: 'saved' }),
      (e: unknown) =>
        finish(ctl.signal.aborted || (e instanceof DOMException && e.name === 'AbortError') ? { kind: 'cancelled' } : { kind: 'failed', message: message(e) }),
    );
  };

  const cancel = (file: ReleaseFile) => {
    const ctl = controllers.current.get(file.name);
    if (!ctl) return;
    ctl.abort();
    set(file.name, { kind: 'cancelling' });
  };

  return (
    <section aria-labelledby="get-release" className="flex flex-col gap-5 rounded-2xl border border-border bg-surface p-6">
      <h2 id="get-release" className="m-0 text-xl font-bold">
        Get this release
      </h2>
      <div className="flex flex-wrap gap-6">
        <div className="flex min-w-0 flex-[1_1_340px] flex-col gap-3">
          <strong className="text-base">In your browser</strong>
          <span className="text-sm leading-relaxed text-muted">
            Entmoot runs the Colibri light client in your browser to check Ethereum’s answer and the name’s proof, then checks every
            file from IPFS against its address while saving it.
          </span>
          {files === undefined ? (
            <span className="text-[13px] text-muted">Files can be downloaded once the release is checked.</span>
          ) : files.length === 0 ? (
            <span className="text-[13px] text-muted">This release has no files.</span>
          ) : (
            <ul aria-label={`Files of ${title}`} className="m-0 flex list-none flex-col gap-2 p-0">
              {files.map((f) => (
                <FileRow
                  key={f.name}
                  file={f}
                  command={command}
                  state={states[f.name] ?? { kind: 'idle' }}
                  onDownload={() => start(f)}
                  onCancel={() => cancel(f)}
                />
              ))}
            </ul>
          )}
        </div>
        <div className="flex min-w-0 flex-[1_1_420px] flex-col gap-3">
          <strong className="text-base">On your computer, with Docker</strong>
          <span className="text-sm leading-relaxed text-muted">
            The same checks, run locally. Ethereum is checked with the Colibri light client, so no RPC provider has to be trusted.
          </span>
          <div className="flex flex-col gap-3 rounded-xl bg-[#002C41] px-4.5 py-4 text-[#F8F8F8]">
            <CopyCommand command={command} />
          </div>
          <span className="text-[13px] text-muted">The Entmoot CLI is coming soon: this command works once it is published.</span>
        </div>
      </div>
    </section>
  );
}
