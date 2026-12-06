# APM mirror

Copies DAppNode APM (Ethereum mainnet) packages into the Arbitrum package tree: the `dnp` and `public` `PackageController`s deployed by `contracts/script/DeployL2Names.s.sol` (addresses in `contracts/deployments/arbitrum.l2names.json`). A package is created with `createPackage(name, MIRROR_ADMIN, [key])`, versions are published with `publishBatch`, and `latest` is moved with `setTag`.

- `bun run mirror:import plan` writes `mirror/out/report.json` (counts + skips).
- `bun run mirror:import import --fork [--chunk 64]` forks Arbitrum in anvil, deploys the package tree as `DeployL2Names` does, imports everything through the controllers, verifies byte-for-byte against APM (each version's contenthash read from the package's resolver, plus `latest`), and checks that a second plan is empty (non-zero exit on a mismatch or leftover actions).
- `import --live --yes [--chunk N]` and `sync --yes [--chunk N]` refuse unless `MIRROR_KEY`, `MIRROR_ADMIN`, `PACKAGE_CONTROLLER_DNP`, `PACKAGE_CONTROLLER_PUBLIC` are set, `MIRROR_ADMIN` is a valid address and differs from the key's address. Before writing they check on-chain that `MIRROR_ADMIN` is a namespace admin of both controllers and that the key can create packages on both (namespace admin, or adding open), and, after planning, that the key is a publisher of every existing package it would append to or tag. Do not run it before the package tree is deployed and reviewed. `--chunk` overrides `MIRROR_CHUNK`; the report records the chunk used.
- `deno task mirror` runs the hosted mirror (`Deno.cron`, every 10 minutes). Env: `RPC_URL_MAINNET`, `RPC_URL_ARB`, `MIRROR_KEY`, `MIRROR_ADMIN`, `PACKAGE_CONTROLLER_DNP`, `PACKAGE_CONTROLLER_PUBLIC`; optional `MIRROR_CHUNK`. Same checks and pre-flight every pass.
- `bun --env-file=.env mirror/handover.ts` writes the Safe batch that hands the tree to DAppNode (namespace admins, package tokens, publishers); `--check` audits it. See the file header.

Roles: `MIRROR_ADMIN` is the Blossom Safe; it is a namespace admin and becomes the package admin (owner of the package token) of every mirrored package. The mirror key creates packages and is the publisher of every mirrored package; it never admins a package. The controllers have no narrower "may create packages" role, so while adding is closed the key must be a namespace admin, which also lets it recover non-emancipated packages and add or remove other namespace admins (never the last one). Remove it at handover.
RPC URLs are never logged; errors pass through `redact`.

Ops notes:
- While `import --fork` runs, anvil is started with `--fork-url <RPC_URL_ARB>`, so the Arbitrum RPC URL (with its API key) is visible to anyone who can run `ps` on that machine. Run it on a single-user machine.
- Every hosted pass re-reads all of APM and, for every APM package, its state in the controllers: about 1,000 mainnet calls plus `eth_getLogs` from block 0, every 10 minutes, plus the Arbitrum reads. Mind the RPC provider's quota.
