// The connected wallet (wagmi), used to sign x402 payments and to file bounty claims on Arbitrum One. Ethereum
// reads stay on Colibri and Arbitrum reads on their own paths: the wagmi transport refuses every RPC call, so no
// RPC URL is configured or used here. Through the wallet's own provider go only what signing needs and, before a
// claim is sent, one simulation of that claim (an eth_call the wallet would make anyway to estimate it).
// Connectors: injected wallets (EIP-6963 discovery), plus WalletConnect when VITE_WC_PROJECT_ID is set at build time.
import { type Config, createConfig, getConnection, getConnectorClient, signTypedData, switchChain } from '@wagmi/core';
import { injected, walletConnect } from '@wagmi/connectors';
import { createElement, type ReactNode, useMemo } from 'react';
import { type Address, type Hex, custom, parseAbi } from 'viem';
import { simulateContract, writeContract } from 'viem/actions';
import { arbitrum } from 'viem/chains';
import { WagmiProvider, useConnect, useConnection, useConnectors, useDisconnect } from 'wagmi';
import type { Wallet } from './x402';

const noReads = custom({
  request: async () => {
    throw new Error('Entmoot does not read the chain through the wallet connection');
  },
});

export function createWalletConfig(projectId?: string): Config {
  return createConfig({
    chains: [arbitrum],
    connectors: [
      injected(),
      ...(projectId
        ? [
            walletConnect({
              projectId,
              showQrModal: true,
              metadata: {
                name: 'Entmoot',
                description: 'Verified DAppNode packages, reviews and bounties',
                url: globalThis.location?.origin ?? 'https://unruggable-durin.blossom.deno.net',
                icons: [`${globalThis.location?.origin ?? 'https://unruggable-durin.blossom.deno.net'}/entmoot-logo.svg`],
              },
            }),
          ]
        : []),
    ],
    transports: { [arbitrum.id]: noReads },
  });
}

let config: Config | undefined;
/** One config per page load (VITE_WC_PROJECT_ID read at build time; empty means injected wallets only). */
export function walletConfig(): Config {
  config ??= createWalletConfig(import.meta.env.VITE_WC_PROJECT_ID || undefined);
  return config;
}

/** The x402 signer over a wagmi config: account and chain are read live when signing. */
export function walletOf(cfg: Config): Wallet {
  return {
    account: () => {
      const c = getConnection(cfg);
      return { address: c.address, chainId: c.chainId };
    },
    signTypedData: async (td) => {
      const account = getConnection(cfg).address;
      if (!account) throw new Error('no wallet connected');
      return signTypedData(cfg, { ...td, account });
    },
    switchChain: async (chainId) => {
      await switchChain(cfg, { chainId: chainId as typeof arbitrum.id });
    },
  };
}

/** BountyPool.claim and the errors it can revert with (contracts/src/reviews/BountyPool.sol). */
export const bountyPoolAbi = parseAbi([
  'function claim(bytes32 releaseHash, bytes32 evidenceHash) returns (uint256 claimId)',
  'error NotCovered(bytes32 releaseHash)',
  'error EmptyEvidence()',
]);

/** `claimant` is the account the evidence commitment names (reviews/evidence.ts); it must be the sending account. */
export type ClaimArgs = { pool: Address; claimant: Address; releaseHash: Hex; evidenceHash: Hex };
/** Files `BountyPool.claim(releaseHash, evidenceHash)` from the connected wallet, on Arbitrum One only. */
export type BountyClaimer = {
  /** Runs the claim as an eth_call from the connected account; rejects with the contract's revert. */
  simulate(a: ClaimArgs): Promise<void>;
  /** Asks the wallet to send it; resolves with the transaction hash. */
  send(a: ClaimArgs): Promise<Hex>;
};

/**
 * Both refuse unless the wallet is on Arbitrum One (getConnectorClient's chain check, and the wallet's chain is
 * asserted again when sending): the chain is never switched for you. Both also refuse unless the wallet's account
 * is the claimant the commitment names, so a commitment for one account is never simulated or sent from another.
 */
export function claimerOf(cfg: Config): BountyClaimer {
  const call = (a: ClaimArgs) => ({ address: a.pool, abi: bountyPoolAbi, functionName: 'claim' as const, args: [a.releaseHash, a.evidenceHash] as const });
  const client = async (a: ClaimArgs) => {
    const c = await getConnectorClient(cfg, { chainId: arbitrum.id });
    if (c.account.address.toLowerCase() !== a.claimant.toLowerCase()) throw new Error('The wallet account changed; nothing was sent.');
    return c;
  };
  return {
    simulate: async (a) => {
      const c = await client(a);
      await simulateContract(c, { ...call(a), account: c.account, chain: arbitrum });
    },
    send: async (a) => {
      const c = await client(a);
      return writeContract(c, { ...call(a), account: c.account, chain: arbitrum });
    },
  };
}

export function WalletProvider({ children }: { children: ReactNode }) {
  return createElement(WagmiProvider, { config: walletConfig(), reconnectOnMount: true }, children);
}

export type WalletState = {
  status: 'connected' | 'connecting' | 'reconnecting' | 'disconnected';
  address?: Address;
  chainId?: number;
  connectors: { id: string; name: string }[];
  connect(id: string): void;
  disconnect(): void;
  connectError?: string;
  wallet: Wallet;
  claim: BountyClaimer;
};

/** Inside WalletProvider: the connection, its connectors, the x402 signer and the bounty claimer. */
export function useWallet(): WalletState {
  const cfg = walletConfig();
  const connection = useConnection();
  const connectors = useConnectors();
  const connect = useConnect();
  const disconnect = useDisconnect();
  const wallet = useMemo(() => walletOf(cfg), [cfg]);
  const claim = useMemo(() => claimerOf(cfg), [cfg]);
  return {
    status: connection.status,
    address: connection.address,
    chainId: connection.chainId,
    connectors: connectors.map((c) => ({ id: c.uid, name: c.name })),
    connect: (id) => {
      const connector = connectors.find((c) => c.uid === id);
      if (connector) connect.mutate({ connector, chainId: arbitrum.id });
    },
    disconnect: () => disconnect.mutate(),
    connectError: connect.error ? (connect.error as { shortMessage?: string }).shortMessage ?? connect.error.message : undefined,
    wallet,
    claim,
  };
}
