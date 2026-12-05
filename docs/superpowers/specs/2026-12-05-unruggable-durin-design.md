# Unruggable Durin — Design

Date: 2026-12-05
Status: draft, pending approval

## 1. Intent

Durin lets apps issue ENS subnames (`alice.example.eth`) cheaply on an L2. Today those names are read on Ethereum through NameStone's `L1Resolver`, which accepts any answer signed by a key NameStone controls (and can swap at any time, along with the gateway URL). Whoever holds that key can silently redirect every Durin name. Because people use ENS names to decide where to send money, that is a real risk.

Unruggable Durin removes the key. L1 accepts an L2 record only with a storage proof checked against L2 state that the rollup itself posted to L1. Anyone can run the gateway; the worst a gateway can do is go offline. "Unruggable" here means **trust in the server that reports L2 state** — not changes to who controls which name; ENSv2's own permission model stays authoritative.

On top of that, the project is an app where ENSv2 name owners and Durin subname holders configure L2 resolution and edit their records, including an emergency path on L1 for changes that can't wait for the L2→L1 delay.

Context that shapes the design:
- **ENSv2** went live on mainnet (late Oct 2026): every name is an entry in its parent's registry, control is expressed as EAC roles (`ROLE_SET_RESOLVER`, `ROLE_SET_SUBREGISTRY`, …), and resolution goes through the Universal Resolver, which uses the deepest resolver found while walking the name.
- **Cryptographic climate (PQAI):** a claimed (unverified) AI-found classical attack on elliptic-curve discrete log has put secp256k1 ECDSA and pairing curves (BN254, BLS12-381) in question. We minimize what our trust path rests on: hashes and L1 state over signatures and pairings wherever there's a choice.

## 2. Users and what they do

- **Name owner** — holds ENSv2 roles on a name (e.g. `example.eth`). Connects it to a Durin `L2Registry` for: the name itself, a specific subname (`pay.example.eth`), or the whole subtree (wildcard, `*.example.eth`). Edits records. Can set emergency overrides on any name below them unless it is emancipated.
- **Subname holder** — owns a subname token in the Durin `L2Registry` on L2. Edits their records on L2. Can set emergency overrides on their own name from L1.
- **Anyone** — looks up a name and sees whether it resolves unruggably, what L1 currently returns, what L2 holds, and whether a change is still propagating.

## 3. Goals, non-goals, anti-goals

**Goals**
1. One L1 resolver that resolves Durin L2 records using only rollup-verified storage proofs.
2. Works with ENSv2: configurable on any name level, wildcard via ENSv2's deepest-resolver lookup.
3. Existing Durin deployments work unchanged on L2: same factory, registries, registrars, holders. Migration = switch resolver + set config on L1.
4. Emergency overrides on L1 for owners and holders, temporary, visible.
5. SPA for configuring names and editing records (address, text, contenthash), following the octocash stack.
6. Testnet first (Sepolia + Arbitrum Sepolia), then mainnet. First deployment is **Arbitrum only** (decided after build: live OP chains use dispute game type 9, which Unruggable 1.3.5 cannot read; OP needs a later resolver deployment). Arbitrum is `chainKey` 0.

**Non-goals (v1)**
- Minting subnames / registrar management (Durin.dev and Durin's registrar template cover this).
- Changes to Durin's L2 contracts.
- Chains whose finality rests on pairing-based ZK proofs or TEEs (Scroll, Linea, Base post-Azul) — later, clearly labeled.
- Reverse resolution (ENSIP-19) for L2 names.
- Records stored on L1 other than temporary overrides.

**Anti-goals** (failure even if it "works")
- Any admin, owner, upgrade path or signer on the resolver that could change answers.
- Any `ecrecover` / ECDSA signature check in our contracts.
- Overrides that grant anyone a power ENSv2 or Durin does not already give them.
- An app that hides staleness: users must see when L1 still shows old data, and when an override is active.

## 4. Constraints

- L2 side is Durin's `L2Registry` as deployed (non-upgradeable clones from `L2RegistryFactory` at `0xDddddDdDDD8Aa1f237b4fa0669cb46892346d22d`). We read its storage layout (ERC721 + ENS versionable resolver profiles: `recordVersions`, `versionable_addresses`, `versionable_texts`, `versionable_hashes`, `versionable_abis`, `names`, `baseNode`) directly; the layout is pinned to that implementation.
- Durin L2 nodes are global namehashes: `baseNode = namehash(name the registry was deployed for)`, subnodes `= keccak(parent, labelhash)`. So the L2 node for `bob.example.eth` equals its L1 namehash **only if** the registry was deployed for `example.eth`.
- ENSv2 custom resolvers reached via a parent suffix must implement `IExtendedResolver.resolve(bytes name, bytes data)`; the resolver receives the full DNS-encoded name.
- Proof verification uses Unruggable Gateways (`GatewayFetchTarget`, `GatewayRequest`, per-chain verifiers). Verifier owners can only change default gateway URLs.
- Stack mirrors `../octocash`: React Router v8 (`ssr: false`, prerendered routes), Vite, Tailwind 4, shadcn/Radix, wagmi + viem, TanStack Query, Biome, Vitest (unit + integration projects), bun; Foundry project under `contracts/`.

## 5. Approaches considered

- **A. One shared, admin-less resolver (chosen).** Single immutable contract; per-name config and overrides in its storage; fixed set of verifiers baked in at deploy. New chains/verifiers ⇒ new deployment that owners opt into. Chosen for the shortest trust story: nothing to upgrade or administer, one thing to audit, simplest for the app.
- **B. Per-name resolver from a factory.** Isolated storage and per-name verifier choice, but a deployment per user and per-name verifier choice muddies the "unruggable" claim (an owner can point at a non-checking verifier).
- **C. Extend ENSv2 `PermissionedResolver` with L2 fallback.** Gains fine-grained per-record permissions and L1/L2 mixing, but couples us to an upgradeable ENS proxy and its internals, blurs overrides into permanent L1 records, and is the most code to audit.

## 6. Architecture

```
            ┌──────────── L1 (Ethereum) ────────────┐
 wallet ──► Universal Resolver ──► UnruggableDurinResolver ──► Verifier (OP / Arbitrum, ownerless)
            ENSv2 registries ◄──── (role checks)         │            ▲ checks proofs vs rollup state on L1
                                                         │ OffchainLookup (CCIP-Read)
                                                         ▼            │
                                               Unruggable gateway (stock, anyone can run)
                                                         │ eth_getProof
                                                         ▼
            ┌──────────── L2 (OP / Arbitrum) ────────┐
              Durin L2RegistryFactory / L2Registry (unchanged)
```

Components:
1. **`UnruggableDurinResolver`** (new, L1) — config, resolution, overrides.
2. **Verifiers** (Unruggable code, our deployments) — one per chain, ownership renounced after deploy.
3. **Gateway** — stock `@unruggable/gateways` server (`bun run serve <chain>`), one per chain; we host one, anyone can.
4. **App** — SPA.

## 7. `UnruggableDurinResolver`

### 7.1 Configuration
- `setConfig(bytes name, uint256 chainKey, address l2Registry, bool wildcard, address verifier)` and `clearConfig(bytes name)`.
- `wildcard = false` ("this name only"): the config answers only for exactly `name`; descendants without their own config resolve empty. `wildcard = true`: it also answers for every descendant without its own config. (My call — makes the app's two scopes real.)
- `chainKey` indexes a fixed table set in the constructor: `{l2ChainId, defaultVerifier}`. No setter.
- **Verifier escape hatch (decided):** config may name an alternative `verifier` address for that name; zero ⇒ the chain's default. This exists so owners can recover in one tx if a rollup upgrade breaks the default verifier (precedent: Unruggable incident 2025-10-09, Base `AnchorStateRegistry` upgrade). It only affects names under that config. The resolver checks the alternative reports the same L2 chain where possible; the app flags any non-default verifier prominently on the name page.
- Stored per namehash of `name`. Descendants with another resolver closer to them never reach us (ENSv2 lookup).
- **Setter re-check (decided, final review):** each config stores its setter; it is *effective* only while that setter still passes the 7.4 check for the config's name. Lookups skip non-effective configs as if absent (keep walking toward the root), so a config dies with its setter's rights (name sold/expired, operator revoked). `setConfig` drops per-name gateway URLs when the chain or the setter changes.
- Constructor rejects a chain table with a zero chainId, zero verifier, or duplicate chainId.
- Authorization: caller holds `ROLE_SET_RESOLVER` on that name's ENSv2 entry (on the name's resource or the registry's `ROOT_RESOURCE`). For an L2-only subname with no registry entry, authority comes from the nearest registered ancestor (see 7.4).
- Optional per-name gateway URL list (`setGatewayURLs(name, string[])`, same auth). Empty ⇒ verifier's URLs. Only affects that name's liveness.
- Events for every change.

### 7.2 Resolution
`resolve(bytes name, bytes data)`:
1. Walk up `name` (DNS-encoded) to the nearest ancestor-or-self with config → `{chain, l2Registry, wildcard}`; if that config is not wildcard and is not for exactly `name`, return empty.
2. Decode `data`: `addr(bytes32)`, `addr(bytes32,uint256)`, `text(bytes32,string)`, `contenthash(bytes32)`, `ABI(bytes32,uint256)`, and `multicall(bytes[])` of those. Unknown selectors revert `UnsupportedResolverProfile`.
3. For each requested record: if an unexpired override exists for `(node, recordKey)`, use it; otherwise add it to one `GatewayRequest`.
4. If anything needs L2: build the request against `l2Registry` that (a) reads `baseNode` and checks the configured name is `baseNode` or a descendant of it (the resolver can compute the namehash chain from the DNS name, so this is a comparison against one of the name's ancestor namehashes). Reject otherwise, so a misconfigured registry fails loudly. This lets an owner reuse `example.eth`'s registry when configuring only `pay.example.eth`. (My call.); (b) reads `recordVersions[node]`; (c) reads the requested versioned slots. `fetch(verifier, req, callback, carry, urls)`.
5. Callback ABI-encodes results exactly like the underlying profile functions, merging overrides.
- Records for a node that has no token on L2 return empty (same as Durin today).

### 7.3 Emergency overrides
- `setOverrides(bytes name, OverrideWrite[] writes, uint64 expiresAt)` where a write is `{recordKey, value}` with `recordKey` covering addr(coinType), text(key), contenthash, ABI(contentType). `clearOverrides(bytes name, recordKey[] keys)`.
- `expiresAt` ≤ `block.timestamp + MAX_OVERRIDE` (constant; proposal 7 days). Default chosen by the app: 24h, comfortably longer than the v1 L2→L1 lag (≈1h min-age plus proof/gateway latency).
- Override value wins over L2 until expiry; after expiry the L2 value applies. The app always submits the same change on L2 too, so they converge.
- **Activity (decided, final review):** an override applies only while unexpired, while the config node that covered the name at write time (same version) still covers it, and while no config on the path from the name up to that node was set or cleared since the write (so overrides are never revived). An ENSv2-path override additionally requires that its setter still passes 7.4 for the name. `activeOverride(name, record)` exposes the same rule.
- **Precedence (decided):** each record override carries its origin (ENSv2 path or holder path). An ENSv2-path override can't be overwritten or cleared through the holder path while active; ENSv2-path callers can overwrite/clear either kind. Within the same origin, last write wins. Events record `msg.sender` and origin, so the app shows who set it.
- **Renewal (decided):** overrides can be renewed any number of times (each renewal is a visible L1 tx bounded by `MAX_OVERRIDE`). This is what makes a parent rescue of a compromised L2-only subname work: the parent can't fix the subname's L2 records, so it keeps the override alive. The app shows long-lived overrides as such.
- When the caller can't write the node on L2 (e.g. parent overriding a holder's subname), the app says so instead of queueing an L2 edit.
- Authorization: any of
  - **ENSv2 path** — caller "could already redirect this name" (7.4).
  - **L2 holder path** — `setOverridesAsHolder(name, writes, expiresAt, bytes proof)` (no caller-supplied context): the resolver calls `verifier.getStorageValues(verifier.getLatestContext(), req, proof)` for a request that reads `ownerOf(node)` in the configured `l2Registry` (and its `baseNode` check), and requires it equals `msg.sender`. The app gets the request from `holderRequest(name)` and the proof by calling the gateway's `proveRequest` with the verifier's latest context. Freshness bounded by the verifier window. Known gap: for up to the L2→L1 lag after a subname is transferred on L2, the previous holder can still prove ownership. Documented, not designed around.
- No signatures: all auth is `msg.sender`, so smart accounts / post-quantum accounts work unchanged.

### 7.4 "Could already redirect" and emancipation
A caller may override (or configure) name N iff, through ENSv2 roles, they could already change which resolver serves N:
- walk N's labels from the TLD registry downward through ENSv2 registries (stopping below the TLD: TLD-level registry operators are not considered);
- caller qualifies if, on the deepest registered entry E covering N, they hold `ROLE_SET_RESOLVER`, or, on any registered entry strictly above E within the walk, they hold `ROLE_SET_RESOLVER` (when N/E is served by inheritance) or `ROLE_SET_SUBREGISTRY` (can swap the subtree).
- **Emancipated**: if a parent registry is emancipated (nobody holds the dangerous roles), the parent's account no longer qualifies for names in that subtree — this falls out of the role check; we store no flag.
- For L2-only subnames (served by wildcard from `example.eth`), the `example.eth` owner qualifies (they can change `example.eth`'s resolver); the L2 holder qualifies via the holder path.
The exact role set and walk must be verified against ENSv2's `PermissionedRegistry`/`UniversalHelper` and documented with tests for each case.

- **Reading roles (decided, pre-deploy review):** roles are read by calling `roles(resource, account)` on each registry on the path, without an ERC-165 check: the deployed ENSv2 registries answer it with the same semantics as the pinned contracts-v2 source but advertise different interface ids. A registry that answers junk can only grant power over its own subtree, which its installer already controls. Known false positive (pre-existing, accepted): a registry's root-role holder with `ROLE_SET_RESOLVER` but not `ROLE_REGISTRAR` passes for an unregistered label under it, which ENSv2 itself would not let them redirect. No hijack follows for deployed WrapperRegistries (such children resolve through the v1 resolver); it matters only for an unusual UserRegistry setup.

### 7.5 Properties
- No owner, no upgrade, no signer, no `ecrecover`.
- `supportsInterface`: `IExtendedResolver`, ERC-165, ERC-7996. `supportsFeature` returns false for every feature (no `RESOLVE_MULTICALL`), so UniversalResolverV2 calls single profiles directly and splits multicalls through the batch gateway.

## 8. Verifiers and chains

| Chain (v1) | Verifier | Commit proof | Pairing/signature exposure | Min age (proposal) |
|---|---|---|---|---|
| OP Mainnet | `OPFaultVerifier` + `OPFaultGameFinder` | Cannon dispute game root claim → output root | none in normal path; BLS12-381 KZG precompile only in disputes over blob data; rollup upgrade keys are ECDSA multisig | `minAgeSec = 3600`, unchallenged + proper game |
| Arbitrum One | `ArbitrumVerifier` (BoLD) | Assertion chain | same as OP (`OneStepProverHostIo` uses `0x0A` for blob reads) | `minAgeBlocks ≈ 300` (~1h) |

**Measured (2026-12-05):** the Arbitrum One gateway proves an L2 block ~34k blocks (~2.4 h) behind the head, so real freshness is ~2–3 h, not ~1 h; the app should say "a few hours".

**Decided (post-build):** deploy Arbitrum only. OP stays in the table for reference and in the scripts behind `enabled: false`; it returns as a new resolver deployment once Unruggable supports OP's game type 9.
| Sepolia equivalents | same types | | | relaxed |

**Decided:** v1 accepts not-yet-final rollup state after the min-age (≈1h). Trust assumption, stated plainly in the app and docs: a false state root that goes unchallenged for the whole min-age window would be accepted. This is what gives "about an hour" freshness; full finality (≈3.5+ days OP, ≈6.4 days Arbitrum) was rejected as too slow for ordinary edits.

- Storage proofs: Keccak MPT (`EthVerifierHooks`) on both.
- We deploy our own verifiers with our gateway URLs, then renounce ownership. Existing Unruggable mainnet names mostly don't resolve today; the Arbitrum one uses `minAgeBlocks = 1` and an EOA owner — we don't reuse it.
- Later chains (new resolver deployment): Scroll, Linea (BN254-pairing ZK finality), Base (TEE + ZK multiproof since Azul). Labeled as such in the app.

## 9. App

Routes (SPA, prerender `/`):
- `/` — explainer + name search.
- `/:name` — status and records:
  - resolution status: which resolver serves it (UR lookup), whether it's ours, which config/registry/chain, emancipation state relevant to the viewer;
  - records table with three columns per record: **L2 now** (direct RPC read), **L1 now** (UR resolve through our resolver), **override** (if any, expiry, set-by); "propagating" badge when L2 ≠ L1 and no override; latest proven L2 block time from the verifier;
  - role-aware actions for the connected wallet.
- `/:name/setup` (owner): choose scope (this name / a specific subname / wildcard on this name), choose chain, pick existing `L2Registry` (verify `baseNode` matches) or deploy one via Durin's factory, then ENSv2 `setResolver` on the right entry + `setConfig`. Clear warnings when replacing a Durin `L1Resolver` setup.
- `/:name/edit`: L2 record edits (address per coin type, text keys incl. avatar/url/description/social, contenthash) via `L2Registry` multicall setters, chain switch handled.
- `/:name/emergency`: pick records, values, duration; L1 tx via ENSv2 path, or holder path (fetch proof from gateway first); app also queues the same edit on L2.
- Wallet: injected + WalletConnect (as octocash).

## 10. Repository layout

```
app/                 React Router SPA (octocash conventions)
contracts/           Foundry project
  src/UnruggableDurinResolver.sol
  script/            deploy resolver, deploy+renounce verifiers
  test/              unit (self/mock verifier), Sepolia fork tests
  lib/               unruggable-gateways, durin, ens-contracts (v2), openzeppelin
gateway/             docs + config to run the stock Unruggable gateway per chain
docs/
```

## 11. Testing

- Contracts: Foundry unit tests deploying a real Durin `L2Registry` on the same chain and using Unruggable's `SelfVerifier` (same-chain proofs) so resolution and holder proofs are exercised end-to-end locally; ENSv2 registries deployed locally to test every authorization case in 7.4 (owner, holder, operator, emancipated parent, L2-only subname, wildcard, misconfigured `baseNode`, expired override). Fork tests against Sepolia + OP/Arbitrum Sepolia.
- App: Vitest unit; integration against anvil (prool) like octocash.

## 12. Decided vs. left to the builder

Decided in conversation: Approach A; ENSv2 only; Durin L2 unchanged; owners and holders both edit; L1 emergency overrides for both; parent can override unless emancipated (ENSv2 emancipation, no own flag); "unruggable" = gateway trust; avoid ECDSA/pairings where there's a choice; v1 chains OP + Arbitrum; octocash stack.

Also decided after review: optimistic min-age (≈1h) over finality; per-name alternative verifier as escape hatch; ENSv2-path overrides take precedence over holder-path, renewable.

My calls (flag if wrong): exact min-age values in §8; `wildcard` flag in config; subname configs may reuse an ancestor's `L2Registry`; `MAX_OVERRIDE` = 7 days; TLD-level operators excluded from "could redirect"; holder auth = token owner only (not ERC721 approved/operators); per-name optional gateway URLs; no minting UI; testnet first.

Left to the builder: exact storage slot computation and request program; precise ENSv2 role walk (validated by tests); UI component design; gateway hosting setup; gas optimizations.
