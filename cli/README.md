# entmoot

Fetch a DAppNode package release on your own machine, with every check printed, then load its image into Docker.

```sh
npx entmoot pull v3-0-29.prysm.dnp.dappnode.blossomlabs.eth
```

Until the first release, the package is published under the npm dist-tag `quickbeam` (by the maintainer, not by CI):

```sh
npx entmoot@quickbeam pull v3-0-29.prysm.dnp.dappnode.blossomlabs.eth
```

## Usage

```
entmoot pull <release> [--out <dir>] [--prover <https url>] [--checkpoint <root>]
```

`<release>` is one of:

- a full ENS name: `v3-0-29.prysm.dnp.dappnode.blossomlabs.eth` (version 3.0.29), `latest.prysm.dnp.dappnode.blossomlabs.eth` (a tag), `prysm.dnp.dappnode.blossomlabs.eth` (the package's `latest`);
- `ns/name[/version-or-tag]`: `dnp/prysm/3.0.29`, `dnp/prysm/latest`, `dnp/prysm`.

The name is checked against the PackageLabels rules before anything goes over the network.

| Option | Meaning |
| --- | --- |
| `--out <dir>` | Save the verified files in a new directory `<dir>/<ens name>` and skip `docker load`. An existing directory is refused. |
| `--prover <url>` | The Colibri prover to ask for proofs (https only). Default: Colibri's own list of mainnet provers. The prover is not trusted: the light client checks every proof it sends. |
| `--checkpoint <root>` | The Ethereum beacon block root to trust, instead of the one baked into this build. |

## What it checks

Each check is printed as it passes. The first one that fails stops the run, names the step and exits non-zero.

1. **Colibri**: every Ethereum read is proven by the [Colibri](https://github.com/corpus-core/colibri-stateless) light client (`VerifiedOnly`, no unverified fallback), pinned to one verified block. The trust anchor is printed: the checkpoint root with its date and where it came from.
2. **Resolver proof**: the release's records are read through the ENS Universal Resolver; our resolver checks the Arbitrum storage proof inside that call.
3. **Release directory**: the contenthash's IPFS directory listing, hashed against its CID.
4. **Each file**: streamed from the IPFS gateway and hashed block by block against its CID. The gateway is not trusted.

Files are written under a temporary name and get their own name only after their CID verified. Nothing is overwritten, and release-controlled names cannot leave the release directory.

Without `--out`, the files go to a temporary directory. After every file verified, `docker load` runs on the image archive the verified `dappnode_package.json` names for this machine's platform, and the image tags Docker reports are printed. The temporary directory is then removed. If `docker` is not installed, the CLI says so and keeps the verified files.

Exit codes: `0` everything verified, `1` a check failed, `2` bad arguments or an existing output directory, `3` `docker load` failed.

Colibri's light-client state is kept in `$XDG_CACHE_HOME/entmoot` (default `~/.cache/entmoot`), one directory per checkpoint.

## Development

From the repository root:

```sh
bun run build:cli      # cli/dist/entmoot.js, one ESM file (git-ignored)
bun run test:cli       # against the local fork harness (anvil + gateway)
```

The source is TypeScript in `cli/src`, and it reuses the web app's verification code in `app/lib`. The build bundles everything except Node built-ins and `@corpus-core/colibri-stateless`, which loads a native addon or WASM from its own package and is a runtime dependency. `npm pack` runs `deno task checkpoint` first (in `prepack`), so a published build carries a fresh checkpoint.
