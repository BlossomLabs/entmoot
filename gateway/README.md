# Running a gateway

`UnruggableDurinResolver` is admin-less and trust-minimized: anyone can run a gateway. A gateway is
the stock Unruggable gateway (`@unruggable/gateways`) pointed at the L1/L2 RPCs; its responses are
verified on L1 by the ownerless verifiers deployed from `contracts/script`, so a gateway cannot lie.

`gateway/serve.ts` is a thin wrapper equivalent to unruggable-gateways' `bun run serve <chain> <port>`
with parameters read from `contracts/script/chains.json`, so they always match the deployed verifier:

| target        | rollup                            | min age (matches verifier) | other flags |
|---------------|-----------------------------------|----------------------------|-------------|
| `op`          | OP Mainnet, `OPFaultRollup`       | 3600 s                     | no `--gameTypes` (all), no proposer filter |
| `op-sepolia`  | OP Sepolia, `OPFaultRollup`       | 600 s                      | same |
| `arb`         | Arbitrum One, `BoLDRollup`        | 300 L1 blocks              | |
| `arb-sepolia` | Arbitrum Sepolia, `BoLDRollup`    | 50 L1 blocks               | |

Anchor State Registry / Rollup addresses come from Unruggable's TS configs; `serve.ts` aborts on
start if they differ from `chains.json`.

## Run

```sh
bun install
export RPC_URL_SEPOLIA=...      # L1 RPC, must support eth_getProof with historical depth
export RPC_URL_OP_SEPOLIA=...   # L2 RPC, must support eth_getProof
PORT=8000 bun run gateway:op-sepolia     # or gateway:op | gateway:arb | gateway:arb-sepolia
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
verifier set. Deploy-time URLs come from `GATEWAY_URL_<CHAIN>` (`GATEWAY_URL_OP`, `GATEWAY_URL_ARB`,
`GATEWAY_URL_OP_SEPOLIA`, `GATEWAY_URL_ARB_SEPOLIA`), which `DeployVerifiers` requires.

## Smoke test

```sh
curl -s localhost:8000 -X POST -d '{"sender":"0x0000000000000000000000000000000000000001","data":"0x..."}'
```
where `data` is an ABI-encoded `proveRequest(bytes context, (bytes))` (see `GATEWAY_ABI` in
`@unruggable/gateways`); a 200 `{ "data": "0x..." }` is the proof witness.
