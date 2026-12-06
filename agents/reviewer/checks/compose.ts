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
const NEVER_DISCLOSABLE = new Set(['/', '.', '..', '~', '/root', '/home', '/etc', '/var', '/var/run', '/run', '/var/run/docker.sock', '/run/docker.sock', '/var/lib/docker', '/proc', '/sys', '/dev', '/boot', '/usr', '/bin', '/lib']);

/** What a warning must contain to disclose one risk: exact tokens (paths, ports, keys) and/or phrases (flags). */
type Disclosure = { tokens?: string[]; phrases?: string[]; never?: boolean };

/** Warning text split on whitespace; surrounding quotes/brackets and trailing sentence punctuation are removed, `/ : .` inside a token are kept. */
function tokenize(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.split(/\s+/)) {
    const t = raw.replace(/^[("'`[{<]+/, '').replace(/[)"'`\]}>,;!?]+$/, '').replace(/[.:]+$/, '');
    if (t) out.add(t);
  }
  return out;
}

const normPath = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') || '/' : p).toLowerCase();

/**
 * A risk the compose file takes: `high`, or `info` when the manifest `warnings` contain a distinctive token for this
 * exact risk (and the service name, unless the release has one service). Broad host paths are never disclosable.
 */
function risk(r: Release, service: string | undefined, d: Disclosure, title: string, detail: string, file = COMPOSE_FILE): Finding {
  const text = r.disclosure;
  const tokens = tokenize(text);
  const minLen = 2;
  const tokenOk = (d.tokens ?? []).map((t) => t.toLowerCase().trim()).filter((t) => t.length >= minLen).some((t) => tokens.has(t) || tokens.has(`${t}/tcp`));
  const phraseOk = (d.phrases ?? []).map((p) => p.toLowerCase().trim()).filter(Boolean).some((p) => new RegExp(`(?<![\\w-])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(text));
  const serviceOk = service === undefined || !service.trim() || Object.keys(r.compose.services).length === 1 || tokens.has(service.toLowerCase());
  const disclosed = !d.never && serviceOk && (tokenOk || phraseOk);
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

/**
 * Resolves compose variable references the way compose does when the variable is unset: `${V:-d}` / `${V-d}` / `${V:=d}`
 * give `d` (itself interpolated, so nested defaults work). A bare `$V` / `${V}` and the `+` / `?` forms depend on the
 * environment, so the result is marked unknown.
 */
function interpolate(s: string): { value: string; unknown: boolean } {
  let value = '';
  let unknown = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '$') {
      value += c;
      continue;
    }
    if (s[i + 1] === '$') {
      value += '$';
      i++;
    } else if (s[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      for (; j < s.length && depth; j++) depth += s[j] === '{' ? 1 : s[j] === '}' ? -1 : 0;
      if (depth) return { value, unknown: true }; // unterminated
      const inner = s.slice(i + 2, j - 1);
      const m = /^[A-Za-z_]\w*(?::?([-=]))?/.exec(inner);
      if (m?.[1]) {
        const d = interpolate(inner.slice(m[0].length));
        value += d.value;
        unknown ||= d.unknown;
      } else unknown = true;
      i = j - 1;
    } else if (/[A-Za-z_]/.test(s[i + 1] ?? '')) {
      unknown = true;
      i += /^[A-Za-z_]\w*/.exec(s.slice(i + 1))![0].length;
    } else value += c;
  }
  return { value, unknown };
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

const adminPortIn = (ranges: [number, number][]): number | undefined => {
  for (const [lo, hi] of ranges) for (const a of ADMIN_PORTS) if (a >= lo && a <= hi) return a;
  return undefined;
};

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
    if (priv?.toLowerCase() === 'true') out.push(risk(r, name, { phrases: ['privileged'] }, 'Privileged container', `Service ${name} runs privileged, giving it root-level access to the host.`));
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
      if (opt?.includes('unconfined')) out.push(risk(r, name, { tokens: [opt] }, 'Confinement disabled', `Service ${name} sets security_opt ${opt}.`));
    }
    const volumes = list(svc.volumes);
    if (!volumes) out.push(malformed(`volumes of service ${name}`));
    for (const v of volumes ?? []) {
      const src = hostMount(v, c);
      if (src) out.push(risk(r, name, { tokens: [src], never: NEVER_DISCLOSABLE.has(normPath(src)) }, 'Host mount', `Service ${name} mounts the host path ${src}.`));
    }
    const ports = list(svc.ports);
    if (!ports) out.push(malformed(`ports of service ${name}`));
    for (const raw of ports ?? []) {
      const p = parsePort(raw, c);
      if (!p || !p.all || p.udp) continue;
      const port = adminPortIn(p.ranges);
      if (port !== undefined) out.push(risk(r, name, { tokens: [String(port)] }, 'RPC/admin port on all interfaces', `Service ${name} publishes port ${port} on 0.0.0.0.`));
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
      if (/\bbind\b/.test(opts) || device.startsWith('/')) {
        out.push(risk(r, undefined, { tokens: [device], never: !device || NEVER_DISCLOSABLE.has(normPath(device)) }, 'Host mount', `Volume ${vol} is bound to the host path ${device || '(unknown)'} through driver_opts.`));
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
