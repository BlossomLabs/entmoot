import { CID } from 'multiformats/cid';
import { type Hex, bytesToHex } from 'viem';

/** Convert an APM contentURI into ENSIP-7 contenthash bytes, or null when it is unusable. */
export function contentURIToContenthash(uri: string): Hex | null {
  const s = uri.trim() === uri ? uri : null;
  if (!s) return null;
  const bzz = /^\/bzz\/([0-9a-fA-F]{64})$/.exec(s);
  if (bzz) return `0xe40101fa011b20${bzz[1].toLowerCase()}`;
  const m = /^(?:\/ipfs\/|ipfs:\/\/)?([A-Za-z0-9]+)$/.exec(s);
  if (!m) return null;
  try {
    const cid = CID.parse(m[1]).toV1();
    return `0xe301${bytesToHex(cid.bytes).slice(2)}`;
  } catch {
    return null;
  }
}
