// Pins a review report to IPFS. Provider from env: PIN_PROVIDER=pinata (the only one in v1) with PINATA_JWT.
// Errors carry the HTTP status only, never the token or the response body.

export type PinJson = (obj: unknown) => Promise<string /* ipfs://… */>;

const PINATA_URL = 'https://api.pinata.cloud/pinning/pinJSONToIPFS';
const TIMEOUT_MS = 60_000;

export function pinataPinner(jwt: string, f: typeof fetch = fetch): PinJson {
  return async (obj) => {
    let res: Response;
    try {
      res = await f(PINATA_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
        body: JSON.stringify({ pinataContent: obj, pinataOptions: { cidVersion: 1 } }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new Error('pinning request failed');
    }
    if (!res.ok) throw new Error(`pinning failed with HTTP ${res.status}`);
    const cid = (await res.json().catch(() => undefined))?.IpfsHash;
    if (typeof cid !== 'string' || !/^[A-Za-z0-9]{10,100}$/.test(cid)) throw new Error('pinning service returned no CID');
    return `ipfs://${cid}`;
  };
}

/** The pinner configured by the environment. Throws at startup when it is incomplete. */
export function pinnerFromEnv(env: Record<string, string | undefined>): PinJson {
  const provider = env.PIN_PROVIDER ?? 'pinata';
  if (provider !== 'pinata') throw new Error(`unknown PIN_PROVIDER ${provider}`);
  if (!env.PINATA_JWT) throw new Error('PINATA_JWT is required');
  return pinataPinner(env.PINATA_JWT);
}

/** Pins `obj` with the provider from process.env. */
export const pinJson: PinJson = (obj) => pinnerFromEnv(process.env)(obj);
