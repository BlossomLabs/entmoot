# Running a gateway

`UnruggableDurinResolver` is admin-less and trust-minimized: anyone can run a gateway. A gateway is
the stock Unruggable gateway (`@unruggable/gateways`) pointed at the L1/L2 RPCs; its responses are
verified on L1 by the ownerless verifiers deployed from `contracts/script`, so a gateway cannot lie.

`gateway/serve.ts` is a thin wrapper equivalent to unruggable-gateways' `bun run serve <chain> <port>`
with parameters read from `contracts/script/chains.json`, so they always match the deployed verifier:

> **Deployed chains: Arbitrum only** (`enabled: true` in `chains.json`). OP targets (`op`, `op-sepolia`)
> are kept for later but are NOT currently usable, see "Known limitations".

| target        | rollup                            | min age (matches verifier) | other flags |
|---------------|-----------------------------------|----------------------------|-------------|
| `op`          | OP Mainnet, `OPFaultRollup`       | 3600 s                     | no `--gameTypes` (empty: the respected game type, or one that was respected when the game was created, per `OPFaultGameFinder`), no proposer filter |
| `op-sepolia`  | OP Sepolia, `OPFaultRollup`       | 600 s                      | same |
| `arb`         | Arbitrum One, `BoLDRollup`        | 300 L1 blocks              | |
| `arb-sepolia` | Arbitrum Sepolia, `BoLDRollup`    | 50 L1 blocks               | |

Anchor State Registry / Rollup addresses come from Unruggable's TS configs; `serve.ts` aborts on
start if they differ from `chains.json`.

## Run

RPC URLs can live in a git-ignored `.env` at the repo root (`contracts/.env` links to it, so forge
fork tests and scripts pick it up; bun loads it too). Keep values quoted (dRPC URLs contain `&`).

```sh
bun install
export RPC_URL_SEPOLIA=...      # L1 RPC, must support eth_getProof with historical depth
export RPC_URL_ARB_SEPOLIA=...  # L2 RPC, must support eth_getProof
PORT=8000 bun run gateway:arb-sepolia    # or gateway:arb (gateway:op | gateway:op-sepolia: on hold)
```

Required env per target:

| target        | env |
|---------------|-----|
| `op`          | `RPC_URL_MAINNET`, `RPC_URL_OP` |
| `arb`         | `RPC_URL_MAINNET`, `RPC_URL_ARB` |
| `op-sepolia`  | `RPC_URL_SEPOLIA`, `RPC_URL_OP_SEPOLIA` |
| `arb-sepolia` | `RPC_URL_SEPOLIA`, `RPC_URL_ARB_SEPOLIA` |

Port: second CLI argument or `PORT` (default 8000). The server speaks the raw (unsigned)
`proveRequest` protocol; put it behind TLS and publish the URL.

## Pointing a verifier at your gateway

Verifier URLs are fixed at deploy time (verifiers are ownerless). To use a different gateway, set a
per-name URL list on the resolver with `setGatewayURLs(name, urls)` (name owner), or deploy a new
verifier set. Deploy-time URLs come from `GATEWAY_URL_<CHAIN>` of each enabled chain
(`GATEWAY_URL_ARB`, `GATEWAY_URL_ARB_SEPOLIA`; `GATEWAY_URL_OP*` once OP is enabled), which
`DeployVerifiers` requires.

## Smoke test

```sh
curl -s localhost:8000 -X POST -d '{"sender":"0x0000000000000000000000000000000000000001","data":"0x..."}'
```
where `data` is an ABI-encoded `proveRequest(bytes context, (bytes))` (see `GATEWAY_ABI` in
`@unruggable/gateways`); a 200 `{ "data": "0x..." }` is the proof witness.

## Known limitations

- **OP is on hold.** OP Sepolia and OP Mainnet now use `respectedGameType` 9; those games expose
  `l2SequenceNumber()` and have no `l2BlockNumber()`. Unruggable 1.3.5 (latest release) cannot use
  them: the game finder selects such a game, then `gameAtIndex` and the gateway fail (500
  `timeout _ensureRootClaim()`). OP resolution therefore fails today and OP deployment is ON HOLD
  pending a decision. Arbitrum (BoLD) is unaffected.
- **L2 RPCs must be archive/proof-capable.** The Arbitrum gateway proves L2 storage at the block of
  the latest usable assertion, which lags the L2 head (measured 2026-12-05: ~34k blocks, ~2.4 h, on
  Arbitrum One; ~13.6k blocks on Arbitrum Sepolia). L1 needs no historical proofs (assertions are read
  at the head). Measured with dRPC: Arbitrum One proofs work (≥50k blocks back; a real proof built in
  ~1 s); **Arbitrum Sepolia proofs fail beyond ~5–10k blocks** on dRPC and on the official RPC, so a
  Sepolia gateway needs a true archive Arbitrum Sepolia RPC (e.g. a paid archive plan).
- **Freshness.** Arbitrum answers lag by assertion cadence plus min age: ~2–3 h on Arbitrum One today.

## Pre-deploy checklist

1. Check `rootRegistry` in `chains.json` against https://docs.ens.domains/learn/deployments
   ("Sepolia (ENSv2)" / "Mainnet (ENSv2)"). Configured: Sepolia
   `0xb458d6a3a77919449d03e7a6903c26827c1ec43f`, Mainnet `0x2553c09be6447beffdb86fa622ad41fb8f77a91e`
   (both verified on-chain: their `eth` subregistry is the listed ETHRegistry). Other RootRegistry
   addresses in the contracts-v2 repo (`deployments/sepolia`, `sepolia-official-*`) are not the
   ones the ENS app uses; do not use them. Both deploy scripts refuse a zero root.
2. Only enabled L2s are deployed (today: Arbitrum). Keep OP `enabled: false` until the game type 9
   limitation is resolved. The i-th enabled L2 is the resolver's `chainKey` i (Arbitrum = 0), and
   the resolver's chain table is immutable: enabling OP later means a new resolver deployment that
   name owners opt into.
3. Have gateways running and their public URLs ready.

## Deploying (from `contracts/`)

Never broadcast without an explicit go-ahead. Dry run first (no `--broadcast`), then broadcast:

```sh
export GATEWAY_URL_ARB_SEPOLIA=https://...
L1=sepolia forge script script/DeployVerifiers.s.sol --rpc-url $SEPOLIA_RPC_URL --account <keystore>            # dry run
L1=sepolia forge script script/DeployVerifiers.s.sol --rpc-url $SEPOLIA_RPC_URL --account <keystore> --broadcast
L1=sepolia forge script script/DeployResolver.s.sol  --rpc-url $SEPOLIA_RPC_URL --account <keystore> --broadcast
```

Dry runs (no `--broadcast`) write `deployments/<L1>.dryrun.json` (git-ignored); only a real broadcast
writes `deployments/<L1>.json`. Forge writes it during simulation, before the transactions are mined: if a broadcast fails
partway, check `deployments/<L1>.json` against the receipts in `contracts/broadcast/` before relying on it. Measured mainnet dry run (2026-12-05, ~0.9 gwei): verifiers ~9.3M gas,
resolver ~6.6M gas, ~0.014 ETH total.

Before a mainnet deploy, run `bun run test:mainnet`: it forks mainnet, deploys both contracts, points
the real ENSv2 name `moistbandz.eth` at the resolver (impersonating its owner), runs the BoLD gateway
against the fork + live Arbitrum One, and resolves through the real UniversalResolverV2 with real
proofs (needs `RPC_URL_MAINNET`, `RPC_URL_ARB`).

Verifiers renounce ownership in the same script (URLs and params are frozen). Addresses are written
to `contracts/deployments/<L1>.json`. Mainnet uses `L1=mainnet` with `GATEWAY_URL_ARB`.
