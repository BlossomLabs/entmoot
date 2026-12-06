# Entmoot Web App (packages, reviews, bounties) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship Entmoot's package, review and bounty screens in one Deno Deploy app (site + gateway + cache API) for next week's hackathon.

**Architecture:** React Router SPA (Vite) built to `build/client`, served by a Hono `server.ts` that also mounts the existing gateway at `/arb` and a cache-only `/api`, with `Deno.cron` jobs and Deno KV. Every Ethereum read in the browser goes through a Colibri-backed viem transport; package facts shown as verified come from ENS resolution through `UnruggableEnsResolver`.

**Tech Stack:** React Router 7 (SPA), Vite, Tailwind 4 + shadcn, wagmi/viem, TanStack Query, Hono, Deno (serve, KV, cron), `@corpus-core/colibri-stateless`, `@x402/core` + `@x402/evm`, vitest + Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-06-entmoot-app-design.md` (read §5, §6, §10 before any task). Visual reference: canvas https://claude.ai/artifact/RtQtwzTmk2wP2wgXcw8Nja.

**Branch:** `feat/entmoot-app` in its own worktree, branched from `feat/ensv2-l2` after ENSv2 Task 8 completes (Tasks 1–7 here only need ENSv2 Tasks 1–7; Task 10 here needs ENSv2 Task 8's retargeted mirror).

## Global Constraints

- TypeScript only: never create `.js`, `.mjs` or `.cjs` files (configs included: `vite.config.ts`, `react-router.config.ts`).
- UI name "Entmoot" only in the app/CLI; repo, contracts and packages keep Unruggable names.
- Every Ethereum read in the browser and CLI goes through Colibri with `proofStrategy: VerifiedOnly`, calls pinned to a Colibri-verified block number (never `"latest"`), trust anchor = `trusted_checkpoint` baked at build time.
- Nothing from `/api` is ever labelled "verified". Labels: **Verified** (Colibri + resolver proof), **Content-checked** (IPFS CID verified), **Not yet proven** (plain Arbitrum reads).
- No RPC URL, API key or private key in the client bundle or any API response; server errors pass through `redact` from `gateway/app.ts`.
- The gateway stays reachable at exactly `/arb` (fixed in the deployed verifier).
- Colors: blues `#06D4E7` `#00B1F4` `#007DFC`, purple `#9333EA` / dark `#7A27D3`, pink `#E60AF6`, navy `#002C41`, yellow `#FFB900`; bg light `#F8F8F8`, dark `#121212`; primary button `#006BD6`; font Poppins; logo `public/entmoot-logo.svg`. Light and dark mode.
- x402: version 2, scheme `exact`, USDC on Arbitrum One via EIP-3009 `transferWithAuthorization`, signed by the connected wallet; no server-side payer key.
- Bounty claim tx is exactly `BountyPool.claim(bytes32 releaseHash, bytes32 evidenceHash)`; `releaseHash = keccak256(contenthash)` (`reviews/read.ts releaseHash`).
- Never print RPC URLs/keys (redact `dkey=`), never `cat .env`, never broadcast to a live network from tests or scripts.

## Review Focus

1. Colibri prover slow or unreachable, or verification fails → the page shows "Checking…" then a clear "Couldn't verify" state with the reason; it never shows unverified data under a Verified label (Task 2, Task 5 tests).
2. A package whose latest manifest lacks `shortDescription`, `links` or `avatar.png`, or whose IPFS fetch times out → its card and page still render with what's present (Task 4, Task 6 tests).
3. Wallet on the wrong chain (Ethereum) when paying or claiming → the page asks to switch to Arbitrum One and does not sign on the wrong chain (Task 8, Task 9 tests).
4. Paying for a review when the reviewer is down, returns an error, or the user reloads mid-job → no second payment for the same release+reviewer; the job id is kept in local storage and resumed (Task 8 tests).
5. Large release files (100–200 MB images) → download streams with progress and can be cancelled; nothing buffers the whole file in memory (Task 6 tests).

---

### Task 1: App skeleton and one-server deployment

**Files:**
- Create: `app/root.tsx`, `app/routes.ts`, `app/app.css`, `app/components/layout/{Header,Footer,Nav}.tsx`, `app/routes/{home,packages,package,version,review,reviewers,bounty}.tsx` (placeholders), `react-router.config.ts`, `vite.config.ts`, `server.ts`, `api/app.ts`, `api/health.ts`, `test/app/setup.ts`, `vitest.app.config.ts`
- Modify: `deno.json` (tasks), `package.json` (deps + `test:app`, `test:api` scripts), `.gitignore` (`build/`)
- Test: `test/api/server.test.ts`, `app/components/layout/Header.test.tsx`

**Interfaces:**
- Produces: `createServer(env: (k: string) => string | undefined, opts: { root?: string; log?: boolean }): Hono` in `api/app.ts` (mounts gateway `createApp(env)` under `/arb`, `/api/*`, static `root` with SPA fallback to `index.html`); routes `/`, `/packages/:ns?`, `/packages/:ns/:name`, `/packages/:ns/:name/:version`, `/review/:ns/:name/:version`, `/reviewers`, `/bounty`.
- `deno.json` tasks: `dev` (api + web), `dev:web` (`react-router dev`, Vite proxy `/api` and `/arb` to `:8000`), `dev:api`, `build`, `start` (`server.ts`), `check:server`.

- [ ] **Step 1: Write failing tests** — `server.test.ts`: `GET /arb/` returns the same JSON as `gateway/app.ts createApp(env)` `GET /`; `GET /api/healthz` → `{ ok: true }`; `GET /packages/dnp/prysm` with a temp `root` containing `index.html` → 200 HTML (SPA fallback); `GET /assets/missing.js` → 404 (no fallback for asset paths). `Header.test.tsx`: renders logo `img[src="/entmoot-logo.svg"]`, text "entmoot", nav links Packages, Reviews, Bounty and a disabled "Names — coming soon".
- [ ] **Step 2: Run** `bun run test:api && bun run test:app` → FAIL (modules missing).
- [ ] **Step 3: Implement** the skeleton per spec §5 and §8 (React Router `ssr: false`, `prerender: ["/"]`; Vite `build.target: "es2022"`, Tailwind 4; theme tokens from Global Constraints as CSS variables; Poppins via `@fontsource/poppins`).
- [ ] **Step 4: Run** tests → PASS; `deno task build` succeeds; `deno task check:server` clean.
- [ ] **Step 5: Commit** `feat(app): Entmoot skeleton served with the gateway`.

### Task 2: Colibri transport, verified block pinning and deployments

**Files:**
- Create: `app/lib/colibri.ts`, `app/lib/deployments.ts`, `scripts/checkpoint.ts`, `app/generated/.gitkeep`
- Test: `app/lib/colibri.test.ts`, `test/scripts/checkpoint.test.ts`

**Interfaces:**
- Produces: `colibriTransport(opts: { checkpoint: Hex; prover?: string }): Transport` (viem custom transport). Behaviour: `eth_call`/`eth_getStorageAt`/`eth_getBalance` with block tag `latest`/`pending`/`safe` are rewritten to the latest Colibri-verified block number; any result Colibri cannot verify throws `UnverifiedError`; reverts (incl. `OffchainLookup`) are returned verified so viem runs CCIP-Read. `l1Client(): PublicClient` (mainnet, this transport, `ccipRead` enabled).
- `scripts/checkpoint.ts`: fetches the latest finalized beacon checkpoint root from a beacon API given by `CHECKPOINT_BEACON_URL` (server-side, build time) and writes `app/generated/checkpoint.json` `{ root: Hex, slot: number, fetchedAt: string }`; `build` runs it first.
- `deployment(): Deployment` in `app/lib/deployments.ts`, selected by `VITE_DEPLOYMENT=local|mainnet`, loaded from `contracts/deployments/{local,mainnet,arbitrum}.json`: `{ l1: { universalResolver, ensResolver }, l2: { dnpController, publicController, reviewRegistry, bountyPool, reputation, identity, usdc, fromBlock }, names: { dnp: "dnp.dappnode.blossomlabs.eth", public: "public.dappnode.blossomlabs.eth" } }`.

- [ ] **Step 1: Failing tests** — with a mocked Colibri module: `eth_call` at `"latest"` is sent with the verified number; a Colibri verification error surfaces as `UnverifiedError` (never falls back); an `OffchainLookup` revert reaches viem's `ccipRead` (assert the gateway mock is hit and the callback call is also verified); config passed to Colibri has `proofStrategy: VerifiedOnly` and `trusted_checkpoint` equal to the generated root. Checkpoint script: given a mocked beacon response, writes the JSON with the root and slot.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement**, porting the spike's transport (`/tmp/claude-1000/s/746240379884/scratchpad/colibri-spike/src/spike.ts`) and its findings (`FINDINGS.md` there).
- [ ] **Step 4: Run** → PASS. Manual check: `deno task dev`, open `/` with a debug panel off by default; `l1Client().getEnsAddress({ name: "vitalik.eth" })` from the browser console returns the address.
- [ ] **Step 5: Commit** `feat(app): Colibri transport and deployments config`.

### Task 3: Read-only Arbitrum RPC proxy and KV helpers

**Files:**
- Create: `api/rpc.ts`, `api/kv.ts`
- Modify: `api/app.ts`
- Test: `test/api/rpc.test.ts`, `test/api/kv.test.ts`

**Interfaces:**
- Produces: `POST /api/rpc/arb` (JSON-RPC, single or batch ≤ 20) forwarding to `RPC_URL_ARB`; allowlist `eth_chainId`, `eth_blockNumber`, `eth_call`, `eth_getStorageAt`, `eth_getLogs` (range ≤ 50_000 blocks, `fromBlock` required), `eth_getTransactionReceipt`; everything else → JSON-RPC error `-32601`. Upstream errors → `{ code: -32000, message: "upstream error" }` with the original redacted in server logs only. `withLease(kv, key, ttlMs, fn)` in `api/kv.ts` (skip if a live lease exists); `kvCache(kv)` get/set JSON helpers.

- [ ] **Step 1: Failing tests** — disallowed method → `-32601`; `eth_getLogs` over 50_000 blocks or with `fromBlock: "earliest"` → error; upstream failure body containing `dkey=SECRET` never appears in the response; batch of 21 → 400; `withLease` runs `fn` once when called twice concurrently.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(api): read-only Arbitrum proxy and KV lease`.

### Task 4: Package index cron and package API

**Files:**
- Create: `api/packages/index-job.ts`, `api/packages/routes.ts`, `api/ipfs.ts`
- Modify: `api/app.ts`, `server.ts` (register cron `package-index` `*/10 * * * *`)
- Test: `test/api/packages.test.ts`

**Interfaces:**
- Consumes: `PackageController` events `PackageCreated(string name, address admin, address versions, address resolver)`, `VersionPublished(string pkg, uint256 index, string version, bytes contenthash, address publisher)`, `TagSet(string pkg, string tag, string version, address publisher)` (see `contracts/src/l2/PackageController.sol`); IPFS gateway `https://gateway.ipfs.dappnode.io`; CID checks reuse `agents/reviewer/ipfs.ts`.
- Produces: `refreshPackageIndex(deps): Promise<{ updated: number }>` (incremental from a stored block cursor, chunked `eth_getLogs`, only packages whose `latest` changed re-fetch their manifest); KV value `PackageCard = { ns: "dnp"|"public"; name: string; shortDescription?: string; categories: string[]; avatarCid?: string; latest?: string; quickbeam?: string; versions: number }`. Routes: `GET /api/packages?ns=` → `PackageCard[]` sorted by name; `GET /api/packages/:ns/:name` → `PackageCard & { versionsList: { version: string; contenthash: Hex; index: number }[] }`; `GET /api/avatar/:cid` → image bytes only if the CID verifies, `cache-control: public, max-age=31536000, immutable`.

- [ ] **Step 1: Failing tests** (anvil + real controllers from `contracts/out`, or recorded logs): two packages with versions and a `latest` tag produce two cards with the manifest's `shortDescription`; a package whose manifest has no `shortDescription` and no `avatar.png` still yields a card (Review Focus 2); a second run with no new events fetches no manifests; an avatar whose bytes don't match the CID → 502; IPFS timeout leaves the previous card in place.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS.
- [ ] **Step 5: Commit** `feat(api): package index and package routes`.

### Task 5: Verified package reads in the browser

**Files:**
- Create: `app/lib/packages.ts`, `app/lib/release.ts`
- Test: `app/lib/packages.test.ts`, `test/e2e/app-packages.test.ts`

**Interfaces:**
- Consumes: Task 2 `l1Client()`, `deployment()`.
- Produces: `versionName(ns, name, versionOrTag): string` (e.g. `v3-0-29.prysm.dnp.dappnode.blossomlabs.eth`; versions `x.y.z` → `vX-Y-Z`, tags as is); `resolveRelease(ns, name, versionOrTag): Promise<{ contenthash: Hex; cid: string; texts: Record<string,string>; steps: VerifyStep[] }>` reading `contenthash` and text keys `version`, `security`, `description`, `url` via the Universal Resolver on `l1Client()`; `VerifyStep = { id: "colibri"|"proof"|"ipfs"; status: "pending"|"ok"|"failed"; detail?: string }`; `releaseManifest(cid): Promise<DappnodeManifest>` and `releaseFiles(cid): Promise<{ name: string; size: number; cid: string }[]>` and `downloadFile(cid, name, onProgress, signal): Promise<void>` (streamed, CID-verified via `@helia/verified-fetch`, written through a `WritableStream` to the File System Access API or a streamed Blob fallback).

- [ ] **Step 1: Failing tests** — `versionName("dnp","prysm","3.0.29") === "v3-0-29.prysm.dnp.dappnode.blossomlabs.eth"`; `versionName("dnp","prysm","quickbeam")` keeps the tag; with a mocked client throwing `UnverifiedError`, `resolveRelease` rejects and the `colibri` step is `failed` (Review Focus 1); e2e (reuse `test/e2e/setup.ts` fork harness with a seeded `dnp` package, real gateway): the version name, `latest` and the bare package name resolve to the same contenthash through the Colibri-shaped transport configured for the local chain (a local verifying stub stands in for Colibri — document it); `downloadFile` with an `AbortSignal` aborted mid-stream stops without buffering (Review Focus 5: assert peak chunk count, not total size).
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS.
- [ ] **Step 5: Commit** `feat(app): verified package and release reads`.

### Task 6: Package screens

**Files:**
- Modify: `app/routes/{home,packages,package,version}.tsx`
- Create: `app/components/packages/{PackageCard,VersionList,TagBadge,VerifySteps,GetRelease,SecurityBanner,TrustLabel}.tsx`
- Test: `app/routes/*.test.tsx` for these four, `app/components/packages/*.test.tsx`

**Interfaces:**
- Consumes: Task 4 routes, Task 5 functions.
- Produces: `TrustLabel({ kind: "verified"|"content-checked"|"not-yet-proven" })` used by every later screen.

- [ ] **Step 1: Failing tests** — Packages: tabs `dnp`/`public`, search filters by name and description, card without avatar shows initials (Review Focus 2). Package: header comes from the verified latest manifest, `quickbeam` shows an "Unreleased" badge, version rows link to `/packages/dnp/prysm/3.0.29`. Version: `VerifySteps` shows pending → ok for colibri/proof/ipfs; on `UnverifiedError` shows "Couldn't verify" and hides the Verified label (Review Focus 1); `GetRelease` shows `npx entmoot pull v3-0-29.prysm.dnp.dappnode.blossomlabs.eth` with a copy button, and a per-file Download with progress and Cancel (Review Focus 5); `SecurityBanner` renders when the `security` text record is set. Home: search box navigates to `/packages?q=`.
- [ ] **Step 2–4:** run → FAIL, implement following the canvas boards Packages, Package, Version, run → PASS.
- [ ] **Step 5: Commit** `feat(app): package, version and home screens`.

### Task 7: Reviews index, reviewers and review status

**Files:**
- Create: `api/reviews/index-job.ts`, `api/reviews/routes.ts`, `app/routes/reviewers.tsx` (replace placeholder), `app/components/reviews/{ReviewList,ReviewerCard}.tsx`
- Modify: `server.ts` (cron `review-index` `*/5 * * * *`), `app/routes/{package,version}.tsx` (review status)
- Test: `test/api/reviews.test.ts`, `app/routes/reviewers.test.tsx`, `app/components/reviews/*.test.tsx`

**Interfaces:**
- Consumes: `reviews/read.ts` `getReviews(client, addresses, contenthash)`, `getReviewer(client, addresses, agentId)`, `getClaims`, `getPool`, `reviewsLine`.
- Produces: `GET /api/reviews/:contenthash` → `ReviewList`; `GET /api/reviewers` → `Reviewer[]` (approved only, with `agentURI` and parsed registration endpoints when the registration file's CID verifies); `GET /api/pool` → `PoolView`; `GET /api/claims/:contenthash` → `ClaimView[]`. All marked Not yet proven in the UI.

- [ ] **Step 1: Failing tests** — index job on anvil with one approved reviewer and one attestation returns it from `/api/reviews/:ch`; an unapproved attester appears only in `unvetted`; Reviewers page lists name, ERC-8004 id, reputation summary and a Not yet proven label; Version page shows "Reviewed by N agents · X USDC at stake · no open claims".
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS.
- [ ] **Step 5: Commit** `feat: reviews index and reviewer screens`.

### Task 8: Wallet and paid review requests

**Files:**
- Create: `app/lib/wallet.ts`, `app/lib/x402.ts`, `app/lib/jobs.ts`, `app/routes/review.tsx` (replace placeholder)
- Modify: `agents/reviewer/app.ts` (CORS for `ENTMOOT_ORIGIN`, default `https://unruggable-durin.blossom.deno.net`, allowing `content-type`, `x-payment`/`payment-signature` headers and exposing `payment-required`/`payment-response`)
- Test: `app/lib/x402.test.ts`, `app/routes/review.test.tsx`, `test/agents/reviewer-cors.test.ts`

**Interfaces:**
- Produces: wagmi config (injected + WalletConnect with `VITE_WC_PROJECT_ID`; chains Arbitrum One for writes, mainnet reads stay on Colibri); `payForReview(endpoint, body: { contenthash: Hex }, wallet): Promise<{ jobId: string }>` (POST, on 402 parse v2 requirements, require `scheme: "exact"`, `network` Arbitrum One, asset = deployment USDC, sign EIP-3009 with the wallet, retry with the payment header); `watchJob(endpoint, jobId): AsyncIterable<JobStatus>`; jobs persisted in local storage keyed `review:<reviewerAgentId>:<contenthash>`.

- [ ] **Step 1: Failing tests** — x402: a 402 with v1 or a non-Arbitrum network is refused before any signature; the signed authorization's `to`, `value`, `validBefore` match the requirements; wrong wallet chain → `switchChain` requested and nothing signed (Review Focus 3). Review page: an existing attestation for that reviewer shows "Already reviewed — free" and no pay button; a stored job id resumes polling after reload and no second payment is attempted (Review Focus 4); reviewer 5xx shows retry without re-signing. CORS test: preflight from the Entmoot origin gets the allow headers; another origin does not.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS.
- [ ] **Step 5: Commit** `feat: paid review requests from the browser`.

### Task 9: Bounty screen and claims

**Files:**
- Modify: `app/routes/bounty.tsx` (replace placeholder)
- Create: `app/components/bounty/{PoolSummary,ClaimList,ClaimForm,CoverageRules}.tsx`
- Test: `app/routes/bounty.test.tsx`, `app/components/bounty/ClaimForm.test.tsx`

**Interfaces:**
- Consumes: Task 7 `/api/pool`, `/api/claims/:contenthash`; Task 8 wallet; Task 5 `resolveRelease`.
- Produces: `ClaimForm` that takes a release (ns/name/version), computes `releaseHash = keccak256(contenthash)` from the verified contenthash, hashes the report text/file locally (`keccak256` of bytes) into `evidenceHash`, shows the `security-contact` text record of `dappnode.blossomlabs.eth`, and sends `claim(releaseHash, evidenceHash)` on Arbitrum One.

- [ ] **Step 1: Failing tests** — the tx args equal `keccak256(contenthash)` and `keccak256(reportBytes)`; the report itself is never sent anywhere by the app (assert no fetch with the report body); wrong chain → switch prompt, no tx (Review Focus 3); a release with no covered reviews shows "Not covered — a claim would revert" and disables submit; coverage rules text matches the agreed scope (copy from `docs/superpowers/specs/2026-12-06-agent-reviews-design.md` "what counts as a bug").
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS.
- [ ] **Step 5: Commit** `feat(app): bounty pool and claims`.

### Task 10: Copy bot in the server, demo runbook

**Files:**
- Modify: `server.ts` (import the retargeted mirror pass from `mirror/` and register `apm-mirror` `*/10 * * * *` behind `withLease`), `README.md`
- Create: `docs/entmoot-runbook.md`
- Test: `test/api/server-crons.test.ts`

**Interfaces:**
- Consumes: ENSv2 plan Task 8's mirror (writes to `PackageController`); Task 3 `withLease`.

- [ ] **Step 1: Failing test** — `server.ts` registers exactly `apm-mirror`, `package-index`, `review-index` (stub `Deno.cron`), each wrapped in a lease; with `MIRROR_KEY` unset the mirror cron logs "disabled" and does nothing.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS.
- [ ] **Step 5:** Runbook lists, in order, every user-run step for the mainnet demo: verifier + `UnruggableEnsResolver` on Ethereum; factory, controllers, `dnp`/`public` registration, review contracts on Arbitrum; APM import; `dappnode.blossomlabs.eth` resolver + `setConfig`; pool funding; reviewer container + ERC-8004 registration; Deno Deploy env vars (names only: `RPC_URL_MAINNET`, `RPC_URL_ARB`, `MIRROR_KEY`, `MIRROR_ADMIN`, `VITE_DEPLOYMENT`, `VITE_WC_PROJECT_ID`, `CHECKPOINT_BEACON_URL`); a smoke checklist per screen.
- [ ] **Step 6: Commit** `feat: copy bot cron and demo runbook`.

### Task 11 (stretch): `entmoot pull` CLI

**Files:**
- Create: `cli/package.json` (name `entmoot`, bin `entmoot`, published under dist-tag `quickbeam` by the user), `cli/src/main.ts`, `cli/src/pull.ts`
- Test: `test/cli/pull.test.ts`

**Interfaces:**
- Consumes: Task 2 transport (Node/Bun build of Colibri, `Colibri.register_storage` pointed at `~/.cache/entmoot`), Task 5 `versionName`, CID-verified fetch.
- Produces: `entmoot pull <ens-name> [--out <dir>] [--prover <url>]`: resolves, prints each check (Colibri, resolver proof, every file's CID), then `docker load` for image tarballs unless `--out`.

- [ ] **Step 1: Failing tests** — against the e2e fork harness with a local verifying stub: prints the four checks in order and writes files whose CIDs match; a tampered file aborts with a non-zero exit and no `docker load`.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS.
- [ ] **Step 5: Commit** `feat(cli): entmoot pull`.
- If Task 11 is not done before the hackathon, Task 6's `GetRelease` shows the command with "coming soon".
