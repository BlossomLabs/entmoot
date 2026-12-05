# DAppNode packages: launch runbook

Order matters. Nothing here is broadcast by tooling in this repo: every on-chain step is run by a person with the right key. RPC URLs contain API keys; never paste them into logs, tickets or chat.

Config files: `contracts/script/packages.json` (admin, adder, registries; placeholders are refused), `contracts/script/chains.json` (verifier parameters), `.env` (git-ignored).

## 1. Durin verifier deployed

`contracts/deployments/mainnet.json` must exist (written by `DeployVerifiers` on a real broadcast, `L1=mainnet`). The package resolver reuses the ownerless Arbitrum verifier: the entry of `verifiers` at the position of the enabled `arb` L2 among the enabled mainnet L2s of `script/chains.json` (index 0 while only `arb` is enabled). A `mainnet.dryrun.json` is not enough and is never read.

## 2. DeployPackages on Arbitrum One

1. Fill `arb.admin` and `arb.adder` in `contracts/script/packages.json` (admin: the account that will later hand over, ideally a Safe; adder: the mirror key's address).
2. Dry run: `cd contracts && forge script script/DeployPackages.s.sol --rpc-url $RPC_URL_ARB` (writes `deployments/arbitrum.packages.dryrun.json`).
3. The user broadcasts with their keystore: `... --account <keystore> --broadcast`. This writes `deployments/arbitrum.packages.json` (`factory`, `dnp`, `public`). Commit it.

## 3. Import from APM

Export `REGISTRY_DNP`, `REGISTRY_PUBLIC` (from step 2), `MIRROR_KEY` (the bot; needs ADD_PACKAGE_ROLE on both) and `MIRROR_ADMIN` (the Blossom Safe from step 2, `arb.admin`). Every mirrored repo is created with `MIRROR_ADMIN` as its DEFAULT_ADMIN_ROLE and the key only as its CREATE_VERSION_ROLE holder (spec §7.3).

`import --live` and `sync` refuse unless all four are set, `MIRROR_ADMIN` is a valid address and is not the key's own address. Before writing anything they check on-chain that `MIRROR_ADMIN` holds DEFAULT_ADMIN_ROLE and the key holds ADD_PACKAGE_ROLE on both registries, and refuse otherwise.

1. `bun run mirror:import import --fork` rehearses the whole import on an Arbitrum fork and verifies every contenthash against APM byte-for-byte. It must exit 0.
2. `bun run mirror:import import --live --yes [--chunk N]` runs it for real. Re-running is safe (it only adds what is missing). `--chunk` (default 64, else env `MIRROR_CHUNK`) is the number of versions per transaction; `mirror/out/report.json` records the one used.

Measured on the fork: 283 transactions, ~510M gas (~$14 at 0.02 gwei, L1 data fee extra).

## 4. Wait about 3 hours

The gateway proves Arbitrum state against an assertion confirmed on L1. Newly written registries are not provable until the assertion covering their blocks is confirmed (BoLD plus the verifier's `minAge`). Testing earlier fails with a stale-state error.

## 5. Mainnet fork test

```
export PACKAGES_DNP_REGISTRY=<dnp from arbitrum.packages.json>
export PACKAGES_PUBLIC_REGISTRY=<public from arbitrum.packages.json>
bun run test:mainnet -- packages-fork
```

Needs `RPC_URL_MAINNET` and `RPC_URL_ARB` in `.env`. It deploys the resolver on a mainnet fork, wires `dappnode.blossomlabs.eth` by impersonating the on-chain `blossomlabs.eth` owner, and resolves `prysm` and `mev-boost` (both namespaces) through UniversalResolverV2 with real proofs. Without the two registry variables it reports skipped. Do not continue until it passes.

## 6. DeployPackageResolver on mainnet

1. Fill `mainnet.namespaces[].registry` in `packages.json` with the step 2 addresses.
2. Dry run: `forge script script/DeployPackageResolver.s.sol --rpc-url $RPC_URL_MAINNET` (reads `deployments/mainnet.json`, writes `mainnet.packages.dryrun.json`).
3. The user broadcasts (`--account <keystore> --broadcast`), writing `deployments/mainnet.packages.json`. Commit it.

## 7. ENSv2 wiring

With the `blossomlabs.eth` owner key:

1. Give `blossomlabs.eth` a subregistry (a standard ENSv2 user registry, created with ENS's own tooling), if it has none.
2. Register `dappnode` in it with the resolver from step 6 as its resolver.
3. Check with a real client: `contenthash` of `prysm.dnp.dappnode.blossomlabs.eth`.

## 8. Deploy the mirror on Deno Deploy

Separate project: `deno task mirror` (`mirror/main.ts`, `Deno.cron`). Env: `RPC_URL_MAINNET`, `RPC_URL_ARB`, `MIRROR_KEY`, `MIRROR_ADMIN` (required: the Blossom Safe that admins every new repo; never the key's address), `REGISTRY_DNP`, `REGISTRY_PUBLIC`; optional `MIRROR_CHUNK`. Each pass runs the same role pre-flight as step 3 and writes nothing if it fails. Each pass re-reads all of APM and both Arbitrum registries (about 1,000 mainnet calls plus `eth_getLogs` from block 0 every 10 minutes): size the RPC plan for that. It stops being needed once DAppNode publishes directly.

## 9. Handover (later)

`mirror/handover.ts` only reads the chain and writes a Safe Transaction Builder batch (chainId 42161); it never sends transactions.

```
bun --env-file=.env mirror/handover.ts --dnp $REGISTRY_DNP --public $REGISTRY_PUBLIC \
  --from <current admin Safe> --admin <DAppNode admin> --publisher <DAppNode publisher> --out handover.safe.json
```

Import `handover.safe.json` into the current admin's Safe (Transaction Builder) and execute. Per registry and per repo it first grants the roles to DAppNode, then revokes every other member, then the `--from` Safe renounces its own roles last (DEFAULT_ADMIN last within each group), so the Safe stays admin while it revokes. The batch is large (about 4 calls per registry and 3 per repo); split it if the Safe app complains. Then:

```
bun --env-file=.env mirror/handover.ts --check --dnp $REGISTRY_DNP --public $REGISTRY_PUBLIC --admin <DAppNode admin> --publisher <DAppNode publisher>
```

It lists every role member that is not the new admin or publisher, every role that does not contain its new holder, and every contract without an admin, and exits non-zero until all three lists are empty. Finally hand `dappnode.blossomlabs.eth` itself to DAppNode through ENSv2.
