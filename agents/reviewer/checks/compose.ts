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

/**
 * A risk the compose file takes: `high`, or `info` when the manifest `warnings` name this specific item.
 * `subjects` are the strings that identify it (port number, env key, host path, ...); `service` is the service
 * it applies to. A warning must contain a subject, and the service name unless the release has one service.
 */
function risk(r: Release, subjects: string[], service: string | undefined, title: string, detail: string, file = COMPOSE_FILE): Finding {
  const text = r.disclosure;
  const names = (s: string) => new RegExp(`(?<![\\w-])${s.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(text);
  const serviceOk = service === undefined || Object.keys(r.compose.services).length === 1 || names(service);
  const disclosed = serviceOk && subjects.some(names);
  return {
    check: 'compose',
    severity: disclosed ? 'info' : 'high',
    title: disclosed ? `${title} (disclosed)` : title,
    detail: disclosed ? `${detail} The manifest warnings disclose this.` : detail,
    file,
  };
}

const malformed = (what: string, file = COMPOSE_FILE): Finding => ({ check: 'compose', severity: 'medium', title: 'Malformed compose field', detail: `${what} is not in the expected form, so it could not be checked.`, file });

/** Resolves `${VAR:-default}` style references with their defaults: the value compose uses when VAR is unset. */
function interpolate(v: string): string {
  return v
    .replace(/\$\$/g, '\0')
    .replace(/\$\{[A-Za-z_]\w*(?::?([-=?+]))?([^}]*)\}/g, (_m, op: string | undefined, arg: string) => (op === '-' || op === '=' ? arg : ''))
    .replace(/\$[A-Za-z_]\w*/g, '')
    .replace(/\0/g, '$');
}
const str = (v: unknown): string => interpolate(typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

function envEntries(env: unknown): [string, string][] {
  if (Array.isArray(env)) {
    return env.filter((e): e is string => typeof e === 'string' && e.includes('=')).map((e) => [e.slice(0, e.indexOf('=')), str(e.slice(e.indexOf('=') + 1))]);
  }
  if (env && typeof env === 'object') return Object.entries(env).map(([k, v]) => [k, str(v)]);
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

/** Published and target ports (as ranges), and whether the bind address is all interfaces. */
function parsePort(p: unknown): { all: boolean; ranges: [number, number][]; udp: boolean } | undefined {
  if (p && typeof p === 'object') {
    const o = p as any;
    const ip = str(o.host_ip);
    const ranges = [parseRange(str(o.published)), parseRange(str(o.target))].filter((x): x is [number, number] => !!x);
    return { all: !ip || ip === '0.0.0.0' || ip === '::', ranges, udp: o.protocol === 'udp' };
  }
  if (typeof p !== 'string' && typeof p !== 'number') return undefined;
  const [spec, proto] = str(p).split('/');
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

function hostMount(v: unknown): string | undefined {
  if (typeof v === 'string') {
    const src = str(v).split(':')[0];
    return /^(\/|\.|~)/.test(src) ? src : undefined;
  }
  if (v && typeof v === 'object' && (v as any).type === 'bind') return str((v as any).source);
  return undefined;
}

const list = (v: unknown): unknown[] | undefined => (v === undefined || v === null ? [] : Array.isArray(v) ? v : undefined);

function walk(x: any, f: (key: string, value: unknown) => void, depth = 0): void {
  if (depth > 20) return;
  if (Array.isArray(x)) x.forEach((v) => walk(v, f, depth + 1));
  else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) typeof v === 'object' ? walk(v, f, depth + 1) : f(k, v);
}

/** Dangerous container settings and fund-losing defaults, unless the manifest warnings name them. */
export function checkCompose(r: Release): Finding[] {
  const out: Finding[] = [];
  for (const [name, svc] of Object.entries<any>(r.compose.services)) {
    if (!svc || typeof svc !== 'object') {
      out.push(malformed(`Service ${name}`));
      continue;
    }
    if (svc.privileged === true || str(svc.privileged).toLowerCase() === 'true') out.push(risk(r, ['privileged'], name, 'Privileged container', `Service ${name} runs privileged, giving it root-level access to the host.`));
    if (str(svc.network_mode) === 'host') out.push(risk(r, ['host network', 'network_mode: host', 'network mode host'], name, 'Host network', `Service ${name} uses the host network namespace.`));
    for (const key of ['pid', 'ipc', 'userns_mode'] as const) {
      if (str(svc[key]) === 'host') out.push(risk(r, [`host ${key}`, `${key}: host`, `${key}=host`, `${key} host`], name, `Host ${key} namespace`, `Service ${name} shares the host ${key} namespace.`));
    }
    const caps = list(svc.cap_add);
    if (!caps) out.push(malformed(`cap_add of service ${name}`));
    for (const c of caps ?? []) {
      const cap = str(c).toUpperCase().replace(/^CAP_/, '');
      if (DANGEROUS_CAPS.has(cap)) out.push(risk(r, [cap, `cap_${cap}`], name, 'Dangerous capability', `Service ${name} adds the ${cap} capability.`));
    }
    const devices = list(svc.devices);
    if (!devices) out.push(malformed(`devices of service ${name}`));
    for (const d of devices ?? []) {
      const dev = typeof d === 'object' && d ? str((d as any).source) : str(d).split(':')[0];
      out.push(risk(r, [dev, 'device'], name, 'Host device', `Service ${name} is given host device ${dev}.`));
    }
    const sec = list(svc.security_opt);
    if (!sec) out.push(malformed(`security_opt of service ${name}`));
    for (const o of sec ?? []) {
      if (str(o).includes('unconfined')) out.push(risk(r, [str(o), 'unconfined'], name, 'Confinement disabled', `Service ${name} sets security_opt ${str(o)}.`));
    }
    const volumes = list(svc.volumes);
    if (!volumes) out.push(malformed(`volumes of service ${name}`));
    for (const v of volumes ?? []) {
      const src = hostMount(v);
      if (src) out.push(risk(r, [src], name, 'Host mount', `Service ${name} mounts the host path ${src}.`));
    }
    const ports = list(svc.ports);
    if (!ports) out.push(malformed(`ports of service ${name}`));
    for (const raw of ports ?? []) {
      const p = parsePort(raw);
      if (!p || !p.all || p.udp) continue;
      const port = adminPortIn(p.ranges);
      if (port !== undefined) out.push(risk(r, [String(port)], name, 'RPC/admin port on all interfaces', `Service ${name} publishes port ${port} on 0.0.0.0.`));
    }
    for (const [k, v] of envEntries(svc.environment)) {
      if (ADDRESS.test(v) && !ZERO_ADDRESS.test(v)) out.push(risk(r, [k], name, 'Address default in environment', `Service ${name} defaults ${k} to ${v}.`));
    }
  }
  // Named volumes can be bound to host paths through the local driver's options.
  const top = r.compose.volumes;
  if (top && typeof top === 'object') {
    for (const [vol, def] of Object.entries<any>(top)) {
      const o = def?.driver_opts;
      if (!o || typeof o !== 'object') continue;
      const device = str(o.device);
      if (/\bbind\b/.test(str(o.o)) || device.startsWith('/')) out.push(risk(r, [device, vol], undefined, 'Host mount', `Volume ${vol} is bound to the host path ${device || '(unknown)'} through driver_opts.`));
    }
  }
  walk(r.wizard?.fields, (k, v) => {
    if (k === 'default' && typeof v === 'string' && ADDRESS.test(v) && !ZERO_ADDRESS.test(v)) {
      out.push(risk(r, [v], undefined, 'Address default in setup wizard', `A setup wizard field defaults to ${v}.`, WIZARD_FILE));
    }
  });
  return out;
}
