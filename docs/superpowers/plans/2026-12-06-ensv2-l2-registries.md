# ENSv2 registries on L2 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the custom L2 package contracts and the Durin-only L1 read path with ENSv2 registries on Arbitrum (packages and Durin-style names), one admin-less L1 resolver that proves ENSv2 trees, and a migration path for official Durin registries.

**Architecture:** On Arbitrum: stock ENSv2 `PermissionedRegistry`s, a non-upgradeable `FixedPermissionedResolver`, an ownerless `L2NamesFactory`, and two controllers (`PackageController`, `NamesController`) that alone hold the registries' root roles and mediate publishing, recovery and emancipation. On Ethereum: `UnruggableEnsResolver`, a port of `UnruggableDurinResolver` (configs, overrides, wildcard, verifier escape hatch, gateway URLs, ENSv2 auth) whose read path walks ENSv2 registries with Unruggable storage proofs. Durin users move with a gated migrator plus a registrar-compat contract.

**Tech Stack:** Solidity 0.8.28 / Foundry (vendored `contracts-v2`, Unruggable gateways, Durin), TypeScript (viem, vitest, bun), anvil.

**Spec:** `docs/superpowers/specs/2026-12-06-ensv2-l2-registries-design.md` (approved 2026-12-06). Background: `2026-12-05-unruggable-durin-design.md` §7 (config/override semantics that carry over), `2026-12-05-dappnode-packages-design.md` (naming rules, import), `2026-12-06-agent-reviews-design.md` (reviews, unchanged).

**Branch:** `feat/ensv2-l2`, created from `feat/reviews` (it already holds the reviewer whose release lookup Task 8 retargets). The held reviews Task 9 resumes on this branch after Task 8.

## Global Constraints

- TypeScript only for scripts, tools and tests: never write `.mjs`, `.cjs` or `.js`.
- No upgradeable contract in the trust path: no UUPS, no proxy admin, no owner that can change code. Clones (EIP-1167) of fixed implementations only.
- No `ecrecover`, no signatures for authorisation: `msg.sender` and ENSv2 roles only.
- Use ENSv2's `PermissionedRegistry` unmodified, from the vendored `@ensv2/` (contracts/lib/contracts-v2, current pinned commit).
- On every namespace/user/versions registry, the only holder of `ROLE_REGISTRAR`, `ROLE_UNREGISTER`, `ROLE_SET_SUBREGISTRY`, `ROLE_SET_RESOLVER` (and their `_ADMIN` bits) at `ROOT_RESOURCE` is the tree's controller. The only holder of record roles on package resolvers (`Pres`) is the `PackageController`.
- A published version's contenthash can never change, by anyone, including the namespace admin and a recovered package admin.
- L2 names are registered with expiry `type(uint64).max`.
- L1 walk depth cap: 8 labels below the configured name.
- Official Durin factory (Arbitrum One): `0xDddddDdDDD8Aa1f237b4fa0669cb46892346d22d`; the implementation address is read from `registryImplementation()`, never hard-coded.
- Version labels `v<major>-<minor>-<patch>`; tags never look like versions; `quickbeam` is a tag convention (unchanged from the packages spec).
- Never broadcast to a live network; deploy scripts are dry-run only. Never print RPC URLs or keys; reuse `redact` from `gateway/app.ts`. Keys come from key-file paths.
- No attribution lines in commits.

## Review Focus

1. **Version immutability under every role holder** — a namespace admin, a recovered admin, a publisher, or anyone calling ENSv2 functions directly on `Vpkg`/`Pres`/the namespace registry must not be able to change a published version's contenthash or repoint the package. Expected: all revert. Test owner: Task 3 (`test_immutable_*` matrix).
2. **Proof answer equals ENSv2's own answer** — for every name shape (inherited resolver, deep subregistry, missing label, unregistered/re-registered, expired-by-L1-time), the L1 resolver's answer equals what walking the L2 registries and calling the resolver directly returns. Test owner: Task 5 (`equivalence` fuzz over a fixture tree) and Task 7 e2e.
3. **Holder path after recovery** — after `recoverPackage`/`recoverName` (tokenVersionId bumps), the old holder's proof must fail and the new holder's must pass. Test owner: Task 6.
4. **Migration gate false accepts** — a clone of the official implementation deployed by another factory, a registry from the official factory under a different base name, a non-proxy copy of the bytecode: all rejected with a reason. Test owner: Task 9.
5. **Root-role leakage** — after any controller action (create, recover, emancipate, issue, migrate batch), no account other than the controller holds root roles on the registries it manages, and the migrator holds nothing at the end. Test owner: Tasks 3, 4, 9 (`assertNoForeignRootRoles` helper from Task 2).

---

### Task 1: `FixedPermissionedResolver` and pinned L2 storage layout

**Files:**
- Create: `contracts/src/l2/FixedPermissionedResolver.sol`, `contracts/src/l2/EnsV2Layout.sol`
- Test: `contracts/test/l2/FixedPermissionedResolver.t.sol`, `contracts/test/l2/EnsV2Layout.t.sol`

**Interfaces:**
- Produces: `FixedPermissionedResolver` — `PermissionedResolver`'s code with `UUPSUpgradeable` (inheritance, `__UUPSUpgradeable_init`, `_authorizeUpgrade`, interface id) removed and `setAlias` removed (reverts not needed: function absent); same constructor `(address namer)`, same `initialize(address admin, uint256 roleBitmap, bytes[] setters)`, same storage layout. Implemented as a copy under `src/l2/` with a header naming the upstream commit.
- Produces: `library EnsV2Layout` — constants for the slots the L1 request reads: `PermissionedRegistry._entries` slot and the word/offset/width of `subregistry`, `resolver`, `expiry`, `eacVersionId`, `tokenVersionId` inside `Entry`; `ERC1155Singleton._owners` slot; `PermissionedResolver._versions` and `_records` slots and the `Record` member offsets (`contenthash`, `texts`, `addresses`, `abis`).

- [ ] **Step 1: failing tests**
  - `test_diffAgainstUpstream`: reads both sources with `vm.readFile` and asserts the only differing lines are the removed upgrade and alias lines (compare against a checked-in allowlist of removed line fragments).
  - `test_noUpgrade`: `supportsInterface(type(UUPSUpgradeable).interfaceId) == false`; a low-level call to `upgradeToAndCall` reverts (no such function).
  - `test_noSetAlias`: low-level call with `setAlias` selector reverts.
  - `test_layout_*`: deploy a `PermissionedRegistry` and a clone, register/set values, and assert each `EnsV2Layout` constant with `vm.load` returns the expected packed value (one test per field).
- [ ] **Step 2:** `cd contracts && forge test --match-path 'test/l2/*'` → FAIL (missing contracts).
- [ ] **Step 3:** implement both files.
- [ ] **Step 4:** same command → PASS.
- [ ] **Step 5:** commit `feat(l2): non-upgradeable PermissionedResolver and pinned ENSv2 layout`.

### Task 2: `L2NamesFactory` and role test helpers

**Files:**
- Create: `contracts/src/l2/L2NamesFactory.sol`, `contracts/test/l2/helpers/RoleAsserts.sol`
- Test: `contracts/test/l2/L2NamesFactory.t.sol`

**Interfaces:**
- Consumes: Task 1 `FixedPermissionedResolver`.
- Produces: `L2NamesFactory(ILabelStore labelStore, address resolverImplementation)` (no owner). `newRegistry(address rootAccount, uint256 rootRoles) returns (PermissionedRegistry)`; `newResolver(address admin, uint256 roleBitmap, bytes[] setters) returns (FixedPermissionedResolver)` (EIP-1167 clone + `initialize`). Events `RegistryCreated(address registry, address root)`, `ResolverCreated(address resolver, address admin)`.
- Produces: `RoleAsserts.assertNoForeignRootRoles(IEnhancedAccessControl reg, address[] allowed)` — enumerates role holders via EAC's assignee counts/events and fails if anyone outside `allowed` holds any root role.

- [ ] **Step 1: failing tests** — `test_newRegistry_rootRolesOnlyToRoot`, `test_newResolver_isCloneAndInitialised`, `test_newResolver_cannotReinitialise`, `test_factoryHasNoOwner` (no `owner()` selector), `test_events`.
- [ ] **Step 2:** `forge test --match-contract L2NamesFactory` → FAIL.
- [ ] **Step 3:** implement. One shared `LabelStore` per factory (builder's call recorded in the spec's "left to the builder").
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** commit `feat(l2): ownerless names factory`.

### Task 3: `PackageController`

**Files:**
- Create: `contracts/src/l2/PackageController.sol`, `contracts/src/l2/PackageLabels.sol` (moved naming rules)
- Test: `contracts/test/l2/PackageController.t.sol`

**Interfaces:**
- Consumes: Tasks 1–2. Naming rules: port `contracts/src/packages/PackageNames.sol` (version label, tag, package label validation) into `PackageLabels.sol` unchanged.
- Produces (spec §5.2): `constructor(L2NamesFactory factory, bytes baseName /* DNS-encoded, e.g. dnp.dappnode.blossomlabs.eth */, address[] namespaceAdmins)` — creates the namespace registry with the controller as sole root. Functions: `createPackage(string name, address admin, address[] publishers)`, `publish(string pkg, string version, bytes contenthash)`, `publishBatch(string pkg, VersionInput[] versions)`, `setTag(string pkg, string tag, string version)`, `setText(string pkg, string key, string value)`, `setVersionText(string pkg, string version, string key, string value)`, `setTagText(string pkg, string tag, string key, string value)`, `addPublisher/removePublisher(string pkg, address)`, `recoverPackage(string pkg, address newAdmin)`, `emancipate(string pkg)`, `setNamespaceText(string key, string value)`, `setNamespaceAdmin(address, bool)`, `setOpenAdding(bool)`, views `registry()`, `packageOf(string) returns (PermissionedRegistry versions, FixedPermissionedResolver res, address admin, bool recoverable)`, `isPublisher(string, address)`, `versionCount(string)`, `versionAt(string, uint256)`. Events: `PackageCreated`, `VersionPublished`, `TagSet`, `PublisherSet`, `PackageRecovered(string pkg, address oldAdmin, address newAdmin)`, `PackageEmancipated`.
- Records are keyed by namehash of `label(s) . baseName`. `setTag(…, "latest", v)` also writes the package name's contenthash.

- [ ] **Step 1: failing tests**
  - Happy paths: create, publish, batch publish (chunk of 64), tags incl. `latest` → package contenthash, texts at package/version/tag level, publishers add/remove, admin = token owner (transfer moves admin).
  - Naming: rejects bad version/tag/package labels (port the existing `PackageNames.t.sol` cases).
  - `test_immutable_*` matrix (Review Focus 1): republish same version reverts; namespace admin, publisher, recovered admin, and direct ENSv2 calls (`setContenthash` on `Pres`, `register`/`unregister`/`setResolver`/`setSubregistry` on `Vpkg` and on the namespace registry) all revert or leave the contenthash unchanged.
  - Recovery: `recoverPackage` keeps `Vpkg`/`Pres` and every version/tag; new admin is token owner; publishers cleared; old admin can't publish; emits event. Emancipated → `recoverPackage` reverts. Only admin can emancipate; irreversible.
  - `assertNoForeignRootRoles` after every action (Review Focus 5).
- [ ] **Step 2:** `forge test --match-contract PackageController` → FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** commit `feat(l2): package controller with recovery and emancipation`.

### Task 4: `NamesController` (Durin-style names)

**Files:**
- Create: `contracts/src/l2/NamesController.sol`
- Test: `contracts/test/l2/NamesController.t.sol`

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces (spec §6.2): `constructor(L2NamesFactory factory, bytes baseName, address[] appAdmins, address apexAdmin)` — creates root registry and an apex resolver (records of the base name itself, writable by `apexAdmin` and the app). `issue(string label, address owner, bytes[] recordSetters, bool emancipated) returns (FixedPermissionedResolver)` (app admins and approved registrars), `setRegistrar(address, bool)`, `recoverName(string label, address newOwner)` (app admin, not emancipated), `emancipate(string label)` (name owner), `setRecordsAsApp(string label, bytes[] setters)` (app admin, not emancipated), views `nameOf(string)`, `apexResolver()`, `registry()`. Users get, on their token: `ROLE_SET_RESOLVER`, `ROLE_SET_SUBREGISTRY`, transfer; full root roles on their own resolver clone except that the controller keeps record admin until emancipation. Events: `NameIssued`, `NameRecovered`, `NameEmancipated`, `RegistrarSet`.
- Nested names: owners create subregistries themselves via the factory (no controller involvement); document in NatSpec.

- [ ] **Step 1: failing tests** — issue/records, user edits own records, app edits while connected, app can't after emancipation, recover (same resolver, new token, old owner loses rights), emancipated → recover reverts, `issue(..., true)` = app never had power, registrar allowlist, `assertNoForeignRootRoles`.
- [ ] **Step 2:** `forge test --match-contract NamesController` → FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** commit `feat(l2): names controller for Durin-style trees`.

### Task 5: `EnsV2Requests` — L1 proof requests for ENSv2 trees

**Files:**
- Create: `contracts/src/EnsV2Requests.sol`
- Test: `contracts/test/EnsV2Requests.t.sol` (local GatewayVM, same pattern as `test/Resolve.t.sol`)

**Interfaces:**
- Consumes: Task 1 `EnsV2Layout`; spec §7.1–7.2.
- Produces: `library EnsV2Requests` — `forRecords(address rootRegistry, bytes labelsBelowConfig /* DNS-encoded l_k…l_1 */, bytes32 l2Node, Query[] qs) returns (GatewayRequest)`; `forHolder(address rootRegistry, bytes labelsBelowConfig) returns (GatewayRequest)`; decode helpers `decodeRecords(bytes[] values, Query[] qs, uint64 l1Now) returns (bytes[] results)` (applies expiry-as-absent with L1 time) and `decodeHolder(bytes[] values, uint64 l1Now) returns (address)`. Reuse `Query`/`RecordRef` types from `ResolverTypes.sol`.
- The walk (spec §7.1 steps 1–4) is the builder's choice of mechanism: one request using VM ops (EVAL_LOOP/conditional pushes) or two chained fetches (walk, then records) — whichever the GatewayVM supports cleanly; record the choice in a NatSpec comment. Depth > 8 reverts `TooDeep`.

- [ ] **Step 1: failing tests** on a fixture tree deployed in-test (Tasks 1–4 contracts): inherited resolver, own resolver, deep subregistries (3 levels), missing label → empty, unregistered → empty, re-registered → new records, `expiry <= l1Now` → empty, depth 9 → `TooDeep`, holder = `_owners[tokenId]` incl. after recovery (tokenVersionId bump), multicall of addr/text/contenthash/ABI.
  - `test_equivalence_fuzz` (Review Focus 2): for random paths over the fixture tree, the decoded result equals walking with `getSubregistry`/`getResolver` and calling the resolver directly on the same chain.
- [ ] **Step 2:** `forge test --match-contract EnsV2Requests` → FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** commit `feat: ENSv2 tree proof requests`.

### Task 6: `UnruggableEnsResolver`

**Files:**
- Create: `contracts/src/UnruggableEnsResolver.sol` (port of `UnruggableDurinResolver.sol`)
- Modify: `contracts/src/ResolverTypes.sol` (config struct)
- Delete: `contracts/src/UnruggableDurinResolver.sol`, `contracts/src/DurinRequests.sol` (after the port's tests pass)
- Test: port `contracts/test/{Config,Resolve,Overrides,ENSv2Auth}.t.sol` to the new resolver; add `contracts/test/HolderAfterRecovery.t.sol`

**Interfaces:**
- Consumes: Task 5.
- Produces: same external API as `UnruggableDurinResolver` except `setConfig(bytes name, uint256 chainKey, address rootRegistry, bytes l2BaseName, bool wildcard, address verifier)` and `Config { chainKey, rootRegistry, l2BaseName, wildcard, verifier, setter }`. Node rewriting: L2 node = namehash(`labelsBelowConfig . l2BaseName`). Records for the configured name itself come from the apex resolver path (rootRegistry's apex — read via the controller-written slot or a config field; builder's call, documented). Everything else (overrides incl. holder path via `forHolder`, precedence, renewal, setter re-checks, generations, gateway URLs, ERC-7996, `supportsFeature` false, no owner) behaves exactly as today.

- [ ] **Step 1: failing tests** — the ported suites (renamed to the new contract and config), `test_l2BaseName_rewrite` (same tree served under two L1 names), holder path after recovery (Review Focus 3: old holder rejected, new accepted).
- [ ] **Step 2:** `forge test` → FAIL (new contract missing).
- [ ] **Step 3:** implement; delete the Durin read path files; `forge build` clean.
- [ ] **Step 4:** `cd contracts && forge test --no-match-contract DeployFork` → PASS.
- [ ] **Step 5:** commit `feat: UnruggableEnsResolver reads ENSv2 trees`.

### Task 7: End-to-end with a real gateway

**Files:**
- Modify: `test/e2e/setup.ts`, `test/e2e/resolve.test.ts`, `test/e2e/holder.test.ts`, `test/e2e/packages.test.ts`; `contracts/test/helpers/E2EArtifacts.sol` (artifacts for new contracts); `test/mainnet/arbitrum-fork.test.ts`, `test/mainnet/packages-fork.test.ts`

**Interfaces:**
- Consumes: Tasks 1–6.
- Fixture: anvil L2 with a `PackageController` tree (incl. `mev-boost` in both `dnp` and `public`) and a `NamesController` tree; L1 with ENSv2 + `UnruggableEnsResolver`; real Unruggable gateway; lookups through `UniversalResolverV2`.

- [ ] **Step 1: failing tests** — every e2e case that exists today, re-targeted; plus: version name, `latest` and bare package name return the same contenthash; recovery then lookups unchanged; holder override by new owner after recovery; ENSIP-26 text records on package name.
- [ ] **Step 2:** `bun run test:e2e` → FAIL.
- [ ] **Step 3:** update fixtures/tests (and the mainnet fork tests: deploy the new L2 stack on an Arbitrum fork; Durin case moves to Task 9).
- [ ] **Step 4:** `bun run test:e2e` → PASS; `bun run test:mainnet` → PASS with `RPC_URL_*` set, skips with a message otherwise.
- [ ] **Step 5:** commit `test: e2e and fork tests on ENSv2 trees`.

### Task 8: Retarget mirror and reviewer; remove old package stack; deploy scripts

**Files:**
- Modify: `mirror/execute.ts`, `mirror/arb.ts`, `mirror/handover.ts`, `mirror/types.ts`, `test/mirror/*`; `agents/reviewer/resolve.ts`, `test/agents/reviewer/app.test.ts`
- Create: `contracts/script/DeployL2Names.s.sol`, `contracts/script/l2names.json`; replace `DeployPackages.s.sol`/`DeployPackageResolver.s.sol`/`DeployResolver.s.sol` with `DeployEnsResolver.s.sol`
- Delete: `contracts/src/packages/*`, `contracts/test/packages/*`, `contracts/script/{DeployPackages,DeployPackageResolver}.s.sol`, `contracts/script/packages.json`

**Interfaces:**
- Mirror executor (spec §5.4): `createPackage` / `publishBatch` / `setTag` on `PackageController`; `verify` reads contenthash per version via the controller's `packageOf` + resolver and keeps the byte-for-byte check; handover = `setNamespaceAdmin` batch. Behaviour and CLI flags unchanged.
- Reviewer: `resolveName` walks `namespace registry → Vpkg → Pres.contenthash(node)` (or `PackageController.packageOf`); `releaseHistory` uses `versionCount`/`versionAt`. Request-path read budget stays ≤ 4 calls.
- `DeployL2Names.s.sol` (dry-run only): factory, resolver implementation, root `R`, `dnp`/`public` controllers registered under `R`, then renounce `R`'s root roles; writes `deployments/arbitrum.l2names[.dryrun].json`. `DeployEnsResolver.s.sol`: verifier table as before.

- [ ] **Step 1: failing tests** — mirror tests and reviewer app tests re-targeted (fork import dry run verified byte for byte against APM stays); `test_deployL2Names_rRenounced`.
- [ ] **Step 2:** `bun run test:mirror && bun run test:agents && cd contracts && forge test` → FAIL.
- [ ] **Step 3:** implement; delete the old stack; `rg -n "PackageRegistry|PackageRepo|UnruggablePackageResolver|UnruggableDurinResolver"` returns only docs.
- [ ] **Step 4:** all three suites → PASS.
- [ ] **Step 5:** commit `refactor: mirror, reviewer and deploy scripts on ENSv2 trees; remove old package stack`.

### Task 9: Durin migration with the official-registry gate

**Files:**
- Create: `contracts/src/l2/DurinMigrator.sol`, `migrate/durin.ts`, `migrate/snapshot.ts`, `migrate/gate.ts`
- Test: `contracts/test/l2/DurinMigrator.t.sol`, `test/migrate/durin.test.ts`, `test/mainnet/durin-migrate-fork.test.ts`; add `test:migrate` script and `vitest.migrate.config.ts`

**Interfaces:**
- Gate (spec §8.1). On-chain in `DurinMigrator.start`: runtime code equals the EIP-1167 bytes for `IL2RegistryFactory(OFFICIAL).registryImplementation()`, and `source.baseNode() == namehash(baseName)`. Off-chain in `gate.ts` (the tool refuses before sending anything): the same two checks, plus a `RegistryDeployed` log from the official factory naming the registry, plus the caller being authorised for the L1 name by the ENSv2 "could redirect" check on L1. (A contract can't read past logs, so the factory-event check is off-chain only; documented in the migrator's NatSpec.)
- `DurinMigrator`: `start(L2Registry source, bytes baseName, address[] appAdmins, bool emancipateAll) returns (NamesController)`; `migrateBatch(NamesController, Item[] items)` (label, owner, record setters, nested parent); `finish(NamesController)` → migrator renounces everything (Review Focus 5).
- `durin.ts` CLI: `snapshot --registry <addr> --block <n>`, `plan`, `fork-verify`, `migrate --live --yes` (requires a passing fork-verify for the same snapshot and an unchanged source since the snapshot block). Dry-run default.

- [ ] **Step 1: failing tests** — gate rejects: clone of official implementation from another factory (off-chain), non-proxy bytecode copy, wrong `baseNode`, other chain id; accepts an official registry. Migrator: names, owners, records (incl. nested and base-name records → apex) byte-for-byte; `emancipateAll`; migrator holds no roles after `finish`; live refused when source changed.
  - Fork test: snapshot a real official Durin registry on Arbitrum One (pick one from `RegistryDeployed` logs with ≥ 3 subnames), migrate on the fork, compare every record.
- [ ] **Step 2:** `bun run test:migrate && cd contracts && forge test --match-contract DurinMigrator` → FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** → PASS (fork test skips with a message without `RPC_URL_ARB`).
- [ ] **Step 5:** commit `feat(migrate): gated migration of official Durin registries`.

### Task 10: `DurinCompatRegistry`

**Files:**
- Create: `contracts/src/l2/DurinCompatRegistry.sol`
- Test: `contracts/test/l2/DurinCompatRegistry.t.sol`

**Interfaces:**
- Produces (spec §8.3): Durin's registrar-facing subset — `baseNode()`, `createSubnode(bytes32 node, string label, address owner, bytes[] data)`, `makeNode`, `owner(bytes32)`, `setAddr`/`setText`/`setContenthash` as Durin's `L2Resolver` exposes them to registrars — implemented by calling `NamesController.issue` / `setRecordsAsApp`. Constructor `(NamesController)`. It must be an approved registrar on the controller.
- [ ] **Step 1: failing test** — deploy Durin's stock `L2Registrar` example (`@durin/examples`) pointed at `DurinCompatRegistry`; `register(label, owner)` issues an ENSv2 name with the same records Durin would set; unauthorised callers revert.
- [ ] **Step 2:** `forge test --match-contract DurinCompatRegistry` → FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** commit `feat(l2): Durin registrar compatibility`.

After Task 10: resume reviews plan Task 9 (`docs/superpowers/plans/2026-12-06-agent-reviews.md`) on this branch against the new `PackageController`, then the final whole-branch review covering both plans' deferred minors.
