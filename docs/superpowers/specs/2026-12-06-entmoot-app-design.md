# Entmoot web app — packages, reviews and bounties (hackathon version)

Status: draft for approval. Date: 2026-12-06. Hackathon: next week (agentic markets; ERC-8004 + x402).

## 1. Intent

Entmoot is the public face of this repo. For the hackathon it has to show one loop working on mainnet, end to end, in a browser:

1. Pick a DAppNode package and see its releases, checked from Ethereum, with no trusted server.
2. Pay a reviewer agent about 1 USDC (x402) to review a release, and watch its attestation land.
3. See who reviewed what, how much the bounty pool covers, and file a bug claim.

Names (Durin/ENSv2 app names) and package administration come later. The canvas "Entmoot — page designs" (https://claude.ai/artifact/RtQtwzTmk2wP2wgXcw8Nja) is the visual reference for every screen.

## 2. Goals

- The six package/review screens below work against mainnet (Arbitrum One + Ethereum) once the contracts are deployed, and against a local fork before that.
- Every Ethereum read the page shows goes through the Colibri light client (repo rule). Every package fact shown as "verified" comes from ENS resolution through our resolver (Arbitrum storage proofs checked on Ethereum), not from our API.
- One Deno Deploy deployment serves the site, the gateway and a small API.
- DAppNode's visual style; Entmoot name and walking-tree logo.

## 3. Non-goals (this version)

- Name screens (status/records, setup, edit, emergency). The nav shows "Names — coming soon".
- Package admin screens (publishers, recovery, emancipation, tags). Blossom holds those keys and acts from scripts.
- Durin migration (plan Tasks 9–10, paused).
- Publishing new versions from the UI (the copy bot publishes).
- Mobile-first polish beyond "usable on a phone".

Anti-goals: the API must never be able to make the page show something false as verified; no private keys or RPC keys in the browser bundle; no change to the gateway's `/arb` path (it is fixed in the deployed verifier).

## 4. Approaches considered

- **A. Static SPA like octocash** (React Router + Vite, served as static files), gateway separate. Simple, but no place for the cache API or crons; a second deployment.
- **B. One Deno app like thedao-initiatives (chosen by the user).** Hono serves the gateway at `/arb`, an API at `/api` and the built React Router site at `/`; `Deno.cron` jobs and Deno KV in the same deployment. One domain, no CORS between site and API, and the copy bot moves in as a cron.
- **C. Server-rendered pages.** Faster first paint, but answers rendered on the server would be trusted output; rejected.

## 5. Architecture

- **Repo layout.** `app/` (React Router SPA, Vite), `api/` (Hono routes + crons), `server.ts` (Deno Deploy entrypoint), existing `gateway/` mounted unchanged at `/arb`, existing `mirror/` run as a cron. `deno.json` tasks mirror thedao-initiatives: `dev` (api + web together), `dev:web`, `dev:api`, `build`, `start`, `typecheck`, `test`.
- **Stack.** React Router (SPA mode, prerender `/`), Vite, Tailwind + shadcn, wagmi + viem (injected + WalletConnect), TanStack Query. TypeScript only (repo rule: no .js/.mjs/.cjs).
- **server.ts.** Mounts gateway `createApp` at `/arb`, API at `/api`, serves `build/client` with SPA fallback; registers crons.
- **Crons.** `apm-mirror` (existing copy bot, every 10 min, Arbitrum writes need the bot key in env — unchanged). `package-index` (every 10 min): reads PackageController events on Arbitrum, fetches each `latest` release's `dappnode_package.json` and `avatar.png` from IPFS (CID-checked), stores a compact index in KV. `review-index` (every 5 min): reviews, claims, pool summary via `reviews/read.ts`.
- **API (cache only).** `GET /api/packages?ns=dnp|public` (name, short description, categories, avatar URL, latest version, review summary). `GET /api/avatar/:cid` (CID-checked image). `GET /api/reviews/:contenthash`, `GET /api/reviewers`, `GET /api/pool`. There is no RPC proxy: the browser never reads Arbitrum through the server's keyed RPC (an earlier `POST /api/rpc/arb` was dropped in the final review as an unmetered drain on the gateway's quota). Everything the API returns is labelled "From Entmoot's index" in the UI unless re-checked.
- **Trust split in the browser.**
  - *Verified* (Colibri + resolver proofs): a version's contenthash, tags, package/version text records — read with `getEnsText`/`getEnsResolver`-style calls against the Universal Resolver, executed through a Colibri-backed viem transport (CCIP-Read through our gateway, answer checked by our resolver inside the verified `eth_call`; the Universal Resolver must report that the answering resolver is ours, `deployment().l1.ensResolver`, or the proof step fails).
  - *Content-checked*: release files from IPFS, fetched with CID verification (`@helia/verified-fetch` or equivalent).
  - *Not yet proven* (Arbitrum facts from Entmoot's index, `/api/reviews`, `/api/reviewers`, `/api/pool`): reviews, claims, pool, reputation — shown with a "not yet proven" tag, as the reviews design says.
- **Addresses.** One `app/config/deployments.ts` read from `contracts/deployments/*.json` at build time, with a `local` profile for a fork.

## 6. Screens (this version)

Nav: Packages · Reviews · Bounty · Names (coming soon). Footer: GitHub link, "Built by Blossom Labs".

1. **Home** (`/`): what Entmoot is in two lines, search box, links to `dnp` and `public`, latest reviews.
2. **Packages** (`/packages/:ns?`): tabs `dnp` / `public`, search, grid of cards (avatar, name, short description, latest version, review badge). From the API index.
3. **Package** (`/packages/:ns/:name`): header from the verified `latest` release manifest (avatar, description, links, upstream version); tags `latest` and `quickbeam` (Unreleased badge); version list; review status per version.
4. **Version** (`/packages/:ns/:name/:version`): the verification steps live (Colibri → resolver proof → IPFS CID check), each with its result; "Get this release" (browser download of the verified files; the `npx entmoot pull …` command with copy); file list and sizes; reviews and open claims; `security` text-record banner when set.
5. **Request a review** (`/review/:ns/:name/:version`): reviewer picker (approved reviewers), price, wallet connect, x402 payment (USDC on Arbitrum, EIP-3009 authorization signed in the wallet), then job status polled from the reviewer until the attestation tx is mined; free if that reviewer already attested.
6. **Reviewers** (`/reviewers`): approved reviewer agents, ERC-8004 identity, reputation summary, recent reviews.
7. **Bounty** (`/bounty`): pool balance and caps, coverage rules (the agreed scope text), open/settled claims, "File a claim": a wallet tx to `BountyPool.claim(releaseHash, evidenceHash)` — the contract takes only the release and the report hash; severity and the reviewers who missed it are set by the pool owner when accepting. The page hashes the report locally and shows the `security-contact` text record to send it to privately. (Contract is authoritative; the canvas form's reviewer/severity fields become read-only context.)

## 7. CLI (`npx entmoot pull`)

In scope but last in the plan: a small Node CLI (`cli/`, published under the npm tag `quickbeam` until released) that resolves a package name with Colibri + our resolver, fetches and CID-checks the release, prints each check, and loads the image into Docker. If time runs out before the hackathon, the Version page keeps the command but marks it "coming soon".

## 8. Style

DAppNode colors (blues `#06D4E7` `#00B1F4` `#007DFC`, purple `#9333EA`/`#7A27D3`, pink `#E60AF6`, navy `#002C41`, yellow `#FFB900`; light bg `#F8F8F8`, dark `#121212`); button blue `#006BD6` for contrast; Poppins; logo = white walking tree on a four-corner gradient tile (purple TL `#5A2DCB`, yellow TR `#FFB800`, blue BL `#00B1F4`, magenta BR `#DE0CF5`), source `/tmp/claude-1000/s/746240379884/scratchpad/logo/entmoot-logo.svg` (to be copied into `public/`). Light and dark mode.

## 9. Testing

- Vitest + Testing Library for components and data hooks (mocked clients).
- API routes tested with Hono's request helper; the RPC proxy's allowlist and redaction tested explicitly.
- One fork test: the Version page's data layer resolves a real package version end to end against a local L1/L2 setup (reuse the repo's e2e harness).
- `deno check server.ts` and `typecheck` clean.

## 10. Decisions from the builder check (my calls unless marked)

- **Colibri (spike done 2026-12-06, works in the browser).** `@corpus-core/colibri-stateless` (MIT; ~17 KB gz JS + 1.45 MB WASM as a separate asset; Vite `build.target: es2022`) wrapped as a viem EIP-1193 transport. Verified in headless Chromium: plain and CCIP-Read ENS lookups (viem does the offchain round trip; Colibri verifies both the reverting call and the callback). Cold start ~3.9 s in the browser, ~0.2 s after reload (state cached), warm calls ~0.1–0.2 s. Required config: `proofStrategy: VerifiedOnly` (the default silently falls back to an unverified RPC) and every call pinned to a verified block number instead of `"latest"`. Trust anchor: the public checkpoint-sync endpoints block CORS, so the build bakes in a recent finalized checkpoint (`trusted_checkpoint`) refreshed at each build, instead of trusting the prover operator's own beacon endpoint. Spike code: `/tmp/claude-1000/s/746240379884/scratchpad/colibri-spike/src/spike.ts`. Open upstream question: flipped bytes in the proof's last ~40 bytes weren't caught; we report it to corpus.core and show proofs as verified meanwhile.
- **Unproven reads may drive hints, never claims.** Data from Entmoot's index (e.g. "this reviewer already attested, so it's free") may shape the UI, but money moves only on the wallet's own signature and the reviewer server's own checks.
- **Reviewers.** The app lists approved reviewers from `ReviewerApproval` events and reads each agent's ERC-8004 agentURI registration file (IPFS, CID-checked) for its endpoint; `app/config` can pin a fallback URL. The reviewer service adds CORS for the Entmoot origin (small change in `agents/reviewer/app.ts`, part of this plan). x402 is v2, `exact` scheme, USDC on Arbitrum via EIP-3009 `transferWithAuthorization`, signed in the wallet; the facilitator runs on the reviewer side.
- **Package index.** Built from `PackageController` events (`PackageCreated`, `VersionPublished`, `TagSet`) on both namespace controllers, fetched in block-range chunks (dRPC Arbitrum One serves `eth_getLogs`); about 272 packages; manifests and avatars fetched from `https://gateway.ipfs.dappnode.io` with CID checks, a few at a time, incremental (only packages whose `latest` changed). A KV lease stops overlapping cron runs.
- **Manifest fields.** From `dappnode_package.json`: `shortDescription`, `description`, `categories`, `links`, `upstreamVersion`/`upstream`, `author`, `license`; avatar from `avatar.png`. Missing fields are omitted.
- **Download.** The browser downloads each release file separately, streamed with CID verification and a progress bar; Docker images (100–200 MB) stream to disk (no full-buffer in memory). The CLI is the recommended path for images.
- **Addresses.** `contracts/deployments/{mainnet,arbitrum,local}.json`; the e2e setup writes `local.json` for a fork; the app reads the profile chosen at build time (`VITE_DEPLOYMENT=local|mainnet`). USDC, `ReviewRegistry`, `BountyPool`, ERC-8004 registries and the controllers all come from there.
- **Fork first, mainnet for the demo.** The plan builds and tests against the local fork harness. The mainnet demo needs the user's broadcasts first (verifier + resolver on Ethereum, package and review contracts on Arbitrum, APM import, `dappnode.blossomlabs.eth` pointed at the resolver, pool funded, reviewer running); the runbook lists them.
- **Server env.** Deno Deploy env holds the L1/L2 RPC URLs and the copy-bot key; none of it is exposed by any route (server errors are redacted). The gateway runs in-process via its existing `createApp(env)`.
- **Logo** is now in the repo at `public/entmoot-logo.svg`.
- **CLI** is built and tested here; publishing to npm under the `quickbeam` tag is the user's step.

## 12. Left to the builder

Component structure, query keys, exact cron batch sizes, loading/empty/error states (use the canvas as reference), the x402 client library choice (must sign EIP-3009 with the connected wallet, no server key), the Colibri JS package and how it is wired into viem.
