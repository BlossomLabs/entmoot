# Unruggable Durin

The contracts, agents and services behind **Entmoot**: ENS names on Arbitrum resolved on Ethereum with storage proofs, DAppNode packages as ENS names, and paid agent reviews of DAppNode releases.

- **Unruggable resolution.** An admin-less L1 resolver answers through CCIP-Read with [Unruggable Gateways](https://github.com/unruggable-labs/unruggable-gateways) storage proofs, checked against Arbitrum state that the rollup posted to Ethereum. No signer key. Anyone can run the gateway, and the worst a gateway can do is go offline.
- **DAppNode packages on ENS.** Every package version is a name whose contenthash is the release, e.g. `v3-0-29.prysm.dnp.dappnode.blossomlabs.eth` → `ipfs://Qm…`. Published versions can't be changed. Tags such as `latest` and `quickbeam` can be moved. A mirror copies the full history of Aragon APM (273 packages, 3,115 versions) and keeps it in sync.
- **Agent reviews and bug bounties.** Anyone can hire a reviewer agent with [x402](https://x402.org) (about 1 USDC on Arbitrum One). The agent checks the release, pins a report to IPFS and attests `Pass` or `Problems` on-chain. Attested releases are covered by a USDC bug bounty pool. Accepted claims and clean coverage periods are written to the reviewer's [ERC-8004](https://eips.ethereum.org/EIPS/eip-8004) reputation. Reviews are opinions: they never change what a name resolves to.

## Layout

| Path | What |
|---|---|
| `contracts/src/UnruggableEnsResolver.sol` | L1 resolver for ENSv2 L2 names: per-name config, wildcard, emergency overrides |
| `contracts/src/l2/` | ENSv2 registries on L2: `FixedPermissionedResolver`, `L2NamesFactory`, `PackageController`, `NamesController` |
| `contracts/src/reviews/` | `ReviewRegistry` (attestations, no admin) and `BountyPool` (USDC, owned by a Safe, writes ERC-8004 feedback) |
| `contracts/script/` | Deploy scripts, and per-chain config in `chains.json`, `l2names.json`, `reviews.json` |
| `gateway/` | Stock Unruggable gateway wrapped in Hono. See [gateway/README.md](gateway/README.md) |
| `app/` | Entmoot web app: package browsing, version details and verified release reads |
| `api/` | Package index, release routes and read-only Arbitrum RPC proxy |
| `mirror/` | APM → Arbitrum importer and the hosted sync bot. See [mirror/README.md](mirror/README.md) |
| `agents/reviewer/` | x402 reviewer service. See [agents/reviewer/README.md](agents/reviewer/README.md) |
| `agents/hunter/` | Bug-hunter agent: watches attestations, re-scans covered releases, files claims (dry run by default) |
| `reviews/` | Typed read module for attestations, claims and the pool |
| `video/` | Remotion demo video and design screenshots. See [docs/demo-video-script.md](docs/demo-video-script.md) |
| `test/` | Vitest suites: e2e, mainnet fork, gateway, mirror, reviews, agents |

## Setup

```sh
git submodule update --init --recursive
bun install
```

Requires [Foundry](https://getfoundry.sh) and [Bun](https://bun.sh). The reviewer also needs `syft`, `grype` and `xz` on `PATH`. Copy secrets into `.env` (RPC URLs are secrets and are never logged).

## Commands

| Command | |
|---|---|
| `bun run test:contracts` | Foundry tests |
| `bun run test:e2e` / `test:mainnet` | End-to-end on local chains / against mainnet forks |
| `bun run test:gateway` / `test:mirror` / `test:reviews` / `test:agents` | Component suites |
| `bun run test:api` / `test:app` / `test:scripts` | API, app and checkpoint-script suites |
| `deno task dev` / `build` / `start` | Develop, build or serve the Entmoot app |
| `bun run gateway` or `deno task gateway` | Run a gateway |
| `bun run mirror:import plan` | Plan the APM import. `deno task mirror` runs the hosted sync |
| `bun run reviewer` | Run the reviewer agent |
| `bun agents/hunter/main.ts [--once] [--live --yes]` | Run the bug hunter |

Deployment steps for the packages: [docs/packages-runbook.md](docs/packages-runbook.md). First deployment is Arbitrum only: live OP chains use dispute game type 9, which Unruggable 1.3.5 can't read.

## Entmoot demo

One Deno Deploy app (`server.ts`) serves the Entmoot site, the gateway at `/arb`, the `/api` index and the crons (copy bot, package and review indexers). Deploy steps, env variable names and the smoke checklist: [docs/entmoot-runbook.md](docs/entmoot-runbook.md).

## Design docs

- [Unruggable Durin resolver](docs/superpowers/specs/2026-12-05-unruggable-durin-design.md)
- [DAppNode packages on ENS](docs/superpowers/specs/2026-12-05-dappnode-packages-design.md)
- [ENSv2 registries on L2](docs/superpowers/specs/2026-12-06-ensv2-l2-registries-design.md)
- [Agent reviews and bug bounties](docs/superpowers/specs/2026-12-06-agent-reviews-design.md)

Implementation plans are in [docs/superpowers/plans/](docs/superpowers/plans/).

## License

MIT
