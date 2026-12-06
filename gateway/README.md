# Running a gateway

`UnruggableEnsResolver` is admin-less and trust-minimized: anyone can run a gateway. A gateway is
the stock Unruggable gateway (`@unruggable/gateways`) pointed at the L1/L2 RPCs; its responses are
verified on L1 by the ownerless verifiers deployed from `contracts/script`, so a gateway cannot lie.

The gateway is a small Hono app (`gateway/app.ts`) wrapping the stock Unruggable `Gateway`, with
rollup parameters read from `contracts/script/chains.json` so they always match the deployed verifier
(`gateway/rollup.ts` aborts if Unruggable's rollup address differs from `chains.json`). One app serves
every chain that is enabled in `chains.json` and has both RPC URLs set, each at its own path:

> **Deployed chains: Arbitrum only** (`enabled: true` in `chains.json`). OP routes (`/op`, `/op-sepolia`)
> stay off until OP is enabled, see "Known limitations".

| path           | rollup                            | min age (matches verifier) | env |
|----------------|-----------------------------------|----------------------------|-----|
| `/arb`         | Arbitrum One, `BoLDRollup`        | 300 L1 blocks              | `RPC_URL_MAINNET`, `RPC_URL_ARB` |
| `/arb-sepolia` | Arbitrum Sepolia, `BoLDRollup`    | 50 L1 blocks               | `RPC_URL_SEPOLIA`, `RPC_URL_ARB_SEPOLIA` |
| `/op`          | OP Mainnet, `OPFaultRollup` (off) | 3600 s                     | `RPC_URL_MAINNET`, `RPC_URL_OP` |
| `/op-sepolia`  | OP Sepolia, `OPFaultRollup` (off) | 600 s                      | `RPC_URL_SEPOLIA`, `RPC_URL_OP_SEPOLIA` |

- `GET /` lists the served chains and their parameters (health check).
- `POST /<chain>` takes CCIP-Read JSON `{sender, data}` and answers `{data}` (raw, unsigned
  `proveRequest` protocol). CORS is open (`*`), as CCIP-Read clients call it from browsers.

The verifier URL for a chain is `<origin>/<chain>`, e.g. `https://<your-app>.deno.net/arb`.

## Deploy (Deno Deploy)

Same pattern as a Hono app on Deno Deploy connected to the GitHub repo (Deploy builds and deploys
`main` itself; no deploy job):

| Setting         | Value                                                         |
| --------------- | ------------------------------------------------------------- |
| Root directory  | `/`                                                           |
| Install command | `deno i`                                                      |
| Build command   | (none)                                                        |
| Entrypoint      | `gateway/main.ts`                                             |
| Env             | `RPC_URL_MAINNET`, `RPC_URL_ARB` (archive/proof-capable; dRPC works for both) |

The RPC URLs carry the provider key and stay server-side: the gateway never returns them. The
gateway is public; anyone can make it spend RPC calls, so watch the provider's usage. Commits and
proofs are cached in memory per isolate.

## Run locally

RPC URLs can live in a git-ignored `.env` at the repo root (`contracts/.env` links to it, so forge
fork tests and scripts pick it up; bun and deno load it too). Keep values quoted (dRPC URLs contain `&`).

```sh
deno task gateway                     # Deno, like Deploy (PORT=8000 by default)
bun run gateway                       # or Bun
curl localhost:8000/                  # served chains
```

Tests: `bun run test:gateway` (HTTP layer, offline) and `bun run test:mainnet` (mainnet fork + live
Arbitrum One through this app, real proofs). `TEST_GATEWAY_URL=https://entmoot.blossom.deno.net bun run test:mainnet`
runs the same test against the hosted gateway.

Hosted: https://entmoot.blossom.deno.net (`/arb`), served by the Entmoot app (`server.ts`); it is the
`gatewayUrl` of the mainnet verifier in `contracts/deployments/mainnet.app.json`. The earlier standalone
gateway at https://unruggable-durin.blossom.deno.net (`/arb`) served the Durin deployment.

## Pointing a verifier at your gateway

Verifier URLs are fixed at deploy time (verifiers are ownerless). To use a different gateway, set a
per-name URL list on the resolver with `setGatewayURLs(name, urls)` (name owner), or deploy a new
verifier set. Deploy-time URLs come from `GATEWAY_URL_<CHAIN>` of each enabled chain, e.g.
`GATEWAY_URL_ARB=https://<your-app>.deno.net/arb`
(`GATEWAY_URL_ARB`, `GATEWAY_URL_ARB_SEPOLIA`; `GATEWAY_URL_OP*` once OP is enabled), which
`DeployVerifiers` requires.

## Smoke test

`POST /arb` with `data` = `proveRequest(bytes context, (bytes ops))`: for Arbitrum the context is
`abi.encode(L1 block number - 300)` (what `ArbitrumVerifier.getLatestContext()` returns), and `ops`
an encoded `GatewayRequest`. Measured 2026-12-05 under Deno against mainnet + Arbitrum One via dRPC:
a one-slot proof is ~16 KB, ~1.2 s cold, ~10 ms cached; a 200 `{ "data": "0x..." }` is the witness.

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
L1=sepolia forge script script/DeployEnsResolver.s.sol  --rpc-url $SEPOLIA_RPC_URL --account <keystore> --broadcast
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
