// `entmoot pull <release>`: resolve a DAppNode release with the Colibri light client and our resolver's storage
// proof, fetch every file CID-checked from IPFS, and load the image into Docker. Each check is printed as it
// passes; the first failed check stops the run with a non-zero exit code and names the step.
//
// The verification is the app's own code, not a copy: `colibriTransport` (app/lib/colibri.ts), `resolveRelease`
// (app/lib/packages.ts), `releaseFiles` and `downloadFile` (app/lib/release.ts).
//
// Files go into a new directory named after the release: `<--out>/<ens name>`, or a temporary directory that
// is removed after `docker load`. Each file is written to a temporary name and given its own name only after
// its CID verified; nothing is overwritten. `docker load` runs after every file verified, only on the image
// archive the verified manifest names, spawned without a shell.
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { chmod, copyFile, link, mkdir, mkdtemp, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { type Address, type Hex, type PublicClient, createPublicClient } from 'viem';
import { mainnet } from 'viem/chains';
import { type Checkpoint, isCheckpointRoot } from '../../app/lib/checkpoint.ts';
import { colibriTransport } from '../../app/lib/colibri.ts';
import { type Namespace, type ReleaseKind, type VerifyStep, ROOT_NAME, ReleaseError, resolveRelease, versionName } from '../../app/lib/packages.ts';
import { DEFAULT_GATEWAY, MANIFEST_FILE, type ReleaseFile, downloadFile, releaseFiles } from '../../app/lib/release.ts';
import { fileStateStore } from './state.ts';

export const EXIT = { ok: 0, failedCheck: 1, usage: 2, docker: 3 } as const;

export const USAGE = `Usage: entmoot pull <release> [--out <dir>] [--prover <https url>] [--checkpoint <root>]

  <release>   v3-0-29.prysm.dnp.dappnode.blossomlabs.eth, latest.prysm.dnp.dappnode.blossomlabs.eth,
              prysm.dnp.dappnode.blossomlabs.eth (latest), or dnp/prysm/3.0.29, dnp/prysm/latest, dnp/prysm
  --out       save the verified files in <dir>/<release name> instead of loading the image into Docker
  --prover    Colibri prover to use (https only; default: Colibri's own list)
  --checkpoint  Ethereum beacon block root to trust instead of the one baked into this build
`;

export type Spawn = (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess;

export type PullDeps = {
  /** Output (stdout). */
  write: (s: string) => void;
  /** Download progress, per block. */
  progress?: (name: string, done: number, total: number) => void;
  spawn: Spawn;
  /** Colibri's state, namespaced by checkpoint. */
  cacheDir: string;
  /** Where a release goes without `--out`. Default: the OS temp directory. */
  tmpDir?: string;
  /** Docker platform of this host, e.g. `linux/amd64`. */
  platform: string;
  /** The trust anchor baked into this build. */
  bakedCheckpoint: () => Checkpoint;
  /** Default: the deployment's Universal Resolver. */
  universalResolver?: Address;
  /** The only resolver whose answers count. Default: the deployment's resolver. */
  ensResolver?: Address;
  /** IPFS gateway (untrusted). Default: DEFAULT_GATEWAY. */
  gateway?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
};

export class InvalidTargetError extends Error {
  override name = 'InvalidTargetError';
}

export type Target = { ensName: string; ns: Namespace; name: string; versionOrTag?: string; kind?: ReleaseKind };

const MAX_INPUT = 300;
const ROOT_SUFFIX = `.${ROOT_NAME}`;

/**
 * A release named either by its ENS name (`v3-0-29.prysm.dnp.dappnode.blossomlabs.eth`, `latest.prysm…`, or the
 * bare package name) or as `ns/name[/version-or-tag]`. Every label is checked with the PackageLabels rules
 * (versionName); anything else, path separators and control characters included, throws.
 */
export function parseTarget(input: string): Target {
  if (input.length === 0 || input.length > MAX_INPUT) throw new InvalidTargetError('empty or too long');
  let ns: string;
  let name: string;
  let versionOrTag: string | undefined;
  let kind: ReleaseKind | undefined;
  if (input.endsWith(ROOT_SUFFIX)) {
    const labels = input.slice(0, -ROOT_SUFFIX.length).split('.');
    if (labels.length === 2) [name, ns] = labels;
    else if (labels.length === 3) {
      [versionOrTag, name, ns] = labels;
      // a version label is "v" + the version with '.' → '-'; a version without dots gives the same label back
      kind = /^v[0-9]/.test(versionOrTag) ? 'version' : 'tag';
      if (kind === 'version') versionOrTag = versionOrTag.slice(1);
    } else throw new InvalidTargetError('not a package or release name');
  } else {
    const parts = input.split('/');
    if (parts.length !== 2 && parts.length !== 3) throw new InvalidTargetError('not ns/name[/version]');
    [ns, name, versionOrTag] = parts;
  }
  const ensName = versionName(ns as Namespace, name, versionOrTag, kind);
  if (input.endsWith(ROOT_SUFFIX) && ensName !== input) throw new InvalidTargetError('not a canonical release name');
  return { ensName, ns: ns as Namespace, name, ...(versionOrTag !== undefined ? { versionOrTag } : {}), ...(kind ? { kind } : {}) };
}

/** Control characters and bidi overrides/isolates escaped, so untrusted text cannot drive the terminal. */
export function show(s: string, max = 300): string {
  const cut = s.length > max ? s.slice(0, max) + '…' : s;
  return cut.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

type Detail = (e: unknown) => string;

/**
 * Error text for printing: URLs (which may carry keys) replaced, and so is any scheme-less `host[:port]/path?query`
 * fragment of the configured prover and gateway hosts; unsafe characters escaped.
 */
export function redactor(hosts: string[]): Detail {
  const escaped = hosts.filter((h) => h.length > 0).map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const hostRe = escaped.length ? new RegExp(`(?:${escaped.join('|')})(?::\\d+)?[^\\s"'\\\\]*`, 'gi') : undefined;
  return (e) => {
    const m = typeof e === 'string' ? e : e instanceof Error ? ((e as { shortMessage?: string }).shortMessage ?? e.message) : String(e);
    let out = m.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'\\]+/gi, '<url>');
    if (hostRe) out = out.replace(hostRe, '<host>');
    return show(out);
  };
}

/** viem's `details` of the error behind a failed step (e.g. an HTTP status), redacted like the message. */
function causeDetail(e: unknown, detail: Detail): string {
  const d = (e as { details?: unknown } | undefined)?.details;
  // short ones only: a revert's details repeat the whole call
  return typeof d === 'string' && d.length > 0 && d.length <= 200 ? ` (${detail(d)})` : '';
}

/** A URL's origin only (never its path or query), or undefined if it is not a URL. */
function origin(v: string): URL | undefined {
  try {
    return new URL(v);
  } catch {
    return undefined;
  }
}

/** An https URL without credentials or query, for use (only its origin is printed). */
function proverUrl(v: string): string {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new InvalidTargetError('--prover is not a URL');
  }
  if (u.protocol !== 'https:') throw new InvalidTargetError('--prover must be an https URL');
  if (u.username || u.password || u.search) throw new InvalidTargetError('--prover must not carry credentials or a query string');
  return u.href;
}

const STEP_LABEL: Record<VerifyStep['id'], string> = { colibri: 'Colibri', proof: 'Resolver proof', ipfs: 'Release directory' };
const STEP_OK: Record<VerifyStep['id'], string> = {
  colibri: 'Ethereum reads proven by the light client, pinned to one verified block',
  proof: "our resolver accepted the Arbitrum storage proof for the release's records",
  ipfs: '',
};

function mb(n: number): string {
  return n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

export const MAX_MANIFEST_BYTES = 512 * 1024;
const MANIFEST_NAME = /^[a-z0-9][a-z0-9.-]{0,127}$/;
const MANIFEST_VERSION = /^[0-9][0-9A-Za-z.+-]{0,63}$/;

/**
 * The one image archive `docker load` may get (ruling R19): `<manifest name>_<version>_linux-<host arch>.txz`, only
 * if the manifest declares the host's platform in `architectures` and that exact file is in the verified listing.
 * Nothing else: no `image.path`, no legacy `.tar.xz`, no default architecture. Otherwise `reason` says why.
 */
export function imageArchives(manifest: Uint8Array | undefined, files: string[], platform: string): { file: string } | { reason: string } {
  if (!manifest) return { reason: `the release has no ${MANIFEST_FILE}` };
  let m: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(manifest));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { reason: `${MANIFEST_FILE} is not a JSON object` };
    m = parsed as Record<string, unknown>;
  } catch {
    return { reason: `${MANIFEST_FILE} is not JSON` };
  }
  const arch = /^linux\/([a-z0-9]{1,16})$/.exec(platform)?.[1];
  if (!arch) return { reason: `no image archives exist for ${platform}` };
  if (typeof m.name !== 'string' || !MANIFEST_NAME.test(m.name)) return { reason: `${MANIFEST_FILE} has no valid name` };
  if (typeof m.version !== 'string' || !MANIFEST_VERSION.test(m.version)) return { reason: `${MANIFEST_FILE} has no valid version` };
  if (!Array.isArray(m.architectures)) return { reason: `${MANIFEST_FILE} declares no architectures` };
  if (!m.architectures.includes(platform)) return { reason: `${MANIFEST_FILE} does not declare ${platform} in its architectures` };
  const file = `${m.name}_${m.version}_linux-${arch}.txz`;
  if (!files.includes(file)) return { reason: `the release has no ${file} for ${platform}` };
  return { file };
}

/** Downloads `file` CID-checked into `dir` under a temporary name; gives it its own name only once verified. */
async function saveVerified(file: ReleaseFile, dir: string, deps: PullDeps, signal: AbortSignal): Promise<void> {
  const final = join(dir, file.name);
  // downloadFile refuses unsafe names too; this keeps the path inside `dir` whatever the name
  if (dirname(final) !== dir || basename(final) !== file.name) throw new Error('unsafe file name');
  const tmp = join(dir, `.entmoot-${randomBytes(8).toString('hex')}.partial`);
  const fh = await open(tmp, 'wx', 0o644);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await fh.close();
  };
  const sink = new WritableStream<Uint8Array>({
    async write(chunk) {
      for (let at = 0; at < chunk.length; ) at += (await fh.write(chunk, at, chunk.length - at)).bytesWritten;
    },
    async close() {
      await fh.sync();
      await close();
    },
    async abort() {
      await close();
    },
  });
  try {
    await downloadFile(file.cid, file.name, (done, total) => deps.progress?.(file.name, done, total), signal, {
      sink,
      gateway: deps.gateway ?? DEFAULT_GATEWAY,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
    // both fail if the name is taken: a release listing a name twice cannot overwrite a verified file
    try {
      await link(tmp, final);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${file.name} is listed twice`);
      await copyFile(tmp, final, constants.COPYFILE_EXCL);
    }
  } finally {
    await close().catch(() => {});
    await rm(tmp, { force: true });
  }
}

type DockerResult = { missing: true } | { missing?: false; code: number; stdout: string; stderr: string };
const MAX_DOCKER_OUTPUT = 64 * 1024;

function dockerLoad(spawn: Spawn, archive: string, detail: Detail): Promise<DockerResult> {
  return new Promise((done) => {
    let child: ChildProcess;
    try {
      // an argument array and no shell: the path is never parsed as a command line
      child = spawn('docker', ['load', '--input', archive], { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      done((e as NodeJS.ErrnoException).code === 'ENOENT' ? { missing: true } : { code: -1, stdout: '', stderr: detail(e) });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d: Buffer) => void (stdout.length < MAX_DOCKER_OUTPUT && (stdout += d.toString())));
    child.stderr?.on('data', (d: Buffer) => void (stderr.length < MAX_DOCKER_OUTPUT && (stderr += d.toString())));
    child.on('error', (e: NodeJS.ErrnoException) => done(e.code === 'ENOENT' ? { missing: true } : { code: -1, stdout, stderr: e.message }));
    child.on('close', (code: number | null) => done({ code: code ?? -1, stdout, stderr }));
  });
}

/** `entmoot pull` with its arguments (after the command). Returns the exit code. */
export async function pull(argv: string[], deps: PullDeps): Promise<number> {
  const say = (s = '') => deps.write(s + '\n');
  const signal = deps.signal ?? new AbortController().signal;

  // Before the prover and gateway are known, only URLs are redacted.
  let detail = redactor([]);

  // ---- arguments, all checked before anything touches the network
  let positionals: string[];
  let values: { out?: string; prover?: string; checkpoint?: string; help?: boolean };
  try {
    ({ positionals, values } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: { out: { type: 'string' }, prover: { type: 'string' }, checkpoint: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    }));
  } catch (e) {
    say(`entmoot: ${detail(e)}`);
    deps.write(USAGE);
    return EXIT.usage;
  }
  if (values.help) {
    deps.write(USAGE);
    return EXIT.ok;
  }
  if (positionals.length !== 1) {
    deps.write(USAGE);
    return EXIT.usage;
  }
  const input = positionals[0];
  let target: Target;
  try {
    target = parseTarget(input);
  } catch {
    say(`entmoot: invalid release name "${show(input, 100)}"`);
    say(`  expected <version|tag>.<package>.<dnp|public>${ROOT_SUFFIX} or <dnp|public>/<package>[/<version|tag>]`);
    return EXIT.usage;
  }
  let prover: string | undefined;
  try {
    prover = values.prover === undefined ? undefined : proverUrl(values.prover);
  } catch (e) {
    say(`entmoot: ${detail(e)}`);
    return EXIT.usage;
  }
  const gateway = deps.gateway ?? DEFAULT_GATEWAY;
  const proverAt = prover ? origin(prover) : undefined;
  const gatewayAt = origin(gateway);
  detail = redactor([proverAt?.host ?? '', gatewayAt?.host ?? '']);
  let checkpoint: { root: Hex; source: string };
  if (values.checkpoint !== undefined) {
    if (!isCheckpointRoot(values.checkpoint)) {
      say('entmoot: --checkpoint must be a 32-byte non-zero beacon block root (0x + 64 hex digits)');
      return EXIT.usage;
    }
    checkpoint = { root: values.checkpoint.toLowerCase() as Hex, source: 'given with --checkpoint (date not known)' };
  } else {
    try {
      const cp = deps.bakedCheckpoint();
      checkpoint = { root: cp.root, source: `slot ${cp.slot}, fetched ${cp.fetchedAt}, baked into this build` };
    } catch (e) {
      say(`entmoot: no trusted checkpoint (${detail(e)}); pass one with --checkpoint`);
      return EXIT.usage;
    }
  }

  // ---- where the release goes. With --out: staged in a hidden `<out>/.<ens name>.partial-XXXX` and renamed to
  // `<out>/<ens name>` only once everything verified (an interrupted run leaves only the hidden directory).
  // Without: a temporary directory, removed after docker load. Either way the directory is new and ours.
  const base = values.out !== undefined ? resolve(values.out) : undefined;
  const finalDir = base ? join(base, target.ensName) : undefined;
  if (finalDir && existsSync(finalDir)) {
    say(`entmoot: ${finalDir} already exists; refusing to overwrite it`);
    return EXIT.usage;
  }
  let workDir: string;
  let releaseDir: string;
  try {
    if (base) {
      await mkdir(base, { recursive: true });
      workDir = releaseDir = await mkdtemp(join(base, `.${target.ensName}.partial-`));
    } else {
      const t = deps.tmpDir ?? tmpdir();
      await mkdir(t, { recursive: true });
      workDir = await mkdtemp(join(t, 'entmoot-'));
      releaseDir = join(workDir, target.ensName);
      await mkdir(releaseDir);
    }
  } catch (e) {
    say(`entmoot: cannot create the output directory: ${detail(e)}`);
    return EXIT.usage;
  }
  /** On a failed check nothing of the release is kept: the directory is ours and holds only its files. */
  const discard = async () => {
    await rm(workDir, { recursive: true, force: true });
  };
  const fail = async (step: string, why: string) => {
    say(`✗ ${step}: ${why}`);
    await discard();
    say('Verification failed; nothing was kept.');
    return EXIT.failedCheck;
  };

  say(`entmoot pull ${target.ensName}`);
  say('Trusting:');
  say(`  Ethereum checkpoint ${checkpoint.root} (${checkpoint.source})`);
  say(`  Colibri prover: ${proverAt ? proverAt.origin : "Colibri's default provers"} (it supplies proofs; the light client checks them)`);
  say(`Not trusted: the IPFS gateway ${gatewayAt ? gatewayAt.origin : '(invalid URL)'} (every block is checked against its CID)`);
  say();

  // ---- checks 1 and 2: Colibri and the resolver proof
  let cid: string;
  try {
    const client = createPublicClient({
      chain: mainnet,
      transport: colibriTransport({ checkpoint: checkpoint.root, store: fileStateStore(deps.cacheDir), ...(prover ? { prover } : {}) }),
    }) as PublicClient;
    const release = await resolveRelease(target.ns, target.name, target.versionOrTag, {
      client,
      signal,
      ...(target.kind ? { kind: target.kind } : {}),
      ...(deps.universalResolver ? { universalResolver: deps.universalResolver } : {}),
      ...(deps.ensResolver ? { ensResolver: deps.ensResolver } : {}),
    });
    cid = release.cid;
    say(`✓ ${STEP_LABEL.colibri}: ${STEP_OK.colibri}`);
    say(`✓ ${STEP_LABEL.proof}: ${STEP_OK.proof}; contenthash ipfs://${cid}`);
    if (release.texts.version) say(`  version ${show(release.texts.version, 100)}`);
  } catch (e) {
    if (!(e instanceof ReleaseError)) return fail('Resolve', detail(e));
    const failed = e.steps.find((s) => s.status === 'failed');
    for (const s of e.steps) {
      if (s.status === 'ok') say(`✓ ${STEP_LABEL[s.id]}: ${STEP_OK[s.id]}`);
      else if (s === failed) say(`✗ ${STEP_LABEL[s.id]}: ${detail(s.detail ?? e.message)}${causeDetail(e.cause, detail)}`);
      else if (failed) say(`· ${STEP_LABEL[s.id]}: not checked`);
    }
    if (failed) {
      await discard();
      say('Verification failed; nothing was kept.');
      return EXIT.failedCheck;
    }
    return fail('Release', detail(e)); // e.g. no release at this name: proven absent
  }

  // ---- check 3: the release directory listing, CID-checked
  const ipfs = { gateway, signal, ...(deps.fetch ? { fetch: deps.fetch } : {}) };
  let files: ReleaseFile[];
  try {
    files = await releaseFiles(cid, ipfs);
  } catch (e) {
    return fail(STEP_LABEL.ipfs, detail(e));
  }
  say(`✓ ${STEP_LABEL.ipfs}: ${cid} lists ${files.length} files (CID-checked)`);

  // ---- check 4: every file, CID-checked block by block
  for (const f of files) {
    try {
      await saveVerified(f, releaseDir, deps, signal);
    } catch (e) {
      return fail(`File ${show(f.name)}`, signal.aborted ? 'interrupted' : detail(e));
    }
    say(`✓ File ${show(f.name)}  ${mb(f.size)}  ${f.cid}`);
  }
  say(`All ${files.length} files verified.`);

  if (finalDir) {
    // checked again: rename() would replace an empty directory created meanwhile
    if (existsSync(finalDir)) {
      say(`entmoot: ${finalDir} appeared while downloading; the verified files are kept in ${releaseDir}`);
      return EXIT.usage;
    }
    // mkdtemp made the staging directory 0700; the saved release gets a normal directory's mode (0755 under the
    // usual umask). Set on the staging directory just before the rename, so no path that could be swapped meanwhile
    // is ever chmod-ed, and the release never appears under its final name with the wrong mode.
    try {
      await chmod(releaseDir, 0o755 & ~process.umask());
    } catch (e) {
      say(`entmoot: warning: cannot set the mode of ${releaseDir}: ${detail(e)}`);
    }
    try {
      await rename(releaseDir, finalDir);
    } catch (e) {
      say(`entmoot: cannot rename to ${finalDir}: ${detail(e)}; the verified files are kept in ${releaseDir}`);
      return EXIT.usage;
    }
    say(`Saved in ${finalDir}`);
    return EXIT.ok;
  }

  // ---- docker load: only now, and only the R19 image archive for this host
  let manifest: Uint8Array | undefined;
  if (files.some((f) => f.name === MANIFEST_FILE)) {
    const manifestPath = join(releaseDir, MANIFEST_FILE);
    if ((await stat(manifestPath)).size > MAX_MANIFEST_BYTES) return fail('Manifest', `${MANIFEST_FILE} is over ${MAX_MANIFEST_BYTES / 1024} KiB`);
    manifest = await readFile(manifestPath);
  }
  const image = imageArchives(manifest, files.map((f) => f.name), deps.platform);
  if ('reason' in image) {
    say(`✗ Nothing to load into Docker: ${show(image.reason)}`);
    say(`The verified files are kept in ${releaseDir}`);
    return EXIT.docker;
  }
  say(`docker load ${show(image.file)}`);
  const r = await dockerLoad(deps.spawn, join(releaseDir, image.file), detail);
  if (r.missing) {
    say(`✗ docker was not found. The verified files are kept in ${releaseDir}`);
    return EXIT.docker;
  }
  if (r.code !== 0) {
    say(`✗ docker load failed (exit code ${r.code}): ${show(r.stderr.trim(), 500)}`);
    say(`The verified files are kept in ${releaseDir}`);
    return EXIT.docker;
  }
  const loaded = r.stdout.split('\n').flatMap((l) => {
    const m = /^Loaded image(?: ID)?: (.+)$/.exec(l.trim());
    return m ? [m[1]] : [];
  });
  for (const tag of loaded) say(`  loaded ${show(tag, 200)}`);
  if (loaded.length === 0) say('  docker reported no image tags');
  await discard();
  return EXIT.ok;
}
