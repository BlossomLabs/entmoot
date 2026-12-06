# ENSv2 registries on L2 — design

Status: draft for approval, 2026-12-06 (revised after builder check). Supersedes the L2 contract parts of `2026-12-05-dappnode-packages-design.md` (§7–§9, §15) and the L2-reading parts of `2026-12-05-unruggable-durin-design.md` (§7.1–§7.4). Nothing here is deployed yet; existing third-party Durin registries are migrated into ENSv2 trees with a tool that only accepts official Durin registries (§8).

## 1. Intent

Names on Arbitrum should behave the way ENSv2 names behave on Ethereum, using ENSv2's own contracts:
- **Recovery by default.** A parent can reassign a child name (for example when a package admin loses their key) as long as the parent's registry still holds its admin roles on that name.
- **Emancipation as the opt-out.** A parent can give those roles up for good; then nobody, the parent included, can take or recover the name.
- **One model for everything on L2.** DAppNode packages, their versions, and Durin-style subnames issued by apps are all ENSv2 names in ENSv2 registries. One L1 resolver proves all of them.

Why now (user, 2026-12-06): "i just want to be able to rewrite a package admin if the admin loses their key" → "i'd like to design the durin / package contracts as ensv2 nfts" → path A (ENSv2's own contracts) → "if you need to migrate old durin v1 contracts for contract simplicity, do it".

## 2. Goals, non-goals, anti-goals

Goals
- Package and subname control expressed only through ENSv2 roles in `PermissionedRegistry`s on Arbitrum; recovery and emancipation exactly as ENSv2 defines them.
- Published package versions stay immutable: once `v3-0-29.prysm.dnp…` has a contenthash, nobody can change it, not even through recovery.
- Tags (`latest`, `quickbeam`) movable by the package's publishers.
- One admin-less, non-upgradeable L1 resolver for every L2 tree, keeping everything the Durin resolver already does (configs, wildcard, overrides, holder path, verifier escape hatch, gateway URLs).
- Existing Durin `L2Registry` deployments are migrated into ENSv2 trees, so mainnet has one unified resolver with a single read path (decided, user 2026-12-06: "it's better if it unifies the resolver in mainnet").

Non-goals
- Keeping the L1 resolver able to read Durin `L2Registry` storage.
- Migrating anything that isn't an official Durin registry.
- Expiry and renewals on L2 names (everything is registered with the maximum expiry).
- An L2 registrar/pricing system.

Anti-goals
- Any upgradeable contract in the trust path. ENSv2's stock `PermissionedResolver` and `UserRegistry` are UUPS-upgradeable; we must not deploy them as published.
- Any party (recovery included) being able to rewrite a published version.

## 3. Approaches (decided: A)

- **A. ENSv2's own contracts, minus upgradeability (chosen).** Stock `PermissionedRegistry` (already non-upgradeable); a non-upgradeable build of `PermissionedResolver`; a small package controller for version immutability; one L1 resolver.
- B. Our own small registry with ENSv2's role model: shorter proofs, but not real ENSv2.
- C. Keep the custom package contracts and add recovery by hand: least work, a third model.

## 4. L2 topology (Arbitrum One)

Each L1 name that is served from L2 (for example `dappnode.blossomlabs.eth`, or an app's `example.eth`) points at one **tree root**: a `PermissionedRegistry` on Arbitrum whose labels are that name's children. Walking further down follows each entry's `subregistry`. Each entry's `resolver` holds that name's records.

DAppNode packages:
```
L1 dappnode.blossomlabs.eth ──config──▶ L2 root registry R
R:  dnp → subregistry Rdnp       public → subregistry Rpub
Rdnp: prysm → subregistry Vprysm, resolver Pres   (package name, an ERC-1155 token)
Vprysm: v3-0-29 → resolver Pres     latest → resolver Pres     (versions and tags)
Pres: records for prysm.dnp…, v3-0-29.prysm.dnp…, latest.prysm.dnp…
```
Durin-style names:
```
L1 example.eth ──config──▶ L2 root registry E
E: alice → resolver Ralice (alice's own resolver)     bob → resolver Rbob
```

### 4.1 Contracts we deploy on L2
- **`PermissionedRegistry`** — ENSv2's, unmodified, pinned to the contracts-v2 commit we already vendor. Deployed by our factory (constructor args: shared `LabelStore`, root account, root roles).
- **`FixedPermissionedResolver`** — ENSv2's `PermissionedResolver` with `UUPSUpgradeable` removed and `ROLE_UPGRADE*` unusable; storage layout and every other function unchanged (a diff test against upstream proves only those lines differ). Deployed as EIP-1167 clones of one implementation with an initializer.
- **`L2NamesFactory`** — creates registries and resolver clones; emits events the app and the importer index. No owner.
- **`PackageController`** — one per namespace registry (`Rdnp`, `Rpub`); see §5.
- **`LabelStore`** — ENSv2's shared label database, if `PermissionedRegistry` requires it (it takes one in its constructor).

### 4.2 Roles, recovery and emancipation (corrected against the vendored source)
Builder check findings that shape everything below:
- In ENSv2's `EnhancedAccessControl` a name's admin bits exist only from `register`; nobody can grant them later, and there is no "admin of admin". A parent's power over children comes only from `ROOT_RESOURCE` roles, which cover the whole registry. Transfers are checked on the current owner, so a parent can't move a child token.
- ENSv2's own recovery is therefore **unregister + re-register** (a fresh resource and token, with full admin bits for the new owner), done by a holder of `ROLE_UNREGISTER` and `ROLE_REGISTRAR`.
- ENSv2 emancipation is registry-wide (renounce the root roles). Per-name emancipation needs state of our own.
- EAC allows at most 15 holders per role per resource (`EACMaxAssignees`).

So (my call): the parent's root roles on package/user registries are held **only by a controller contract** (§5.2, §6.2) that mediates recovery and emancipation per name; no human account holds `ROLE_UNREGISTER`, `ROLE_REGISTRAR`, `ROLE_SET_SUBREGISTRY` or `ROLE_SET_RESOLVER` at the root of those registries.

## 5. DAppNode packages

### 5.1 Shape
- Namespace registries `Rdnp` and `Rpub` live under the tree root `R`. Their root roles start with Blossom's Safe and move to DAppNode at handover.
- A **package** is a name in `Rdnp`/`Rpub` (for example `prysm`). Its token owner is the package admin. Its entry points at a **versions registry** `Vpkg` (a `PermissionedRegistry`) and at the package's resolver `Pres` (a `FixedPermissionedResolver` clone).
- A **version** is a name in `Vpkg` with label `v<major>-<minor>-<patch>` (unchanged naming rules). A **tag** is a name in `Vpkg` whose label is a tag (`latest`, `quickbeam`, …; tags never look like versions, unchanged rule).
- Package, version and tag records (contenthash, texts) live in `Pres`.

### 5.2 `PackageController` (one per namespace registry)
Holds only the root roles it uses (ruling R5): `REGISTRAR` and `UNREGISTER` on its namespace registry (`Rdnp`/`Rpub`), `REGISTRAR` on each `Vpkg`, and `SET_CONTENTHASH` and `SET_TEXT` on each `Pres`, with no admin bits, so it can never grant a role to anyone. Package tokens carry only `CAN_TRANSFER_ADMIN`. Nobody else holds roles on `Vpkg` or `Pres`. Cost: `setParent`/`setURI` are unavailable on these registries for good. No owner, no upgrade. Its own small access list:
- `namespaceAdmins` (Safe → DAppNode): may `createPackage` (unless adding is opened to anyone), `recoverPackage`, set namespace texts, hand the role on.
- Per package: `admin` = the ERC-1155 token owner of the package name (token transfer moves it); `publishers` = a set stored in the controller (no 15-holder cap); `recoverable` flag (starts true).

Functions:
- `createPackage(name, admin, publishers[])` — registers `name` in the namespace registry to `admin` with subregistry `Vpkg`, resolver `Pres`, and only the token's transfer roles (no `SET_SUBREGISTRY`/`SET_RESOLVER`/`UNREGISTER`), so nobody can repoint a package's versions.
- `publish`/`publishBatch(package, version, contenthash)` — admin or publisher. Registers the version label in `Vpkg` (resolver `Pres`, no roles to anyone), writes its contenthash. Reverts if the label exists.
- `setTag(package, tag, version)` — copies the version's contenthash to the tag name, records `version` text. `latest` also sets the package name's own contenthash.
- `setText`, `setVersionText`, `setTagText` — admin or publisher (versions' texts stay editable for `security` notices; their contenthash never).
- `addPublisher`/`removePublisher` — package admin.
- `recoverPackage(name, newAdmin)` — namespace admin, only while `recoverable`. Unregisters the package name and re-registers it to `newAdmin` with the **same** `Vpkg` and `Pres` (published versions untouched), clears its publishers. Emits `PackageRecovered`.
- `emancipate(name)` — package admin. Sets `recoverable = false` forever.

Who can change what a published version resolves to: nobody on L2 (only the controller holds the roles, and it never rewrites a version). Above L2, whoever controls the L1 name `dappnode.blossomlabs.eth` (its resolver/config) can repoint the whole tree — Blossom until handover, then DAppNode (decided earlier); the root registry `R` is created with its root roles renounced after `dnp`/`public` are registered.

### 5.3 Recovery, concretely
Package admin loses their key → a namespace admin calls `recoverPackage(prysm, newAdmin)`. The new admin owns a fresh token, re-adds publishers, and carries on; every published version and tag stays. An emancipated package can't be recovered; its admin is on their own.

### 5.4 Import and mirror
The APM importer and the copy bot keep their behaviour and checks; only the executor's target changes from `PackageRegistry`/`PackageRepo` calls to `PackageController.createPackage` / `publishBatch` / `setTag`. The byte-for-byte fork verification stays.

## 6. Durin-style names

### 6.1 Shape
An app owning `example.eth` creates a tree root `E` with the factory. Each user name (`alice`) is a token in `E` owned by the user, whose entry points at the user's own `FixedPermissionedResolver` clone (ENSv2's per-account resolver pattern). Deeper names use subregistries exactly as ENSv2 does.

### 6.2 Roles (`NamesController`, one per tree)
Same pattern as packages: a controller holds the tree registry's root roles and the record admin roles on each user resolver clone; the app holds an `appAdmins` list on the controller.
- User (token owner) can set any of their records, change their resolver, and create deeper names (subregistry roles on their token).
- While the name is not emancipated, the app may recover it (`recoverName`: re-register to a new owner, same resolver) and may change its records through the controller (decided earlier: "if a subname is disconnected from the name, the name owner shouldn't be able to change the subname records" — so while connected, it can).
- `emancipate(name)` by the user: the app loses both powers for that name forever.
- An app that wants Durin's current behaviour (app can't touch users' records) emancipates every name at issue time (`issue(..., emancipated=true)`).


## 7. L1 resolver: `UnruggableEnsResolver`

Replaces `UnruggableDurinResolver` and `UnruggablePackageResolver` (neither deployed). Keeps, unchanged in meaning: §7.1 configs (now `{chainKey, rootRegistry, wildcard, verifier}`), the walk to the nearest config, wildcard rules, verifier escape hatch, per-name gateway URLs, emergency overrides with ENSv2-path and holder-path authorisation, setter re-checks, no owner/upgrade/signer/`ecrecover`, the ERC-7996 behaviour.

### 7.1 What a lookup proves (one `GatewayRequest`)
For `name = l_k … l_1 . <configured name>`. The config also stores the tree's **L2 base name** (the name its records are keyed under on L2, e.g. `dappnode.blossomlabs.eth`); the resolver computes L2 namehashes as `l_k…l_1 . <base name>`, so the same tree can be served under another L1 name (e.g. `dnp.dappnode.eth` after handover) or a testnet name. Records for the configured name itself come from the tree's apex resolver (an optional field of the tree root, set by the controller). (My calls.)
1. Start at `rootRegistry`. For each label from `l_1` down: read the `Entry` keyed by `LibLabel.withVersion(labelhash, 0)` (labelhash with its low 32 bits zeroed; pinned by `EnsV2Layout` tests) in the current registry (`_entries` mapping; `subregistry`, `resolver`, `expiry`, `eacVersionId`, `tokenVersionId` packed as in the vendored source); remember the deepest non-zero `resolver`; continue into `subregistry`. Stop when a label has no entry or no subregistry.
2. The deepest resolver found (ENSv2's own rule: the closest resolver serves the name, inherited by descendants without their own) is `res`.
3. In `res`: read `_versions[node]`; then the requested fields of `_records[node][version]` (`contenthash`, `texts[key]`, `addresses[coinType]`, `abis`…).
4. Entries with `expiry` ≤ the L1 `block.timestamp` count as absent. (My call: L2 has no proven clock here; L1 time is within minutes of L2 time and names are registered with max expiry anyway.)
5. Aliases are ruled out at the source: `FixedPermissionedResolver` also removes `setAlias` (ENSv2's `getAlias` checks every suffix, which a proof would have to follow). (My call.)
The walk depth is bounded by the number of labels below the configured name (cap: 8, my call), so a request's size is bounded.

### 7.2 Holder path for overrides
Proves, in the same tree, the ERC-1155 owner of the name's token (`ERC1155Singleton._owners[tokenId]`, with `tokenId` built from the labelhash and `tokenVersionId` exactly as `_constructTokenId` does) and requires it equals `msg.sender`. Same freshness gap as today, documented.

### 7.3 Packages through the generic resolver
`v3-0-29.prysm.dnp.dappnode.blossomlabs.eth` is just a name in the tree; the package-specific parsing (version label shape, bare package → `latest`) moves to the controller and to records: the package name's own contenthash is kept equal to `latest`'s by `setTag(…, "latest", …)`, so no special L1 logic is needed. (My call.)

## 8. Migrating official Durin `L2Registry` trees (decided)
The L1 resolver reads only ENSv2 trees. Existing Durin users move with `migrate/durin.ts` (TypeScript, dry-run by default).

### 8.1 Official-registry gate (decided, user: "there is only one official durin contract, you should check that this is the one used before migrating, fail otherwise")
The tool refuses to run, and the `DurinMigrator` contract reverts, unless all of these hold for the source registry on Arbitrum One:
1. Its runtime code is exactly the EIP-1167 minimal proxy pointing at `registryImplementation()` of the official Durin `L2RegistryFactory` `0xDddddDdDDD8Aa1f237b4fa0669cb46892346d22d` (the implementation address is read from the factory, not hard-coded).
2. The factory emitted `RegistryDeployed(name, admin, registry)` for it (proves it was created by the factory, not a look-alike clone).
3. Its `baseNode` is the namehash of the L1 name being migrated, and the caller controls that L1 name in ENSv2 (same "could already redirect" check the resolver uses).
Anything else (forks, modified Durin, hand-deployed `L2Registry` copies, other chains): fail with the reason.

### 8.2 What it does
1. Snapshot every subname, holder and record (including nested subnodes and the base name's own records) from the official registry at a fixed L2 block.
2. Through a `DurinMigrator` contract, create the ENSv2 tree (`NamesController`, root registry, one resolver clone per holder name, subregistries for nested names) and write every name and record in batches. The migrator holds roles only inside each batch and ends holding none; holders get the §6.2 roles, the app gets `appAdmins` on the controller, and names are created **not** emancipated unless the app passes `--emancipate-all` (Durin's current behaviour, where the app can't touch users' records). The base name's own records go into the apex resolver.
3. Verify on an Arbitrum fork that every name, holder and record matches the snapshot byte for byte before the live run; refuse to run live if the source registry changed since the snapshot block.
4. The app then calls `setConfig` on L1 for its name with the new root and base name, and stops writing to the old registry.

### 8.3 Keeping registrars working
Apps' existing `L2Registrar` contracts call `L2Registry.createSubnode` / `setAddr` / `setText` on a fixed registry address. We ship `DurinCompatRegistry`: a small contract with Durin's registrar-facing functions that issues names through the app's `NamesController`. The app redeploys its registrar pointed at it (registrar code unchanged) and adds it as a registrar on the controller. (My call; a full registrar system stays a non-goal.)
## 9. What else changes
- **Reviews** (agent-reviews spec): unchanged (keyed by contenthash). The reviewer's "find the release" step walks the L2 tree instead of calling `repoByLabel`/`getByVersion`.
- **Entmoot app**: name pages read the new tree; the package page gains "Recoverable by DAppNode" / "Emancipated" status from roles.
- **Deleted before deploy**: `PackageRegistry`, `PackageRepo`, `PackageRegistryFactory`, `UnruggablePackageResolver` and their deploy scripts. `UnruggableDurinResolver`'s Durin read path (replaced by `UnruggableEnsResolver`; its config, override, wildcard and verifier logic and their tests carry over). Their reviewed behaviours (naming rules, immutability, imports, text records, `quickbeam` convention) carry over.

## 10. Testing
- Role and recovery behaviour against the vendored ENSv2 source, one test per rule in §4.2, §5.3, §6.2 (recover, emancipate then fail to recover, publisher removal, version immutability under every role holder including the namespace root and a recovered admin).
- `FixedPermissionedResolver` differs from upstream only in the upgrade lines (diff test).
- L1 resolver: local GatewayVM tests for every walk shape (inherited resolver, deep subregistries, missing entry, expired entry, alias, depth cap), then e2e with a real gateway, then a mainnet+Arbitrum fork test like the existing ones.
- Migration: the official-registry gate rejects a look-alike clone, a non-factory deployment and a wrong `baseNode`; fork test migrating a real official Durin registry from Arbitrum One, byte-for-byte checked; a stock Durin `L2Registrar` issuing names through `DurinCompatRegistry`.
- APM import dry run on a fork, verified byte for byte against APM (unchanged requirement).

## 11. Decided vs. left to the builder
Decided (user): ENSv2 `PermissionedRegistry` on L2 (path A); recovery by default, emancipation as opt-out; migrate official Durin registries only (checked against the official factory), one unified ENSv2 read path on L1; immutable versions; reviews unchanged.
My calls (marked above): `DurinCompatRegistry` so stock Durin registrars keep working; names migrate non-emancipated unless `--emancipate-all`; controllers hold the registries' root roles and mediate recovery/emancipation per name (ENSv2 can't do it per name); publishers stored in the controller (no 15-holder cap); root registry `R` renounced after setup; resolver-per-package; tag mirrors version contenthash; `setAlias` removed; L2 base name stored in config so a tree can be served under other L1 names; apex resolver for the configured name; expiry checked against L1 time; walk depth cap 8; package name's contenthash = `latest`.
Left to the builder: exact packing offsets of `Entry` and `Record` fields (derive from the vendored source and pin with `vm.load` tests); batching sizes; factory event shapes; whether `LabelStore` is shared or per tree.
