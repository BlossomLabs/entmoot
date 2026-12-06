import type { Release } from '../release.ts';
import { COMPOSE_FILE, WIZARD_FILE } from '../release.ts';
import type { Finding } from './report.ts';

/** Ports that expose RPC / admin / management interfaces. */
const ADMIN_PORTS = new Set([22, 2375, 2376, 3500, 4000, 5051, 5052, 7500, 8545, 8546, 8547, 8551]);
const ZERO_ADDRESS = /^0x0{40}$/i;
const ADDRESS = /^0x[0-9a-f]{40}$/i;

const DISCLOSURE = {
  privileged: /privileged/,
  network: /host[\s_-]?network|network[\s_-]?mode/,
  mount: /host[\s_-]?(path|mount|filesystem|directory|folder)|bind[\s_-]?mount|docker\.sock/,
  port: /rpc|admin|expos|public|0\.0\.0\.0|all interfaces/,
  address: /recipient|address|default/,
} as const;

/** A risk the compose file takes: `high` unless the manifest discloses it, then `info`. */
function risk(r: Release, kind: keyof typeof DISCLOSURE, title: string, detail: string, file = COMPOSE_FILE): Finding {
  const disclosed = DISCLOSURE[kind].test(r.disclosure);
  return {
    check: 'compose',
    severity: disclosed ? 'info' : 'high',
    title: disclosed ? `${title} (disclosed)` : title,
    detail: disclosed ? `${detail} The manifest discloses this.` : detail,
    file,
  };
}

function envEntries(env: unknown): [string, string][] {
  if (Array.isArray(env)) {
    return env.filter((e): e is string => typeof e === 'string' && e.includes('=')).map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]);
  }
  if (env && typeof env === 'object') return Object.entries(env).map(([k, v]) => [k, String(v ?? '')]);
  return [];
}

/** `[bindsAllInterfaces, publishedPort, targetPort, proto]` for short- and long-syntax ports. */
function parsePort(p: any): { all: boolean; host?: number; target?: number; udp: boolean } | undefined {
  if (p && typeof p === 'object') {
    const ip = p.host_ip as string | undefined;
    return { all: !ip || ip === '0.0.0.0' || ip === '::', host: Number(p.published) || undefined, target: Number(p.target) || undefined, udp: p.protocol === 'udp' };
  }
  if (typeof p !== 'string' && typeof p !== 'number') return undefined;
  const [spec, proto] = String(p).split('/');
  const parts = spec.split(':');
  const nums = parts.slice(-2).map(Number);
  const hasIp = parts.length >= 3;
  const target = parts.length === 1 ? Number(parts[0]) : nums[1];
  const host = parts.length === 1 ? undefined : nums[0];
  const ip = hasIp ? parts.slice(0, -2).join(':').replace(/^\[|\]$/g, '') : undefined;
  return { all: !ip || ip === '0.0.0.0' || ip === '::', host, target, udp: proto === 'udp' };
}

function hostMount(v: any): string | undefined {
  if (typeof v === 'string') {
    const src = v.split(':')[0];
    return /^(\/|\.|~)/.test(src) ? src : undefined;
  }
  if (v && typeof v === 'object' && v.type === 'bind') return String(v.source);
  return undefined;
}

function walk(x: any, f: (key: string, value: unknown) => void): void {
  if (Array.isArray(x)) x.forEach((v) => walk(v, f));
  else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) typeof v === 'object' ? walk(v, f) : f(k, v);
}

/** Dangerous container settings and fund-losing defaults, unless the manifest discloses them. */
export function checkCompose(r: Release): Finding[] {
  const out: Finding[] = [];
  for (const [name, svc] of Object.entries<any>(r.compose.services)) {
    if (!svc || typeof svc !== 'object') continue;
    if (svc.privileged === true || svc.privileged === 'true') out.push(risk(r, 'privileged', `Privileged container`, `Service ${name} runs privileged, giving it root-level access to the host.`));
    if (svc.network_mode === 'host') out.push(risk(r, 'network', 'Host network', `Service ${name} uses the host network namespace.`));
    for (const v of svc.volumes ?? []) {
      const src = hostMount(v);
      if (src) out.push(risk(r, 'mount', 'Host mount', `Service ${name} mounts the host path ${src}.`));
    }
    for (const raw of svc.ports ?? []) {
      const p = parsePort(raw);
      if (!p || !p.all || p.udp) continue;
      const port = [p.host, p.target].find((n) => n !== undefined && ADMIN_PORTS.has(n));
      if (port !== undefined) out.push(risk(r, 'port', 'RPC/admin port on all interfaces', `Service ${name} publishes port ${port} on 0.0.0.0.`));
    }
    for (const [k, v] of envEntries(svc.environment)) {
      if (ADDRESS.test(v) && !ZERO_ADDRESS.test(v)) out.push(risk(r, 'address', 'Address default in environment', `Service ${name} defaults ${k} to ${v}.`));
    }
  }
  walk(r.wizard?.fields, (k, v) => {
    if (k === 'default' && typeof v === 'string' && ADDRESS.test(v) && !ZERO_ADDRESS.test(v)) {
      out.push(risk(r, 'address', 'Address default in setup wizard', `A setup wizard field defaults to ${v}.`, WIZARD_FILE));
    }
  });
  return out;
}
