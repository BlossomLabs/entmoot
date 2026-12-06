// Regenerates test/agents/fixtures/releases/*. Run: bun test/agents/fixtures/generate.ts
// Base manifest and compose are the prysm 3.0.29 release files kept in releases/clean.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = join(import.meta.dirname, 'releases');
const manifest = JSON.parse(readFileSync(join(root, 'clean/dappnode_package.json'), 'utf8'));
const compose = readFileSync(join(root, 'clean/docker-compose.yml'), 'utf8');
const wizard = {
  version: '2',
  fields: [
    {
      id: 'FEE_RECIPIENT_ADDRESS',
      target: { type: 'environment', name: 'FEE_RECIPIENT_ADDRESS', service: ['beacon-chain', 'validator'] },
      title: 'Fee recipient',
      description: 'Address that receives block rewards',
      pattern: '^0x[0-9a-fA-F]{40}$',
      required: true,
    },
  ],
};

const tar = (dir: string, out: string, files: string[]) =>
  execFileSync('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-cf', out, '-C', dir, ...files]);

/** A tiny docker-save style archive: manifest.json plus one layer tar. */
function image(out: string, layerFiles: Record<string, string>, xz: boolean) {
  const w = mkdtempSync(join(tmpdir(), 'gen-'));
  const lay = join(w, 'lay');
  const img = join(w, 'img');
  mkdirSync(lay, { recursive: true });
  mkdirSync(join(img, 'abc'), { recursive: true });
  for (const [p, c] of Object.entries(layerFiles)) {
    mkdirSync(dirname(join(lay, p)), { recursive: true });
    writeFileSync(join(lay, p), c);
  }
  tar(lay, join(img, 'abc', 'layer.tar'), Object.keys(layerFiles));
  writeFileSync(join(img, 'manifest.json'), JSON.stringify([{ Config: 'cfg.json', RepoTags: ['x:1'], Layers: ['abc/layer.tar'] }]));
  writeFileSync(join(img, 'cfg.json'), '{}');
  const t = join(w, 'img.tar');
  tar(img, t, ['manifest.json', 'cfg.json', 'abc']);
  if (xz) writeFileSync(out, execFileSync('xz', ['-9', '-c', t], { maxBuffer: 1 << 26 }));
  else cpSync(t, out);
  rmSync(w, { recursive: true });
}

function release(name: string, o: { c?: string; layer?: Record<string, string>; xz?: boolean } = {}) {
  const { c = compose, layer = { 'etc/hello.txt': 'hello\n' }, xz = true } = o;
  const d = join(root, name);
  const tmp = mkdtempSync(join(tmpdir(), 'gen-rel-'));
  mkdirSync(tmp, { recursive: true });
  writeFileSync(join(tmp, 'dappnode_package.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(tmp, 'docker-compose.yml'), c);
  writeFileSync(join(tmp, 'setup-wizard.json'), JSON.stringify(wizard, null, 2) + '\n');
  for (const p of ['amd64', 'arm64']) image(join(tmp, `${manifest.name}_${manifest.version}_linux-${p}.${xz ? 'tar.xz' : 'tar'}`), layer, xz);
  rmSync(d, { recursive: true, force: true });
  cpSync(tmp, d, { recursive: true });
  rmSync(tmp, { recursive: true });
}

release('clean');
release('secret', {
  layer: { 'root/.ssh/id_rsa': `-----BEGIN RSA PRIVATE KEY-----\n${'ZmFrZWZha2VmYWtl'.repeat(4)}\n${'ZmFrZWZha2VmYWtl'.repeat(4)}\nZmFrZQ==\n-----END RSA PRIVATE KEY-----\n` },
});
release('privileged', { c: compose.replace('    restart: on-failure\n', '    restart: on-failure\n    privileged: true\n') });
release('oldcve', { xz: false });
