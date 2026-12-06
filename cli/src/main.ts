#!/usr/bin/env node
// The `entmoot` command. Only `pull` for now (cli/src/pull.ts).
import { spawn } from 'node:child_process';
import process from 'node:process';
import { bakedCheckpoint } from '../../app/lib/checkpoint.ts';
import { EXIT, USAGE, type PullDeps, pull } from './pull.ts';
import { defaultCacheDir } from './state.ts';

declare const __ENTMOOT_VERSION__: string;

const ARCH: Record<string, string> = { x64: 'amd64', arm64: 'arm64', arm: 'arm', ia32: '386' };

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === '--version' || command === '-v') {
    process.stdout.write(`${__ENTMOOT_VERSION__}\n`);
    return EXIT.ok;
  }
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(USAGE);
    return command === undefined ? EXIT.usage : EXIT.ok;
  }
  if (command !== 'pull') {
    process.stdout.write(`entmoot: unknown command; try \`entmoot pull --help\`\n`);
    return EXIT.usage;
  }

  // Colibri probes `localStorage` for its default storage, and Node 25+ warns on that access. Its state goes
  // to our own store (cli/src/state.ts) anyway, registered before the first request.
  Object.defineProperty(globalThis, 'localStorage', { value: undefined, configurable: true, writable: true });

  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort(new Error('interrupted')));

  // A progress line on stderr while a file downloads, cleared before the next line of output.
  const tty = process.stderr.isTTY === true;
  let progressShown = false;
  const clearProgress = () => {
    if (progressShown) process.stderr.write('\r\x1b[K');
    progressShown = false;
  };
  const deps: PullDeps = {
    write: (s) => {
      clearProgress();
      process.stdout.write(s);
    },
    ...(tty
      ? {
          progress: (name: string, done: number, total: number) => {
            const pct = total > 0 ? Math.floor((done / total) * 100) : 0;
            process.stderr.write(`\r\x1b[K  ${name}  ${pct}%`);
            progressShown = true;
          },
        }
      : {}),
    spawn,
    cacheDir: defaultCacheDir(),
    platform: `linux/${ARCH[process.arch] ?? process.arch}`,
    bakedCheckpoint,
    signal: controller.signal,
  };
  return pull(rest, deps);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`entmoot: unexpected error: ${e instanceof Error ? e.name : 'unknown'}\n`);
    process.exit(EXIT.failedCheck);
  },
);
