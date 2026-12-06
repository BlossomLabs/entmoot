import type { Address, Hex } from 'viem';

export type Namespace = 'dnp' | 'public';

export type ApmVersion = { version: string; contenthash: Hex | null; rawURI: string; apmId: number };
export type ApmPackage = { namespace: Namespace; name: string; repo: Address; versions: ApmVersion[]; latest: string };

export type VersionInput = { version: string; contenthash: Hex };
export type Action =
  | { kind: 'create'; ns: Namespace; name: string; versions: VersionInput[]; latest: string }
  | { kind: 'append'; ns: Namespace; name: string; versions: VersionInput[] }
  | { kind: 'tag'; ns: Namespace; name: string; latest: string };
export type Skip = { ns: Namespace; name: string; version?: string; reason: string };
export type ArbState = Map<string, { versions: Set<string>; latest: string }>;
/** PackageController per namespace (contracts/src/l2/PackageController.sol). */
export type Controllers = Record<Namespace, Address>;
