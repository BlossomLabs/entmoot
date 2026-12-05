# DAppNode Packages on ENS — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Package contracts on Arbitrum (adapted from DAppNode's 2022 DPM), an admin-less L1 resolver that serves them as ENS names with storage proofs, and a TypeScript importer/mirror that copies APM into them.

**Architecture:** `PackageRegistryFactory` deploys non-upgradeable EIP-1167 clones of `PackageRegistry` (one per namespace), which clones `PackageRepo` (one per package). `UnruggablePackageResolver` on L1 parses `<label>.<package>.<namespace>.<parent…>`, reads the registry and repo storage through an Unruggable `GatewayRequest`, and answers `contenthash`/`text`. `mirror/` reads APM on mainnet and writes to Arbitrum.

**Tech Stack:** Solidity 0.8.28 / Foundry (existing `contracts/`), OpenZeppelin v5 upgradeable (`AccessControlEnumerableUpgradeable`, `Initializable`, `Clones`), Unruggable Gateways 1.3.5 (`GatewayFetchTarget`, `GatewayFetcher`), ENS `NameCoder`; TypeScript with viem + `multiformats`, Vitest, prool/anvil; Deno for the hosted mirror.

**Spec:** `docs/superpowers/specs/2026-12-05-dappnode-packages-design.md`

## Global Constraints

- All new contracts are non-upgradeable: implementations call `_disableInitializers()` in the constructor; instances are `Clones.clone` + one `initialize`. No proxies, no `upgradeTo`, no `selfdestruct`.
- No function may change or delete a published version, or change a package's repo. There is no `SET_REPO_ROLE`, no `setPackageRepo`, no `addPackage(existingRepo)`.
- No `ecrecover` / ECDSA verification in any contract.
- `UnruggablePackageResolver` has no owner, no setter, no storage writes after construction.
- Names: version label = `"v" + version` with every `.` → `-`; version strings `[0-9a-z.-]`, first char a digit, length 1–60; tags `[a-z0-9-]`, length 1–32, must not start with `v` followed by a digit; package names `[a-z0-9-]`, length 1–63. Default tag `latest`.
- Contenthash: raw ENSIP-7 bytes, must start with `0xe301` (IPFS) or `0xe401` (Swarm), length 6–128.
- Text keys are stored under `keccak256(bytes(key))`; empty value = unset.
- Solidity `^0.8.20`, compiled with the repo's `solc_version = "0.8.28"`, `evm_version = "cancun"`; files under `contracts/src/packages/`, tests under `contracts/test/packages/`.
- Never print RPC URLs (they contain the dRPC key); redact `dkey=` in any logged output. Never broadcast to a live network in tests or tasks; deploy scripts are dry-run only until the user broadcasts.
- Reuse, don't modify, `UnruggableDurinResolver` and its files.

## Review Focus

- Two version strings that map to the same label (`2.0.0-beta.0` then `2.0.0-beta-0`): the second is rejected, the first stays — test in Task 1/2.
- A tag that looks like a version (`v1`, `v2-0`) or `setTag` to a version that doesn't exist: rejected — Task 2.
- Lookups of unknown packages, unknown versions/tags, the namespace itself for `contenthash`, and names with extra labels: empty answers, never a revert — Task 4.
- A package with more versions than fit one Arbitrum transaction (APM `core` has 159): the importer chunks; package creation and later `newVersions` produce the same state as one big call — Tasks 6–7.
- APM data quirks (bare CID, truncated CIDs, `livepeer` created twice, invalid name `telegram-mtpproto.dnp.dappnode.eth`): converted, skipped with a report entry, or read from the ENS-resolved repo — Task 6.

---

### Task 1: `PackageNames` library

**Files:**
- Create: `contracts/src/packages/PackageNames.sol`
- Test: `contracts/test/packages/PackageNames.t.sol`

**Interfaces:**
- Produces:
  - `library PackageNames`
  - `function versionLabel(string memory version) internal pure returns (string memory)` — validates, returns `v…` label; reverts `InvalidVersion(version)`.
  - `function checkTag(string memory tag) internal pure` — reverts `InvalidTag(tag)`.
  - `function checkPackageName(string memory name) internal pure` — reverts `InvalidPackageName(name)`.
  - `function checkContenthash(bytes memory ch) internal pure` — reverts `InvalidContenthash()`.
  - `function labelhash(string memory label) internal pure returns (bytes32)` = `keccak256(bytes(label))`.
  - Errors declared at file level so other contracts and tests import them.

- [ ] **Step 1: Write the failing tests** (`PackageNamesTest`, via a small external harness contract so reverts are catchable)
  - `test_versionLabel`: `"1.0.87"` → `"v1-0-87"`; `"2.0.0-beta.0"` → `"v2-0-0-beta-0"`; `"0"` → `"v0"`.
  - `test_versionLabel_rejects`: `""`, `"v1.0.0"`, `".1"`, `"1.0.0+build"`, `"1.0.0_rc"`, `"1.0.A"`, a 61-char string → `InvalidVersion`.
  - `test_checkTag`: accepts `"latest"`, `"beta"`, `"v"`, `"vx"`, `"stable-2"`; rejects `""`, `"v1"`, `"v2-0"`, `"Latest"`, `"a.b"`, 33 chars → `InvalidTag`.
  - `test_checkPackageName`: accepts `"prysm"`, `"nethermind-xdai"`, 63 chars; rejects `""`, `"telegram-mtpproto.dnp.dappnode.eth"`, `"Geth"`, 64 chars → `InvalidPackageName`.
  - `test_checkContenthash`: accepts `hex"e3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f"` and `hex"e40101fa011b20" ++ 32 bytes`; rejects `hex""`, `hex"e301"`, `hex"e50101"`, a 129-byte value → `InvalidContenthash`.

- [ ] **Step 2:** `cd contracts && forge test --match-path test/packages/PackageNames.t.sol` → FAIL (file missing).
- [ ] **Step 3:** Implement the library (byte loops; no external deps).
- [ ] **Step 4:** Same command → PASS.
- [ ] **Step 5:** Commit `feat(packages): name, tag and contenthash rules`.

---

### Task 2: `PackageRepo`

**Files:**
- Create: `contracts/src/packages/PackageRepo.sol`, `contracts/src/packages/PackageTypes.sol`
- Test: `contracts/test/packages/PackageRepo.t.sol`

**Interfaces:**
- Consumes: `PackageNames` (Task 1).
- Produces (`PackageTypes.sol`): `struct VersionInput { string version; bytes contenthash; }`; errors `VersionExists(string label)`, `UnknownVersion(string version)`, `PackageExists(string name)`, `NoSetStatusRole()`. (Re-initialization uses OZ `InvalidInitialization`.)
- Produces (`PackageRepo`), `contract PackageRepo is Initializable, AccessControlEnumerableUpgradeable`:
  - `bytes32 public constant CREATE_VERSION_ROLE = keccak256("CREATE_VERSION_ROLE");`
  - Storage, declared in this order so slots are fixed (OZ v5 upgradeable state lives in ERC-7201 namespaced slots, so ours start at 0):
    - slot 0 `bytes32[] internal _labels` (labelhashes in publish order)
    - slot 1 `mapping(bytes32 => string) internal _versionOf` (labelhash → original version string)
    - slot 2 `mapping(bytes32 => bytes) internal _contenthashOf` (labelhash → contenthash)
    - slot 3 `mapping(bytes32 => bytes32) internal _tags` (tag labelhash → version labelhash)
    - slot 4 `mapping(bytes32 => string) internal _texts` (keccak(key) → value)
    - slot 5 `address public registry` (the creator)
  - `function initialize(address admin, address publisher, VersionInput[] calldata versions, string calldata latest) external initializer` — grants `DEFAULT_ADMIN_ROLE` to `admin`, `CREATE_VERSION_ROLE` to `publisher` (skip zero addresses), sets `registry = msg.sender`, publishes `versions`, then `setTag("latest", latest)` semantics if `latest` non-empty (no role check inside initialize).
  - `function newVersion(string calldata version, bytes calldata contenthash) external onlyRole(CREATE_VERSION_ROLE)`
  - `function newVersions(VersionInput[] calldata versions) external onlyRole(CREATE_VERSION_ROLE)`
  - `function setTag(string calldata tag, string calldata version) external onlyRole(CREATE_VERSION_ROLE)` — `checkTag`; version must exist (`UnknownVersion`).
  - `function setText(string calldata key, string calldata value) external onlyRole(DEFAULT_ADMIN_ROLE)`
  - Views: `getVersionsCount() returns (uint256)`, `getVersion(uint256 index) returns (string memory version, bytes memory contenthash)`, `getByVersion(string calldata version) returns (bytes memory)`, `getTag(string calldata tag) returns (string memory version, bytes memory contenthash)`, `text(string calldata key) returns (string memory)`.
  - Events: `NewVersion(uint256 indexed index, string version, bytes contenthash)`, `TagSet(string tag, string version)`, `TextChanged(string indexed indexedKey, string key, string value)`.
  - Constructor: `_disableInitializers()`.

- [ ] **Step 1: Write the failing tests** (deploy impl + `Clones.clone`, initialize from the test contract)
  - `test_initializePublishesAndTags`: init with 2 versions and `latest="1.0.1"`; `getVersionsCount()==2`; `getTag("latest")` = (`"1.0.1"`, its contenthash); `registry()==address(this)`.
  - `test_implementationCannotBeInitialized`: calling `initialize` on the implementation reverts `InvalidInitialization`.
  - `test_cloneInitializesOnce`: second `initialize` reverts `InvalidInitialization`.
  - `test_newVersionRole`: non-publisher reverts `AccessControlUnauthorizedAccount`; publisher succeeds.
  - `test_duplicateLabelRejected`: `"2.0.0-beta.0"` then `"2.0.0-beta-0"` → `VersionExists("v2-0-0-beta-0")`; the first's contenthash unchanged.
  - `test_noMutationPath`: assert via `vm.expectRevert` that re-publishing the same version with another contenthash reverts `VersionExists`, and (comment) the ABI has no setter for `_versionOf`/`_contenthashOf`.
  - `test_setTag`: moves `latest` between versions; `"v1"` → `InvalidTag`; unknown version → `UnknownVersion`.
  - `test_texts`: admin sets `description`, `agent-endpoint[mcp]`; non-admin reverts; `setText(key,"")` clears.
  - `test_storageLayout`: after publishing `"1.0.0"` with contenthash `C` and setting text `description="x"`, `vm.load` at `keccak256(abi.encode(labelhash("v1-0-0"), uint256(2)))` holds the bytes-length header of `C` (`C.length*2+1` for >31 bytes), `vm.load(keccak256(abi.encode(labelhash("latest"),3)))` = `labelhash("v1-0-0")`, slot 5 = registry address. This pins the slots Task 4 reads.

- [ ] **Step 2:** `forge test --match-path test/packages/PackageRepo.t.sol` → FAIL.
- [ ] **Step 3:** Implement. `_publish` computes `label = PackageNames.versionLabel(version)`, `h = labelhash(label)`, reverts `VersionExists(label)` if `_contenthashOf[h].length != 0`, checks contenthash, stores, pushes `h`, emits.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(packages): immutable PackageRepo with tags and texts`.

---

### Task 3: `PackageRegistry` and `PackageRegistryFactory`

**Files:**
- Create: `contracts/src/packages/PackageRegistry.sol`, `contracts/src/packages/PackageRegistryFactory.sol`
- Test: `contracts/test/packages/PackageRegistry.t.sol`

**Interfaces:**
- Consumes: `PackageRepo`, `VersionInput`, `PackageNames`.
- Produces (`PackageRegistry is Initializable, AccessControlEnumerableUpgradeable`):
  - Roles: `ADD_PACKAGE_ROLE`, `SET_STATUS_ROLE`, `SET_LIST_ROLE` (`keccak256` of their names), plus `DEFAULT_ADMIN_ROLE`.
  - `struct Package { uint64 flags; address repo; string name; }`
  - Storage in this order: slot 0 `string public registryName`; slot 1 `address public repoImplementation`; slot 2 `uint64 internal _nextIdx`, `uint64 public bytesPerListItem`, `bool public addPackageAnyAddress` (packed); slot 3 `mapping(uint256 => Package) public packages`; slot 4 `mapping(bytes32 => uint256) public packageIdxByName`; slot 5 `bytes public packageList`; slot 6 `mapping(bytes32 => address) public repoByLabel`; slot 7 `mapping(bytes32 => string) internal _texts`.
  - `function initialize(string calldata registryName_, address repoImplementation_, address admin, address adder) external initializer` — admin gets `DEFAULT_ADMIN_ROLE`, `SET_STATUS_ROLE`, `SET_LIST_ROLE`; adder gets `ADD_PACKAGE_ROLE`; `_nextIdx = 1`, `bytesPerListItem = 1`.
  - `function newPackage(string calldata name, address admin, address publisher, uint64 flags) external returns (PackageRepo)`
  - `function newPackageWithVersions(string calldata name, address admin, address publisher, uint64 flags, VersionInput[] calldata versions, string calldata latest) external returns (PackageRepo)`
  - Both: `onlyAddPackageRole` (role or `addPackageAnyAddress`), `checkPackageName`, `REGISTRY_EXISTENT_NAME`-equivalent custom error `PackageExists(name)`, non-zero flags require `SET_STATUS_ROLE` (`NoSetStatusRole()`), clone `repoImplementation`, `initialize`, record in `packages`, `packageIdxByName`, `repoByLabel`.
  - Kept from 2022 unchanged in behavior: `setList`, `setPackageStatus`, `setAddPackageAnyAddress`, `getPackageIdx`, `getPackage`, `getPackageCount`, events `AddPackage`, `UpdateStatus`.
  - `function setText(string calldata key, string calldata value) external onlyRole(DEFAULT_ADMIN_ROLE)`; `function text(string calldata key) external view returns (string memory)`; event `TextChanged` as in Task 2.
- Produces (`PackageRegistryFactory`):
  - `constructor()` deploys `PackageRepo` and `PackageRegistry` implementations; `address public immutable repoImplementation, registryImplementation`.
  - `function deployRegistry(string calldata registryName, address admin, address adder) external returns (PackageRegistry)`; event `RegistryDeployed(string registryName, address registry, address admin)`.

- [ ] **Step 1: Write the failing tests**
  - `test_factoryDeploysInitializedRegistry`: `registryName()=="dnp.dappnode.blossomlabs.eth"`, roles assigned, implementations not initializable.
  - `test_newPackageWithVersions`: creates `prysm` with 3 versions and `latest`; `repoByLabel[labelhash("prysm")]` = repo; repo roles = given admin/publisher; registry holds **no** role on the repo (`getRoleMemberCount` checks).
  - `test_duplicateName`: second `prysm` → `PackageExists`.
  - `test_invalidName`: `"telegram-mtpproto.dnp.dappnode.eth"` → `InvalidPackageName`.
  - `test_flagsNeedStatusRole`, `test_addPackageAnyAddress`, `test_setList`.
  - `test_noRepoSetter`: the 2022 `setPackageRepo` and `addPackage` selectors are absent (low-level call to them reverts with no data).
  - `test_chunkedEqualsSingle`: package A created with 10 versions in one call; package B created with 4 then `newVersions` 6 more; `getVersion(i)` equal for all i and same `latest`.
  - `test_storageLayout`: `vm.load(keccak256(abi.encode(labelhash("prysm"), uint256(6))))` = repo address; text slot 7 as in Task 2.

- [ ] **Step 2:** `forge test --match-path test/packages/PackageRegistry.t.sol` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** → PASS; also `forge test` (whole suite) stays green.
- [ ] **Step 5:** Commit `feat(packages): PackageRegistry and factory (non-upgradeable clones)`.

---

### Task 4: `UnruggablePackageResolver`

**Files:**
- Create: `contracts/src/packages/PackageRequests.sol`, `contracts/src/packages/UnruggablePackageResolver.sol`
- Test: `contracts/test/packages/PackageResolver.t.sol`

**Interfaces:**
- Consumes: slot numbers from Tasks 2–3 (registry slot 6 `repoByLabel`, slot 7 texts; repo slot 2 contenthash, 3 tags, 4 texts).
- Produces:
  - `struct Namespace { string label; address registry; }`
  - `enum NameKind { NONE, NAMESPACE, PACKAGE, VERSION }`
  - `contract UnruggablePackageResolver is GatewayFetchTarget, IExtendedResolver, IERC7996`
  - `constructor(IGatewayVerifier verifier_, Namespace[] memory namespaces_)` — rejects zero verifier/registry, empty or duplicate labels (`InvalidNamespace(uint256 i)`); stores `mapping(bytes32 labelhash => address) public registryOf`.
  - `function parse(bytes calldata name) public view returns (NameKind kind, address registry, bytes32 packageHash, bytes32 labelHash)` — right-most label whose hash is a namespace; 0 labels before → `NAMESPACE`, 1 → `PACKAGE`, 2 → `VERSION`, otherwise or no namespace → `NONE`.
  - `function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory)`
  - `function resolveCallback(bytes[] memory values, uint8 exitCode, bytes memory carry) external pure returns (bytes memory)`
  - `supportsInterface`: `IExtendedResolver`, `IERC7996`, ERC-165. `supportsFeature(bytes4) → false`.
  - `PackageRequests` library: `forNamespace(address registry, Query[] qs)`, `forPackage(address registry, bytes32 packageHash, bytes32 labelHash, Query[] qs)` building `GatewayRequest`s.

**Answers** (single profile or `multicall`):

| name kind | `contenthash` | `text(key)` | `addr`, `addr(coin)`, `ABI` | other selectors |
|---|---|---|---|---|
| NONE | empty, no lookup | empty, no lookup | empty | revert `UnsupportedResolverProfile` |
| NAMESPACE | empty | registry text | empty | revert |
| PACKAGE | `tags[latest]` → contenthash | repo text | empty | revert |
| VERSION | version contenthash, else tag → contenthash | empty | empty | revert |

If no query needs a lookup, answer without `OffchainLookup`.

**Request shape** (`PackageRequests.forPackage`): output 0 = `repoByLabel[packageHash]` read from the registry; `requireNonzero(1)`; `target()` switches to the repo; then per query, in order:
- `contenthash` on VERSION: two outputs — `_contenthashOf[labelHash]` and `_contenthashOf[_tags[labelHash]]` (read tag word, then `follow` it under slot 2). Callback uses the first non-empty.
- `contenthash` on PACKAGE: one output — `_contenthashOf[_tags[labelhash("latest")]]`.
- `text(key)`: one output — `_texts[keccak256(key)]` under slot 4 (repo) or slot 7 (registry, `forNamespace`, no repo hop).
- At most 32 outputs per request (`TooManyRecords`, reuse from `ResolverTypes.sol`).
- Callback: `exitCode == 1` (unknown package) → empty answers for every query.

- [ ] **Step 1: Write the failing tests** (pattern of `contracts/test/Resolve.t.sol`: mock `getLatestContext`/`gatewayURLs`, expect `OffchainLookup`, then call `resolveCallback` with crafted `values`)
  - `test_parse`: `dnp.dappnode.blossomlabs.eth` → NAMESPACE; `prysm.dnp.dappnode.blossomlabs.eth` → PACKAGE; `v1-0-0.prysm.dnp.dappnode.blossomlabs.eth` → VERSION with right hashes; `v1-0-0.prysm.dnp.dappnode.eth` (other parent) → VERSION; `a.v1-0-0.prysm.dnp.x.eth` → NONE; `foo.eth` → NONE; `v1.public.dnp.x.eth` → VERSION in `dnp` with package `public` (right-most wins).
  - `test_noLookupForNone`: `contenthash` on `foo.eth` returns `abi.encode(bytes(""))` without revert.
  - `test_versionLookup_requestShape`: `resolve` reverts `OffchainLookup` whose `callData` decodes to a request targeting the registry; `resolveCallback([repo, ch, ""], 0, carry)` → `abi.encode(ch)`.
  - `test_tagFallback`: callback with values `[repo, "", ch]` → `abi.encode(ch)`.
  - `test_unknownPackage`: callback with `exitCode = 1` → empty contenthash, empty text.
  - `test_packageLatestAndText_multicall`: multicall(`contenthash`, `text("description")`, `addr`) on PACKAGE → three results; `addr` empty.
  - `test_namespaceText`: `text("agent-context")` on NAMESPACE builds `forNamespace`; callback returns the string.
  - `test_unsupportedSelector`: `pubkey(bytes32)` → `UnsupportedResolverProfile`.
  - `test_constructorRejects`: zero verifier, zero registry, duplicate label.
  - `test_interfaces`: ERC-165 / 7996 answers.

- [ ] **Step 2:** `forge test --match-path test/packages/PackageResolver.t.sol` → FAIL.
- [ ] **Step 3:** Implement; reuse `Kind`, `Query`, `UnsupportedResolverProfile`, `TooManyRecords` from `src/ResolverTypes.sol` and copy (don't import) the small decode/wrap helpers from `UnruggableDurinResolver` into the new contract.
- [ ] **Step 4:** → PASS; full `forge test` green.
- [ ] **Step 5:** Commit `feat(packages): admin-less UnruggablePackageResolver`.

---

### Task 5: End-to-end with real proofs

**Files:**
- Modify: `test/e2e/setup.ts` (export `deploy`, `registerEth`, `send` already exist; add artifacts to `abis`: `PackageRegistryFactory`, `PackageRegistry`, `PackageRepo`, `UnruggablePackageResolver`)
- Create: `test/e2e/packages.test.ts`

**Interfaces:**
- Consumes: `launch()` env (SelfVerifier, ENSv2 root/eth, UniversalResolverV2, gateway), Tasks 2–4 ABIs.

- [ ] **Step 1: Write the test** — in `beforeAll`: deploy factory; `deployRegistry("dnp.dappnode.blossomlabs.eth", alice, alice)` and `public…`; create `prysm` in `dnp` with `1.0.0`, `1.0.1` (latest=`1.0.1`) and text `description="Prysm"`; create `mev-boost` in **both** namespaces with different contenthashes; set namespace text `agent-context` on `dnp`; deploy `UnruggablePackageResolver(verifier, [{dnp, reg}, {public, reg}])`; `registerEth("blossomlabs", alice)` returns its user registry; in it register `dappnode` with the package resolver (same `register` call shape as `registerEth`); `commitL2()`.
  Tests (via viem `getEnsText` / `readContract` on UR `resolve` + contenthash decode, `universalResolverAddress: env.ur`):
  - `v1-0-0.prysm.dnp.dappnode.blossomlabs.eth` contenthash = published bytes.
  - `latest.prysm…` and `prysm.dnp…` = `1.0.1`'s; after `setTag("latest","1.0.0")` + `commitL2()` both follow.
  - `mev-boost` differs between `dnp` and `public`.
  - `text(prysm…, "description") == "Prysm"`; `text(dnp…, "agent-context")` set value; `agent-endpoint[mcp]` round-trips.
  - unknown package / version → empty, no error.
- [ ] **Step 2:** `bun run test:e2e` → new file fails before Step 1's deploy code compiles/passes, then PASS; existing e2e files still pass.
- [ ] **Step 3:** Commit `test(packages): end-to-end resolution with storage proofs`.

---

### Task 6: `mirror/` — APM reader, contenthash conversion, planner

**Files:**
- Create: `mirror/contenthash.ts`, `mirror/apm.ts`, `mirror/plan.ts`, `mirror/types.ts`
- Test: `test/mirror/contenthash.test.ts`, `test/mirror/plan.test.ts`, `test/mirror/apm.mainnet.test.ts`
- Modify: `package.json` (add `multiformats`; script `test:mirror` = `vitest run test/mirror --exclude '**/*.mainnet.test.ts'`), `vitest.mainnet.config.ts` include `test/mirror/*.mainnet.test.ts`.

**Interfaces:**
- Produces:
  - `contentURIToContenthash(uri: string): Hex | null` — accepts `/ipfs/<cid>`, `ipfs://<cid>`, bare `<cid>` (v0 or v1), `/bzz/<64 hex>`; returns ENSIP-7 bytes (`0xe301` + CIDv1 bytes; Swarm `0xe40101fa011b20` + hash) or `null`.
  - `type ApmVersion = { version: string; contenthash: Hex | null; rawURI: string; apmId: number }`
  - `type ApmPackage = { namespace: 'dnp' | 'public'; name: string; repo: Address; versions: ApmVersion[]; latest: string }`
  - `readApm(client: PublicClient, opts?: { only?: string[] }): Promise<ApmPackage[]>` — package list from `NewRepo` events of the two registries (§4 addresses), deduped by name, repo taken from `getEnsAddress("<name>.<dnp|public>.dappnode.eth")`; skips `apm-registry`, `apm-enssub`, `apm-repo`; version string `${a}.${b}.${c}`; `latest` from `getLatest()`.
  - `type Action = { kind: 'create'; ns; name; versions: VersionInput[]; latest } | { kind: 'append'; ns; name; versions: VersionInput[] } | { kind: 'tag'; ns; name; latest }`
  - `type Skip = { ns; name; version?: string; reason: string }`
  - `planSync(apm: ApmPackage[], arb: Map<string, { versions: Set<string>; latest: string }>, chunk: number): { actions: Action[]; skips: Skip[] }` — key `${ns}/${name}`; invalid names and unconvertible URIs become `Skip`s; versions chunked so no action carries more than `chunk`; a new package with N > chunk versions = one `create` + `append`s; `tag` only when `latest` differs; idempotent (second plan over the result state is empty).

- [ ] **Step 1: Write the failing tests**
  - contenthash: `"/ipfs/QmRAQB6YaCyidP37UdDnjFY5vQuiBrcqdyoW1CuDgwxkD"`, `"ipfs://QmRAQB…"` and the bare CID all → `0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f`; a CIDv1 `bafy…` → `0xe301` + its bytes; `/bzz/` + 64 hex → Swarm bytes; truncated `"/ipfs/QmPnJBoKy2NiLk9dNsFSmDh7CN46i"`, `"/ipfs/QmUsr5QakLqxmmjAC88Xg2UfWPMBydQKEtADjWAhgqsVn"`, a value with a trailing `ª`, and `""` → `null`.
  - plan: new package with 150 versions and `chunk=64` → 1 create(64) + 2 append(64, 22), versions in APM order; existing package missing 2 versions → 1 append; latest differs → 1 tag; invalid name → skip; bad URI → skip with `version`; re-planning against the applied state → no actions.
  - mainnet (gated on `RPC_URL_MAINNET`): `readApm({ only: ['prysm', 'livepeer'] })` returns `dnp/prysm` with ≥ 58 versions, first `1.0.0` = `0xe301…`; `livepeer` repo equals ENS resolution of `livepeer.dnp.dappnode.eth`.
- [ ] **Step 2:** `bun run test:mirror` → FAIL.
- [ ] **Step 3:** Implement with viem (`getLogs`, `readContract`, `getEnsAddress`) and `multiformats` (`CID.parse(...).toV1().bytes`). Batch RPC reads (`multicall`).
- [ ] **Step 4:** `bun run test:mirror` → PASS; `bun run test:mainnet -- test/mirror` → PASS (with `.env`).
- [ ] **Step 5:** Commit `feat(mirror): APM reader, ENSIP-7 conversion, sync planner`.

---

### Task 7: `mirror/` — executor, import CLI, hosted mirror

**Files:**
- Create: `mirror/arb.ts`, `mirror/execute.ts`, `mirror/cli.ts`, `mirror/main.ts`, `mirror/README.md`
- Test: `test/mirror/execute.test.ts`
- Modify: `deno.json` (task `mirror`), `package.json` (scripts `mirror:import` = `bun --env-file=.env mirror/cli.ts`).

**Interfaces:**
- Consumes: `planSync`, `readApm` (Task 6), Task 3 ABIs.
- Produces:
  - `readArbState(client, registries: Record<'dnp'|'public', Address>): Promise<Map<string, { versions: Set<string>; latest: string }>>`
  - `execute(wallet, registries, actions, opts: { admin: Address; publisher: Address }): Promise<{ txs: Hex[] }>` — `create` → `newPackageWithVersions(name, admin, publisher, 0, versions, latest)`; `append` → `repo.newVersions`; `tag` → `repo.setTag("latest", v)`. Sequential, waits for each receipt.
  - `verify(apm, arbClient, registries): Promise<string[]>` — byte-for-byte compare every APM-derived contenthash and `latest` with Arbitrum state; returns mismatches.
  - `cli.ts` commands: `plan` (print counts + skips report to `mirror/out/report.json`), `import --fork` (start anvil forking `RPC_URL_ARB`, deploy factory + registries on the fork, execute, `verify`, exit non-zero on any mismatch), `import --live` (requires `MIRROR_KEY` from env and explicit `--yes`; never in tests), `sync` (one mirror pass).
  - `main.ts`: Deno entry; `Deno.cron("apm-mirror", "*/10 * * * *", sync)`; env `RPC_URL_MAINNET`, `RPC_URL_ARB`, `MIRROR_KEY`, `REGISTRY_DNP`, `REGISTRY_PUBLIC`; logs redact URLs (reuse `redact` from `gateway/app.ts`).

- [ ] **Step 1: Write the failing test** (local anvil, no network): deploy factory + registries, feed `execute` a hand-made plan (one package with 70 versions chunked 64+6, a second package, a tag), then `readArbState` + `planSync` against the same APM fixture → no actions; `verify` with one tampered fixture contenthash → one mismatch.
- [ ] **Step 2:** `bun run test:mirror` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `bun run test:mirror` → PASS. Then the real dry run: `bun --env-file=.env mirror/cli.ts import --fork` → completes, `verify` reports 0 mismatches, report lists the 5 known skips (4 URIs + 1 name); record gas used per package/version in `mirror/out/report.json`.
- [ ] **Step 5:** Commit `feat(mirror): executor, fork-verified import, hosted mirror`.

---

### Task 8: Deploy scripts, mainnet fork test, handover, runbook

**Files:**
- Create: `contracts/script/DeployPackages.s.sol` (Arbitrum), `contracts/script/DeployPackageResolver.s.sol` (L1), `contracts/script/packages.json`, `test/mainnet/packages-fork.test.ts`, `mirror/handover.ts`, `docs/packages-runbook.md`
- Modify: spec §10 cost table with measured gas from Task 7.

**Interfaces:**
- `packages.json`: `{ "arb": { "admin": "0x…", "adder": "0x…" }, "mainnet": { "verifier": "<from deployments/mainnet.json verifiers[0]>", "namespaces": [{ "label": "dnp", "registry": "0x…" }, { "label": "public", "registry": "0x…" }] } }` (placeholders refused like `chains.json`).
- `DeployPackages.s.sol`: factory + both registries, writes `deployments/arbitrum.packages{.dryrun}.json` using the `_deploymentPath` pattern of `DeployVerifiers.s.sol`.
- `DeployPackageResolver.s.sol`: reads verifier from `deployments/mainnet.json` and namespaces from `packages.json`; refuses zero/placeholder; writes `deployments/mainnet.packages{.dryrun}.json`.
- `packages-fork.test.ts` (gated on `PACKAGES_DNP_REGISTRY` and `.env`): mainnet anvil fork, deploys `UnruggablePackageResolver` with the real Arbitrum verifier, wires `dappnode.blossomlabs.eth` on the fork by impersonating the `blossomlabs.eth` owner, resolves real imported packages (`prysm`, `mev-boost` in both namespaces) through UniversalResolverV2 with the hosted gateway (or local app, as `arbitrum-fork.test.ts` does).
- `handover.ts`: given registries and new admin/publisher addresses, emits a Safe Transaction Builder JSON granting roles and renouncing Blossom's on every registry and repo; `--check` lists any remaining non-DAppNode role member (`getRoleMember`).

- [ ] **Step 1:** Forge tests for both scripts in `contracts/test/packages/DeployPackages.t.sol` (local, placeholders refused, outputs written to `.dryrun.json`).
- [ ] **Step 2:** `forge test --match-path test/packages/DeployPackages.t.sol` → FAIL, implement, → PASS.
- [ ] **Step 3:** Write `packages-fork.test.ts`; without `PACKAGES_DNP_REGISTRY` it reports skipped.
- [ ] **Step 4:** Write `handover.ts` with a local-anvil test in `test/mirror/handover.test.ts` (generate JSON, apply via impersonation, `--check` returns empty).
- [ ] **Step 5:** `docs/packages-runbook.md`, in order: (1) Durin verifier deployed (`deployments/mainnet.json`); (2) `DeployPackages` on Arbitrum (user broadcasts); (3) `mirror import --fork`, then `--live`; (4) wait ~3 h; (5) `bun run test:mainnet -- packages-fork`; (6) `DeployPackageResolver` on mainnet (user broadcasts); (7) ENSv2: give `blossomlabs.eth` a subregistry and register `dappnode` with the resolver; (8) deploy mirror on Deno Deploy; (9) handover later.
- [ ] **Step 6:** Update spec §10 with the measured gas; commit `feat(packages): deploy scripts, fork test, handover, runbook`.
