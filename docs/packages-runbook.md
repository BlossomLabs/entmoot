# DAppNode packages on the ENSv2 stack: launch runbook

Order matters. Nothing in this repo broadcasts for you: every on-chain step is a command **you** run, signing with your own Foundry keystore (`--account <keystore>`) or from the Safe. Never put a private key in a committed file or a command-line flag: service keys (the mirror bot's `MIRROR_KEY`) come from the environment (a host secret) or a runtime secret mount outside the repository, mode 600. RPC URLs carry API keys: never paste them into logs, tickets or chat.

Design: `docs/superpowers/specs/2026-12-06-ensv2-l2-registries-design.md` (§4 topology, §5 packages, §7 L1 resolver). Mirror details: `mirror/README.md`.

Environment (in the git-ignored `.env`, values never committed): `RPC_URL_MAINNET`, `RPC_URL_ARB` (an archive Arbitrum One RPC), `GATEWAY_URL_ARB` (for `DeployVerifiers`), `PACKAGE_CONTROLLER_DNP`, `PACKAGE_CONTROLLER_PUBLIC`, `MIRROR_ADMIN`. `MIRROR_KEY` is **not** kept in `.env` (step 4).

Roles: the **Safe** (Blossom Labs) is namespace admin of both `PackageController`s and package admin (token owner) of every mirrored package. The **mirror key** is the publisher of every mirrored package and, after the one-time import, nothing else (ruling R18).

## 1. Durin verifier on mainnet

`contracts/deployments/mainnet.json` must exist with the Arbitrum verifier, written by a real broadcast of `DeployVerifiers` (`L1=mainnet`, needs `GATEWAY_URL_ARB`):

```sh
cd contracts
L1=mainnet forge script script/DeployVerifiers.s.sol --rpc-url $RPC_URL_MAINNET                                   # dry run
L1=mainnet forge script script/DeployVerifiers.s.sol --rpc-url $RPC_URL_MAINNET --account <keystore> --broadcast   # you
```

A `mainnet.dryrun.json` is never read by later steps.

## 2. DeployL2Names on Arbitrum One

1. In `contracts/script/l2names.json` set `arb.namespaceAdmins` to `[<Safe>]` (the first entry also names the resolver implementation). Keep `arb.baseName` = `dappnode.blossomlabs.eth`. Do not list the mirror key.
2. Dry run, read the simulated addresses and the per-namespace registrations:
   ```sh
   cd contracts && forge script script/DeployL2Names.s.sol --rpc-url $RPC_URL_ARB
   ```
   It writes `deployments/arbitrum.l2names.dryrun.json`.
3. Broadcast (you):
   ```sh
   forge script script/DeployL2Names.s.sol --rpc-url $RPC_URL_ARB --account <keystore> --broadcast
   ```
   It writes `deployments/arbitrum.l2names.json` (`factory`, `resolverImplementation`, `labelStore`, `root`, `dnp`, `dnpRegistry`, `public`, `publicRegistry`). Commit it. Set `PACKAGE_CONTROLLER_DNP` / `PACKAGE_CONTROLLER_PUBLIC` to `dnp` / `public`, and `MIRROR_ADMIN` to the Safe. The root registry's own roles are renounced in the same run, so nobody can add, repoint or remove a namespace; your deployer account keeps no role.

## 3. Rehearse the import on a fork

```sh
bun run mirror:import import --fork
```

It forks Arbitrum in anvil, deploys the tree as `DeployL2Names` does, imports all of APM through the controllers and verifies every contenthash and `latest` byte for byte. It must exit 0. About 271k gas per version, in batches of 64 versions (about 17M gas per batch, under Arbitrum's 32M block limit); the full import is about 845M gas (about $23 at 0.02 gwei, L1 data fee extra). While it runs, `ps` shows the RPC URL: use a single-user machine.

## 4. Import with a temporary namespace-admin key, then remove it

0. **Check that the Safe (`MIRROR_ADMIN`) can receive ERC-1155 tokens.** Every imported package's name is minted to `MIRROR_ADMIN` as an ERC-1155 token, and the registry calls `onERC1155Received` on it; a Safe without a fallback handler that answers it makes every `createPackage` revert. Safes created with the standard app have the `CompatibilityFallbackHandler`, which does. Check before the import:
   ```sh
   cast call $MIRROR_ADMIN "onERC1155Received(address,address,uint256,uint256,bytes)(bytes4)" 0x0000000000000000000000000000000000000000 0x0000000000000000000000000000000000000000 0 0 0x --rpc-url $RPC_URL_ARB
   ```
   It must print `0xf23a6e61`. A revert or anything else means no suitable handler: set one from the Safe (`setFallbackHandler(<CompatibilityFallbackHandler on Arbitrum One>)`) and check again. The handler address in use is in the Safe's storage slot `0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5` (`cast storage $MIRROR_ADMIN 0x6c9a…18d5 --rpc-url $RPC_URL_ARB`).
1. From the Safe, on **both** controllers: `setNamespaceAdmin(<mirror key address>, true)` (the key must create packages during the import).
2. Run the import (you). Take the key from your keystore for this one command only:
   ```sh
   MIRROR_KEY=$(cast wallet decrypt-keystore <mirror-keystore> | awk '{print $NF}') bun run mirror:import import --live --yes
   ```
   It refuses unless `MIRROR_KEY`, `MIRROR_ADMIN`, `PACKAGE_CONTROLLER_DNP`, `PACKAGE_CONTROLLER_PUBLIC` are set, `MIRROR_ADMIN` is a valid address other than the key's, `MIRROR_ADMIN` is a namespace admin of both controllers and the key can create packages on both. Re-running is safe (it adds only what is missing). `--chunk N` overrides the batch size; `mirror/out/report.json` records it.
3. **Right after**, from the Safe, on both controllers: `setNamespaceAdmin(<mirror key address>, false)`. The Safe stays namespace admin. The import prints this reminder even when it fails.
4. Check: `cast call <controller> "isNamespaceAdmin(address)(bool)" <mirror key address> --rpc-url $RPC_URL_ARB` returns `false` on both.

## 5. Wait about 3 hours

The gateway proves Arbitrum state against an assertion confirmed on L1 (BoLD plus the verifier's `minAge`). New state is not provable before that; earlier lookups fail with a stale-state error.

## 6. Mainnet fork test

```sh
bun run test:mainnet -- packages-fork
```

Needs `RPC_URL_MAINNET` and `RPC_URL_ARB`. It deploys the tree and the resolver on forks, configures `dappnode.blossomlabs.eth` by impersonating the real `blossomlabs.eth` owner, and resolves packages in both namespaces through the real UniversalResolverV2. Do not continue until it passes.

## 7. DeployEnsResolver on mainnet

`UnruggableEnsResolver` links the external library `EnsV2RequestsLinked` (it keeps the resolver under EIP-170). forge deploys the library in the same run, through the deterministic CREATE2 proxy, before the resolver; the simulation lists both transactions.

```sh
cd contracts
L1=mainnet forge script script/DeployEnsResolver.s.sol --rpc-url $RPC_URL_MAINNET                                   # dry run
L1=mainnet forge script script/DeployEnsResolver.s.sol --rpc-url $RPC_URL_MAINNET --account <keystore> --broadcast   # you
```

It reads `deployments/mainnet.json` (verifiers) and `script/chains.json` (`mainnet.rootRegistry`, enabled L2s: chainKey 0 = Arbitrum One) and writes the `resolver` into `deployments/mainnet.json`. The linked library address is under `libraries` in `broadcast/DeployEnsResolver.s.sol/1/run-latest.json`. Commit both.

## 8. Point `dappnode.blossomlabs.eth` at the resolver in ENSv2

With the `blossomlabs.eth` owner (you, or its Safe):

1. Give `blossomlabs.eth` a subregistry (a standard ENSv2 user registry, created with ENS's own tooling) if it has none.
2. Register `dappnode` in it with the step 7 resolver as its resolver.
3. Configure the name on the resolver (the caller must control `dappnode.blossomlabs.eth`):
   ```sh
   N=0x08646170706e6f64650b626c6f73736f6d6c6162730365746800   # DNS-encoded dappnode.blossomlabs.eth
   cast send <resolver> "setConfig(bytes,uint64,address,address,bytes,bool,address)" \
     $N 0 <root from arbitrum.l2names.json> <apex resolver or 0x0000000000000000000000000000000000000000> $N true 0x0000000000000000000000000000000000000000 \
     --rpc-url $RPC_URL_MAINNET --account <keystore>
   ```
   `$N` is the DNS-encoded name (also the L2 base name), chainKey `0` is Arbitrum One, `wildcard` = `true`, verifier `0` = the resolver's own. The apex resolver holds the records of `dappnode.blossomlabs.eth` itself (for example `security-contact`, see `docs/reviews-runbook.md` step 6); with `0` the name has no records of its own, and `setConfig` can be sent again later with one.
4. Check with a real client: `contenthash` of `prysm.dnp.dappnode.blossomlabs.eth` and of `latest.prysm.dnp.dappnode.blossomlabs.eth` equal the APM contenthash of prysm's latest version.

## 9. Start the hosted mirror (publisher only)

Deno Deploy project running `deno task mirror` (`mirror/main.ts`, `Deno.cron` every 10 minutes), or the Entmoot app's `apm-mirror` cron, which runs the same pass under a KV lease and stays off until `MIRROR_KEY` is set (`docs/entmoot-runbook.md` step 3). Run one of the two, never both. Env, as project secrets: `RPC_URL_MAINNET`, `RPC_URL_ARB`, `MIRROR_KEY`, `MIRROR_ADMIN`, `PACKAGE_CONTROLLER_DNP`, `PACKAGE_CONTROLLER_PUBLIC`; optional `MIRROR_CHUNK`, and the review hook's `REVIEW_ENDPOINT`, `REVIEW_PAY_TO`, `REVIEW_BUDGET_USDC_PER_DAY`, `REVIEW_MAX_PRICE_USDC` (off unless the budget is above 0; `docs/reviews-runbook.md`). Signed review payments are reserved and persisted in the project's Deno KV. Run one review-enabled runner per key: a CLI `sync` never requests reviews.

Each pass pre-flights the roles and refuses to run while the key is a namespace admin (step 4.3 not done). A new APM package is logged as "awaiting creation by the namespace admin": the Safe creates it with `createPackage(<name>, <Safe>, [<mirror key address>])` and the next pass mirrors its versions. Each pass re-reads all of APM and the controllers (about 1,000 mainnet calls plus `eth_getLogs` from block 0 every 10 minutes): size the RPC plan for that. The mirror stops being needed once DAppNode publishes directly.

## 10. Handover (later)

`mirror/handover.ts` only reads the chain and writes a Safe Transaction Builder batch (chainId 42161):

```sh
bun --env-file=.env mirror/handover.ts --dnp $PACKAGE_CONTROLLER_DNP --public $PACKAGE_CONTROLLER_PUBLIC \
  --from <Safe> --admin <DAppNode admin> --publisher <DAppNode publisher> [--from-block <controllers' deployment block>] --out handover.safe.json
```

Import `handover.safe.json` into the Safe and execute: it adds the new namespace admin, moves publishers and package tokens, removes every other namespace admin (a leftover import key included) and the Safe last. Then audit:

```sh
bun --env-file=.env mirror/handover.ts --check --dnp $PACKAGE_CONTROLLER_DNP --public $PACKAGE_CONTROLLER_PUBLIC --admin <DAppNode admin> --publisher <DAppNode publisher>
```

It exits non-zero until DAppNode holds every role and nobody else does. Finally hand `dappnode.blossomlabs.eth` itself to DAppNode through ENSv2.
