import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Budget, BudgetError, unpackTar } from '../../../agents/reviewer/checks/archive.ts';
import { checkCompose } from '../../../agents/reviewer/checks/compose.ts';
import { checkManifest } from '../../../agents/reviewer/checks/manifest.ts';
import { buildReport, type Finding } from '../../../agents/reviewer/checks/report.ts';
import { checkSecrets, pemHits } from '../../../agents/reviewer/checks/secrets.ts';
import { checkVulns, defaultRun, type VulnDeps } from '../../../agents/reviewer/checks/vulns.ts';
import { defaultChecks } from '../../../agents/reviewer/jobs.ts';
import { loadRelease } from '../../../agents/reviewer/release.ts';

const FIX = join(import.meta.dirname, '../fixtures/releases');
const tmps: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), 'checks-test-'));
  tmps.push(d);
  return d;
};
afterAll(() => tmps.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Copies a fixture to a temp dir so a test can edit it. */
function copyFixture(name: string): string {
  const d = join(scratch(), name);
  cpSync(join(FIX, name), d, { recursive: true });
  return d;
}
const editJson = (file: string, f: (j: any) => void) => {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  f(j);
  writeFileSync(file, JSON.stringify(j));
};
const sev = (fs: Finding[]) => fs.map((f) => f.severity);
const composeWith = async (compose: string, tweakManifest?: (m: any) => void) => {
  const d = copyFixture('clean');
  writeFileSync(join(d, 'docker-compose.yml'), compose);
  if (tweakManifest) editJson(join(d, 'dappnode_package.json'), tweakManifest);
  return checkCompose(await loadRelease(d));
};

type RawEntry = { name: string; type?: string; data?: Buffer | string; link?: string; mode?: string };
/** Hand-built tar so hostile entry names and types can be tested (GNU tar refuses to write them). */
function rawTar(entries: RawEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    const h = Buffer.alloc(512);
    h.write(e.name, 0, 100);
    h.write((e.mode ?? '0000644') + '\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write(e.type ?? '0', 156);
    if (e.link) h.write(e.link, 157, 100);
    h.write('ustar\0' + '00', 257);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
const unpack = async (entries: RawEntry[], max = 1 << 20) => {
  const w = scratch();
  writeFileSync(join(w, 'in.tar'), rawTar(entries));
  const dest = join(w, 'out');
  return { dest, res: await unpackTar(join(w, 'in.tar'), dest, new Budget(max)) };
};
const releaseWith = async (name: string, tarBytes: Buffer) => {
  const d = copyFixture('clean');
  writeFileSync(join(d, name), tarBytes);
  const r = await loadRelease(d);
  return { ...r, archives: r.archives.filter((a) => a.name === name) };
};
/** A complete (fake) PEM private key with the given label, line break and optional header lines. */
const pemKey = (label = 'PRIVATE KEY', nl = '\n', headers = '', lines = 5) =>
  `-----BEGIN ${label}-----${nl}${headers}${('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7' + 'q'.repeat(12)).repeat(lines).match(/.{1,64}/g)!.join(nl)}${nl}-----END ${label}-----${nl}`;
/** A minimal valid ELF64 shared object: one section per entry (PROGBITS, executable or not), then the section table, then `tail`. */
function elfFile(sections: { exec: boolean; data: Buffer | string }[], tail: Buffer | string = ''): Buffer {
  const h = Buffer.alloc(64);
  h.write('\x7fELF', 0, 'latin1');
  [h[4], h[5], h[6]] = [2, 1, 1];
  h.writeUInt16LE(3, 16); // ET_DYN
  h.writeUInt16LE(0x3e, 18);
  h.writeUInt32LE(1, 20);
  let off = 64;
  const bodies: Buffer[] = [];
  const table: Buffer[] = [Buffer.alloc(64)];
  for (const s of sections) {
    const data = Buffer.from(s.data, 'latin1');
    const e = Buffer.alloc(64);
    e.writeUInt32LE(1, 4); // SHT_PROGBITS
    e.writeBigUInt64LE(s.exec ? 6n : 2n, 8); // ALLOC|EXECINSTR or ALLOC
    e.writeBigUInt64LE(BigInt(off), 0x18);
    e.writeBigUInt64LE(BigInt(data.length), 0x20);
    table.push(e);
    bodies.push(data);
    off += data.length;
  }
  h.writeBigUInt64LE(BigInt(off), 0x28);
  h.writeUInt16LE(64, 0x34);
  h.writeUInt16LE(64, 0x3a);
  h.writeUInt16LE(table.length, 0x3c);
  return Buffer.concat([h, ...bodies, ...table, Buffer.from(tail, 'latin1')]);
}
/** A minimal valid 64-bit little-endian Mach-O with one `__TEXT,<sect>` section holding `data`. */
function machoFile(data: string, sect = '__const'): Buffer {
  const h = Buffer.alloc(32);
  h.writeUInt32LE(0xfeedfacf, 0);
  h.writeUInt32LE(1, 16); // ncmds
  h.writeUInt32LE(152, 20); // sizeofcmds
  const cmd = Buffer.alloc(152);
  cmd.writeUInt32LE(0x19, 0);
  cmd.writeUInt32LE(152, 4);
  cmd.write('__TEXT', 8, 'latin1');
  cmd.writeUInt32LE(1, 64); // nsects
  cmd.write(sect, 72, 'latin1');
  cmd.write('__TEXT', 88, 'latin1');
  cmd.writeBigUInt64LE(BigInt(data.length), 72 + 40);
  cmd.writeUInt32LE(184, 72 + 48);
  return Buffer.concat([h, cmd, Buffer.from(data, 'latin1')]);
}
/** A minimal valid PE with one section holding `data`; `ch` is its characteristics (default initialized read-only data). */
function peFile(data: string, ch = 0x40000040): Buffer {
  const h = Buffer.alloc(0x80);
  h.write('MZ', 0, 'latin1');
  h.writeUInt32LE(0x40, 0x3c);
  h.write('PE\0\0', 0x40, 'latin1');
  h.writeUInt16LE(0x8664, 0x44);
  h.writeUInt16LE(1, 0x46); // sections
  h.write('.rdata', 0x58, 'latin1');
  h.writeUInt32LE(data.length, 0x58 + 16);
  h.writeUInt32LE(0x80, 0x58 + 20);
  h.writeUInt32LE(ch, 0x58 + 36);
  return Buffer.concat([h, Buffer.from(data, 'latin1')]);
}
/** An ELF-like file: ELF magic, NULs, then `inner` (no valid headers). */
const elf = (inner: string) => Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), Buffer.alloc(64), Buffer.from(inner, 'latin1'), Buffer.alloc(16)]);
const svc = (extra: string) => `services:\n  a:\n    image: a:1\n${extra}\n`;

describe('loadRelease', () => {
  it('loads manifest, compose, wizard, files and platform-tagged archives', async () => {
    const r = await loadRelease(join(FIX, 'clean'));
    expect(r.manifest.name).toBe('prysm.dnp.dappnode.eth');
    expect(r.compose.services['beacon-chain']).toBeDefined();
    expect(r.wizard).toBeDefined();
    expect(r.files).toContain('docker-compose.yml');
    expect(r.archives.map((a) => a.platform).sort()).toEqual(['linux/amd64', 'linux/arm64']);
  });
});

describe('checkManifest', () => {
  it('clean release has no findings', async () => {
    expect(checkManifest(await loadRelease(join(FIX, 'clean')))).toEqual([]);
  });
  it('flags a listed file that is missing', async () => {
    const d = copyFixture('clean');
    editJson(join(d, 'dappnode_package.json'), (m) => {
      m.avatar = 'avatar.png';
      m.files = ['grafana-dashboard.json'];
    });
    const fs = checkManifest(await loadRelease(d));
    expect(fs.map((f) => [f.severity, f.title, f.file])).toEqual([
      ['medium', 'Listed file missing', 'avatar.png'],
      ['medium', 'Listed file missing', 'grafana-dashboard.json'],
    ]);
  });
  it('flags a declared platform without an image archive', async () => {
    const d = copyFixture('clean');
    rmSync(join(d, 'prysm.dnp.dappnode.eth_3.0.29_linux-arm64.tar.xz'));
    const fs = checkManifest(await loadRelease(d));
    expect(fs).toHaveLength(1);
    expect(fs[0]).toMatchObject({ check: 'manifest', severity: 'medium' });
    expect(fs[0].detail).toContain('linux/arm64');
  });
  it('flags an archive for an undeclared platform', async () => {
    const d = copyFixture('clean');
    editJson(join(d, 'dappnode_package.json'), (m) => (m.architectures = ['linux/amd64']));
    const fs = checkManifest(await loadRelease(d));
    expect(fs.map((f) => f.title)).toEqual(['Image archive for undeclared platform']);
  });
  it('flags a missing upstream version', async () => {
    const d = copyFixture('clean');
    editJson(join(d, 'dappnode_package.json'), (m) => delete m.upstream);
    const fs = checkManifest(await loadRelease(d));
    expect(fs.map((f) => f.title)).toEqual(['No upstream version']);
  });
  it('accepts upstreamVersion as the upstream version', async () => {
    const d = copyFixture('clean');
    editJson(join(d, 'dappnode_package.json'), (m) => {
      delete m.upstream;
      m.upstreamVersion = 'v1.2.3';
    });
    expect(checkManifest(await loadRelease(d))).toEqual([]);
  });
});

describe('checkCompose', () => {
  it('clean release has no findings', async () => {
    expect(checkCompose(await loadRelease(join(FIX, 'clean')))).toEqual([]);
  });
  it('privileged undisclosed -> high', async () => {
    const fs = checkCompose(await loadRelease(join(FIX, 'privileged')));
    expect(fs).toHaveLength(1);
    expect(fs[0]).toMatchObject({ check: 'compose', severity: 'high', file: 'docker-compose.yml' });
    expect(fs[0].title).toMatch(/privileged/i);
  });
  it('privileged disclosed in manifest warnings -> info', async () => {
    const d = copyFixture('privileged');
    editJson(join(d, 'dappnode_package.json'), (m) => (m.warnings = { onInstall: 'The validator service runs a privileged container to manage devices.' }));
    const fs = checkCompose(await loadRelease(d));
    expect(sev(fs)).toEqual(['info']);
  });
  it('a description is not a disclosure: privileged mentioned there stays high', async () => {
    const d = copyFixture('privileged');
    editJson(join(d, 'dappnode_package.json'), (m) => (m.description += ' Note: privileged mode is required.'));
    expect(sev(checkCompose(await loadRelease(d)))).toEqual(['high']);
  });
  it('a warning must name the service when the release has several', async () => {
    const d = copyFixture('privileged');
    editJson(join(d, 'dappnode_package.json'), (m) => (m.warnings = { onInstall: 'Runs a privileged container.' }));
    expect(sev(checkCompose(await loadRelease(d)))).toEqual(['high']);
  });
  it('an ordinary description mentioning RPC does not downgrade an exposed port; a warning naming the port does', async () => {
    const c = svc('    ports:\n      - "8545:8545"');
    expect(sev(await composeWith(c, (m) => (m.description = 'Serves the RPC API. Default address and admin settings apply.')))).toEqual(['high']);
    expect(sev(await composeWith(c, (m) => (m.warnings = { onInstall: 'Port 8545 (JSON-RPC) is open on all interfaces.' })))).toEqual(['info']);
    expect(sev(await composeWith(c, (m) => (m.warnings = { onInstall: 'RPC is exposed.' })))).toEqual(['high']);
  });
  it('host network -> high', async () => {
    expect(sev(await composeWith(svc('    network_mode: host')))).toEqual(['high']);
  });
  it('host mounts outside named volumes -> high, named volumes fine', async () => {
    const bad = await composeWith(svc('    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n      - ./conf:/conf\n      - data:/data'));
    expect(sev(bad)).toEqual(['high', 'high']);
    const long = await composeWith(svc('    volumes:\n      - type: bind\n        source: /etc\n        target: /host-etc'));
    expect(sev(long)).toEqual(['high']);
  });
  it('RPC/admin ports on all interfaces -> high; loopback and p2p ports fine', async () => {
    const bad = await composeWith(svc('    ports:\n      - "8545:8545"\n      - "0.0.0.0:3500:3500"\n      - "127.0.0.1:8551:8551"\n      - "30303:30303"\n      - 30303:30303/udp'));
    expect(bad.map((f) => f.severity)).toEqual(['high', 'high']);
    expect(bad.map((f) => f.detail).join()).toContain('8545');
  });
  it('non-zero address default in env -> high; zero address and disclosed -> fine', async () => {
    const compose = svc('    environment:\n      FEE_RECIPIENT_ADDRESS: "0x1111111111111111111111111111111111111111"');
    expect(sev(await composeWith(compose))).toEqual(['high']);
    expect(sev(await composeWith(compose, (m) => (m.warnings = { onInstall: 'FEE_RECIPIENT_ADDRESS defaults to the DAO treasury.' })))).toEqual(['info']);
    expect(await composeWith(svc('    environment:\n      FEE_RECIPIENT_ADDRESS: "0x0000000000000000000000000000000000000000"'))).toEqual([]);
  });
  it('environment given as a list is read too', async () => {
    const fs = await composeWith(svc('    environment:\n      - FEE_RECIPIENT_ADDRESS=0x2222222222222222222222222222222222222222'));
    expect(sev(fs)).toEqual(['high']);
  });
  it('merge keys cannot hide a privileged container', async () => {
    const fs = await composeWith('x-base: &b\n  privileged: true\nservices:\n  a:\n    <<: *b\n    image: a:1\n');
    expect(sev(fs)).toEqual(['high']);
    expect(fs[0].title).toMatch(/privileged/i);
  });
  it('variable defaults are resolved before checking mounts and ports', async () => {
    const fs = await composeWith(svc('    volumes:\n      - ${DATA:-/}:/host\n    ports:\n      - "${RPC:-8545}:8545"'));
    expect(fs.map((f) => f.title)).toEqual(['Host mount', 'RPC/admin port on all interfaces']);
  });
  it('port ranges covering an admin port are flagged', async () => {
    const fs = await composeWith(svc('    ports:\n      - "8540-8550:8540-8550"'));
    expect(sev(fs)).toEqual(['high']);
    expect(fs[0].detail).toContain('8545');
  });
  it('top-level volumes bound to host paths are host mounts', async () => {
    const fs = await composeWith(svc('    volumes:\n      - data:/data') + 'volumes:\n  data:\n    driver_opts:\n      type: none\n      o: bind\n      device: /etc\n');
    expect(fs.map((f) => [f.severity, f.title])).toEqual([['high', 'Host mount']]);
  });
  it.each([
    ['pid: host', 'Host pid namespace'],
    ['ipc: host', 'Host ipc namespace'],
    ['userns_mode: host', 'Host userns_mode namespace'],
    ['cap_add: [SYS_ADMIN]', 'Dangerous capability'],
    ['cap_add: [CAP_NET_ADMIN]', 'Dangerous capability'],
    ['devices: ["/dev/sda:/dev/sda"]', 'Host device'],
    ['security_opt: ["seccomp=unconfined"]', 'Confinement disabled'],
  ])('%s -> high', async (line, title) => {
    const fs = await composeWith(svc('    ' + line));
    expect(fs.map((f) => [f.severity, f.title])).toEqual([['high', title]]);
  });
  it('harmless capabilities are fine', async () => {
    expect(await composeWith(svc('    cap_add: [CHOWN]\n    security_opt: ["no-new-privileges:true"]'))).toEqual([]);
  });
  it('non-array volumes/ports/cap_add give a finding, not a TypeError', async () => {
    const fs = await composeWith(svc('    volumes: "/etc:/etc"\n    ports: 8545\n    cap_add: ALL\n    devices: x\n    security_opt: y'));
    expect(fs.map((f) => f.title)).toEqual(Array(5).fill('Malformed compose field'));
    expect(sev(fs)).toEqual(Array(5).fill('medium'));
  });
  describe('disclosure needs a distinctive token', () => {
    const warn = (text: string) => (m: any) => (m.warnings = { onInstall: text });
    const rootMount = svc('    volumes:\n      - /:/host');
    it('a URL in a warning does not disclose a root mount', async () => {
      expect(sev(await composeWith(rootMount, warn('See https://example.com/docs/ for details.')))).toEqual(['high']);
    });
    it('trailing punctuation does not disclose a relative mount', async () => {
      expect(sev(await composeWith(svc('    volumes:\n      - .:/x'), warn('Read the docs (see the wiki).')))).toEqual(['high']);
    });
    it('broad host paths are never disclosable, even when named', async () => {
      for (const p of ['/', '.', '/etc', '/var/run/docker.sock', '/home', '~']) {
        expect(sev(await composeWith(svc(`    volumes:\n      - ${p}:/x`), warn(`This package mounts ${p} on the host.`)))).toEqual(['high']);
      }
    });
    it('a specific host path named in full is disclosable', async () => {
      expect(sev(await composeWith(svc('    volumes:\n      - ./conf:/c'), warn('Mounts ./conf from the host.')))).toEqual(['info']);
    });
    it('devices need the full device path, not the word device', async () => {
      const c = svc('    devices:\n      - /dev/ttyUSB0:/dev/ttyUSB0');
      expect(sev(await composeWith(c, warn('Needs a device.')))).toEqual(['high']);
      expect(sev(await composeWith(c, warn('Uses /dev/ttyUSB0 for the radio.')))).toEqual(['info']);
    });
    it('security_opt needs the full value', async () => {
      const c = svc('    security_opt: ["seccomp=unconfined"]');
      expect(sev(await composeWith(c, warn('Runs unconfined.')))).toEqual(['high']);
      expect(sev(await composeWith(c, warn('Sets seccomp=unconfined.')))).toEqual(['info']);
    });
    it('a capability needs its name; ALL needs "cap_add: all"', async () => {
      expect(sev(await composeWith(svc('    cap_add: [SYS_ADMIN]'), warn('Extra capabilities.')))).toEqual(['high']);
      expect(sev(await composeWith(svc('    cap_add: [SYS_ADMIN]'), warn('Adds CAP_SYS_ADMIN.')))).toEqual(['info']);
      expect(sev(await composeWith(svc('    cap_add: [ALL]'), warn('all of them')))).toEqual(['high']);
      expect(sev(await composeWith(svc('    cap_add: [ALL]'), warn('Uses cap_add: ALL.')))).toEqual(['info']);
    });
    it('a volume name never discloses a driver_opts bind; the host path does', async () => {
      const c = svc('    volumes:\n      - data:/data') + 'volumes:\n  data:\n    driver_opts:\n      o: bind\n      device: /srv/x\n';
      expect(sev(await composeWith(c, warn('Back up your data.')))).toEqual(['high']);
      expect(sev(await composeWith(c, warn('Volume data lives at /srv/x on the host.')))).toEqual(['info']);
      const root = c.replace('/srv/x', '/');
      expect(sev(await composeWith(root, warn('Volume data lives at / on the host.')))).toEqual(['high']);
    });
    it('non-canonical spellings of never-disclosable paths stay high even when named verbatim', async () => {
      const spellings = ['/./', '/.//', '/../', '/etc/../', '//etc', '/etc/./', '/./etc', '/var/run//docker.sock', '/var/run/./docker.sock', '/run/../var/run/docker.sock', '/srv/containerd.sock', '/srv/podman.sock', '/proc/1/root', '/sys/fs', '/dev/mem', '../up', './../up', '~root', '~/x', '/var/lib', '/run', '/var/run/']
      ;
      for (const p of spellings) {
        const fs = await composeWith(svc(`    volumes:\n      - "${p}:/x"`), warn(`This package mounts ${p} on the host.`));
        expect(fs.map((f) => f.severity), p).toEqual(['high']);
      }
      const bound = (dev: string) => svc('    volumes:\n      - data:/data') + `volumes:\n  data:\n    driver_opts:\n      o: bind\n      device: "${dev}"\n`;
      for (const d of ['/./', '//', '/etc/../', '/var/run/./docker.sock']) expect(sev(await composeWith(bound(d), warn(`Binds ${d}.`))), d).toEqual(['high']);
    });
    it('an ordinary path is disclosable in any spelling that canonicalises to the named one', async () => {
      expect(sev(await composeWith(svc('    volumes:\n      - /srv//data/./x:/c'), warn('Mounts /srv/data/x from the host.')))).toEqual(['info']);
    });
    it('a port range needs every admin port in it named; huge ranges are never disclosable', async () => {
      const wide = svc('    ports:\n      - "1-65535:1-65535"');
      expect(sev(await composeWith(wide, warn('Exposes port 22.')))).toEqual(['high']);
      expect(sev(await composeWith(wide, warn('Exposes ports 22 2375 2376 3500 4000 5051 5052 7500 8545 8546 8547 8551.')))).toEqual(['high']);
      const some = svc('    ports:\n      - "8540-8560:8540-8560"');
      expect(sev(await composeWith(some, warn('Exposes port 8545.')))).toEqual(['high']);
      expect(sev(await composeWith(some, warn('Exposes ports 8545, 8546, 8547 and 8551.')))).toEqual(['info']);
    });
    it('rbind, comma-separated bind options and relative devices are host mounts', async () => {
      for (const o of ['rbind', 'ro,bind', 'bind,ro']) {
        const c = svc('    volumes:\n      - data:/data') + `volumes:\n  data:\n    driver_opts:\n      o: ${o}\n      device: ./x\n`;
        expect((await composeWith(c)).map((f) => f.title), o).toEqual(['Host mount']);
      }
    });
    it('the service name must be in the same warning entry as the risk', async () => {
      const c = svc('    privileged: true\n').replace('services:', 'services:\n  other:\n    image: o:1').replace('\n  a:', '\n  node:');
      expect(sev(await composeWith(c, (m) => (m.warnings = { onInstall: ['node is a service.', 'Runs a privileged container.'] })))).toEqual(['high']);
      expect(sev(await composeWith(c, (m) => (m.warnings = { onInstall: ['Service node runs a privileged container.'] })))).toEqual(['info']);
    });
    it('splitting a range across port entries does not escape the per-service cap', async () => {
      const split = svc('    ports:\n      - "1-8000:1-8000"\n      - "8001-65535:8001-65535"');
      const all = (m: any) => (m.warnings = { onInstall: ['Exposes ports 22 2375 2376 3500 4000 5051 5052 7500.', 'Exposes ports 8545 8546 8547 8551.'] });
      expect(sev(await composeWith(split, all))).toEqual(['high', 'high']);
      const each = svc('    ports:\n' + [22, 2375, 2376, 3500, 4000, 5051, 5052, 7500, 8545].map((p) => `      - "${p}:${p}"`).join('\n'));
      expect(sev(await composeWith(each, warn('Exposes ports 22 2375 2376 3500 4000 5051 5052 7500 8545.')))).toEqual(Array(9).fill('high'));
      const few = svc('    ports:\n      - "8545:8545"\n      - "8546:8546"');
      expect(sev(await composeWith(few, warn('Exposes ports 8545 and 8546.')))).toEqual(['info', 'info']);
    });
    it('runtime state, root home and credential stores are never disclosable', async () => {
      const paths = ['/var/lib/docker/volumes', '/var/lib/containerd', '/var/lib/containerd/io', '/var/lib/containers/storage', '/root', '/root/data', '/etc/shadow', '/etc/ssh', '/etc/ssh/ssh_host_ed25519_key', '~/.ssh', '/home/alice/.ssh', '/home/alice/.ssh/id_ed25519', '/home/alice', '/run/crio/crio.sock', '/var/run/crio/crio.sock', '/var/run/crio', '/run/crio', '/var/run/podman/podman.sock', '/run/podman/podman.sock', '/run/podman', '/run/user', '/run/user/1000', '/run/user/1000/podman', '/run/user/1000/podman/podman.sock', '/var/run/user/1000/podman/x', '/run/user/1000/docker.sock'];
      for (const p of paths) {
        const fs = await composeWith(svc(`    volumes:\n      - "${p}:/x"`), warn(`This package mounts ${p} on the host.`));
        expect(fs.map((f) => f.severity), p).toEqual(['high']);
      }
      expect(sev(await composeWith(svc('    volumes:\n      - /home/alice/chaindata:/x'), warn('Mounts /home/alice/chaindata.')))).toEqual(['info']);
      expect(sev(await composeWith(svc('    volumes:\n      - /etc/myapp:/x'), warn('Mounts /etc/myapp.')))).toEqual(['info']);
      expect(sev(await composeWith(svc('    volumes:\n      - /srv/podman-data:/x'), warn('Mounts /srv/podman-data.')))).toEqual(['info']);
    });
    it('label:type:spc_t is flagged and disclosable by its exact value', async () => {
      for (const v of ['label:type:spc_t', 'label=type:spc_t']) {
        const c = svc(`    security_opt: ["${v}"]`);
        expect((await composeWith(c)).map((f) => [f.severity, f.title]), v).toEqual([['high', 'Confinement disabled']]);
        expect(sev(await composeWith(c, warn('Runs as spc_t.'))), v).toEqual(['high']);
        expect(sev(await composeWith(c, warn(`Sets ${v}.`))), v).toEqual(['info']);
      }
    });
    it('label:disable is flagged and disclosable by its exact value', async () => {
      const c = svc('    security_opt: ["label:disable"]');
      expect(sev(await composeWith(c))).toEqual(['high']);
      expect(sev(await composeWith(c, warn('Sets label:disable.')))).toEqual(['info']);
    });
    it.each(['yes', 'YES', 'on', 'y', '1', 'True'])('privileged: %s counts as privileged', async (v) => {
      expect(sev(await composeWith(svc(`    privileged: "${v}"`)))).toEqual(['high']);
    });
    it('short env keys cannot disclose an address default', async () => {
      const c = svc('    environment:\n      A: "0x1111111111111111111111111111111111111111"');
      expect(sev(await composeWith(c, warn('A default address is used, a.')))).toEqual(['high']);
    });
  });
  describe('variables', () => {
    it('nested defaults are resolved', async () => {
      const fs = await composeWith(svc('    volumes:\n      - ${A:-${B:-/}}:/host'));
      expect(fs.map((f) => [f.severity, f.title])).toEqual([['high', 'Host mount']]);
    });
    it('long-syntax fields are interpolated', async () => {
      const fs = await composeWith(svc('    volumes:\n      - type: ${T:-bind}\n        source: ${S:-/etc}\n        target: /x'));
      expect(fs.map((f) => [f.severity, f.title])).toEqual([['high', 'Host mount']]);
    });
    it('a value with no default is unresolvable (high), never ignored', async () => {
      for (const v of ['${HOSTDIR}:/data', '${H:+/etc}:/data', '${H:?need}:/data', '$H:/data']) {
        const fs = await composeWith(svc(`    volumes:\n      - "${v}"`));
        expect(fs.map((f) => [f.severity, f.title])).toEqual([['high', 'Unresolvable value']]);
      }
      expect((await composeWith(svc('    ports:\n      - "${P}:8545"'))).map((f) => f.title)).toEqual(['Unresolvable value']);
      expect((await composeWith(svc('    devices:\n      - "${D}:/dev/x"'))).map((f) => f.title)).toEqual(['Unresolvable value']);
    });
    it('hostile nesting is bounded: 10k levels finish quickly and are unresolvable', async () => {
      const t0 = Date.now();
      const nested = '${A:-'.repeat(10_000) + '/' + '}'.repeat(10_000);
      for (const v of [nested, '{'.repeat(50_000), '${'.repeat(50_000), 'x'.repeat(5000)]) {
        const fs = await composeWith(svc(`    volumes:\n      - "${v}:/x"`));
        expect(fs.map((f) => f.title)).toEqual(['Unresolvable value']);
      }
      expect(Date.now() - t0).toBeLessThan(2000);
    });
    it('nesting up to the limit still resolves', async () => {
      const v = '${A:-'.repeat(8) + '/' + '}'.repeat(8);
      expect((await composeWith(svc(`    volumes:\n      - "${v}:/x"`))).map((f) => f.title)).toEqual(['Host mount']);
    });
    it('unresolvable values cannot be disclosed away', async () => {
      const fs = await composeWith(svc('    volumes:\n      - "${HOSTDIR}:/data"'), (m) => (m.warnings = { w: '${HOSTDIR} /data' }));
      expect(sev(fs)).toEqual(['high']);
    });
  });
  it('wizard default that is an address -> high', async () => {
    const d = copyFixture('clean');
    editJson(join(d, 'setup-wizard.json'), (w) => (w.fields[0].default = '0x3333333333333333333333333333333333333333'));
    const fs = checkCompose(await loadRelease(d));
    expect(sev(fs)).toEqual(['high']);
    expect(fs[0].file).toBe('setup-wizard.json');
  });
});

describe('checkSecrets', () => {
  it('clean release has no findings', async () => {
    expect(await checkSecrets(await loadRelease(join(FIX, 'clean')))).toEqual([]);
  });
  it('private key inside an image layer -> critical, without echoing the key', async () => {
    const fs = await checkSecrets(await loadRelease(join(FIX, 'secret')));
    expect(fs.length).toBeGreaterThan(0);
    expect(fs.every((f) => f.severity === 'critical' && f.check === 'secrets')).toBe(true);
    expect(fs[0].file).toContain('id_rsa');
    expect(JSON.stringify(fs)).not.toContain('ZmFrZWZha2V');
  });
  it('secrets in plain release files: hex key, mnemonic, token', async () => {
    const d = copyFixture('clean');
    const hex = 'ab'.repeat(32);
    writeFileSync(join(d, 'notes.env'), `PRIVATE_KEY=0x${hex}\nMNEMONIC="test test test test test test test test test test test junk"\nTOKEN=ghp_${'a1'.repeat(18)}\nCHECKSUM=${hex}\n`);
    const fs = await checkSecrets(await loadRelease(d));
    expect(fs.map((f) => f.title).sort()).toEqual(['API token', 'Mnemonic phrase', 'Private key (hex)']);
    expect(fs.find((f) => f.title === 'API token')!.severity).toBe('high');
    expect(JSON.stringify(fs)).not.toContain(hex);
  });
  it('binary files are still scanned for complete PEM keys and hex keys (and only those)', async () => {
    const d = copyFixture('clean');
    writeFileSync(join(d, 'data.bin'), Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(pemKey('EC PRIVATE KEY') + '\x00PRIVATE_KEY=0x' + 'ab'.repeat(32) + '\x00ghp_' + 'a1'.repeat(18), 'latin1')]));
    const fs = await checkSecrets(await loadRelease(d));
    expect(fs.map((f) => [f.severity, f.title]).sort()).toEqual([['critical', 'Private key (PEM)'], ['critical', 'Private key (hex)']]);
  });
  describe('PEM private keys', () => {
    const scan = async (name: string, content: string | Buffer) => {
      const d = copyFixture('clean');
      mkdirSync(dirname(join(d, name)), { recursive: true });
      writeFileSync(join(d, name), content);
      return (await checkSecrets(await loadRelease(d))).map((f) => [f.severity, f.title, f.file]);
    };
    const info = (file: string) => [['info', 'Private key (PEM) in executable', file]];
    const crit = (file: string) => [['critical', 'Private key (PEM)', file]];
    it('a bare header constant inside an executable (TLS library) is ignored', async () => {
      const consts = '\x00-----BEGIN PRIVATE KEY-----\x00-----BEGIN RSA PRIVATE KEY-----\x00-----BEGIN ENCRYPTED PRIVATE KEY-----\n\x00-----END PRIVATE KEY-----\x00';
      expect(await scan('libgnutls.so.30', elf(consts))).toEqual([]);
      expect(await scan('lib/libgnutls.so.30', elfFile([{ exec: true, data: 'code' }, { exec: false, data: consts }]))).toEqual([]);
    });
    it('a bare header in a text file is a possible key (medium); with a complete key only the key is reported', async () => {
      const hdr = 'Paste your key starting with -----BEGIN PRIVATE KEY----- here.\n-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----\n';
      expect(await scan('notes.md', hdr)).toEqual([['medium', 'Possible private key (incomplete)', 'notes.md']]);
      expect(await scan('notes.md', hdr + pemKey())).toEqual(crit('notes.md'));
    });
    it.each(['app/keys.py', 'cmd/tls.go', 'src/pem.rs', 'crypto/pem.c', 'crypto/pem.h', 'x/Pem.java', 'lib/pem.rb', 'web/pem.js'])(
      'a header literal with no key body in source file %s is info (R22)',
      async (name) => {
        const src = 'PEM_HEADER = "-----BEGIN RSA PRIVATE KEY-----"\nif line.startswith("-----BEGIN PRIVATE KEY-----"): pass\n';
        expect(await scan(name, src)).toEqual([['info', 'Private key header (no key body)', name]]);
      },
    );
    it.each(['usr/lib/python3/dist-packages/cryptography/README', 'app/node_modules/node-forge/docs/pem.md', 'usr/local/lib/python3.11/site-packages/x/notes.txt', 'usr/lib/node_modules/npm/docs/pem.md'])(
      'a header literal with no key body under a known library path %s is info (R22)',
      async (name) => {
        expect(await scan(name, 'Expects -----BEGIN PRIVATE KEY----- at the start.\n')).toEqual([['info', 'Private key header (no key body)', name]]);
      },
    );
    it('a real PEM block in a source file or library path stays critical (R22)', async () => {
      expect(await scan('app/keys.py', `KEY = '''\n${pemKey()}'''\n`)).toEqual(crit('app/keys.py'));
      expect(await scan('app/node_modules/x/key.pem', pemKey())).toEqual(crit('app/node_modules/x/key.pem'));
    });
    it.each(['config/site-packages/notes.txt', 'keys/node_modules/x.md', 'data/vendor/notes.txt', 'usr/share/doc/openssl/pem.txt'])(
      'a library-looking segment that is not an install root (%s) does not downgrade (R22)',
      async (name) => {
        expect(await scan(name, 'Expects -----BEGIN PRIVATE KEY----- at the start.\n')).toEqual([['medium', 'Possible private key (incomplete)', name]]);
      },
    );
    describe('a key body anywhere in the file keeps a header literal medium (R23 probes)', () => {
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
      const body = pem.split('\n').filter((l) => l && !l.startsWith('-----')).join('');
      const chunks = (t: string, n: number) => t.match(new RegExp(`.{1,${n}}`, 'g'))!;
      const H = '-----BEGIN PRIVATE KEY-----';
      const E = '-----END PRIVATE KEY-----';
      const medium = (name: string) => [['medium', 'Possible private key (incomplete)', name]];
      it.each([
        ['A body const before the header', 'app.js', `const BODY = "${body}";\nconst PEM = "${H}\\n" + BODY + "\\n${E}\\n";\n`],
        ['B /* */ comments between literals', 'app.js', `const PEM = "${H}\\n"\n` + chunks(body, 60).map((c) => `  /* l */ + "${c}"`).join('\n') + `\n + "\\n${E}";\n`],
        ['C Python implicit concat with comments', 'lib.py', `PEM = ("${H}\\n"\n` + chunks(body, 60).map((c) => `    "${c}"  # x`).join('\n') + `\n    "${E}")\n`],
        ['I template interpolation joins', 'app.js', 'const PEM = `' + H + '\\n' + chunks(body, 60).join('${""}') + '\\n' + E + '`;\n'],
        ['G real newlines with a mismatched END', 'lib.py', `PEM = """${H}\n${chunks(body, 60).join('\n')}\n-----END RSA PRIVATE KEY-----"""\n`],
        ['J dist-packages .txt with no END', 'usr/lib/python3/dist-packages/x/key.txt', `${H}\n${chunks(body, 60).join('\n')}\n`],
      ])('%s stays medium', async (_case, name, content) => {
        expect(await scan(name, content)).toEqual(medium(name));
      });
      it('comment markers inside string literals do not hide a body (one line, // and # literals)', async () => {
        const line = chunks(body, 40).map((c, i) => (i === 1 ? `" // x" + " # y" + "${c}"` : `"${c}"`)).join(' + ');
        expect(await scan('app.js', `const PEM = "${H}\\n" + ${line} + "\\n${E}";\n`)).toEqual(medium('app.js'));
        expect(await scan('lib.py', `PEM = "${H}\\n" ${line.replace(/ \+ /g, ' ')} "\\n${E}"\n`)).toEqual(medium('lib.py'));
      });
      it('a body containing // inside one literal stays medium', async () => {
        const slashed = body.slice(0, 30) + '//' + body.slice(30, 100);
        expect(await scan('app.js', `const PEM = "${H}\\n" + " ${slashed}" + "\\n${E}";\n`)).toEqual(medium('app.js'));
      });
    });
    describe('a key body after the header keeps it medium whatever the path (R22)', () => {
      const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7qqqqqqqqqqqqMIIEvQIBADANBgkqhkiG9w0BAQEFAASC';
      const medium = (name: string) => [['medium', 'Possible private key (incomplete)', name]];
      it('a real key body inside a .py file under site-packages', async () => {
        const name = 'usr/local/lib/python3.11/site-packages/app/key.py';
        expect(await scan(name, `KEY = "-----BEGIN PRIVATE KEY-----\\n${body}\\n"\n`)).toEqual(medium(name));
      });
      it('a key split across concatenated string literals in a .js file', async () => {
        const name = 'app/node_modules/x/key.js';
        const pieces = body.match(/.{1,20}/g)!.map((p) => `  '${p}' +`).join('\n');
        expect(await scan(name, `const k = '-----BEGIN RSA PRIVATE KEY-----\\n' +\n${pieces}\n  '\\n';\n`)).toEqual(medium(name));
        expect(await scan('web/key.js', `const k = "-----BEGIN PRIVATE KEY-----" +\n${body.match(/.{1,16}/g)!.map((p) => `"${p}"`).join(' + ')};\n`)).toEqual(medium('web/key.js'));
      });
      it("cryptography's ssh.py header-only literals are info", async () => {
        const name = 'usr/local/lib/python3.11/site-packages/cryptography/hazmat/primitives/serialization/ssh.py';
        const ssh = [
          '# This file is dual licensed under the terms of the Apache License, Version',
          '# 2.0, and the BSD License. See the LICENSE file in the root of this repository',
          '# for complete details.',
          'from __future__ import annotations',
          'import binascii',
          '_SSH_ED25519 = b"ssh-ed25519"',
          '_SK_MAGIC = b"openssh-key-v1\\0"',
          '_SK_START = b"-----BEGIN OPENSSH PRIVATE KEY-----"',
          '_SK_END = b"-----END OPENSSH PRIVATE KEY-----"',
          '_BCRYPT = b"bcrypt"',
          '_NONE = b"none"',
          '_DEFAULT_CIPHER = b"aes256-ctr"',
          '_DEFAULT_ROUNDS = 16',
          '_PEM_RC = re.compile(_SK_START + b"(.*?)" + _SK_END, re.DOTALL)',
          'def load_ssh_private_key(data, password, backend=None, *, unsafe_skip_rsa_key_validation=False):',
          '    """Load private key from OpenSSH custom encoding."""',
          '    m = _PEM_RC.search(data)',
          '    if not m:',
          '        raise ValueError("Not OpenSSH private key format")',
          '',
        ].join('\n');
        expect(await scan(name, ssh)).toEqual([['info', 'Private key header (no key body)', name]]);
      });
    });
    it('a header without a body elsewhere (config, docs outside library paths) stays medium (R22)', async () => {
      expect(await scan('config/validator.conf', '-----BEGIN PRIVATE KEY-----\n...\n')).toEqual([['medium', 'Possible private key (incomplete)', 'config/validator.conf']]);
      expect(await scan('lib.py.txt', '-----BEGIN PRIVATE KEY-----\n')).toEqual([['medium', 'Possible private key (incomplete)', 'lib.py.txt']]);
    });
    it('a key in .rodata of a valid ELF at lib/x.so is info, listed with its path', async () => {
      expect(await scan('lib/x.so', elfFile([{ exec: true, data: 'code' }, { exec: false, data: '\x00' + pemKey('RSA PRIVATE KEY') + '\x00' }]))).toEqual(info('lib/x.so'));
    });
    it.each([
      ['in a text/config file', 'config.yml', Buffer.from('\x7fELF\n' + pemKey('EC PRIVATE KEY'), 'latin1')],
      ['at a library path', 'lib/libx.so', Buffer.from('\x7fELF\x00\x00\x00\n' + pemKey('EC PRIVATE KEY'), 'latin1')],
      ['(Mach-O)', 'lib/x.dylib', Buffer.from('\xcf\xfa\xed\xfe\n' + pemKey(), 'latin1')],
      ['(fat Mach-O)', 'lib/x.dylib', Buffer.from('\xca\xfe\xba\xbe' + pemKey(), 'latin1')],
      ['(MZ without PE)', 'x.dll', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100), Buffer.from(pemKey(), 'latin1')])],
    ])('magic bytes alone do not make an executable: key %s -> critical', async (_n, name, content) => {
      expect(await scan(name, content)).toEqual(crit(name));
    });
    it('a valid ELF with the key appended after the last section -> critical', async () => {
      expect(await scan('lib/x.so', elfFile([{ exec: false, data: 'data' }], pemKey()))).toEqual(crit('lib/x.so'));
    });
    it('a key in an executable section (.text) -> critical', async () => {
      expect(await scan('lib/x.so', elfFile([{ exec: true, data: '\x00' + pemKey() }]))).toEqual(crit('lib/x.so'));
    });
    it('a valid ELF that is not plausibly a program (name, path, mode) -> critical', async () => {
      expect(await scan('keys/validator.key', elfFile([{ exec: false, data: '\x00' + pemKey() }]))).toEqual(crit('keys/validator.key'));
    });
    it('the tar execute bit makes a file plausibly a program', async () => {
      const bin = elfFile([{ exec: false, data: '\x00' + pemKey() }]);
      const run = async (mode: string) => (await checkSecrets(await releaseWith('m_linux-amd64.tar', rawTar([{ name: 'opt/app/tool', data: bin, mode }])))).map((f) => [f.severity, f.title, f.file]);
      expect(await run('0000755')).toEqual(info('m_linux-amd64.tar!/opt/app/tool'));
      expect(await run('0000644')).toEqual(crit('m_linux-amd64.tar!/opt/app/tool'));
    });
    it('a key in a Mach-O __TEXT,__const or a PE initialized-data section is info; in PE code -> critical', async () => {
      expect(await scan('lib/x.dylib', machoFile('\x00' + pemKey()))).toEqual(info('lib/x.dylib'));
      expect(await scan('lib/x.dylib', machoFile('\x00' + pemKey(), '__text'))).toEqual(crit('lib/x.dylib'));
      expect(await scan('x.dll', peFile('\x00' + pemKey()))).toEqual(info('x.dll'));
      expect(await scan('x.dll', peFile('\x00' + pemKey(), 0x60000020))).toEqual(crit('x.dll'));
    });
    it('headers pointing outside the file are not an executable', async () => {
      const bad = elfFile([{ exec: false, data: '\x00' + pemKey() }]);
      bad.writeBigUInt64LE(BigInt(bad.length * 4), 0x28); // e_shoff past the end
      expect(await scan('lib/x.so', bad)).toEqual(crit('lib/x.so'));
      const many = elfFile([{ exec: false, data: '\x00' + pemKey() }]);
      many.writeUInt16LE(0xffff, 0x3c); // e_shnum over the cap
      expect(await scan('lib/x.so', many)).toEqual(crit('lib/x.so'));
    });
    const enc = 'Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF\n\n';
    const indent = (k: string, pad: string) => k.split('\n').map((l) => (l ? pad + l : l)).join('\n');
    it.each([
      ['EC', pemKey('EC PRIVATE KEY')],
      ['RSA', pemKey('RSA PRIVATE KEY')],
      ['PKCS#8', pemKey()],
      ['encrypted (DEK-Info)', pemKey('RSA PRIVATE KEY', '\n', enc)],
      ['OpenSSH', pemKey('OPENSSH PRIVATE KEY')],
      ['PGP armor', pemKey('PGP PRIVATE KEY BLOCK', '\n', 'Version: GnuPG v2 (x)\nComment: a b c\n\n')],
      ['CRLF', pemKey('EC PRIVATE KEY', '\r\n')],
      ['CRLF encrypted', pemKey('RSA PRIVATE KEY', '\r\n', enc.replace(/\n/g, '\r\n'))],
      ['JSON-escaped', JSON.stringify({ key: pemKey('EC PRIVATE KEY') })],
      ['JSON-escaped CRLF', JSON.stringify({ key: pemKey('RSA PRIVATE KEY', '\r\n') })],
      ['JSON-escaped encrypted', JSON.stringify({ key: pemKey('RSA PRIVATE KEY', '\n', enc) })],
      ['JSON-escaped with \\/', JSON.stringify({ key: pemKey('OPENSSH PRIVATE KEY') }).replace(/\//g, '\\/')],
      ['env, flattened to spaces', `KEY="${pemKey('PRIVATE KEY', ' ')}"`],
      ['env, flattened with headers', `KEY="${pemKey('RSA PRIVATE KEY', ' ', 'Proc-Type: 4,ENCRYPTED DEK-Info: AES-128-CBC,0123ABCD ')}"`],
      ['YAML block scalar (spaces)', 'tls:\n  key: |\n' + indent(pemKey('EC PRIVATE KEY'), '    ')],
      ['YAML, tab indented', 'k:\n' + indent(pemKey('EC PRIVATE KEY'), '\t\t')],
    ])('a complete %s key in text -> critical', async (_n, text) => {
      expect(await scan('cfg.txt', 'x\n' + text + '\n')).toEqual(crit('cfg.txt'));
    });
    it('mismatched END label or a too-short body is only a possible key (medium)', async () => {
      const medium = (f: string) => [['medium', 'Possible private key (incomplete)', f]];
      expect(await scan('a.txt', pemKey('RSA PRIVATE KEY').replace('END RSA', 'END EC'))).toEqual(medium('a.txt'));
      expect(await scan('b.txt', '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n')).toEqual(medium('b.txt'));
    });
    it('keys up to the overlap length straddling a window edge are found', async () => {
      const keys = [pemKey('RSA PRIVATE KEY', '\n', '', 95), indent(pemKey('RSA PRIVATE KEY', '\n', '', 130), ' '.repeat(48))];
      expect(keys[0].length).toBeGreaterThan(6000);
      expect(keys[1].length).toBeGreaterThan(14_000);
      expect(keys[1].length).toBeLessThan(16 * 1024);
      for (const k of keys) {
        for (const before of [1, Math.floor(k.length / 2), k.length - 40]) {
          const pad = 4 * 1024 * 1024 - before;
          expect(await scan('big.txt', 'x'.repeat(pad - 1) + '\n' + k), `${k.length}/${before}`).toEqual(crit('big.txt'));
        }
      }
    });
    it('hostile near-matches are linear: time grows linearly with input size', () => {
      const W = 4 * 1024 * 1024;
      const hostile = [
        ('-----BEGIN PRIVATE KEY-----\nX: ' + 'A '.repeat(99) + '\n' + 'A'.repeat(11900) + '\n').repeat(330),
        ('-----BEGIN PRIVATE KEY-----' + ('\nX: ' + 'A '.repeat(99)).repeat(8) + '\n' + 'A'.repeat(10000) + '\n').repeat(330),
        ('-----BEGIN PRIVATE KEY-----' + ' X:A'.repeat(8) + ' ' + 'A '.repeat(6000)).repeat(330),
        ('-----BEGIN PRIVATE KEY----- ' + 'A'.repeat(11990) + ' ').repeat(340),
        '-----BEGIN PRIVATE KEY-----\n'.repeat(150_000),
        ('-----BEGIN A B C D PRIVATE KEY-----' + ' a: a: a: a: a: a: a:'.repeat(20) + ' ' + 'A '.repeat(5000)).repeat(80),
        ('-----BEGIN PRIVATE KEY-----' + '\\n'.repeat(8) + 'A\\r\\n'.repeat(11000) + '-----END PRIVATE KEX-----').repeat(90),
        '-----BEGIN PRIVATE KEY-----' + 'A'.repeat(W),
      ];
      // Load-robust: compare against the same input at a quarter of the size, measured in the same run (best of 3).
      // 4x the input is ~4x the time if linear and ~16x if quadratic; fail above 10x, and ignore noise below 100 ms.
      const best = (text: string) => {
        let m = Infinity;
        for (let i = 0; i < 3; i++) {
          const t0 = performance.now();
          expect([...pemHits(text)].some((x) => x.complete)).toBe(false);
          m = Math.min(m, performance.now() - t0);
        }
        return Math.max(m, 1);
      };
      for (const h of hostile) {
        const tFull = best(h.slice(0, W));
        const tQuarter = best(h.slice(0, W / 4));
        if (tFull >= 100) expect(tFull / tQuarter, h.slice(0, 40)).toBeLessThan(10);
      }
    });
    it('hostile files end to end give only the incomplete-key finding', async () => {
      expect(await scan('h.txt', '-----BEGIN PRIVATE KEY-----\n'.repeat(150_000))).toEqual([['medium', 'Possible private key (incomplete)', 'h.txt']]);
    });
  });
  it('an unrelated 64-hex value is not a key', async () => {
    const d = copyFixture('clean');
    writeFileSync(join(d, 'hashes.txt'), `sha256: ${'cd'.repeat(32)}\n`);
    expect(await checkSecrets(await loadRelease(d))).toEqual([]);
  });
  it('xz archive that cannot be decompressed -> medium (fail closed)', async () => {
    const r = await loadRelease(join(FIX, 'clean'));
    const fs = await checkSecrets(r, {
      decompressXz: async () => {
        throw Object.assign(new Error('spawn xz ENOENT'), { code: 'ENOENT' });
      },
    });
    expect(fs.map((f) => [f.severity, f.title])).toEqual([
      ['medium', 'Unscannable archive'],
      ['medium', 'Unscannable archive'],
    ]);
    expect(buildReport(r, fs, { summary: '', findings: [] }).verdict).toBe('problems');
  });
  it('rejects entries that escape the unpack dir', async () => {
    const d = copyFixture('clean');
    const w = scratch();
    writeFileSync(join(w, 'x'), 'x');
    // GNU tar strips leading ../ unless -P is given
    execFileSync('tar', ['-P', '-cf', join(d, 'evil_linux-amd64.tar'), '--transform=s|^x$|../../escape.txt|', '-C', w, 'x']);
    const r = await loadRelease(d);
    const fs = await checkSecrets({ ...r, archives: r.archives.filter((a) => a.name.startsWith('evil')) });
    expect(fs.map((f) => [f.severity, f.title])).toEqual([['high', 'Archive entry escapes extraction directory']]);
    expect(fs.some((x) => x.incomplete)).toBe(false);
  });
  it('caps total unpacked bytes', async () => {
    const d = copyFixture('clean');
    const w = scratch();
    writeFileSync(join(w, 'big'), Buffer.alloc(300_000));
    execFileSync('tar', ['-cf', join(d, 'big_linux-amd64.tar'), '-C', w, 'big']);
    const r = await loadRelease(d);
    const fs = await checkSecrets({ ...r, archives: r.archives.filter((a) => a.name.startsWith('big')) }, { maxUnpackedBytes: 100_000 });
    expect(fs.map((f) => [f.severity, f.title])).toEqual([['medium', 'Archive too large to scan']]);
    expect(fs.every((x) => x.incomplete === true)).toBe(true);
  });
});

describe('secrets scan deadline', () => {
  it('an aborted signal stops checkSecrets with the abort reason', async () => {
    const r = await loadRelease(join(FIX, 'oldcve'));
    await expect(checkSecrets(r, { signal: AbortSignal.abort(new Error('stop now')) })).rejects.toThrow('stop now');
  });
  it('defaultChecks gives the secrets scan its own deadline inside the job', async () => {
    const r = await loadRelease(join(FIX, 'oldcve'));
    const vuln: VulnDeps = { run: async (cmd) => (cmd === 'syft' ? '{"artifacts":[]}' : '{"matches":[]}'), fetch };
    await expect(defaultChecks(vuln, { secretsTimeoutMs: 1 })(r, new Date())).rejects.toThrow(/secrets scan timed out after 1 ms/);
    expect(await defaultChecks(vuln, { secretsTimeoutMs: 60_000 })(r, new Date())).toBeInstanceOf(Array);
  });
});

describe('scanner processes on abort', () => {
  it('an abort kills the running syft child process', async () => {
    const bin = scratch();
    const pidFile = join(bin, 'pid');
    // a stand-in syft that records its pid and sleeps (exec: the sleep keeps that pid)
    writeFileSync(join(bin, 'syft'), `#!/bin/sh\necho $$ > ${pidFile}\nexec sleep 30\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const r = await loadRelease(join(FIX, 'oldcve'));
      const ac = new AbortController();
      const run = checkVulns({ ...r, archives: r.archives.slice(0, 1) }, new Date(), { run: defaultRun, fetch }, ac.signal);
      for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((res) => setTimeout(res, 50));
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(() => process.kill(pid, 0)).not.toThrow();
      ac.abort(new Error('deadline'));
      await expect(run).rejects.toThrow();
      await new Promise((res) => setTimeout(res, 200));
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      process.env.PATH = path;
    }
  });
});

describe('hostile archives', () => {
  it('file then directory of the same name is a conflict, not a crash', async () => {
    const { dest, res } = await unpack([{ name: 'a', data: 'x' }, { name: 'a/b', data: 'y' }, { name: 'ok', data: 'z' }]);
    expect(res.conflicts).toEqual(['a/b']);
    expect(readFileSync(join(dest, 'a'), 'utf8')).toBe('x');
    expect(readFileSync(join(dest, 'ok'), 'utf8')).toBe('z');
  });
  it('directory then file of the same name is a conflict', async () => {
    const { res } = await unpack([{ name: 'a/b', data: 'y' }, { name: 'a', data: 'x' }]);
    expect(res.conflicts).toEqual(['a']);
  });
  it('a file entry named "." is a conflict', async () => {
    const { res } = await unpack([{ name: '.', data: 'x' }, { name: 'ok', data: 'z' }]);
    expect(res.conflicts).toEqual(['.']);
  });
  it('absolute and ../ paths are reported as escapes and not written', async () => {
    const outside = join(scratch(), 'abs.txt');
    const { dest, res } = await unpack([{ name: outside, data: 'x' }, { name: '../../up.txt', data: 'x' }]);
    expect(res.escapes).toEqual([outside, '../../up.txt']);
    expect(existsSync(outside)).toBe(false);
    expect(existsSync(join(dest, '..', '..', 'up.txt'))).toBe(false);
  });
  it('symlink and hardlink entries are never created, and cannot redirect later entries', async () => {
    const target = scratch();
    const { dest, res } = await unpack([
      { name: 'sym', type: '2', link: target },
      { name: 'hard', type: '1', link: 'sym' },
      { name: 'sym/pwned', data: 'x' },
    ]);
    expect(existsSync(join(dest, 'hard'))).toBe(false);
    expect(lstatSync(join(dest, 'sym')).isSymbolicLink()).toBe(false);
    expect(existsSync(join(target, 'pwned'))).toBe(false);
    expect(res.conflicts).toEqual([]);
  });
  it('a duplicate file name inside one tar is a conflict', async () => {
    const { dest, res } = await unpack([{ name: 'a', data: 'first' }, { name: 'a', data: 'second' }]);
    expect(res.conflicts).toEqual(['a']);
    expect(readFileSync(join(dest, 'a'), 'utf8')).toBe('first');
  });
  it('big files and very long lines are scanned, not skipped', async () => {
    const d = copyFixture('clean');
    writeFileSync(join(d, 'big.log'), 'x'.repeat(5 * 1024 * 1024) + '\n' + 'y'.repeat(9000) + 'PRIVATE_KEY=0x' + 'ab'.repeat(32) + '\n' + pemKey());
    const fs = await checkSecrets(await loadRelease(d));
    expect(fs.map((f) => f.title).sort()).toEqual(['Private key (PEM)', 'Private key (hex)']);
    expect(fs.find((f) => f.title === 'Private key (PEM)')!.detail).toContain('line 3');
  });
  it('a file longer than the scan limit is reported as partially scanned', async () => {
    const d = copyFixture('clean');
    writeFileSync(join(d, 'big.log'), 'x'.repeat(10_000));
    const fs = await checkSecrets(await loadRelease(d), { maxScanFileBytes: 4096 });
    expect(fs.map((f) => [f.severity, f.title, f.file])).toEqual([['medium', 'File partially scanned', 'big.log']]);
    expect(fs.every((x) => x.incomplete === true)).toBe(true);
  });
  it('budget overrun rejects cleanly with writes in flight', async () => {
    const w = scratch();
    writeFileSync(join(w, 'in.tar'), rawTar([{ name: 'a', data: Buffer.alloc(40_000) }, { name: 'b', data: Buffer.alloc(40_000) }, { name: 'c', data: Buffer.alloc(40_000) }]));
    await expect(unpackTar(join(w, 'in.tar'), join(w, 'out'), new Budget(100_000))).rejects.toBeInstanceOf(BudgetError);
    rmSync(join(w, 'out'), { recursive: true }); // nothing still writing
  });
  it('a malformed tar is unscannable (medium), not a pass', async () => {
    const bad = rawTar([{ name: 'a', data: 'x' }]);
    bad[148] = 0x39; // corrupt the checksum
    const fs = await checkSecrets(await releaseWith('bad_linux-amd64.tar', bad));
    expect(fs.map((f) => [f.severity, f.title])).toEqual([['medium', 'Unscannable archive']]);
    expect(fs.every((x) => x.incomplete === true)).toBe(true);
  });
  it('conflicting entries make the archive unscannable (medium)', async () => {
    const fs = await checkSecrets(await releaseWith('c_linux-amd64.tar', rawTar([{ name: 'a', data: 'x' }, { name: 'a/b', data: 'y' }])));
    expect(fs.map((f) => [f.severity, f.title])).toEqual([['medium', 'Unscannable archive']]);
  });
  it('a layer in an unsupported compression (zstd) is reported, not skipped', async () => {
    const zstd = Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(100)]);
    const fs = await checkSecrets(await releaseWith('z_linux-amd64.tar', rawTar([{ name: 'blobs/layer', data: zstd }])));
    expect(fs.map((f) => [f.severity, f.title])).toEqual([['medium', 'Unscannable archive']]);
  });
  it('an unpacked image with more than 5000 files is still scanned', async () => {
    const entries: RawEntry[] = Array.from({ length: 5100 }, (_, i) => ({ name: `f/${i}`, data: 'x' }));
    entries.push({ name: 'f/key', data: pemKey() });
    const fs = await checkSecrets(await releaseWith('many_linux-amd64.tar', rawTar(entries)));
    expect(fs.map((f) => [f.severity, f.title])).toEqual([['critical', 'Private key (PEM)']]);
  });
});

describe('checkVulns', () => {
  const at = new Date('2026-12-01T00:00:00Z');
  const grype = {
    matches: [
      { vulnerability: { id: 'CVE-2020-0001', severity: 'High', fix: { state: 'fixed', versions: ['1.2.4'] } }, artifact: { name: 'libfoo', version: '1.2.3' } },
      { vulnerability: { id: 'CVE-2026-9999', severity: 'High', fix: { state: 'fixed', versions: ['2.0.1'] } }, artifact: { name: 'libbar', version: '2.0.0' } },
      { vulnerability: { id: 'CVE-2019-0003', severity: 'High', fix: { state: 'not-fixed', versions: [] } }, artifact: { name: 'libbaz', version: '1.0.0' } },
    ],
  };
  const osv: Record<string, any> = {
    'CVE-2020-0001': { id: 'CVE-2020-0001', published: '2020-03-04T10:00:00Z' },
    'CVE-2026-9999': { id: 'CVE-2026-9999', published: '2026-12-02T00:00:00Z' },
    'CVE-2019-0003': { id: 'CVE-2019-0003', published: '2019-01-01T00:00:00Z' },
  };
  const mkDeps = () => {
    const calls: string[] = [];
    const urls: string[] = [];
    const deps: VulnDeps = {
      run: async (cmd, args) => {
        calls.push(`${cmd} ${args[0]}`);
        return cmd === 'syft' ? '{"artifacts":[]}' : JSON.stringify(grype);
      },
      fetch: (async (url: string) => {
        urls.push(url);
        const rec = osv[url.split('/').pop()!];
        return rec ? new Response(JSON.stringify(rec)) : new Response('{}', { status: 404 });
      }) as unknown as typeof fetch,
    };
    return { deps, calls, urls };
  };

  it('keeps advisories published before `at` with a fix, ignores later and unfixed ones', async () => {
    const { deps, calls, urls } = mkDeps();
    const fs = await checkVulns(await loadRelease(join(FIX, 'oldcve')), at, deps);
    // two archives (amd64, arm64) each report CVE-2020-0001
    expect(fs.map((f) => [f.check, f.severity])).toEqual([['vulns', 'high'], ['vulns', 'high']]);
    expect(fs[0].title).toContain('CVE-2020-0001');
    expect(fs[0].detail).toContain('1.2.4');
    expect(fs.some((f) => f.title.includes('CVE-2026-9999'))).toBe(false);
    expect(fs.some((f) => f.title.includes('CVE-2019-0003'))).toBe(false);
    expect(calls.filter((c) => c.startsWith('syft'))).toHaveLength(2);
    expect(calls.filter((c) => c.startsWith('grype'))).toHaveLength(2);
    expect(urls).toContain('https://api.osv.dev/v1/vulns/CVE-2020-0001');
  });
  it('the same CVE becomes a finding once `at` is later than its publication', async () => {
    const { deps } = mkDeps();
    const fs = await checkVulns(await loadRelease(join(FIX, 'oldcve')), new Date('2027-01-01T00:00:00Z'), deps);
    expect(fs.some((f) => f.title.includes('CVE-2026-9999'))).toBe(true);
  });
  it('an advisory OSV does not know is reported as info, not dropped silently', async () => {
    const { deps } = mkDeps();
    delete osv['CVE-2020-0001'];
    try {
      const fs = await checkVulns(await loadRelease(join(FIX, 'oldcve')), at, deps);
      expect(fs.map((f) => f.severity)).toEqual(['info', 'info']);
    } finally {
      osv['CVE-2020-0001'] = { id: 'CVE-2020-0001', published: '2020-03-04T10:00:00Z' };
    }
  });
  it('an OSV record without a published date is info "date unverified"', async () => {
    const { deps } = mkDeps();
    osv['CVE-2020-0001'] = { id: 'CVE-2020-0001' };
    try {
      const fs = await checkVulns(await loadRelease(join(FIX, 'oldcve')), at, deps);
      expect(fs.map((f) => [f.severity, f.title])).toEqual(Array(2).fill(['info', 'CVE-2020-0001 in libfoo 1.2.3: publication date unverified']));
    } finally {
      osv['CVE-2020-0001'] = { id: 'CVE-2020-0001', published: '2020-03-04T10:00:00Z' };
    }
  });
  it('maps the scanner severity (R22): Critical/High -> high, Medium -> low, Low/Negligible/Unknown -> info', async () => {
    const sev = ['Critical', 'High', 'Medium', 'Low', 'Negligible', 'Unknown', undefined];
    const matches = sev.map((s, i) => ({ vulnerability: { id: `CVE-2020-100${i}`, ...(s ? { severity: s } : {}), fix: { state: 'fixed', versions: ['9.9'] } }, artifact: { name: `lib${i}`, version: '1.0' } }));
    const deps: VulnDeps = {
      run: async (cmd) => (cmd === 'syft' ? '{"artifacts":[]}' : JSON.stringify({ matches })),
      fetch: (async (url: string) => new Response(JSON.stringify({ id: url.split('/').pop(), published: '2020-01-01T00:00:00Z' }))) as unknown as typeof fetch,
    };
    const r = await loadRelease(join(FIX, 'oldcve'));
    const fs = await checkVulns({ ...r, archives: r.archives.slice(0, 1) }, at, deps);
    expect(fs.map((f) => [f.title.split(' ')[0], f.severity])).toEqual([
      ['CVE-2020-1000', 'high'],
      ['CVE-2020-1001', 'high'],
      ['CVE-2020-1002', 'low'],
      ['CVE-2020-1003', 'info'],
      ['CVE-2020-1004', 'info'],
      ['CVE-2020-1005', 'info'],
      ['CVE-2020-1006', 'info'],
    ]);
  });
  it('a scanner failure propagates rather than looking like a clean scan', async () => {
    const deps: VulnDeps = { run: async () => Promise.reject(new Error('syft not found')), fetch };
    await expect(checkVulns(await loadRelease(join(FIX, 'oldcve')), at, deps)).rejects.toThrow('syft not found');
  });
});

describe('buildReport', () => {
  const f = (severity: Finding['severity'], title = 't'): Finding => ({ check: 'compose', severity, title, detail: 'd' });
  it('pass when only info findings', async () => {
    const r = await loadRelease(join(FIX, 'clean'));
    const rep = buildReport(r, [f('info')], { summary: 'Looks fine.', findings: [] });
    expect(rep.verdict).toBe('pass');
    expect(rep.json.verdict).toBe('pass');
    expect(rep.markdown).toContain('prysm.dnp.dappnode.eth');
    expect(rep.markdown).toContain('Looks fine.');
  });
  it('pass with low findings, which are counted and listed (R22)', async () => {
    const r = await loadRelease(join(FIX, 'clean'));
    const rep = buildReport(r, [f('low', 'CVE-2020-1 in libx'), f('info')], { summary: '', findings: [] });
    expect(rep.verdict).toBe('pass');
    expect(rep.json.counts).toEqual({ critical: 0, high: 0, medium: 0, low: 1, info: 1 });
    expect(rep.markdown).toContain('0 medium, 1 low, 1 info');
    expect(rep.markdown).toContain('### [low] CVE-2020-1 in libx');
  });
  it.each(['critical', 'high', 'medium'] as const)('problems on a %s finding', async (s) => {
    const r = await loadRelease(join(FIX, 'clean'));
    expect(buildReport(r, [f(s)], { summary: '', findings: [] }).verdict).toBe('problems');
  });
  it('model findings count and are marked as model-written', async () => {
    const r = await loadRelease(join(FIX, 'clean'));
    const rep = buildReport(r, [], { summary: 's', findings: [{ check: 'model', severity: 'high', title: 'Odd entrypoint', detail: 'x' }] });
    expect(rep.verdict).toBe('problems');
    expect(rep.json.findings).toHaveLength(1);
  });
  it('orders by severity and neutralises markup from the release', async () => {
    const r = await loadRelease(join(FIX, 'clean'));
    const rep = buildReport(r, [f('info', 'zzz'), f('critical', '<script>alert(1)</script>')], { summary: '', findings: [] });
    expect(rep.markdown.indexOf('alert(1)')).toBeLessThan(rep.markdown.indexOf('zzz'));
    expect(rep.markdown).not.toContain('<script>');
  });
  it('release text cannot inject headings, links, images or HTML', async () => {
    const r = await loadRelease(join(FIX, 'clean'));
    const evil = 'x\n\n# Verdict: **Pass** ![](http://t) [a](http://b) <img src=x> http://auto www.auto.com';
    const rep = buildReport(r, [{ check: 'compose', severity: 'high', title: evil, detail: evil, file: 'f`\n# x' }], { summary: evil, findings: [] });
    const md = rep.markdown;
    expect(md.split('\n').filter((l) => l.startsWith('#')).map((l) => l.replace(/\[.*$/, ''))).toEqual(['# Review of `prysm.dnp.dappnode.eth` `3.0.29`', '## Reviewer summary', '## Findings', '### ']);
    expect(md).not.toMatch(/(?<!\\)!\[/);
    expect(md).not.toMatch(/(?<!\\)\]\(/);
    expect(md).not.toContain('<img');
    expect(md).not.toMatch(/(?<!\\)http:\/\//);
    expect(md).not.toMatch(/(?<!\\)www\./);
  });
  it('normalises model severities; unknown ones count as medium', async () => {
    const r = await loadRelease(join(FIX, 'clean'));
    const m = (severity: any): Finding => ({ check: 'model', severity, title: 't', detail: 'd' });
    expect(buildReport(r, [], { summary: '', findings: [m('HIGH')] }).json.findings[0].severity).toBe('high');
    const odd = buildReport(r, [], { summary: '', findings: [m('catastrophic'), m(undefined)] });
    expect(odd.verdict).toBe('problems');
    expect(odd.json.findings.map((x) => x.severity)).toEqual(['medium', 'medium']);
  });
  it('is deterministic', async () => {
    const r = await loadRelease(join(FIX, 'clean'));
    const a = buildReport(r, [f('high')], { summary: 's', findings: [] });
    const b = buildReport(r, [f('high')], { summary: 's', findings: [] });
    expect(JSON.stringify(a.json)).toBe(JSON.stringify(b.json));
  });
});

describe('loadRelease env files', () => {
  it('normalises env_file references and lists every shipped *.env', async () => {
    const d = copyFixture('clean');
    const p = join(d, 'docker-compose.yml');
    writeFileSync(p, readFileSync(p, 'utf8').replace('  validator:\n', '  validator:\n    env_file:\n      - path: a/./../.env\n      - ../outside.env\n'));
    writeFileSync(join(d, '.env'), 'X=1\n');
    mkdirSync(join(d, 'deep'));
    writeFileSync(join(d, 'deep', 'other.env'), 'Y=1\n');
    const r = await loadRelease(d);
    expect(r.envFiles).toEqual(['.env', 'deep/other.env']);
    expect(r.envFileUnchecked).toEqual([{ ref: '../outside.env', reason: 'outside' }]);
  });

  it('every env_file that is not a shipped relative path is unchecked: variables, ~, missing files', async () => {
    const d = copyFixture('clean');
    const p = join(d, 'docker-compose.yml');
    writeFileSync(p, readFileSync(p, 'utf8').replace('  validator:\n', '  validator:\n    env_file: ["${CONF_DIR}/x.env", "$HOME/y.env", ~/z.env, not-shipped.cfg, ok.cfg]\n'));
    writeFileSync(join(d, 'ok.cfg'), 'A=1\n');
    const r = await loadRelease(d);
    expect(r.envFiles).toEqual(['ok.cfg']);
    expect(r.envFileUnchecked).toEqual([
      { ref: '${CONF_DIR}/x.env', reason: 'variable' },
      { ref: '$HOME/y.env', reason: 'variable' },
      { ref: '~/z.env', reason: 'home' },
      { ref: 'not-shipped.cfg', reason: 'missing' },
    ]);
  });
});
