import { posix } from 'node:path';
import type { Release } from '../release.ts';
import { COMPOSE_FILE, WIZARD_FILE } from '../release.ts';
import type { Finding } from './report.ts';

/** Ports that expose RPC / admin / management interfaces. */
const ADMIN_PORTS = new Set([22, 2375, 2376, 3500, 4000, 5051, 5052, 7500, 8545, 8546, 8547, 8551]);
const MAX_RANGE = 65536;
const ZERO_ADDRESS = /^0x0{40}$/i;
const ADDRESS = /^0x[0-9a-f]{40}$/i;
/** Capabilities that give a container control over the host or the network. */
const DANGEROUS_CAPS = new Set(['ALL', 'SYS_ADMIN', 'NET_ADMIN', 'SYS_PTRACE', 'SYS_MODULE', 'SYS_RAWIO', 'SYS_BOOT', 'DAC_READ_SEARCH', 'DAC_OVERRIDE', 'BPF', 'PERFMON']);
/** Host paths whose exposure can never be disclosed away: too broad to be a specific, accepted risk. */
const NEVER_DISCLOSABLE = new Set(['/', '.', '~', '/root', '/home', '/etc', '/var', '/var/run', '/run', '/var/lib/docker', '/boot', '/usr', '/bin', '/lib']);
/** Specific sensitive paths; a mount of any of their ancestors exposes them too. */
const NEVER_ANCESTORS = [
  '/var/run/docker.sock',
  '/run/docker.sock',
  '/var/run/containerd/containerd.sock',
  '/run/containerd/containerd.sock',
  ...['/var/run/crio/crio.sock', '/run/crio/crio.sock', '/var/run/podman/podman.sock', '/run/podman/podman.sock'],
  ...['/var/lib/docker', '/var/lib/containerd', '/var/lib/containers', '/etc/shadow', '/etc/ssh'],
  ...['/root', '/home', '/etc', '/boot', '/usr', '/bin', '/lib', '/proc', '/sys', '/dev'],
];
/** Container runtime state, root's home, host credential stores and kernel interfaces: nothing under them is disclosable. */
const NEVER_PREFIXES = ['/proc', '/sys', '/dev', '/var/lib/docker', '/var/lib/containerd', '/var/lib/containers', '/root', '/etc/shadow', '/etc/ssh'];
const NEVER_BASENAMES = new Set(['docker.sock', 'containerd.sock', 'podman.sock', 'crio.sock']);
/** `/home/<user>/.ssh` and anything under it (and so `/home/<user>` itself, an ancestor). `~` paths are never disclosable anyway. */
const USER_SSH = /^\/home\/[^/]+(?:\/\.ssh(?:\/.*)?)?$/;
/** Rootless runtimes: `/run/user/<uid>/podman/...` and `/run/user/<uid>/docker.sock`, and their ancestors. */
const USER_RUNTIME = /^\/(?:var\/)?run\/user(?:\/[^/]+(?:\/podman(?:\/.*)?|\/docker\.sock)?)?$/;

/** Canonical spelling of a path: `.`/`..`/`//` resolved, no trailing slash, lower case. `~` paths are left as written. */
function canon(p: string): string {
  const t = p.trim().toLowerCase();
  if (t.startsWith('~')) return t.replace(/\/+$/, '') || '~';
  const n = posix.normalize(t).replace(/^\/+/, '/').replace(/(.)\/+$/, '$1');
  return n === '' ? '.' : n;
}
/** A host path (mount source or driver device) that may not be disclosed away. */
function neverMount(p: string): boolean {
  const c = canon(p);
  return (
    !c ||
    NEVER_DISCLOSABLE.has(c) ||
    c.startsWith('~') ||
    c === '..' ||
    c.startsWith('../') ||
    NEVER_PREFIXES.some((x) => c === x || c.startsWith(`${x}/`)) ||
    c === '/' ||
    NEVER_ANCESTORS.some((x) => x.startsWith(`${c}/`)) ||
    USER_SSH.test(c) ||
    USER_RUNTIME.test(c) ||
    NEVER_BASENAMES.has(posix.basename(c))
  );
}

/** What a warning must contain to disclose one risk: exact tokens (paths, ports, keys) and/or phrases (flags). */
type Disclosure = {
  /** Any one of these tokens. */
  tokens?: string[];
  /** Every one of these tokens (a port range: all admin ports in it). */
  allTokens?: string[];
  phrases?: string[];
  never?: boolean;
};

/** Entry text split on whitespace; surrounding quotes/brackets and trailing `.`/`:` removed, `/ : .` kept inside tokens. Path-like tokens also get a canonical form. */
function tokenize(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.split(/\s+/)) {
    const t = raw.replace(/^[("'`[{<]+/, '').replace(/[)"'`\]}>,;!?]+$/, '').replace(/[.:]+$/, '');
    if (!t) continue;
    out.add(t);
    if (/[/~]|^\./.test(t)) out.add(canon(t));
  }
  return out;
}

const subjectForms = (t: string): string[] => [t.toLowerCase().trim(), /[/~]|^\./.test(t) ? canon(t) : ''].filter((x) => x.length >= 2);

/**
 * A risk the compose file takes: `high`, or `info` when ONE entry of the manifest `warnings` contains a distinctive
 * token for this exact risk and, unless the release has a single service, the service name. Broad host paths are
 * never disclosable.
 */
function risk(r: Release, service: string | undefined, d: Disclosure, title: string, detail: string, file = COMPOSE_FILE): Finding {
  const single = Object.keys(r.compose.services).length === 1;
  const anyTok = (d.tokens ?? []).flatMap(subjectForms);
  const allTok = (d.allTokens ?? []).map(subjectForms);
  const phrases = (d.phrases ?? []).map((p) => p.toLowerCase().trim()).filter(Boolean);
  const entryDiscloses = (entry: string): boolean => {
    const tokens = tokenize(entry);
    const has = (t: string) => tokens.has(t) || tokens.has(`${t}/tcp`);
    if (!single && service?.trim() && !tokens.has(service.toLowerCase())) return false;
    if (allTok.length) return allTok.every((forms) => forms.some(has));
    const phraseOk = phrases.some((p) => new RegExp(`(?<![\\w-])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(entry));
    return anyTok.some(has) || phraseOk;
  };
  const disclosed = !d.never && r.disclosure.some(entryDiscloses);
  return {
    check: 'compose',
    severity: disclosed ? 'info' : 'high',
    title: disclosed ? `${title} (disclosed)` : title,
    detail: disclosed ? `${detail} The manifest warnings disclose this.` : detail,
    file,
  };
}

const malformed = (what: string, file = COMPOSE_FILE): Finding => ({ check: 'compose', severity: 'medium', title: 'Malformed compose field', detail: `${what} is not in the expected form, so it could not be checked.`, file });
const unresolvable = (what: string, file = COMPOSE_FILE): Finding => ({ check: 'compose', severity: 'high', title: 'Unresolvable value', detail: `${what} depends on a variable that has no default, so what it grants cannot be checked.`, file });

const MAX_VALUE_LENGTH = 4096;
const MAX_NESTING = 10;

type Frame = { out: string; unknown: boolean; head: string; hasOp: boolean; discard: boolean };
const frame = (hasOp: boolean): Frame => ({ out: '', unknown: false, head: '', hasOp, discard: false });

/**
 * Resolves compose variable references the way compose does when the variable is unset: `${V:-d}` / `${V-d}` / `${V:=d}`
 * give `d` (itself interpolated, so nested defaults work). A bare `$V` / `${V}` and the `+` / `?` forms depend on the
 * environment, so the result is marked unknown. One pass with an explicit stack: nesting deeper than 10 and values
 * longer than 4096 characters are unknown too, so a hostile value cannot cost more than linear time or stack.
 */
function interpolate(s: string): { value: string; unknown: boolean } {
  if (s.length > MAX_VALUE_LENGTH) return { value: '', unknown: true };
  const stack: Frame[] = [frame(true)];
  const top = () => stack[stack.length - 1];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const f = top();
    const collecting = f.hasOp && !f.discard;
    if (c === '$' && s[i + 1] === '$') {
      if (collecting) f.out += '$';
      i++;
    } else if (c === '$' && s[i + 1] === '{') {
      if (stack.length > MAX_NESTING) return { value: '', unknown: true };
      stack.push(frame(false));
      i++;
    } else if (c === '$' && /[A-Za-z_]/.test(s[i + 1] ?? '')) {
      f.unknown = true;
      i++;
      while (/\w/.test(s[i + 1] ?? '')) i++;
    } else if (c === '}' && stack.length > 1) {
      stack.pop();
      const parent = top();
      if (f.hasOp && !f.discard) {
        if (parent.hasOp && !parent.discard) parent.out += f.out;
        parent.unknown ||= f.unknown;
      } else parent.unknown = true;
    } else if (!f.hasOp && !f.discard) {
      f.head += c;
      if (/^[A-Za-z_]\w*:?[-=]$/.test(f.head)) f.hasOp = true;
      else if (!/^[A-Za-z_]\w*:?$/.test(f.head)) f.discard = true;
    } else if (collecting) f.out += c;
  }
  if (stack.length > 1) return { value: '', unknown: true }; // unterminated
  return { value: stack[0].out, unknown: stack[0].unknown };
}

type Ctx = { out: Finding[]; service: string };
/** Interpolated string form of a scalar; an unresolvable one adds a high finding and returns undefined. */
function known(v: unknown, what: string, c: Ctx): string | undefined {
  if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return '';
  const { value, unknown } = interpolate(String(v));
  if (unknown) {
    c.out.push(unresolvable(`${what} of service ${c.service}`));
    return undefined;
  }
  return value;
}
/** For values that are only compared (env defaults): unresolvable counts as no value. */
const plainValue = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? interpolate(String(v)).value : '');

function envEntries(env: unknown): [string, string][] {
  if (Array.isArray(env)) {
    return env.filter((e): e is string => typeof e === 'string' && e.includes('=')).map((e) => [e.slice(0, e.indexOf('=')), plainValue(e.slice(e.indexOf('=') + 1))]);
  }
  if (env && typeof env === 'object') return Object.entries(env).map(([k, v]) => [k, plainValue(v)]);
  return [];
}

/** `8545`, `8545-8550` -> inclusive range, bounded. */
function parseRange(s: string): [number, number] | undefined {
  const m = /^(\d+)(?:-(\d+))?$/.exec(s.trim());
  if (!m) return undefined;
  const lo = Number(m[1]);
  const hi = m[2] ? Number(m[2]) : lo;
  return hi >= lo && hi - lo < MAX_RANGE ? [lo, hi] : undefined;
}

type Port = { all: boolean; ranges: [number, number][]; udp: boolean };
function parsePort(p: unknown, c: Ctx): Port | undefined {
  if (p && typeof p === 'object') {
    const o = p as any;
    const ip = known(o.host_ip, 'host_ip of a port', c);
    const pub = known(o.published, 'published port', c);
    const target = known(o.target, 'target port', c);
    const proto = known(o.protocol, 'port protocol', c);
    if (ip === undefined || pub === undefined || target === undefined || proto === undefined) return undefined;
    const ranges = [parseRange(pub), parseRange(target)].filter((x): x is [number, number] => !!x);
    return { all: !ip || ip === '0.0.0.0' || ip === '::', ranges, udp: proto === 'udp' };
  }
  if (typeof p !== 'string' && typeof p !== 'number') return undefined;
  const s = known(p, 'a port', c);
  if (s === undefined) return undefined;
  const [spec, proto] = s.split('/');
  const parts = spec.split(':');
  const hasIp = parts.length >= 3;
  const ip = hasIp ? parts.slice(0, -2).join(':').replace(/^\[|\]$/g, '') : undefined;
  const ranges = parts.slice(hasIp ? -2 : 0).map(parseRange).filter((x): x is [number, number] => !!x);
  return { all: !ip || ip === '0.0.0.0' || ip === '::', ranges, udp: proto === 'udp' };
}

/** Every admin port contained in any of the ranges. */
const adminPortsIn = (ranges: [number, number][]): number[] => [...ADMIN_PORTS].filter((a) => ranges.some(([lo, hi]) => a >= lo && a <= hi)).sort((a, b) => a - b);
/** A service that publishes more admin ports than this (over all its port entries) cannot disclose them port by port. */
const MAX_DISCLOSABLE_PORTS = 8;

function hostMount(v: unknown, c: Ctx): string | undefined {
  if (typeof v === 'string') {
    const s = known(v, 'a volume', c);
    const src = s?.split(':')[0];
    return src && /^(\/|\.|~)/.test(src) ? src : undefined;
  }
  if (v && typeof v === 'object') {
    const type = known((v as any).type, 'volume type', c);
    const source = known((v as any).source, 'volume source', c);
    return type === 'bind' && source ? source : undefined;
  }
  return undefined;
}

const list = (v: unknown): unknown[] | undefined => (v === undefined || v === null ? [] : Array.isArray(v) ? v : undefined);

function walk(x: any, f: (key: string, value: unknown) => void, depth = 0): void {
  if (depth > 20) return;
  if (Array.isArray(x)) x.forEach((v) => walk(v, f, depth + 1));
  else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) typeof v === 'object' ? walk(v, f, depth + 1) : f(k, v);
}

/** Dangerous container settings and fund-losing defaults, unless the manifest warnings disclose them. */
export function checkCompose(r: Release): Finding[] {
  const out: Finding[] = [];
  for (const [name, svc] of Object.entries<any>(r.compose.services)) {
    if (!svc || typeof svc !== 'object') {
      out.push(malformed(`Service ${name}`));
      continue;
    }
    const c: Ctx = { out, service: name };
    const priv = known(svc.privileged, 'privileged', c);
    if (['true', 'yes', 'y', 'on', '1'].includes(priv?.trim().toLowerCase() ?? '')) out.push(risk(r, name, { phrases: ['privileged'] }, 'Privileged container', `Service ${name} runs privileged, giving it root-level access to the host.`));
    if (known(svc.network_mode, 'network_mode', c) === 'host') out.push(risk(r, name, { phrases: ['host network', 'network_mode: host', 'network mode host'] }, 'Host network', `Service ${name} uses the host network namespace.`));
    for (const key of ['pid', 'ipc', 'userns_mode'] as const) {
      if (known(svc[key], key, c) === 'host') out.push(risk(r, name, { phrases: [`host ${key}`, `${key}: host`, `${key}=host`, `${key} host`] }, `Host ${key} namespace`, `Service ${name} shares the host ${key} namespace.`));
    }
    const caps = list(svc.cap_add);
    if (!caps) out.push(malformed(`cap_add of service ${name}`));
    for (const x of caps ?? []) {
      const cap = known(x, 'a capability', c)?.toUpperCase().replace(/^CAP_/, '');
      if (cap && DANGEROUS_CAPS.has(cap)) {
        const d: Disclosure = cap === 'ALL' ? { phrases: ['cap_add: all', 'cap_add all', 'all capabilities'] } : { tokens: [cap, `cap_${cap}`] };
        out.push(risk(r, name, d, 'Dangerous capability', `Service ${name} adds the ${cap} capability.`));
      }
    }
    const devices = list(svc.devices);
    if (!devices) out.push(malformed(`devices of service ${name}`));
    for (const d of devices ?? []) {
      const dev = typeof d === 'object' && d ? known((d as any).source, 'device source', c) : known(d, 'a device', c)?.split(':')[0];
      if (dev !== undefined) out.push(risk(r, name, { tokens: [dev] }, 'Host device', `Service ${name} is given host device ${dev}.`));
    }
    const sec = list(svc.security_opt);
    if (!sec) out.push(malformed(`security_opt of service ${name}`));
    for (const o of sec ?? []) {
      const opt = known(o, 'security_opt', c);
      if (opt && (opt.includes('unconfined') || /^label[:=](?:disable|type:spc_t)$/i.test(opt.trim()))) out.push(risk(r, name, { tokens: [opt] }, 'Confinement disabled', `Service ${name} sets security_opt ${opt}.`));
    }
    const volumes = list(svc.volumes);
    if (!volumes) out.push(malformed(`volumes of service ${name}`));
    for (const v of volumes ?? []) {
      const src = hostMount(v, c);
      if (src) out.push(risk(r, name, { tokens: [src], never: neverMount(src) }, 'Host mount', `Service ${name} mounts the host path ${src}.`));
    }
    const ports = list(svc.ports);
    if (!ports) out.push(malformed(`ports of service ${name}`));
    // The disclosure cap counts every admin port the service publishes, so splitting a range across entries does not help.
    const exposures = (ports ?? []).map((raw) => parsePort(raw, c)).map((p) => (p && p.all && !p.udp ? adminPortsIn(p.ranges) : []));
    const serviceAdminPorts = new Set(exposures.flat()).size;
    for (const exposed of exposures) {
      if (exposed.length) {
        const never = serviceAdminPorts > MAX_DISCLOSABLE_PORTS;
        out.push(risk(r, name, { allTokens: exposed.map(String), never }, 'RPC/admin port on all interfaces', `Service ${name} publishes ${exposed.length === 1 ? 'port' : 'ports'} ${exposed.join(', ')} on 0.0.0.0.`));
      }
    }
    for (const [k, v] of envEntries(svc.environment)) {
      if (ADDRESS.test(v) && !ZERO_ADDRESS.test(v)) out.push(risk(r, name, { tokens: k.length >= 4 ? [k] : [] }, 'Address default in environment', `Service ${name} defaults ${k} to ${v}.`));
    }
  }
  // Named volumes can be bound to host paths through the local driver's options. Only the host path can disclose it.
  const top = r.compose.volumes;
  if (top && typeof top === 'object') {
    for (const [vol, def] of Object.entries<any>(top)) {
      const o = def?.driver_opts;
      if (!o || typeof o !== 'object') continue;
      const c: Ctx = { out, service: `(volume ${vol})` };
      const device = known(o.device, 'driver_opts device', c);
      const opts = known(o.o, 'driver_opts o', c);
      if (device === undefined || opts === undefined) continue;
      if (opts.split(',').some((x) => /^\s*r?bind\s*$/.test(x)) || device.startsWith('/')) {
        out.push(risk(r, undefined, { tokens: [device], never: !device || neverMount(device) }, 'Host mount', `Volume ${vol} is bound to the host path ${device || '(unknown)'} through driver_opts.`));
      }
    }
  }
  walk(r.wizard?.fields, (k, v) => {
    if (k === 'default' && typeof v === 'string' && ADDRESS.test(v) && !ZERO_ADDRESS.test(v)) {
      out.push(risk(r, undefined, { tokens: [v] }, 'Address default in setup wizard', `A setup wizard field defaults to ${v}.`, WIZARD_FILE));
    }
  });
  return out;
}
