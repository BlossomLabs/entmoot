// The gateway as a Hono app: one CCIP-Read endpoint per chain, POST /<chain> (e.g. /arb), speaking the
// raw (unsigned) Unruggable proveRequest protocol. Responses are verified on L1 by our ownerless
// verifiers, so the gateway is trustless: anyone can run it, and the worst it can do is go offline.
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { Wallet } from 'ethers';
import { Gateway } from '@unruggable/gateways';
import { type Env, TARGETS, buildRollup, entryFor } from './rollup.ts';
import { ProofStateUnavailableError } from './provider.ts';

/** Chains this app serves: enabled in chains.json and with both RPC URLs set. */
export function servedChains(env: Env): string[] {
  return Object.entries(TARGETS)
    .filter(([name, t]) => entryFor(name)?.enabled && env(t.l1Env) && env(t.l2Env))
    .map(([name]) => name);
}

/** Replaces every configured RPC URL (they carry provider keys) and any other URL in `msg`. */
export function redact(msg: string, secrets: string[]): string {
  let out = msg;
  for (const s of secrets) if (s) out = out.split(s).join('<rpc>');
  return out.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'\\]+/gi, '<url>');
}

export function createApp(env: Env, opts: { log?: boolean } = {}) {
  const served = servedChains(env);
  const secrets = Object.values(TARGETS).flatMap((t) => [env(t.l1Env), env(t.l2Env)]).filter((x): x is string => !!x);
  const gateways = new Map<string, Promise<Gateway<any>>>();
  // raw protocol: responses are proofs, not signatures; ezccip still wants a key object
  const signingKey = Wallet.createRandom().signingKey;

  function gatewayFor(name: string) {
    let g = gateways.get(name);
    if (!g) {
      g = buildRollup(name, env).then(({ rollup }) => {
        const gw = new Gateway(rollup);
        if (rollup.unfinalized) gw.commitDepth = 10; // same as unruggable's serve
        return gw;
      });
      g.catch(() => gateways.delete(name)); // retry init on the next request
      gateways.set(name, g);
    }
    return g;
  }

  const app = new Hono();
  app.use('*', cors({ origin: '*', allowMethods: ['GET', 'POST', 'OPTIONS'], allowHeaders: ['*'] }));

  app.get('/', (c) =>
    c.json({
      service: 'unruggable-durin gateway',
      protocol: 'raw',
      chains: Object.fromEntries(
        served.map((n) => {
          const e = entryFor(n)!;
          return [n, { chainId: e.chainId, kind: e.kind, minAge: e.minAge, path: `/${n}` }];
        }),
      ),
    }),
  );

  app.post('/:chain', async (c) => {
    const name = c.req.param('chain');
    if (!served.includes(name)) return c.json({ message: `unknown chain ${name}` }, 404);
    let body: { sender?: string; data?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ message: 'expected JSON {sender, data}' }, 400);
    }
    const { sender, data } = body;
    if (typeof sender !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(sender) || typeof data !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(data)) {
      return c.json({ message: 'expected JSON {sender, data}' }, 400);
    }
    try {
      const gw = await gatewayFor(name);
      const { data: out, history } = await gw.handleRead(sender as `0x${string}`, data as `0x${string}`, {
        protocol: 'raw',
        signingKey,
        origin: sender as `0x${string}`,
      });
      if (opts.log) console.log(name, sender, history.toString());
      return c.json({ data: out });
    } catch (err: any) {
      // ezccip marks request errors (e.g. unsupported call) with a 4xx status; their messages are ours
      // and safe. Anything else (RPC/proof failures) may embed the RPC URL, so clients get no detail.
      const clientError = typeof err?.status === 'number' && err.status >= 400 && err.status < 500;
      const logError = err instanceof ProofStateUnavailableError ? err.cause : err;
      if (opts.log) console.error(name, sender, redact(String((logError as Error)?.message ?? logError), secrets));
      if (err instanceof ProofStateUnavailableError) {
        return c.json({ message: 'historical storage proof unavailable; retry shortly', code: 'PROOF_STATE_UNAVAILABLE' }, 503);
      }
      return clientError
        ? c.json({ message: redact(String(err.message), secrets) }, err.status)
        : c.json({ message: 'proof generation failed' }, 502);
    }
  });

  return app;
}
