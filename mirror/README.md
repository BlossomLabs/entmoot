# APM mirror

Copies DAppNode APM (Ethereum mainnet) packages into the Arbitrum `PackageRegistry` contracts.

- `bun run mirror:import plan` writes `mirror/out/report.json` (counts + skips).
- `bun run mirror:import import --fork [--chunk 64]` forks Arbitrum in anvil, deploys the factory and both registries, imports everything, verifies byte-for-byte (non-zero exit on mismatch).
- `import --live --yes` and `sync --yes` refuse unless `MIRROR_KEY`, `REGISTRY_DNP`, `REGISTRY_PUBLIC` are set. Do not run it before the registries are deployed and reviewed.
- `deno task mirror` runs the hosted mirror (`Deno.cron`, every 10 minutes). Env: `RPC_URL_MAINNET`, `RPC_URL_ARB`, `MIRROR_KEY`, `REGISTRY_DNP`, `REGISTRY_PUBLIC`; optional `MIRROR_ADMIN`, `MIRROR_CHUNK`.

The mirror key must hold ADD_PACKAGE_ROLE on both registries and is the publisher of every mirrored package.
RPC URLs are never logged; errors pass through `redact`.
