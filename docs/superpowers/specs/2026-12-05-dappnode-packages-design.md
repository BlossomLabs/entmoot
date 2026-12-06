# DAppNode Packages on ENS — Design

Date: 2026-12-05
Status: draft, pending approval (prototype)
Builds on: `2026-12-05-unruggable-durin-design.md` (same verifier, gateway and trust model)

## 1. Intent

DAppNode publishes its packages through Aragon's package manager (APM) on Ethereum mainnet. APM is legacy software: its permissions live in an Aragon DAO, publishing costs mainnet gas, and package versions aren't ENS names anyone can resolve. DAppNode drafted a replacement in 2022 ([dappnode-package-manager](https://github.com/dappnode/dappnode-package-manager), "DPM") but still publishes to APM every week.

This project is a modern package manager for DAppNode, built by Blossom Labs and offered to DAppNode:

- Every package version is an ENS name whose contenthash is the release, e.g. `v3-0-29.prysm.dnp.dappnode.blossomlabs.eth` → `ipfs://Qm…`.
- The package contracts live on Arbitrum (publishing costs fractions of a cent) and are resolved on Ethereum with storage proofs through Unruggable Gateways. Anyone can run the gateway; it cannot lie.
- Who may publish is configured with standard OpenZeppelin roles.
- Blossom copies APM's full history and keeps it in sync, holding all roles until DAppNode migrates. Then the roles move to DAppNode and APM can be retired.

## 2. Users

- **Blossom Labs (now):** holds every role, imports APM's history, runs the copy bot that mirrors new APM releases.
- **DAppNode (after migration):** holds the roles, publishes new versions directly on Arbitrum, curates the `dnp` registry, decides how open `public` is.
- **Anyone:** resolves `v1-0-0.<package>.<namespace>.dappnode.blossomlabs.eth` with any ENS-aware client and gets a contenthash that Ethereum verified against Arbitrum state.

## 3. Goals, non-goals, anti-goals

**Goals**
1. All APM packages and versions from `dnp.dappnode.eth` and `public.dappnode.eth` are on Arbitrum and resolvable as ENS names under `dnp.dappnode.blossomlabs.eth` and `public.dappnode.blossomlabs.eth`.
2. New APM releases appear here automatically until DAppNode migrates.
3. Publishing permissions are OpenZeppelin `AccessControl` roles, handed over to DAppNode without redeploying anything.
4. A published version can never change, for anyone, ever.
5. Resolution on Ethereum trusts only rollup-verified Arbitrum state, through an admin-less resolver.

**Non-goals (v1)**
- Changes to the DAppNode client (it keeps reading APM until DAppNode decides otherwise).
- A web UI (it can come later with the app from the Durin design).
- Durin: no `L2Registry`, no name NFTs. The package contracts are the only record.
- Retiring or modifying APM.
- OP or other chains.

**Anti-goals**
- Any way to change or delete a published version, or to repoint a package to another repo.
- Upgradeable contracts: nobody, Blossom included, can swap the code under published packages.
- Any admin, owner or signer on the L1 resolver.
- Two sources of truth that can disagree (e.g. package contracts plus a separate ENS registry).

## 4. What exists today (measured 2026-12-05)

- **APM registries on mainnet:** `dnp.dappnode.eth` = `0x266BFdb2124A68beB6769dC887BD655f78778923`, `public.dappnode.eth` = `0x9F85AE5aeFE4a3eFF39d9A44212aae21Dd15079A`. Repos are created via `NewRepo(bytes32 id, string name, address repo)` events.
- **Size:** 181 repos in `dnp`, 99 in `public`. Excluding Aragon's own `apm-registry`, `apm-enssub`, `apm-repo` in each: **273 packages, 3,115 versions**. Largest: `dnp:core` 159, `dnp:dappmanager` 154, `public:nethermind` 109.
- **APM repo API:** `getVersionsCount()`, `getByVersionId(id) → (uint16[3] semanticVersion, address contractAddress, bytes contentURI)` (ids from 1), `getLatest()`, event `NewVersion(uint256 versionId, uint16[3] semanticVersion)`. `contentURI` is text such as `/ipfs/QmTL2Nx5…`.
- **Collisions:** 14 names exist in both registries with different versions (`mev-boost`, `swarm`, `bitcoin`, …). Separate namespaces keep them apart.
- **Data quirks (full scan of all versions):** 3,112 of 3,115 `contentURI`s are `/ipfs/<CIDv0>`. The exceptions: `public:polygon` v4 is a bare CID; `dnp:nginx-proxy` v1 is a truncated CID stored as hex text; `dnp:bind` v3 has a stray trailing byte and v4 a truncated CID. One repo name is invalid as a label (`dnp:telegram-mtpproto.dnp.dappnode.eth`, a mistaken full name). `livepeer` was created twice in `dnp`; only the second repo is what `livepeer.dnp.dappnode.eth` resolves to.
- **Activity:** still weekly. In the last ~12 months `core` got 16 versions, `lodestar` 16 (last 2026-11-30), `nethermind-xdai` 16 (last 2026-12-02).
- **ENSv2:** `blossomlabs.eth` is registered in the mainnet ETHRegistry (`0xf60aba43E1f7F3DAB1186Ff03B561401C9Df85E2`), has a resolver (`0x2A6C…aAeC`, website) and **no subregistry yet**.
- **2022 DPM prototype:** `Registry` (per namespace, roles `ADD_PACKAGE`, `SET_STATUS`, `SET_LIST`, `SET_REPO`; status flags; packed ordered list) and `Repo` (EIP-1167 clone per package, role `CREATE_VERSION`, arbitrary version strings, list of content URIs, movable tags). OpenZeppelin upgradeable-style initializers, `AccessControlEnumerable`.

## 5. Approaches considered

- **A. The 2022 contracts, adapted so the contracts themselves are the ENS names (chosen).** Same Registry/Repo shape and roles, deployed on Arbitrum; an L1 resolver reads their storage with proofs. Keeps DAppNode's familiar model and on-chain listing, one source of truth, cheap publishing.
- **B. ENS-only, no package contracts.** One registrar holding per-package roles, everything else as ENS records. Fewer contracts, but no on-chain listing of packages and versions; clients need an indexer.
- **C. 2022 contracts unchanged plus a bot writing a separate ENS registry.** Two sources of truth that can disagree. Rejected.

The user also chose: **Blossom copies the packages and holds the keys until DAppNode migrates** (no permissionless bridge from APM, no claim flow), and **no Durin** (no NFTs, no `L2Registry`).

## 6. Names

```
<version-or-tag>.<package>.<namespace>.dappnode.blossomlabs.eth
  v3-0-29        .prysm    .dnp
  latest         .nethermind.public
```

- **Namespaces:** `dnp` mirrors `dnp.dappnode.eth`, `public` mirrors `public.dappnode.eth`. Package names are copied unchanged.
- **Version label:** `"v" + version` with every `.` replaced by `-`. APM `1.0.87` → `v1-0-87`.
- **Allowed version strings (v1):** characters `[0-9a-z.-]`, starting with a digit, 1–60 chars. The contract derives the label and **rejects a version whose label already exists**, so two strings that map to the same label (`2.0.0-beta.0` vs `2.0.0-beta-0`) can't both be published; first wins.
- **Tag label:** `[a-z0-9-]`, 1–32 chars, and must **not** start with `v` followed by a digit, so tags and versions never collide. Default tag: `latest`. By convention `quickbeam` (the hasty Ent) points to a published but not yet released version, so it can be tried and reviewed before `latest` moves to it (decided 2026-12-06); it is an ordinary tag, set by the publisher, and the mirror never sets it.
- **Allowed package names:** `[a-z0-9-]`, 1–63 chars (DNS label). All 273 APM names fit; the import reports any that don't.
- **ENSIP-15:** a label with `-` at both index 2 and 3 (e.g. `xn--…`) is not normalizable, so package names, tags, and versions whose derived label would have it (`1.-a` → `v1--a`) are rejected. APM versions are `x.y.z` integers (labels `vX-Y-Z`), so they never hit this; the mirror skips such package names as `invalid package name`.

## 7. Arbitrum contracts

Solidity, Foundry, OpenZeppelin v5. All contracts are **non-upgradeable**: implementations are deployed once, instances are EIP-1167 clones initialized once, implementations call `_disableInitializers()` in their constructor. No proxies with admin slots.

### 7.1 `PackageRegistry` (one per namespace)

Adapted from 2022 `Registry`.

- **Roles** (`AccessControlEnumerable`): `DEFAULT_ADMIN_ROLE`, `ADD_PACKAGE_ROLE`, `SET_STATUS_ROLE`, `SET_LIST_ROLE`. `SET_REPO_ROLE` and `setPackageRepo` are **removed**.
- **Kept from 2022:** `registryName` (e.g. `dnp.dappnode.blossomlabs.eth`), sequential `packages[idx] = {flags, repo, name}`, `getPackageCount()`, `getPackage(name)`, status flags (`setPackageStatus`), packed ordered `packageList` (`setList`), `addPackageAnyAddress` switch, events.
- **Lookup by label:** `packageIdxByName` is keyed by `keccak256(bytes(name))` (= the ENS labelhash), which the 2022 code already does. For proofs the registry also keeps `repoByLabel[labelhash] → repo` (slot 6); the L1 resolver reads only that, never `packages[idx]`. Slots 0–7 are pinned: slot 6 `repoByLabel`, slot 7 `_texts`.
- **Package creation:** `newPackage(name, admin, publisher, flags)` clones `PackageRepo`, initializes it with the given role holders, and records it. `newPackageWithVersions(name, admin, publisher, flags, versions[], latest)` does the same and publishes versions in the same transaction (used by the import). The 2022 `addPackage(name, existingRepo)` is **removed**: every repo must be a clone this registry created, so its code is known.
- Names are validated (§6) and can never be reassigned.
- **Namespace text records:** `setText(key, value)` by `DEFAULT_ADMIN_ROLE`, `text(key)` view; stored as `_texts[keccak256(key)] → string` (slot 7). These are the text records of the namespace name (`dnp.dappnode.blossomlabs.eth`). Empty value = unset.

### 7.2 `PackageRepo` (one per package, clone)

Adapted from 2022 `Repo`.

- **Roles:** `DEFAULT_ADMIN_ROLE`, `CREATE_VERSION_ROLE`.
- **Storage** (slots 0–5 pinned; slots 2–4 are read by storage proof from L1):
  - slot 0 `_labels`: `bytes32[]` of version labelhashes in publish order (index 0 = first version). For imports, the order is APM's version id order.
  - slot 1 `_versionOf[bytes32 versionLabelhash] → string version`.
  - slot 2 `_contenthashOf[bytes32 versionLabelhash] → bytes contenthash`.
  - slot 3 `_tags[bytes32 tagLabelhash] → bytes32 versionLabelhash` (zero = unset).
  - slot 4 `_texts[keccak256(key)] → string` (package text records).
  - slot 5 `registry` (the creating registry).
  - The version labelhash is `keccak256` of the version's label (`v` + version with `.` → `-`, §6), so the L1 resolver needs no index: a version label hashes straight to its contenthash slot.
- **Write functions** (`CREATE_VERSION_ROLE`): `newVersion(version, contenthash)`, `newVersions(Version[])` for batches, `setTag(tag, version)`. Publishing does **not** move `latest` implicitly; the publisher (or bot) sets it, mirroring APM's `getLatest`.
- **No function changes or deletes a version.** Tags can move.
- **Package text records:** `setText(key, value)` by the repo's `DEFAULT_ADMIN_ROLE` or `CREATE_VERSION_ROLE` (changed 2026-12-06, §15: the publisher keeps them in step with releases), `text(key)` view, same storage shape as the registry's. They're the text records of the package name (`prysm.dnp.dappnode.blossomlabs.eth`) and can change; they're metadata, not releases. Uses: `description`, `url`, `avatar`, `com.github`, and ENSIP-26 agent records (`agent-context`, `agent-endpoint[mcp]`, …). Version names have their own text records (§15); a tag name answers with its version's.
- **Contenthash:** raw ENSIP-7 bytes, one per version (2022's list of URIs is dropped). Accepted codecs in v1: IPFS (`0xe3…`) and Swarm (`0xe4…`); anything else is rejected.
- **Views:** `getVersionsCount()`, `getVersion(index)` (via `_labels[index]`), `getByVersion(string)`, `getTag(tag)`, for clients that read Arbitrum directly.

### 7.3 Roles at launch and handover

- **At launch:** a Blossom Safe on Arbitrum holds `DEFAULT_ADMIN_ROLE` on both registries and every repo. A Blossom bot address holds `ADD_PACKAGE_ROLE` on both registries and `CREATE_VERSION_ROLE` on every repo. `SET_STATUS_ROLE` and `SET_LIST_ROLE` stay with the Safe. `addPackageAnyAddress` is false on both.
- **Trust before migration (accepted):** Blossom can add packages and versions, set flags, ordering and tags. It **cannot** change or remove any existing version or package.
- **Handover:** the Safe grants DAppNode's address(es) the roles, then the Safe and bot renounce theirs. `AccessControlEnumerable` lets anyone check on-chain that no Blossom address is left. A script batches this over all repos.
- After handover, DAppNode decides whether `public` becomes open (`addPackageAnyAddress`).
- **ENS names:** at the handover, Blossom also transfers `dappnode.blossomlabs.eth` (its ENSv2 roles) to DAppNode. Until then, whoever controls it can repoint every package name; this is accepted for the prototype phase and not built now (decided by the user: this is a prototype).

## 8. Ethereum: `UnruggablePackageResolver`

A second admin-less L1 resolver, separate from `UnruggableDurinResolver` (which is reviewed and ready to deploy, and stays unchanged).

- **Construction (immutable):** ENSv2 root registry is **not** needed. Constructor takes the Arbitrum verifier and a fixed table of `(namespace label, Arbitrum PackageRegistry address)`, e.g. `"dnp" → 0x…`. The namespace is matched by the label just above the package, **whatever parent it sits under**: `v1-0-0.prysm.dnp.dappnode.blossomlabs.eth` and, later, `v1-0-0.prysm.dnp.dappnode.eth` resolve identically if DAppNode points `dnp.dappnode.eth` at this resolver. Anyone pointing their own `dnp.<x>` at it only gets the same public data. Adding a namespace means a new deployment. No config, no overrides, no ENSv2 permission check (nothing is writable).
- **Interfaces:** `IExtendedResolver.resolve(name, data)` via CCIP-Read with `GatewayFetchTarget`, ERC-165, ERC-7996 advertised with no features (same as the Durin resolver, so UniversalResolverV2 calls profiles directly). `multicall` of supported profiles as in the Durin resolver.
- **Name handling:** walk the DNS-encoded name until a suffix matches a namespace in the table.
  - `<label>.<package>.<namespace>`: look up the package repo, then `label` as a version; if none, as a tag (tag labelhash → version labelhash → contenthash).
  - `<package>.<namespace>`: same as `latest.<package>.<namespace>`.
  - Parsing: find the right-most label that is a namespace in the table; 0 labels before it = the namespace name (text records only), 1 = `<package>`, 2 = `<version-or-tag>.<package>`. More labels before it, or no namespace label: no records.
  - Unknown package, version or tag: empty result (not a revert), like an unset record.
- **Records:** `contenthash(node)` for version, tag and bare package names (bare = `latest`); `text(node, key)` for version and tag names (version texts, §15), package names (repo texts) and namespace names (registry texts). Every other profile returns empty. `multicall` may mix both.
- **Flags** (validated/banned) are **not** applied by the resolver; they're metadata for clients reading the registry.
- **Proof request:** one `GatewayRequest` reading registry `repoByLabel[packageLabelhash]` (slot 6, a direct label → repo map kept for proofs; zero = unknown package, the request exits early) → in the repo, for a `<label>.<package>` name both `_contenthashOf[labelhash]` (slot 2, `label` as a version) and `_contenthashOf[_tags[labelhash]]` (slot 3 then slot 2, `label` as a tag), the version taking precedence; for a bare `<package>` name `_contenthashOf[_tags[keccak256("latest")]]`. For `text`, registry `_texts[keccak256(key)]` (slot 7) or repo `_texts[keccak256(key)]` (slot 4). Storage layout is pinned to our implementation (slot tests in `PackageRegistry.t.sol` / `PackageRepo.t.sol`).
- **Verifier and gateway:** the same ownerless Arbitrum verifier deployed for Unruggable Durin (deployed first, with the Durin deploy script and settings; if packages ever ship first, that script deploys it) and the same hosted gateway (`https://unruggable-durin.blossom.deno.net/arb`); no gateway changes. Freshness: ~2–3 h after an Arbitrum write (measured for Arbitrum One).

### 8.1 ENSv2 wiring on mainnet

The owner of `blossomlabs.eth`:
1. Gives `blossomlabs.eth` a subregistry (it has none).
2. Registers `dappnode` in it with `UnruggablePackageResolver` as resolver. `dnp` and `public` need no ENS entries of their own: UniversalResolverV2 uses the deepest resolver found, so this one resolver answers every name below `dappnode.blossomlabs.eth`, and it recognizes `dnp`/`public` by label (§8).
3. Leaves `blossomlabs.eth`'s own resolver (website) untouched.

How to create the subregistry with ENSv2's deployed tooling (factory, ENS app) is for the builder to find out; it must be the standard ENSv2 user registry, not something we write.

## 9. Import and copy bot

One TypeScript program (`mirror/`), two modes:

- **Import (once):** read every package from both APM registries on mainnet, taking each name's repo from what `<name>.<registry>.dappnode.eth` resolves to today (not the event list, see `livepeer`), skip the three `apm-*` repos and names that aren't valid labels, convert each `contentURI` to ENSIP-7 bytes (`/ipfs/<CIDv0>` → `0xe3010170` + multihash; `/ipfs/<CIDv1>` → `0xe301` + CID bytes; `/bzz/<hash>` → `0xe40101fa011b20` + hash), and publish them in batches with `newPackageWithVersions` / `newVersions`, then set `latest` to APM's `getLatest()`. `/ipfs/<cid>`, `ipfs://<cid>` and a bare `<cid>` are accepted; anything else (the truncated or garbled entries in §4) is skipped and listed in a report, never silently dropped or guessed at.
- **Safeguards (permanent writes):** the bulk import runs from a local key, not the hosted bot. It first runs against an Arbitrum One fork and checks every stored contenthash against APM byte-for-byte before the real run. The bot only publishes what it reads from APM, never other input.
- **Mirror (ongoing):** follow APM `NewRepo` and `NewVersion` events on mainnet, publish what's missing, move `latest`. **Idempotent**: on restart it compares state and only adds what's absent. Runs with the bot key.
- **Hosting:** Deno Deploy with `Deno.cron`, like the gateway, as a separate project with its own env (`RPC_URL_MAINNET`, `RPC_URL_ARB`, bot key). Stops once DAppNode migrates.

## 10. Cost (2026-12-05: L1 0.30 gwei, Arbitrum 0.02 gwei, ETH $1,337)

Measured on an Arbitrum One fork import (`mirror/out/report.json`, Task 7): 272 packages, 3,111 versions, 283 transactions, 510,032,299 gas in total. Costs use 0.02 gwei and ETH $1,337. They cover L2 execution gas only; the L1 data fee Arbitrum adds to each transaction (calldata posting) is not included and varies with L1 gas.

| Item | Gas | Cost |
|---|---|---|
| Arbitrum: implementations, 2 registries | ~5.6M (estimate, not measured) | ~$0.15 |
| Arbitrum: whole import (272 packages, 3,111 versions, 283 txs) | 510M | ~$13.64 |
| Arbitrum: create tx (new package with a first batch of up to 64 versions), average | 1.76M | ~$0.047 |
| Arbitrum: append tx (`newVersions` batch), average | 4.59M (~123k per appended version) | ~$0.12 |
| Arbitrum: `setTag` tx | 62k | ~$0.002 |
| Arbitrum: each version, whole-import average | ~164k | ~$0.0044 |
| Ethereum: resolver | ~4M (estimate) | ~$1.60 |
| Ethereum: subregistry + `dappnode` | ~1M (estimate) | ~$0.40 |

A single new version published later costs about the same as an import version (~125-165k gas, ~$0.004).

## 11. Repository layout

In this repo:
- `contracts/src/packages/PackageRegistry.sol`, `PackageRepo.sol`, `PackageNames.sol` (label rules).
- `contracts/src/packages/UnruggablePackageResolver.sol`.
- `contracts/script/DeployPackages.s.sol` (Arbitrum), `DeployPackageResolver.s.sol` (mainnet), handover script.
- `mirror/` (import + bot), with Deno entrypoint.

## 12. Testing

- **Foundry unit tests:** roles, name/label validation, label collisions, immutability (no path changes a version), tags, batch publishing, clone initialization locked.
- **End-to-end** on the existing self-rollup harness (`test/e2e/setup.ts`): publish on "L2", resolve `v…`, tag and bare package names through UniversalResolverV2 with real proofs.
- **Launch order makes the real L1 path testable before anything on Ethereum:** deploy and import on Arbitrum One first; after ~3 h, a mainnet fork test deploys the package resolver on the fork and resolves real packages (including one of the 14 collisions, in both namespaces) with real Arbitrum One proofs through UniversalResolverV2. Only then deploy the resolver on mainnet and wire ENS.
- **Text records:** set/clear by admin only, non-admin rejected, resolved through UniversalResolverV2 including an ENSIP-26 key with brackets (`agent-endpoint[mcp]`).
- **Gas:** measured per package and per version on the fork import, replacing the §10 estimates (Ethereum deployment gas is still estimated).

## 13. Verifying from a computer (context, not built here)

A DAppNode box checks "the latest `prysm` is X" with one `eth_call` to the resolver (CCIP-Read) against a trusted Ethereum view; the resolver checks the Arbitrum proofs itself, and the IPFS CID checks the files. The trusted view is the box's own Ethereum node if it runs one, otherwise a light client: [Colibri Stateless](https://github.com/corpus-core/colibri-stateless) (on-demand, C core with JS bindings, verifies `eth_call` including revert data, so CCIP-Read's `OffchainLookup` works) or Helios. Both rest on Ethereum's sync-committee BLS signatures. Colibri's own Arbitrum mode trusts the sequencer's ECDSA feed signature, weaker than our BoLD path, so it's only used for the L1 view.

## 15. Package metadata comes only from records (decided 2026-12-06)

**Rule (decided by the user):** everything the app or CLI shows about a package or a version is either inside the release folder (covered by the contenthash) or an ENS text record of a proven name. Nothing is shown from GitHub, an off-chain index or our own server as fact.

**Inside the release (measured on `prysm` 3.0.29, `/ipfs/QmevTW7…`):** `dappnode_package.json` (short and long description, categories, license, author, links, upstream versions such as Prysm v7.3.1, architectures, minimum DAppNode version, warnings, card style), `avatar.png` (300×300), `getting-started.md`, `disclaimer.md`, `setup-wizard.json`, `docker-compose.yml`, one image per platform (`…_linux-amd64.txz`, `…_linux-arm64.txz`), monitoring files, and `signature.json` (DAppNode's ECDSA signature over the release). The app reads these through IPFS and checks them against the CID.

**Text records:**
- **Namespace** (`dnp.dappnode.blossomlabs.eth`): `description`, `url`, `avatar`, ENSIP-26 agent records.
- **Package** (`prysm.dnp…`): copies of the latest release's manifest, so lists and search show them without opening each release: `description` (manifest `shortDescription`), `avatar` (`ipfs://<release CID>/avatar.png`, ENSIP-12, so the image itself is checked by its CID), `url` (`links.homepage`), `com.github` (from `repository`), `keywords` (categories, comma-separated), plus agent records. Set by the publisher whenever `latest` moves.
- **Version** (`v3-0-29.prysm…`), new: `notes` (release notes, Markdown). Stored in the repo as `_versionTexts[versionLabelhash][keccak256(key)]` (slot 6), set by `CREATE_VERSION_ROLE` for an existing version. Unlike the contenthash it can be corrected later. A tag name (`latest.prysm…`) answers text with its version's records.

**Release notes in the mirror (my call):** release notes aren't in APM or in the release folder; they're on the package's GitHub releases, which bundle several packages and repeat version numbers (two GitHub releases both say prysm 3.0.29, and neither names the on-chain CID). The bot sets `notes` only when exactly one GitHub release of the manifest's `repository` names that package and version; otherwise it leaves `notes` empty. Long term, DAppNode should publish the notes as a version record when it publishes the release (or include them in the release folder).

**Lists:** the package list resolves package names in pages (about 20 per page, one batched lookup each through UniversalResolverV2), so every row is proven; no index file.

**Contract and resolver changes (packages aren't deployed yet):** `PackageRepo` gains `setVersionText(version, key, value)` and `versionText(version, key)`, and `setText` accepts `CREATE_VERSION_ROLE`; `UnruggablePackageResolver` answers `text` for version and tag names from slot 6 (for a tag, through `_tags`). Tests: slot pin for slot 6, role checks, tag-to-version text, e2e through UniversalResolverV2.

## 14. Decided vs. left to the builder

**Decided with the user:** approach A; Blossom copies and holds keys until migration; no Durin; namespaces `dnp` and `public` under `dappnode.blossomlabs.eth`; at handover `dappnode.blossomlabs.eth` goes to DAppNode; version labels `v<major>-<minor>-<patch>`; one contenthash per version; tags as names; non-upgradeable clones; `SET_REPO_ROLE` dropped; bulk import; separate L1 resolver without overrides.

**My calls (check while reading):** `AccessControlEnumerable` (so the handover is checkable on-chain); `addPackage(existing repo)` removed; the version/tag/package character rules and lengths in §6; `latest` not moved implicitly; bare package name resolves to `latest`; contenthash plus text records on package and namespace names (user asked for text records; who writes them and where they live are my calls); resolver ignores flags; unknown names return empty; IPFS and Swarm only; the L1 resolver needs no ENSv2 permission check; namespaces matched by label under any parent; mirror hosted on Deno Deploy cron; import from a local key after a fork dry run; skip malformed APM entries; launch order Arbitrum → fork test → mainnet.

**Left to the builder:** storage layout details beyond what the resolver reads; batch sizes; how to create the ENSv2 subregistry with ENS's tooling; event shapes; exact handover script mechanics.
