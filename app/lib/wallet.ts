// The connected wallet (wagmi), used only to sign x402 payments on Arbitrum One. Ethereum reads stay on Colibri and
// Arbitrum reads on their own paths: the wagmi transport refuses every RPC call, so no RPC URL is configured or
// used here and nothing is read through the wallet's provider except what signing needs.
// Connectors: injected wallets (EIP-6963 discovery), plus WalletConnect when VITE_WC_PROJECT_ID is set at build time.
import { type Config, createConfig, getConnection, signTypedData, switchChain } from '@wagmi/core';
import { injected, walletConnect } from '@wagmi/connectors';
import { createElement, type ReactNode, useMemo } from 'react';
import { type Address, custom } from 'viem';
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
};

/** Inside WalletProvider: the connection, its connectors and the x402 signer. */
export function useWallet(): WalletState {
  const cfg = walletConfig();
  const connection = useConnection();
  const connectors = useConnectors();
  const connect = useConnect();
  const disconnect = useDisconnect();
  const wallet = useMemo(() => walletOf(cfg), [cfg]);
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
  };
}
