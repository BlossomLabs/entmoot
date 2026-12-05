# APM mirror

Copies DAppNode APM (Ethereum mainnet) packages into the Arbitrum `PackageRegistry` contracts.

- `bun run mirror:import plan` writes `mirror/out/report.json` (counts + skips).
- `bun run mirror:import import --fork [--chunk 64]` forks Arbitrum in anvil, deploys the factory and both registries, imports everything, verifies byte-for-byte (non-zero exit on mismatch).
- `import --live --yes [--chunk N]` and `sync --yes [--chunk N]` refuse unless `MIRROR_KEY`, `MIRROR_ADMIN`, `REGISTRY_DNP`, `REGISTRY_PUBLIC` are set, `MIRROR_ADMIN` is a valid address and differs from the key's address. Before writing they check on-chain that `MIRROR_ADMIN` holds DEFAULT_ADMIN_ROLE and the key ADD_PACKAGE_ROLE on both registries. Do not run it before the registries are deployed and reviewed. `--chunk` overrides `MIRROR_CHUNK`; the report records the chunk used.
- `deno task mirror` runs the hosted mirror (`Deno.cron`, every 10 minutes). Env: `RPC_URL_MAINNET`, `RPC_URL_ARB`, `MIRROR_KEY`, `MIRROR_ADMIN`, `REGISTRY_DNP`, `REGISTRY_PUBLIC`; optional `MIRROR_CHUNK`. Same checks and pre-flight every pass.

Roles (spec §7.3): `MIRROR_ADMIN` is the Blossom Safe; it becomes DEFAULT_ADMIN_ROLE of every mirrored repo. The mirror key holds only ADD_PACKAGE_ROLE on both registries and is the publisher (CREATE_VERSION_ROLE) of every mirrored package; it never admins a repo.
RPC URLs are never logged; errors pass through `redact`.

Ops notes:
- While `import --fork` runs, anvil is started with `--fork-url <RPC_URL_ARB>`, so the Arbitrum RPC URL (with its API key) is visible to anyone who can run `ps` on that machine. Run it on a single-user machine.
- Every hosted pass re-reads all of APM and both Arbitrum registries: about 1,000 mainnet calls plus `eth_getLogs` from block 0, every 10 minutes, plus the Arbitrum reads. Mind the RPC provider's quota.
