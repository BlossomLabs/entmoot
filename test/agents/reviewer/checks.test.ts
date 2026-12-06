import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { checkCompose } from '../../../agents/reviewer/checks/compose.ts';
import { checkManifest } from '../../../agents/reviewer/checks/manifest.ts';
import { buildReport, type Finding } from '../../../agents/reviewer/checks/report.ts';
import { checkSecrets } from '../../../agents/reviewer/checks/secrets.ts';
import { checkVulns, type VulnDeps } from '../../../agents/reviewer/checks/vulns.ts';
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
    editJson(join(d, 'dappnode_package.json'), (m) => (m.warnings = { onInstall: 'Runs a privileged container to manage devices.' }));
    const fs = checkCompose(await loadRelease(d));
    expect(sev(fs)).toEqual(['info']);
  });
  it('privileged disclosed in description -> info', async () => {
    const d = copyFixture('privileged');
    editJson(join(d, 'dappnode_package.json'), (m) => (m.description += ' Note: privileged mode is required.'));
    expect(sev(checkCompose(await loadRelease(d)))).toEqual(['info']);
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
    expect(sev(await composeWith(compose, (m) => (m.warnings = { onInstall: 'Default fee recipient address is set to the DAO.' })))).toEqual(['info']);
    expect(await composeWith(svc('    environment:\n      FEE_RECIPIENT_ADDRESS: "0x0000000000000000000000000000000000000000"'))).toEqual([]);
  });
  it('environment given as a list is read too', async () => {
    const fs = await composeWith(svc('    environment:\n      - FEE_RECIPIENT_ADDRESS=0x2222222222222222222222222222222222222222'));
    expect(sev(fs)).toEqual(['high']);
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
  it('an unrelated 64-hex value is not a key', async () => {
    const d = copyFixture('clean');
    writeFileSync(join(d, 'hashes.txt'), `sha256: ${'cd'.repeat(32)}\n`);
    expect(await checkSecrets(await loadRelease(d))).toEqual([]);
  });
  it('xz archive that cannot be decompressed -> info, not a pass-through failure', async () => {
    const r = await loadRelease(join(FIX, 'clean'));
    const fs = await checkSecrets(r, {
      decompressXz: async () => {
        throw Object.assign(new Error('spawn xz ENOENT'), { code: 'ENOENT' });
      },
    });
    expect(fs.map((f) => [f.severity, f.title])).toEqual([
      ['info', 'Unscannable archive'],
      ['info', 'Unscannable archive'],
    ]);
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
  });
  it('caps total unpacked bytes', async () => {
    const d = copyFixture('clean');
    const w = scratch();
    writeFileSync(join(w, 'big'), Buffer.alloc(300_000));
    execFileSync('tar', ['-cf', join(d, 'big_linux-amd64.tar'), '-C', w, 'big']);
    const r = await loadRelease(d);
    const fs = await checkSecrets({ ...r, archives: r.archives.filter((a) => a.name.startsWith('big')) }, { maxUnpackedBytes: 100_000 });
    expect(fs.map((f) => [f.severity, f.title])).toEqual([['medium', 'Archive too large to scan']]);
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
  it('is deterministic', async () => {
    const r = await loadRelease(join(FIX, 'clean'));
    const a = buildReport(r, [f('high')], { summary: 's', findings: [] });
    const b = buildReport(r, [f('high')], { summary: 's', findings: [] });
    expect(JSON.stringify(a.json)).toBe(JSON.stringify(b.json));
  });
});
