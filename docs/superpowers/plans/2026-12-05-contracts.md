# Unruggable Durin — Contracts Implementation Plan (1 of 2)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship `UnruggableDurinResolver` (L1), our verifier deployments and the gateway runbook, proven end-to-end against real ENSv2 registries, a real Durin `L2Registry` and real Unruggable storage proofs.

**Architecture:** One admin-less L1 resolver stores per-name config and emergency overrides, authorizes writes through ENSv2 roles ("could already redirect") or an L2 ownership proof, and resolves records by CCIP-Read storage proofs via Unruggable's `GatewayFetchTarget`. Foundry unit tests cover logic with mocked verifier results; a TypeScript e2e suite runs a real gateway (`EthSelfRollup` + `SelfVerifier`) on anvil to prove the request programs. Plan 2 (the SPA) is written after this lands, against the interfaces fixed here.

**Tech Stack:** Foundry (solc 0.8.28, evm `cancun`), `ensdomains/contracts-v2`, `namestonehq/durin`, `unruggable-labs/unruggable-gateways` (Solidity + `@unruggable/gateways` npm), bun, vitest, viem, prool/anvil.

**Spec:** `docs/superpowers/specs/2026-12-05-unruggable-durin-design.md`

## Global Constraints

- No owner, admin, upgrade path or signer on `UnruggableDurinResolver`; no `ecrecover` anywhere in our contracts. All auth is `msg.sender`.
- Durin L2 contracts are used unmodified. Storage layout of `L2Registry` (verified with `forge inspect` at durin `f19cd3e`): `_owners`=2, `recordVersions`=6, `versionable_abis`=7, `versionable_addresses`=8, `versionable_hashes`=9, `versionable_texts`=10, `baseNode`=11.
- Durin `addr` has no EVM coin-type fallback: `addr(node)` = `versionable_addresses[v][node][60]`; resolution must return exactly what `L2Registry` would.
- ENSv2 role constants: `ROLE_SET_SUBREGISTRY = 1 << 20`, `ROLE_SET_RESOLVER = 1 << 24`, `ROOT_RESOURCE = 0`. `PermissionedRegistry.roles(anyId, account)` already includes operator approvals and handles expiry via resource versioning.
- `MAX_OVERRIDE = 7 days`.
- Verifier params: OP Mainnet `OPFaultVerifier` `minAgeSec = 3600`, `allowedGameTypes = []`, `allowedProposers = []`; Arbitrum One `ArbitrumVerifier` `minAgeBlocks = 300`, `isBoLD = true`; windows = Unruggable's `defaultWindow` for that rollup. Sepolia (my call, "relaxed"): OP Sepolia `minAgeSec = 600`, Arbitrum Sepolia `minAgeBlocks = 50`. Every verifier has `renounceOwnership()` called in the same deploy script.
- ENSv2 (canonical, https://docs.ens.domains/learn/deployments): Sepolia `RootRegistry 0xb458d6a3a77919449d03e7a6903c26827c1ec43f`, `UniversalResolverV2 0x24e1d8e068620b647ca097f961a61055f4f42d72`; Mainnet `RootRegistry 0x2553c09be6447beffdb86fa622ad41fb8f77a91e`, `UniversalResolverV2 0x06fdd07f007adac667177b46ab2eb9a75132cfd5`. (Supersedes the contracts-v2 repo deployments/sepolia root 0x11b5bfbe9078d826b1edbdd1cfc12f5828d9f50c.)
- v1 chains: OP + Arbitrum (and their Sepolias) only.
- Repo layout per spec §10: `contracts/` (Foundry), `gateway/`, `test/e2e/`, root `package.json` (bun). The SPA in `app/` belongs to plan 2.

## Review Focus

1. **Override to an empty value** (e.g. wiping a compromised address) must be returned as empty, not treated as "no override" and fall through to L2. → Task 5 `test_emptyOverrideWins`.
2. **Holder replays an old ownership proof** after selling the subname: the contract must verify against `verifier.getLatestContext()` itself (never a caller-supplied context), so proofs older than the verifier window fail. → Task 5 `test_holderPathUsesLatestContext`, Task 6 e2e `holder proof older than window is rejected`.
3. **Expired ENSv2 name or expired ancestor**: its former owner must lose authority. → Task 2 `test_expiredNameLosesAuthority`.
4. **Multicall mixing overridden and L2-read records**: results must come back in call order. → Task 5 `test_multicallMixedOrder`, Task 6 e2e.
5. **Registry whose `baseNode` is unrelated to the configured name** (wrong Durin registry or not a Durin registry): resolve must revert `BaseNodeMismatch`, never return data. → Task 4 `test_callbackRejectsUnrelatedBaseNode`, Task 6 e2e.

---

## File Structure

```
package.json                     bun workspace root; e2e scripts (Task 6)
contracts/
  foundry.toml, remappings.txt
  src/
    UnruggableDurinResolver.sol   config, resolve, callback, overrides (Tasks 3–5)
    ENSv2Auth.sol                 library: canRedirect (Task 2)
    DurinRequests.sol             library: GatewayRequest builders + slot constants (Task 4)
    ResolverTypes.sol             structs/enums/errors/events shared by the above (Task 3)
  test/
    Smoke.t.sol                   (Task 1)
    ENSv2Auth.t.sol               (Task 2)
    Config.t.sol, Resolve.t.sol, Overrides.t.sol   (Tasks 3–5)
    helpers/ENSv2Fixture.sol      deploys root/eth/user PermissionedRegistries (Task 2)
  script/
    DeployVerifiers.s.sol, DeployResolver.s.sol, chains.json   (Task 7)
test/e2e/                         vitest + anvil + real gateway (Task 6)
gateway/README.md, gateway/serve.ts                            (Task 7)
```

---

### Task 1: Repository and Foundry scaffold

**Files:**
- Create: `.gitignore`, `package.json`, `README.md`, `contracts/foundry.toml`, `contracts/remappings.txt`, `contracts/test/Smoke.t.sol`
- Libraries (git submodules under `contracts/lib/`): `forge-std`, `ensdomains/contracts-v2` (recursive; brings its own `ens-contracts`, `openzeppelin-contracts`, `unruggable-gateways`), `namestonehq/durin` (recursive). Pin to: contracts-v2 `48b3e2d`, durin `f19cd3e`, unruggable-gateways as pinned by contracts-v2 (or `7426ac5` if installed directly).

**Interfaces:**
- Produces: remappings `@ensv2/=lib/contracts-v2/contracts/src/`, `@ens/contracts/=lib/contracts-v2/contracts/lib/ens-contracts/contracts/`, `@unruggable/gateways/=lib/contracts-v2/contracts/lib/unruggable-gateways/contracts/`, `@durin/=lib/durin/src/`, `@openzeppelin/contracts/=lib/contracts-v2/contracts/lib/openzeppelin-contracts/contracts/`, plus whatever contracts-v2 and durin need internally (copy their scoped remappings with `lib/...:` prefixes). Later tasks import only through these prefixes.

- [ ] **Step 1: Write `Smoke.t.sol`** deploying, in one test: a `PermissionedRegistry` (contracts-v2), a Durin `L2Registry` clone via `L2RegistryFactory.deployRegistry("example.eth")`, and `EthVerifierHooks` + `SelfVerifier([], 1, hooks)`. Assert `L2Registry.baseNode() == namehash("example.eth")` and `vm.load(registry, bytes32(uint256(11))) == baseNode` (pins the slot constant).
- [ ] **Step 2: Run** `cd contracts && forge test --match-contract Smoke -vv`. Expected: compile errors until remappings are right, then PASS.
- [ ] **Step 3: Resolve remapping conflicts** until Step 2 passes. Durin expects `@ensdomains/ens-contracts/` and `@arachnid/string-utils/` (point to durin's own lib copies via `lib/durin/:` scoped remappings if versions clash).
- [ ] **Step 4: Root files.** `package.json` (bun, `"private": true`, scripts `test:contracts` = `cd contracts && forge test`), `.gitignore` (node_modules, contracts/out, contracts/cache, .env), short README stating purpose and linking the spec.
- [ ] **Step 5: Commit** `chore: scaffold repo and foundry deps`.

---

### Task 2: `ENSv2Auth.canRedirect`

**Files:**
- Create: `contracts/src/ENSv2Auth.sol`, `contracts/test/helpers/ENSv2Fixture.sol`, `contracts/test/ENSv2Auth.t.sol`

**Interfaces:**
- Produces: `library ENSv2Auth { function canRedirect(IRegistry root, bytes memory name, address caller) internal view returns (bool); }` (`name` DNS-encoded).
- Produces (test helper): `ENSv2Fixture` with `root`, `ethRegistry`, `function registerEth(string label, address owner) returns (PermissionedRegistry userRegistry)` (registers `label.eth` with a `PermissionedRegistry` subregistry whose root roles are granted to `owner`), `function registerSub(PermissionedRegistry parent, string label, address owner, uint256 roles) returns (PermissionedRegistry)`, `function expire(PermissionedRegistry reg, string label)` (warp past expiry).

Algorithm (spec §7.4; not determined by the tests alone):
```
regs = LibRegistry.findRegistries(root, name, 0)   // regs[i] = registry for suffix starting at label i; regs[n] = root
resolverBelow = false
for i in 0 .. n-2:                                  // i = n-1 is the TLD entry in root: never considered
    parent = regs[i+1]; if parent == 0: continue
    label  = label i; id = uint256(keccak256(label))
    if parent supports IPermissionedRegistry (ERC-165):
        r = parent.roles(id, caller)
        if i < n-2: r |= parent.roles(ROOT_RESOURCE, caller)   // .eth-registry operators excluded at the 2LD level
        if !resolverBelow && r & ROLE_SET_RESOLVER: return true
        if i > 0 && r & ROLE_SET_SUBREGISTRY:        return true
    if parent.getResolver(label) != 0: resolverBelow = true
return false
```

- [ ] **Step 1: Write failing tests** in `ENSv2Auth.t.sol` (alice owns `example.eth` via `registerEth`):
  - `test_ownerCanRedirectOwnName` — `canRedirect(root, dns("example.eth"), alice)` is true; for `bob` false.
  - `test_ownerCanRedirectL2OnlySubname` — `dns("bob.example.eth")` (no registry entry) → alice true, bob false.
  - `test_ownerCanRedirectRegisteredSubname` — after `registerSub(aliceReg, "pay", bob, ROLE_SET_RESOLVER)`: `pay.example.eth` → alice true (root roles in her registry), bob true.
  - `test_emancipatedParentLosesSubname` — alice revokes her root `ROLE_SET_RESOLVER | ROLE_SET_SUBREGISTRY` (and admins) on her registry, and `example.eth` entry has no resolver: `pay.example.eth` → alice false, bob true.
  - `test_ancestorResolverRoleBlockedByDeeperResolver` — `pay.example.eth` entry has its own resolver set; a caller holding only `ROLE_SET_RESOLVER` on `example.eth` (not root roles of alice's registry) → false for `pay.example.eth`.
  - `test_subregistryRoleOnAncestorQualifies` — caller with only `ROLE_SET_SUBREGISTRY` on `example.eth` → true for `pay.example.eth`, false for `example.eth`.
  - `test_ethRegistryOperatorsExcluded` — account holding root roles on `ethRegistry` → false for `example.eth`.
  - `test_operatorApprovalCounts` — alice `setApprovalForAll(carol, true)` on `ethRegistry` → carol true for `example.eth`.
  - `test_expiredNameLosesAuthority` — after `expire(ethRegistry, "example")` → alice false for `example.eth` and `bob.example.eth`.
- [ ] **Step 2: Run** `forge test --match-contract ENSv2AuthTest`. Expected: FAIL (library missing).
- [ ] **Step 3: Implement** `ENSv2Fixture` with real contracts-v2 `PermissionedRegistry` instances (use contracts-v2's own test helpers/mocks for `ILabelStore` if present), then `ENSv2Auth.canRedirect` per the algorithm, using `LibRegistry` and `NameCoder` from contracts-v2.
- [ ] **Step 4: Run** tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat: ENSv2 redirect-authority check`.

---

### Task 3: Resolver skeleton and configuration

**Files:**
- Create: `contracts/src/ResolverTypes.sol`, `contracts/src/UnruggableDurinResolver.sol`, `contracts/test/Config.t.sol`

**Interfaces:**
- Consumes: `ENSv2Auth.canRedirect`, `ENSv2Fixture`.
- Produces (`ResolverTypes.sol`):
  - `struct Chain { uint64 chainId; IGatewayVerifier verifier; }`
  - `struct Config { uint64 chainKey; bool wildcard; address l2Registry; IGatewayVerifier verifier; }` (`verifier` zero ⇒ chain default; stored `l2Registry == 0` ⇔ no config)
  - errors `Unauthorized(bytes name)`, `UnknownChain(uint256 chainKey)`, `NoConfig(bytes name)`
  - events `ConfigSet(bytes32 indexed node, bytes name, uint64 chainKey, address l2Registry, bool wildcard, address verifier)`, `ConfigCleared(bytes32 indexed node)`, `GatewayURLsSet(bytes32 indexed node, string[] urls)`
- Produces (`UnruggableDurinResolver`):
  - `constructor(IRegistry rootRegistry, Chain[] memory chains)`; `function chains(uint256) view returns (uint64 chainId, IGatewayVerifier verifier)`; `function chainCount() view returns (uint256)`
  - `function setConfig(bytes calldata name, uint64 chainKey, address l2Registry, bool wildcard, IGatewayVerifier verifier) external`
  - `function clearConfig(bytes calldata name) external` (also deletes gateway URLs)
  - `function setGatewayURLs(bytes calldata name, string[] calldata urls) external` (requires config at exactly `name`)
  - `function getConfig(bytes32 node) view returns (Config memory)`; `function gatewayURLs(bytes32 node) view returns (string[] memory)`
  - `function findConfig(bytes memory name) public view returns (bytes32 configNode, uint256 configOffset, Config memory cfg, bool covers)` — nearest ancestor-or-self with config; `covers = cfg.wildcard || configOffset == 0`.
  - `function effectiveVerifier(Config memory cfg) public view returns (IGatewayVerifier)`
- All writes require `ENSv2Auth.canRedirect(root, name, msg.sender)`.

- [ ] **Step 1: Write failing tests** in `Config.t.sol`:
  - `test_ownerSetsAndReadsConfig`, `test_strangerCannotSetConfig` (reverts `Unauthorized`), `test_unknownChainReverts` (`UnknownChain(5)`), `test_clearConfigRemovesUrls`.
  - `test_findConfigNearestAncestor` — config on `example.eth` (wildcard) and `pay.example.eth` (exact): `a.pay.example.eth` → `pay` node, `covers == false`; `bob.example.eth` → `example` node, `covers == true`; `pay.example.eth` → `covers == true`.
  - `test_alternativeVerifierUsed` — `effectiveVerifier` returns the per-name verifier when set, chain default otherwise.
  - `test_noAdminSurface` — a low-level `staticcall` of the `owner()` selector on the resolver fails.
- [ ] **Step 2: Run** `forge test --match-contract ConfigTest`. Expected: FAIL.
- [ ] **Step 3: Implement** the types and functions above. Node keys use `NameCoder.namehash(name, 0)`.
- [ ] **Step 4: Run** tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat: resolver config with ENSv2 authorization`.

---

### Task 4: Resolution via storage proofs

**Files:**
- Create: `contracts/src/DurinRequests.sol`, `contracts/test/Resolve.t.sol`
- Modify: `contracts/src/UnruggableDurinResolver.sol`, `contracts/src/ResolverTypes.sol`

**Interfaces:**
- Produces (`DurinRequests`): slot constants from Global Constraints; `function forRecords(address l2Registry, bytes32 node, Query[] memory qs) internal pure returns (GatewayRequest memory)` and `function forOwner(address l2Registry, bytes32 node) internal pure returns (GatewayRequest memory)`.
  - Output 0 is always `baseNode` (slot 11). `forRecords`: reads `recordVersions[node]` once, keeps it on the stack (`dup`), then for each query reads `versionable_*[v][node][arg]` with `readBytes()` (texts/addresses/hashes/abis are dynamic `bytes`/`string`) into outputs 1…k. `forOwner`: output 1 = `_owners[uint256(node)]` (slot 2) via `read()`.
- Produces (`ResolverTypes`): `enum Kind { ADDR, ADDR_COIN, TEXT, CONTENTHASH, ABI }`, `struct Query { Kind kind; uint256 coinType; string key; uint256 contentType; }`, errors `UnsupportedResolverProfile(bytes4)`, `BaseNodeMismatch(bytes32 baseNode)`, `TooManyRecords()`.
- Produces (resolver): `function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory)`; `function resolveCallback(bytes[] memory values, uint8 exitCode, bytes memory carry) external view returns (bytes memory)`; `supportsInterface` true for `IExtendedResolver` and ERC-165.

Behaviour:
- Decode `data`: `addr(bytes32)`, `addr(bytes32,uint256)`, `text(bytes32,string)`, `contenthash(bytes32)`, `ABI(bytes32,uint256)`, `multicall(bytes[])`. Others → `UnsupportedResolverProfile(selector)`. The `bytes32` node argument inside `data` is ignored; the node is `namehash(name)`.
- `ABI(node, contentTypes)`: one output per set bit among bits 0–3 (types 1,2,4,8); return the first non-empty `(contentType, data)`, else `(0, "")`.
- Not covered (`findConfig` none or `covers == false`) → return the empty encoding for each profile without any lookup: `abi.encode(address(0))`, `abi.encode(bytes(""))`, `abi.encode("")`, `abi.encode(bytes(""))`, `abi.encode(uint256(0), bytes(""))`; multicall wraps as `abi.encode(bytes[])`.
- Covered → `fetch(effectiveVerifier(cfg), req, this.resolveCallback.selector, carry, urls)` where `urls` = per-name URLs if set else empty (verifier defaults). `carry` = `abi.encode(name, configOffset, data, bytes[] overridden)` with one entry per record (empty in this task; Task 5 fills answered-from-override slots).
- Callback: `values[0]` (baseNode) must equal `namehash(name, off)` for some `off >= configOffset`, else `BaseNodeMismatch`. Then ABI-encode each result exactly as the profile returns. More than 32 outputs → `TooManyRecords`.

- [ ] **Step 1: Write failing tests** in `Resolve.t.sol` (config `example.eth` wildcard → chain 0 with a dummy verifier address mocked via `vm.mockCall` for `getLatestContext()` and `gatewayURLs()`):
  - `test_resolveRevertsOffchainLookup` — `resolve(dns("bob.example.eth"), abi.encodeCall(ITextResolver.text, (0, "url")))` reverts with selector `OffchainLookup.selector` and `sender == address(resolver)`, `callbackFunction == GatewayFetchTarget.fetchCallback.selector`.
  - `test_uncoveredReturnsEmpty` — config `pay.example.eth` exact only; `a.pay.example.eth` `text` returns `abi.encode("")` without reverting; unconfigured `other.eth` `addr(bytes32)` returns `abi.encode(address(0))`.
  - `test_callbackEncodesProfiles` — call `resolveCallback` directly with `values = [namehash("example.eth"), <record bytes>]` for each profile; assert decoded results (`addr` 20-byte → address; `addr(coin)` raw bytes; `text` string; `contenthash` bytes; `ABI` first non-empty pair).
  - `test_callbackAcceptsAncestorBaseNode` — config on `pay.example.eth`, `baseNode == namehash("example.eth")` → ok.
  - `test_callbackRejectsUnrelatedBaseNode` — `baseNode == namehash("other.eth")` → reverts `BaseNodeMismatch`.
  - `test_unsupportedProfileReverts` — `interfaceImplementer` selector → `UnsupportedResolverProfile`.
  - `test_perNameGatewayUrlsUsed` — after `setGatewayURLs`, the `OffchainLookup` `urls` equal them.
- [ ] **Step 2: Run** `forge test --match-contract ResolveTest`. Expected: FAIL.
- [ ] **Step 3: Implement** `DurinRequests` and resolver `resolve`/`resolveCallback` (resolver inherits `GatewayFetchTarget`).
- [ ] **Step 4: Run** tests. Expected: PASS. (Request-program correctness is proven in Task 6.)
- [ ] **Step 5: Commit** `feat: resolve Durin records via storage proofs`.

---

### Task 5: Emergency overrides

**Files:**
- Create: `contracts/test/Overrides.t.sol`
- Modify: `contracts/src/UnruggableDurinResolver.sol`, `contracts/src/ResolverTypes.sol`

**Interfaces:**
- Produces (`ResolverTypes`):
  - `enum RecordKind { ADDR, TEXT, CONTENTHASH }`; `struct RecordRef { RecordKind kind; uint256 coinType; string key; }` (ADDR: `key == ""`; TEXT: `coinType == 0`; CONTENTHASH: both empty — else `InvalidRecordRef()`)
  - `enum Origin { NONE, ENSV2, HOLDER }`; `struct OverrideWrite { RecordRef record; bytes value; }`; `struct Override { bytes value; uint64 expiresAt; Origin origin; address setBy; }`
  - errors `InvalidExpiry(uint64)`, `OverrideLocked(bytes32 recordKey)`, `NotHolder(address owner)`, `NotCovered(bytes name)`
  - events `OverrideSet(bytes32 indexed node, bytes32 indexed recordKey, RecordRef record, bytes value, uint64 expiresAt, Origin origin, address setBy)`, `OverrideCleared(bytes32 indexed node, bytes32 indexed recordKey, Origin origin, address by)`
- Produces (resolver):
  - `function recordKey(RecordRef memory r) public pure returns (bytes32)` = `keccak256(abi.encode(r.kind, r.coinType, r.key))`
  - `function setOverrides(bytes calldata name, OverrideWrite[] calldata writes, uint64 expiresAt) external` — ENSv2 path; may overwrite any origin.
  - `function clearOverrides(bytes calldata name, RecordRef[] calldata records) external` — ENSv2 path; clears any origin.
  - `function setOverridesAsHolder(bytes calldata name, OverrideWrite[] calldata writes, uint64 expiresAt, bytes calldata proof) external` — reverts `OverrideLocked` if any target has an active `ENSV2` override.
  - `function clearOverridesAsHolder(bytes calldata name, RecordRef[] calldata records, bytes calldata proof) external` — only clears `HOLDER`-origin overrides; `OverrideLocked` for active `ENSV2` ones.
  - `function holderRequest(bytes calldata name) external view returns (IGatewayVerifier verifier, GatewayRequest memory req, string[] memory urls)` — for the app to obtain a proof from the gateway.
  - `function getOverride(bytes32 node, RecordRef calldata record) external view returns (Override memory)`
- Rules: name must be covered (`findConfig(...).covers`) else `NotCovered`. `expiresAt` must satisfy `block.timestamp < expiresAt <= block.timestamp + MAX_OVERRIDE` else `InvalidExpiry`. Renewal = calling set again (no count limit). Active ⇔ `expiresAt > block.timestamp`.
- Holder path: `(values, ) = verifier.getStorageValues(verifier.getLatestContext(), DurinRequests.forOwner(l2Registry, node), proof)`; check `values[0]` baseNode as in Task 4, then `address(uint160(uint256(bytes32(values[1])))) == msg.sender` else `NotHolder(owner)`. Never accept a caller-supplied context.
- Resolution: in `resolve`, records with an active override are answered from storage and excluded from the request; if every record is overridden, return without `OffchainLookup`. Pass the overridden results through `carry` so the callback merges them in call order. Override value encoding: ADDR value = raw address bytes (as `addr(node,coin)` returns; `addr(bytes32)` converts 20 bytes → address, empty → `address(0)`), TEXT = UTF-8 bytes, CONTENTHASH = raw bytes.

- [ ] **Step 1: Write failing tests** in `Overrides.t.sol` (fixture: alice owns `example.eth`, config wildcard; mock verifier via `vm.mockCall`):
  - `test_ownerSetsOverrideAndResolveSkipsLookup` — override `text("url")` on `bob.example.eth`; `resolve` returns it without reverting.
  - `test_emptyOverrideWins` — override ADDR coin 60 with `""`; `addr(bytes32)` returns `address(0)` without lookup.
  - `test_expiredOverrideFallsBackToL2` — warp past `expiresAt`; `resolve` reverts `OffchainLookup`.
  - `test_invalidExpiryReverts` — `expiresAt = now` and `now + 7 days + 1` both revert `InvalidExpiry`.
  - `test_renewalExtends` — set twice; second `expiresAt` stored.
  - `test_strangerCannotOverride` — `Unauthorized`.
  - `test_holderPathOwnerMatches` — mock `getStorageValues` → `[baseNode, abi.encode(bob)]`; bob succeeds with origin `HOLDER`; carol gets `NotHolder(bob)`.
  - `test_holderPathUsesLatestContext` — `vm.expectCall(verifier, abi.encodeCall(IGatewayVerifier.getStorageValues, (LATEST_CTX, req, proof)))` where `LATEST_CTX` is what the mocked `getLatestContext()` returns.
  - `test_holderCannotOverwriteEnsv2Override` and `test_holderCannotClearEnsv2Override` — `OverrideLocked`.
  - `test_ensv2OverwritesHolderOverride` — alice overwrites bob's; origin becomes `ENSV2`.
  - `test_uncoveredNameRejected` — `NotCovered`.
  - `test_invalidRecordRef` — TEXT with `coinType = 1` → `InvalidRecordRef`.
  - `test_multicallMixedOrder` — override `text("a")` only; multicall `[text("a"), text("b"), contenthash]` → `OffchainLookup`; then call `fetchCallback` path by invoking `resolveCallback` with the request's outputs for `b`/contenthash and the `carry` captured from the revert; decoded `bytes[]` is in original order with the override in slot 0.
- [ ] **Step 2: Run** `forge test --match-contract OverridesTest`. Expected: FAIL.
- [ ] **Step 3: Implement** storage `mapping(bytes32 node => mapping(bytes32 recordKey => Override))`, the functions, and the resolve/callback merge.
- [ ] **Step 4: Run** `forge test`. Expected: all suites PASS.
- [ ] **Step 5: Commit** `feat: emergency overrides with ENSv2 precedence`.

---

### Task 6: End-to-end proofs on anvil

**Files:**
- Create: `test/e2e/setup.ts`, `test/e2e/resolve.test.ts`, `test/e2e/holder.test.ts`, `vitest.config.ts`
- Modify: `package.json` (devDeps `vitest`, `viem`, `prool`, `@unruggable/gateways`, `@namestone/ezccip`, `ethers`; script `test:e2e` = `forge build --root contracts && vitest run test/e2e`)

**Interfaces:**
- Consumes: forge artifacts in `contracts/out` for `UnruggableDurinResolver`, contracts-v2 `PermissionedRegistry`/`UniversalResolverV2`, durin `L2Registry`/`L2RegistryFactory`, `SelfVerifier`, `EthVerifierHooks`, `GatewayVM` (library link, as in unruggable `test/examples/self/demo.test.ts`).
- Produces: `setup.ts` exporting `async function launch(): Promise<Env>` with `{ anvil, client (viem, ccipRead enabled), accounts: {alice, bob, carol}, resolver, l2Registry, ur, gatewayUrl, shutdown }`. Single anvil acts as both L1 and L2 (`EthSelfRollup` with `latestBlockTag = LATEST_BLOCK_TAG`, `Gateway`, `serve(gateway, { protocol: 'raw' })`).

- [ ] **Step 1: Write failing tests**
  - `resolve.test.ts`:
    - `text/addr/contenthash from L2 through UniversalResolverV2` — alice sets records on `bob.example.eth` in `L2Registry` (bob owns token); `client.getEnsText({ name: 'bob.example.eth', key: 'url', universalResolverAddress: ur })` equals L2 value; same for `getEnsAddress` and contenthash via `resolve`.
    - `record version bump clears records` — `clearRecords(node)` on L2 → empty results.
    - `multicall mixes override and L2 in order`.
    - `unrelated baseNode reverts` — config points at a registry deployed for `other.eth` → call fails with `BaseNodeMismatch`.
    - `this-name-only config does not answer descendants`.
  - `holder.test.ts`:
    - `holder overrides with a real proof` — bob calls `holderRequest`, posts `{context: verifier.getLatestContext(), req}` to the gateway's `proveRequest`, submits `setOverridesAsHolder`; resolve returns the override.
    - `former holder rejected after transfer` — bob transfers token to carol on L2, mine past the SelfVerifier window, bob's fresh proof → `NotHolder(carol)`.
    - `holder proof older than window is rejected` — proof fetched, then mine `window + 1` blocks before submitting → reverts (`CommitTooOld`).
- [ ] **Step 2: Run** `bun run test:e2e`. Expected: FAIL until setup + any request-program bugs from Task 4/5 are fixed.
- [ ] **Step 3: Implement** `setup.ts`; fix `DurinRequests` until green.
- [ ] **Step 4: Run** `bun run test:e2e`. Expected: PASS.
- [ ] **Step 5: Commit** `test: e2e storage-proof resolution and holder overrides`.

---

### Task 7: Deployments, verifiers and gateway runbook

**Files:**
- Create: `contracts/script/chains.json`, `contracts/script/DeployVerifiers.s.sol`, `contracts/script/DeployResolver.s.sol`, `contracts/test/DeployFork.t.sol`, `gateway/README.md`, `gateway/serve.ts`
- Modify: `package.json` (scripts `gateway:op`, `gateway:arb`, `gateway:op-sepolia`, `gateway:arb-sepolia`)

**Interfaces:**
- Produces `chains.json` keyed by L1 (`sepolia`, `mainnet`): `rootRegistry`, and per L2 `{ chainKey, chainId, kind: "op-fault" | "arb-bold", rollupAddress (AnchorStateRegistry / Rollup, from unruggable `src/op/OPFaultRollup.ts` and `src/arbitrum/BoLDRollup.ts` configs), minAge, window }` with values from Global Constraints. chainKey order: 0 = OP (or OP Sepolia), 1 = Arbitrum (or Arbitrum Sepolia).
- `DeployVerifiers.s.sol`: reads `chains.json` + env `GATEWAY_URL_<CHAIN>`; deploys `EthVerifierHooks`, `OPFaultGameFinder` + `OPFaultVerifier`, `ArbitrumVerifier`; calls `renounceOwnership()` on each; writes addresses to `contracts/deployments/<l1>.json`.
- `DeployResolver.s.sol`: reads `deployments/<l1>.json`; deploys `UnruggableDurinResolver(rootRegistry, chains)`; appends address.
- `gateway/serve.ts`: thin wrapper calling `@unruggable/gateways` server for a chain with our flags (equivalent of `bun run serve <chain> <port>`; OP: `--gameTypes` unset, min age matching the verifier); README documents running each gateway, required RPC env vars, and that anyone may run one.

- [ ] **Step 1: Write failing fork test** `DeployFork.t.sol` (`vm.createSelectFork(vm.envString("SEPOLIA_RPC_URL"))`, skipped if unset): runs both scripts in-process; asserts each verifier `owner() == address(0)`, `getLatestContext()` does not revert, OP verifier `minAgeSec() == 600`, Arbitrum `minAgeBlocks() == 50`; resolver `chainCount() == 2`.
- [ ] **Step 2: Run** `SEPOLIA_RPC_URL=... forge test --match-contract DeployFork`. Expected: FAIL (scripts missing).
- [ ] **Step 3: Implement** `chains.json`, both scripts, `gateway/serve.ts`, README, package scripts.
- [ ] **Step 4: Run** the fork test (PASS) and `bun run gateway:op-sepolia` locally; `curl` the gateway with a `proveRequest` for a known OP Sepolia slot returns 200.
- [ ] **Step 5: Commit** `feat: verifier/resolver deploy scripts and gateway runbook`.

Actual Sepolia broadcast (and later mainnet) is an outward-facing action: run only after the human confirms, with their deployer key.
