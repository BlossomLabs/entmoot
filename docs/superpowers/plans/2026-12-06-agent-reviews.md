# Agent Reviews and Bug Bounties — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reviewer agents registered in ERC-8004 and hired with x402 attest DAppNode releases on Arbitrum; a Safe-owned bounty pool pays in-scope bugs in attested releases and writes outcomes to ERC-8004 Reputation; version names gain text records (for `security` and `notes`).

**Architecture:** Two new Arbitrum contracts, `ReviewRegistry` (no admin; attestations keyed by `keccak256(contenthash)`) and `BountyPool` (owned; USDC, approval intervals, claims, ERC-8004 feedback). A TypeScript read module (`reviews/`) used by agents and, later, Mirrormere. A reviewer agent (Hono + x402, runs in a container with SBOM tools), a bug-hunter agent, and an opt-in copy-bot hook. First, the package contracts gain version text records and the package resolver answers `text` for version and tag names.

**Tech Stack:** Solidity 0.8.28 / Foundry (existing `contracts/`), OpenZeppelin v5 (`Ownable2Step`, `SafeERC20`); TypeScript + viem, Vitest, prool/anvil (existing); Hono; an x402 server and client library (builder's choice); `@anthropic-ai/sdk` with model `claude-sonnet-5-5` for the written review; `syft` and `grype` CLIs; OSV.dev API for advisory publish dates.

**Spec:** `docs/superpowers/specs/2026-12-06-agent-reviews-design.md` (and `2026-12-05-dappnode-packages-design.md` §15 for Task 1)

## Global Constraints

- Network: Arbitrum One (`eip155:42161`) for `ReviewRegistry`, `BountyPool`, payments and feedback; no contract on Ethereum in this plan.
- ERC-8004 on Arbitrum One: Identity `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`, Reputation `0x8004BAa17C55a88189AE136b182e5fdA19dE9b63`. Not the Validation registry.
- USDC: Arbitrum native USDC `0xaf88d065e77c8cC2239327C5EDb3A432268e5831` (6 decimals).
- A release is identified by `keccak256(contenthash)` where `contenthash` is the raw ENSIP-7 bytes stored in `PackageRepo` (`0xe301…` / `0xe401…`), never a CID string.
- `ReviewRegistry` has no owner, no setter, and no way to edit or remove an attestation; one attestation per (releaseHash, agentId).
- `BountyPool`: coverage `90 days` from the attestation timestamp; covered = verdict `Pass` and timestamp inside one of the reviewer's approval intervals; revoking approval is not retroactive; no claim deposit; claims carry only `bytes32 evidenceHash`.
- Feedback: tag1 `"dappnode-review"`; accepted claim → value `-100`, decimals `0`, tag2 = severity name (`"critical"`, `"high"`, `"medium"`); clean close → value `100`, tag2 `"clean"`. The pool must never be authorised for any agent (ERC-8004 rejects self-feedback).
- Severity caps are owner-set; demo values `30` / `10` / `3` USDC (critical / high / medium); production placeholders `5,000` / `1,500` / `300`.
- Version text records: `PackageRepo._versionTexts` at storage **slot 6**, `mapping(bytes32 versionLabelhash => mapping(bytes32 keyHash => string))`; `setVersionText` and `setText` callable by `DEFAULT_ADMIN_ROLE` or `CREATE_VERSION_ROLE`. Slots 0–5 unchanged.
- No `ecrecover` in contracts. Contracts non-upgradeable.
- Never print RPC URLs or API keys (redact `dkey=`); never broadcast to a live network in tests or tasks; deploy scripts are dry-run only. No real x402 payment in tests (use a local stub facilitator).
- Existing files: don't modify `UnruggableDurinResolver` or its files. Package contracts change only in Task 1.

## Review Focus

- A version label vs. a tag label for `text`: `v3-0-29` reads that version's text; `latest` reads the text of the version it points to; an unknown label returns empty, never reverts — Task 1.
- Approval timing: attest while approved → revoke → claim still accepted; attest after revoke → not covered; re-approve later → only new attestations covered — Task 3.
- Coverage boundaries: a claim at exactly attestation + 90 days is accepted, one second later is refused; a claim filed in time may be accepted after the window — Task 3.
- `close` races: refused while any claim on the release is pending, refused for an agent named in an accepted claim, refused twice — Task 3.
- Paying for a release the reviewer already attested: no 402, the existing attestation is returned, no second `attest` — Task 7.

---

### Task 1: Version text records

**Files:**
- Modify: `contracts/src/packages/PackageRepo.sol`, `contracts/src/packages/PackageRequests.sol`, `contracts/src/packages/UnruggablePackageResolver.sol` (only if the callback needs a VERSION text branch)
- Test: `contracts/test/packages/PackageRepo.t.sol`, `contracts/test/packages/PackageResolver.t.sol`, `test/e2e/packages.test.ts`
- Modify: `docs/superpowers/specs/2026-12-05-dappnode-packages-design.md` only if an implementation detail differs (note it there)

**Interfaces:**
- Produces:
  - `PackageRepo.setVersionText(string calldata version, string calldata key, string calldata value)` — reverts `UnknownVersion(version)` if the version isn't published; emits `VersionTextChanged(string indexed indexedVersion, string version, string key, string value)`.
  - `PackageRepo.versionText(string calldata version, string calldata key) view returns (string)`.
  - `PackageRepo.setText` now `onlyAdminOrPublisher` (either role).
  - `PackageRequests.REPO_SLOT_VERSION_TEXTS = 6`.
  - Resolver: `text(node, key)` on a version name — if the label is a version label (`v` followed by a digit) read `_versionTexts[labelhash][keccak256(key)]`; otherwise treat it as a tag and read `_versionTexts[_tags[labelhash]][keccak256(key)]`. One output per text query. Tags can't look like versions (`PackageNames.checkTag`), so the label's shape decides.

- [ ] **Step 1: Failing tests** in `PackageRepo.t.sol`:
  - `test_versionText_slot6`: after `setVersionText("3.0.29","notes","hi")`, `vm.load(repo, keccak256(abi.encode(keccak256("notes"), keccak256(abi.encode(labelhash("v3-0-29"), uint256(6))))))` holds the short-string encoding of `"hi"`.
  - `test_setVersionText_roles`: publisher and admin succeed; a stranger reverts with the AccessControl error; unknown version reverts `UnknownVersion("9.9.9")`.
  - `test_setText_publisher`: the publisher may now call `setText`.
  - `test_versionText_overwrite`: setting again replaces; `""` unsets.
- [ ] **Step 2:** `cd contracts && forge test --match-path test/packages/PackageRepo.t.sol` → FAIL.
- [ ] **Step 3:** Implement in `PackageRepo.sol` (append the mapping after `registry`; keep slot comments).
- [ ] **Step 4:** Failing resolver tests in `PackageResolver.t.sol` (same harness as existing text tests):
  - `test_text_version`: `text(v3-0-29.prysm.dnp…, "notes")` = `"hi"`.
  - `test_text_tag`: `text(latest.prysm.dnp…, "notes")` = `"hi"` when `latest` → 3.0.29; after `setTag("latest","3.0.30")` with no notes → `""`.
  - `test_text_unknownLabel`: `text(v9-9-9.prysm…, "notes")` and `text(nope.prysm…, "notes")` → `""`, no revert.
  - `test_text_version_multicall`: a multicall mixing `contenthash` and two `text` keys on a version name returns all three.
- [ ] **Step 5:** Implement the VERSION text branch in `PackageRequests.forPackage` (+`outputCount` = 1 for VERSION text) and the resolver callback; run `forge test --match-path 'test/packages/*'` → PASS; full `forge test --no-match-contract DeployFork` → PASS.
- [ ] **Step 6:** Extend `test/e2e/packages.test.ts`: set `notes` on a version and `security` on another; assert both through UniversalResolverV2 for the version name and through `latest`. `bun run test:e2e` → PASS.
- [ ] **Step 7:** Commit `feat(packages): version text records (slot 6) and resolver text for version/tag names`.

### Task 2: `ReviewRegistry`

**Files:**
- Create: `contracts/src/reviews/ReviewRegistry.sol`, `contracts/src/reviews/IERC8004.sol` (minimal `IIdentityRegistry { isAuthorizedOrOwner(address,uint256) view returns (bool); ownerOf(uint256) view returns (address); }` and `IReputationRegistry { giveFeedback(...); getSummary(...); }` with the exact signatures from erc-8004-contracts @ b9e466c)
- Test: `contracts/test/reviews/ReviewRegistry.t.sol`, `contracts/test/reviews/mocks/MockIdentity.sol`

**Interfaces:**
- Produces:
  - `enum Verdict { Pass, Problems }`
  - `struct Attestation { uint256 agentId; Verdict verdict; uint64 timestamp; string reportURI; }`
  - `constructor(IIdentityRegistry identity)`
  - `function attest(bytes calldata contenthash, uint256 agentId, Verdict verdict, string calldata reportURI) returns (bytes32 releaseHash)` — requires `identity.isAuthorizedOrOwner(msg.sender, agentId)` (else `NotAgent(agentId)`), `contenthash.length > 0`, non-empty `reportURI`, no prior attestation (else `AlreadyAttested(releaseHash, agentId)`).
  - `function attestation(bytes32 releaseHash, uint256 agentId) view returns (Attestation memory)` (timestamp 0 = none)
  - `function reviewersOf(bytes32 releaseHash) view returns (uint256[] memory)`
  - `event Attested(bytes32 indexed releaseHash, uint256 indexed agentId, Verdict verdict, string reportURI, bytes contenthash)`

- [ ] **Step 1: Failing tests:** `test_attest_stores` (fields, timestamp = `block.timestamp`, event incl. contenthash); `test_attest_notAgent`; `test_attest_twice` reverts; `test_attest_twoReviewers` (`reviewersOf` order); `test_attest_emptyInputs`; `test_releaseHash` = `keccak256(contenthash)`.
- [ ] **Step 2:** `forge test --match-path 'test/reviews/ReviewRegistry.t.sol'` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Fork test `test_fork_realIdentity` (skips with a message when `RPC_URL_ARB` is unset): on an Arbitrum One fork, `register("ipfs://x")` on the real Identity registry from a fresh address, then `attest` succeeds from that address and fails from another. → PASS.
- [ ] **Step 5:** Commit `feat(reviews): ReviewRegistry`.

### Task 3: `BountyPool`

**Files:**
- Create: `contracts/src/reviews/BountyPool.sol`
- Test: `contracts/test/reviews/BountyPool.t.sol`, `contracts/test/reviews/mocks/MockReputation.sol`, `contracts/test/reviews/mocks/MockUSDC.sol`

**Interfaces:**
- Consumes: `ReviewRegistry.attestation`, `Verdict`, `IReputationRegistry` from Task 2.
- Produces:
  - `enum Severity { Medium, High, Critical }`; `enum ClaimStatus { Pending, Accepted, Rejected }`
  - `struct Claim { bytes32 releaseHash; address claimant; bytes32 evidenceHash; uint64 filedAt; ClaimStatus status; }`
  - `constructor(address owner, IERC20 usdc, ReviewRegistry reviews, IReputationRegistry reputation)` (`Ownable2Step`)
  - `uint256 public constant COVERAGE = 90 days`
  - `approveReviewer(uint256 agentId, bool approved)` onlyOwner — opens/closes an interval; `isCovered(bytes32 releaseHash, uint256 agentId, uint256 at) view returns (bool)` = attestation exists, `Pass`, timestamp inside an approval interval, `at <= timestamp + COVERAGE`.
  - `setCap(Severity, uint256)` onlyOwner; `cap(Severity) view`
  - `fund(uint256 amount)` (transferFrom)
  - `claim(bytes32 releaseHash, bytes32 evidenceHash) returns (uint256 claimId)` — requires some reviewer of the release `isCovered(…, block.timestamp)` (else `NotCovered`), non-zero hash.
  - `accept(uint256 claimId, Severity severity, uint256 amount, uint256[] calldata agentIds)` onlyOwner — Pending only; `amount <= cap(severity)` and `<= balance`; each agentId `isCovered(release, agentId, claim.filedAt)`, no duplicates; pays claimant; `giveFeedback(agentId, -100, 0, "dappnode-review", severityName, "", "", claim.evidenceHash)` per agent; records `missed[releaseHash][agentId] = true`.
  - `reject(uint256 claimId, string calldata reasonURI)` onlyOwner — Pending only.
  - `close(bytes32 releaseHash, uint256 agentId)` — anyone; requires covered attestation whose window has ended, `pendingClaims[releaseHash] == 0`, `!missed`, not closed; `giveFeedback(agentId, 100, 0, "dappnode-review", "clean", "", "", bytes32(0))`.
  - `withdraw(uint256 amount, address to)` onlyOwner.
  - Events: `ReviewerApproval(uint256 indexed agentId, bool approved)`, `ClaimFiled(uint256 indexed claimId, bytes32 indexed releaseHash, address claimant, bytes32 evidenceHash)`, `ClaimAccepted(uint256 indexed claimId, Severity severity, uint256 amount, uint256[] agentIds)`, `ClaimRejected(uint256 indexed claimId, string reasonURI)`, `Closed(bytes32 indexed releaseHash, uint256 indexed agentId)`.

- [ ] **Step 1: Failing tests** (mock reputation records calls):
  - `test_coverage_approval_intervals`: attest while approved → covered; revoke → still covered; attest after revoke → not; re-approve → new attestation covered.
  - `test_coverage_problems_notCovered`.
  - `test_claim_window`: at `t+90d` ok, `t+90d+1` → `NotCovered`; filed in time, accepted after window → ok.
  - `test_accept_pays_and_feedback`: claimant balance += amount; feedback `(-100, "dappnode-review", "high")` for each named agent; `amount > cap` and `amount > balance` revert; uncovered or duplicate agentId reverts; non-owner reverts.
  - `test_reject`; `test_accept_twice` reverts.
  - `test_close`: refused before window end, refused while a claim is pending, refused for a missed agent, succeeds for another agent of the same release, refused twice; feedback `(100, "clean")`.
  - `test_fund_withdraw`.
- [ ] **Step 2:** → FAIL. **Step 3:** implement. **Step 4:** → PASS.
- [ ] **Step 5:** Fork test `test_fork_realReputation` (skip without `RPC_URL_ARB`): deploy pool + registry on an Arbitrum fork with the real Identity and Reputation; register an agent from another address; accept a claim; `getSummary(agentId, [pool], "dappnode-review", "")` returns `(1, -100, 0)`; then `close` on another release → summary count 2. If the live registry's behaviour differs from the spec, adapt and note it in the spec's §8.
- [ ] **Step 6:** Commit `feat(reviews): BountyPool`.

### Task 4: Deploy script and config

**Files:**
- Create: `contracts/script/DeployReviews.s.sol`, `contracts/script/reviews.json`
- Test: `contracts/test/reviews/DeployReviews.t.sol`

**Interfaces:**
- `reviews.json`: `{ "arbitrum": { "identity": "0x8004A169…a432", "reputation": "0x8004BAa1…9b63", "usdc": "0xaf88…5831", "owner": "<SAFE ADDRESS>", "caps": { "critical": 30000000, "high": 10000000, "medium": 3000000 } } }`. Script refuses a placeholder owner on broadcast (same pattern as `packages.json`), writes `deployments/reviews.arbitrum.json` (dry run → `reviews.arbitrum.dryrun.json`, git-ignored).
- Caps are set in the constructor path by the deployer only if the deployer is the owner; otherwise the script prints the Safe calls (`setCap`, `approveReviewer`) as Safe Transaction Builder JSON under `deployments/`.

- [ ] **Step 1:** Failing test: running the script against a fixture config deploys both contracts with the configured addresses; placeholder owner reverts with a clear message.
- [ ] **Step 2–4:** implement → PASS; dry run on an Arbitrum fork prints addresses and gas.
- [ ] **Step 5:** Commit `feat(reviews): deploy script (dry run only)`.

### Task 5: `reviews/` read module

**Files:**
- Create: `reviews/abi.ts`, `reviews/read.ts`, `reviews/types.ts`
- Test: `test/reviews/read.test.ts` (anvil + `forge build` artifacts, like `test/e2e/setup.ts`)
- Modify: `package.json` (`test:reviews`), add `vitest.reviews.config.ts`

**Interfaces:**
- Produces (all take a viem `PublicClient` for Arbitrum and a `{ registry, pool, reputation }` address set):
  - `releaseHash(contenthash: Hex): Hex`
  - `getReviews(c, addrs, contenthash): Promise<Review[]>` — `Review = { agentId: bigint; verdict: 'pass' | 'problems'; timestamp: number; reportURI: string; covered: boolean; coveredUntil: number | null; missed: boolean; closed: boolean }`
  - `getReviewer(c, addrs, agentId): Promise<{ agentId; owner: Address; agentURI: string; approved: boolean; reputation: { count: number; value: number } }>`
  - `getClaims(c, addrs, contenthash): Promise<ClaimView[]>`; `getPool(c, addrs): Promise<{ balance: bigint; caps: Record<'critical'|'high'|'medium', bigint> }>`
  - `reviewsLine(reviews): string` — e.g. `"2 reviews, covered until 2027-03-06"` / `"no reviews"` (used by the CLI later).
- [ ] **Steps:** failing tests on a local anvil with mocks deployed → implement → PASS → commit `feat(reviews): typed read module`.

### Task 6: Reviewer checks

**Files:**
- Create: `agents/reviewer/checks/manifest.ts`, `compose.ts`, `secrets.ts`, `vulns.ts`, `report.ts`, `agents/reviewer/release.ts`
- Test: `test/agents/reviewer/checks.test.ts`, fixtures under `test/agents/fixtures/releases/{clean,secret,privileged,oldcve}/`

**Interfaces:**
- `type Finding = { check: 'manifest' | 'compose' | 'secrets' | 'vulns' | 'model'; severity: 'critical' | 'high' | 'medium' | 'info'; title: string; detail: string; file?: string }`
- `loadRelease(dir: string): Promise<Release>` (manifest, compose, wizard, file list, image archives)
- `checkManifest(r)`: listed files exist, platforms match image archives, upstream version present.
- `checkCompose(r)`: `privileged`, host network, host mounts outside volumes, `ports` bound to `0.0.0.0` for admin/RPC ports, env defaults that look like addresses (fee recipient) — each a finding unless disclosed in manifest `warnings`/description.
- `checkSecrets(r)`: private keys (hex 64 with key-like names, PEM, mnemonic word lists), API tokens; in files and in image layers (unpacked tar).
- `checkVulns(r, at: Date, deps)`: runs `syft` → `grype` per image; for each vulnerability fetches the OSV record (`https://api.osv.dev/v1/vulns/<id>`) and keeps those with `published < at` and a fixed version; `deps` injects the CLI runner and fetch for tests.
- `buildReport(release, findings, modelReview): { json, markdown, verdict: 'pass' | 'problems' }` — `problems` iff any finding is `critical`/`high`/`medium`.
- [ ] **Steps:** failing tests per fixture (clean → pass; secret → critical; privileged undisclosed → high, disclosed → info; oldcve with stubbed syft/grype/OSV → high, a CVE published after `at` ignored) → implement → PASS → commit `feat(reviewer): release checks and report`.

### Task 7: Reviewer service (x402)

**Files:**
- Create: `agents/reviewer/app.ts` (Hono), `agents/reviewer/main.ts`, `agents/reviewer/jobs.ts`, `agents/reviewer/model.ts`, `agents/reviewer/pin.ts`, `agents/reviewer/registration.json` (ERC-8004 registration file template), `agents/reviewer/Dockerfile`, `agents/reviewer/README.md`
- Test: `test/agents/reviewer/app.test.ts`

**Interfaces:**
- `POST /review` body `{ name: string }` (a version name under `dnp|public.dappnode.blossomlabs.eth`) or `{ contenthash: Hex }`.
  - Resolves the contenthash by reading `repoByLabel` → `getByVersion` on Arbitrum (v1; ruling: the spec's Colibri path arrives with the CLI in the web app plan — note this in the spec §4.4). Unknown name → 404.
  - Already attested by this agent → `200 { attestation }`, no payment.
  - Else x402: without payment `402` with requirements (`network: eip155:42161`, asset USDC, `PRICE_USDC` env, payTo = agent wallet); with valid payment → `202 { jobId }`.
- `GET /review/:jobId` → `{ status: 'queued'|'running'|'done'|'failed', attestationTx?, reportURI?, verdict? }`.
- Job: fetch release from IPFS (gateway from env, default `https://gateway.ipfs.dappnode.io`) and verify every file against the CID (`@helia/verified-fetch` or CAR verification — builder's choice), run Task 6 checks, `model.ts` asks `claude-sonnet-5-5` for a written review of compose, wizard and the diff from the previous version (prompt in the file; findings it reports are `model` findings), pin report via `pin.ts` (`pinJson(obj): Promise<string /* ipfs://… */>`, provider from env), call `ReviewRegistry.attest` from the agent wallet.
- Env: `RPC_URL_ARB`, `AGENT_ID`, `AGENT_KEY_FILE` (path, never the key in env/logs), `PRICE_USDC`, `X402_FACILITATOR_URL`, CDP keys, `ANTHROPIC_API_KEY`, pin provider keys.
- [ ] **Steps:** failing tests with a stub facilitator and an anvil Arbitrum fork (mock checks/model/pin): 402 shape; paid → job → `attest` mined; second request for the same release returns the attestation without 402; unknown name 404; errors never contain RPC URLs (reuse `redact` from `gateway/app.ts`) → implement → PASS → commit `feat(reviewer): x402 review service`.

### Task 8: Bug-hunter agent

**Files:**
- Create: `agents/hunter/main.ts`, `agents/hunter/scan.ts`
- Test: `test/agents/hunter.test.ts`

**Interfaces:**
- Watches `Attested` (Pass) on `ReviewRegistry`; for each covered release runs `checkVulns(r, attestationTime, deps)` and `checkSecrets`; on a finding writes the full report to `agents/hunter/out/<releaseHash>.md` (git-ignored), computes `evidenceHash = keccak256(report bytes)`, calls `BountyPool.claim`. Never publishes the report. `--dry-run` default; `--live` requires `--yes`.
- [ ] **Steps:** failing tests (seeded release with an old CVE → one claim with the right hash; a CVE published after attestation → no claim; not covered → no claim; dry-run sends nothing) → implement → PASS → commit `feat(hunter): bug-hunter agent`.

### Task 9: Copy-bot hook and end-to-end

**Files:**
- Modify: `mirror/sync.ts` (+ config) — after publishing new versions, if `REVIEW_ENDPOINT` is set and the daily budget (`REVIEW_BUDGET_USDC_PER_DAY`, default 0 = off) allows, `POST /review` with an x402 client paying from the bot wallet.
- Create: `test/reviews/e2e.test.ts`, `docs/reviews-runbook.md`
- Modify: `docs/superpowers/specs/2026-12-06-agent-reviews-design.md` (§4.4 ruling from Task 7, any §8 deviation)

- [ ] **Step 1:** Failing mirror tests: budget 0 → no request; budget reached → stops; request failure doesn't fail the sync.
- [ ] **Step 2:** End-to-end on an Arbitrum One fork (skip without `RPC_URL_ARB`): deploy package contracts (fixture), ReviewRegistry, BountyPool; register the reviewer in the real Identity registry; reviewer service with stub facilitator and stubbed checks reviews a seeded release → attestation; hunter files a claim; owner accepts → claimant paid, `getSummary` = `(1, -100)`; `reviews/read.ts` shows it.
- [ ] **Step 3:** Runbook for the mainnet demo, in order, every broadcast run by the user: (1) packages live per `docs/packages-runbook.md`, incl. Task 1's contracts; (2) `DeployReviews` broadcast; (3) Safe: `setCap` ×3, `fund` 50 USDC, `approveReviewer`; (4) register reviewer agent (`register(agentURI)`) and set its agent wallet; (5) deploy reviewer container with env; (6) set `security-contact` on `dappnode.blossomlabs.eth`; (7) demo script: request review → attestation → hunter claim on the seeded `public` test package → Safe accepts.
- [ ] **Step 4:** All suites pass: `forge test --no-match-contract DeployFork`, `bun run test:e2e`, `test:mirror`, `test:reviews`, `test:gateway`.
- [ ] **Step 5:** Commit `feat(reviews): copy-bot hook, e2e, runbook`.
