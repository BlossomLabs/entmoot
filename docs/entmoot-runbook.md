# Entmoot: mainnet demo runbook

Everything the hackathon demo needs, in order: one Deno Deploy app (`server.ts`) serves the site, the gateway at `/arb`, the cache-only `/api` and three crons (`apm-mirror`, `package-index`, `review-index`). The detailed procedures live in two existing runbooks, linked step by step instead of repeated here:

- [packages-runbook.md](packages-runbook.md): verifier, package tree, APM import, resolver, copy bot roles.
- [reviews-runbook.md](reviews-runbook.md): review contracts, pool, reviewer agent, x402, claims.

Rules (as in those runbooks): nothing in this repo broadcasts for you. Every transaction is one **you** send, from your own Foundry keystore (`--account <keystore>`), your wallet or the Safe. Never put a private key in a flag or a committed file. RPC URLs carry API keys: never paste them, or command output that may echo them, into logs, tickets or chat. Environment variables are listed by **name only**. Keep values in the host's secret store or the git-ignored `.env`.

## Status: what is already deployed

### Ethereum mainnet (done)

Sent from the owner wallet in three transactions (blocks 26572803, 26572806, 26572808). The app reads the fields it needs from `contracts/deployments/mainnet.app.json`, a tracked subset of the full deploy record `contracts/deployments/mainnet.json`, which you keep.

| | Address |
|---|---|
| Arbitrum verifier (ownerless, gateway URL frozen to `https://entmoot.blossom.deno.net/arb`) | `0x675C3EE0AE6F9F95B635fFbEECBAB74cd57Bd2fD` |
| `UnruggableEnsResolver` (`resolver` / `ensResolver`) | `0xaC0b19f09288A726A9eA391bFF765B41f6c417f8` |
| Universal Resolver used by the app | `0x06fdd07f007adac667177b46ab2eb9a75132cfd5` |
| ENSv2 root registry | `0x2553c09be6447beffdb86fa622ad41fb8f77a91e` |
| `blossomlabs.eth` subregistry holding `dappnode` | `0x37eA6Be0f0e7125189A7e27Ca1c6f172CD1Da793` |

`dappnode.blossomlabs.eth` was created with this resolver, and `setConfig` was sent in transaction 3/3 (packages-runbook steps 1, 7 and 8.1–8.3). Step 8.4, the check with a real client, waits until the import below is about 3 hours old.

### Arbitrum One (done)

Recorded in `contracts/deployments/arbitrum.json` (what the app reads), `arbitrum.l2names.json` and `arbitrum.reviews.json`.

| | Address |
|---|---|
| `PackageController` `dnp` (`dnpController`) | `0x4e0ccDEB1CFbF8E7F11EA98CB2d9d96c606b9741` |
| `PackageController` `public` (`publicController`) | `0x6fF6293574bF00d53C42F77BcC3385A24bBf27c2` |
| Factory / root (`arbitrum.l2names.json`) | `0x13583Dd33270BBD5D89409923C1e197077dBaF19` / `0x141062F0Bf50f25D47425BcB7d18E5540B151297` |
| `ReviewRegistry` | `0x024e6858642f7a7255E4E440a6a1663147a3d23A` |
| `BountyPool` (caps set: critical 30, high 10, medium 3 USDC) | `0x6519935e174EAE52d48030eA15F081CF73D8b0DB` |
| ERC-8004 Identity / Reputation | `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` / `0x8004BAa17C55a88189AE136b182e5fdA19dE9b63` |
| USDC | `0xaf88d065e77c8cC2239327C5EDb3A432268e5831` |
| Deploy block (`fromBlock`) | `530849174` (reviews: `530850147`) |

This covers packages-runbook step 2 and reviews-runbook steps 2 and 3.1 (caps). The deploy batch included no USDC deposit and no reviewer approval: both are still to do, below.

## Remaining steps, in order

### 1. Deploy the Entmoot app on Deno Deploy

The verifier's gateway URL is frozen, so the app **must** be served at `https://entmoot.blossom.deno.net`, and the gateway answers at exactly `/arb`. Until it does, no `*.dappnode.blossomlabs.eth` name resolves on Ethereum.

- Build: `deno task build`. It fetches a fresh finalized beacon checkpoint (Colibri's trust anchor), then builds the site into `build/client`. **Rebuild and redeploy within 14 days before the demo**: the app warns once the baked checkpoint is older than 14 days (`CHECKPOINT_MAX_AGE_DAYS`), so a build from earlier would show that warning on stage. The smoke checklist below runs on that fresh build. Entrypoint: `server.ts`. KV and cron are enabled in `deno.json` (`unstable: kv, cron`).
- The build task sets `CHOKIDAR_USEPOLLING=1` for the React Router build. Its prerender step starts internal file watchers; polling avoids the Deno Deploy native-watcher teardown crash (`Cannot add property watcherUnusable, object is not extensible`). This setting is scoped to the build command.
- Start with the copy bot off: leave `MIRROR_KEY` unset. The `apm-mirror` cron then logs `apm-mirror: disabled (MIRROR_KEY is not set)` and does nothing.

**Build-time variables** (they end up in the public bundle, so only public values belong here):

| Name | |
|---|---|
| `VITE_DEPLOYMENT` | `mainnet` (the default). Reads `mainnet.app.json` and `arbitrum.json`. |
| `VITE_WC_PROJECT_ID` | WalletConnect project id. Optional: without it only injected wallets are offered. |
| `VITE_REVIEWER_URL`, `VITE_REVIEWER_AGENT_ID`, `VITE_REVIEWER_PAY_TO` | Optional fallback reviewer (step 6). It is used when the index lists no usable endpoint. `VITE_REVIEWER_PAY_TO` pins the only payee. |
| `CHECKPOINT_BEACON_URL` | Optional beacon API for the checkpoint (may carry a key; never printed). The default is the public provider. |

**Runtime variables (secrets in the project):**

| Name | Read by |
|---|---|
| `RPC_URL_MAINNET` | gateway (L1), copy bot (APM) |
| `RPC_URL_ARB` | gateway (L2: an archive Arbitrum One RPC), both indexers, copy bot |
| `PACKAGE_CONTROLLER_DNP`, `PACKAGE_CONTROLLER_PUBLIC` | `package-index`, `/api/packages` and the copy bot. The package index and its API default to `dnpController` and `publicController` from `arbitrum.json`, like the review index; leave them unset there for mainnet. The copy bot has no default, so set both to those same values when you turn it on (step 3). |
| `PACKAGE_INDEX_FROM_BLOCK` | `package-index`. Optional: while both controllers come from `arbitrum.json` it defaults to its `fromBlock` (`530849174`). If you override a controller, unset means block 0, which takes thousands of chunks to catch up on a real chain. |
| `PACKAGE_INDEX_CONFIRMATIONS`, `REVIEW_INDEX_CONFIRMATIONS` | optional, default 64 |
| `REVIEW_REGISTRY`, `BOUNTY_POOL`, `REPUTATION_REGISTRY`, `REVIEW_INDEX_FROM_BLOCK` | `review-index`. Optional: they default to `arbitrum.json`. Leave them unset for mainnet. |
| `IPFS_GATEWAY` | optional, indexers' manifest and avatar fetches |
| `MIRROR_KEY`, `MIRROR_ADMIN`, `MIRROR_CHUNK` | copy bot (step 3). Unset `MIRROR_KEY` turns it off. |
| `REVIEW_ENDPOINT`, `REVIEW_PAY_TO`, `REVIEW_BUDGET_USDC_PER_DAY`, `REVIEW_MAX_PRICE_USDC` | copy bot's review hook (step 6). Off unless the budget is above 0. |
| `PORT` | set by the platform |

Leave `RPC_URL_OP`, `RPC_URL_SEPOLIA`, `RPC_URL_ARB_SEPOLIA` and `RPC_URL_OP_SEPOLIA` unset: the gateway serves only the chains whose RPC variables are set. `API_PROXY` is for local `dev:web` only.

**Historical storage proofs must work reliably.** The gateway needs `eth_getProof` at the Arbitrum block committed on Ethereum, not just at `latest`. Test repeated requests at that block: load-balanced endpoints can alternate between success and `missing trie node … state … is not available`. The gateway retries that specific error three times, then returns HTTP 503; other proof failures return 502. These retries are a mitigation, not a replacement for a working provider. If failures persist, fix the provider's historical-proof routing or replace `RPC_URL_ARB` in Deno Deploy and redeploy. An archive node that serves historical `eth_call` can still lack the trie history required by `eth_getProof` ([Arbitrum archive-node requirements](https://developer.arbitrum.io/run-a-node/more-types/run-archive-node)).

The env names match the task brief: `MIRROR_KEY` and `MIRROR_ADMIN` are the mirror's own names (`mirror/sync.ts`), so nothing is renamed. The copy bot also needs `PACKAGE_CONTROLLER_DNP` and `PACKAGE_CONTROLLER_PUBLIC`.

**Check the RPC's `eth_getLogs` range before relying on the indexers.** The indexers and `reviews/read.ts` ask for up to 50,000 blocks per `eth_getLogs` call. Make sure dRPC (or whichever provider you use) serves that range for Arbitrum One on your plan, with one call over a full 50k window from the deploy block:

```sh
cast logs --from-block 530849174 --to-block 530899173 --address 0x4e0ccDEB1CFbF8E7F11EA98CB2d9d96c606b9741 --rpc-url $RPC_URL_ARB | head -5
```

A range or "too many blocks" error means the plan is too small for the 50k chunk. Upgrade the plan or use another provider. Don't paste the error: it may contain the URL.

Check after the deploy:
- `curl -s https://entmoot.blossom.deno.net/api/healthz` returns `{"ok":true}`.
- `curl -s https://entmoot.blossom.deno.net/arb/` lists `arb`.
- The logs show `package-index: … package(s) updated` and `review-index: … refreshed`, and nothing logged contains an RPC URL.

### 2. APM import (packages-runbook steps 3–6)

1. Fork rehearsal: [packages-runbook step 3](packages-runbook.md#3-rehearse-the-import-on-a-fork).
2. **ERC-1155 receiver check** (packages-runbook step 4.0, finding F7). Every imported package token is minted to `MIRROR_ADMIN`. If that is a Safe, it needs the `CompatibilityFallbackHandler` (`onERC1155Received` must return `0xf23a6e61`), or every `createPackage` reverts. An EOA receives tokens without a callback.
3. Import with a temporary namespace-admin key, then **remove that key** (packages-runbook step 4). The copy bot refuses to run while its key is a namespace admin (ruling R18).
4. Wait about 3 hours (step 5), run the mainnet fork test (step 6), then do packages-runbook step 8.4: `contenthash` of `prysm.dnp.dappnode.blossomlabs.eth` equals APM's.

### 3. Turn on the copy bot (the `apm-mirror` cron)

Set `MIRROR_KEY` (the publisher-only bot key) and `MIRROR_ADMIN` (the package admin; never the bot key itself) in the Deno Deploy secrets, next to `PACKAGE_CONTROLLER_DNP`, `PACKAGE_CONTROLLER_PUBLIC`, `RPC_URL_MAINNET` and `RPC_URL_ARB`. Redeploy. Every 10 minutes the cron takes a KV lease (one run at a time across isolates) and runs the mirror's own pass (`mirror/sync.ts`). That pass pre-flights the roles and refuses to run if the key is a namespace admin, as in [packages-runbook step 9](packages-runbook.md#9-start-the-hosted-mirror-publisher-only).

This cron **replaces** the standalone `deno task mirror` project. Run only one of them per key: the review budget ledger lives in each project's own Deno KV, and two review-enabled runners per key could overspend (ruling R21).

### 4. `dappnode.blossomlabs.eth` resolver and `setConfig` (done)

Done in the Ethereum deploy (see Status). Repeat `setConfig` only in step 7, to add the apex resolver that holds `security-contact`.

### 5. Fund the pool and approve the reviewer (reviews-runbook steps 3–4)

1. Register the reviewer agent in ERC-8004 and set its agent wallet: [reviews-runbook step 4](reviews-runbook.md#4-register-the-reviewer-agent-and-set-its-agent-wallet).
2. From the pool owner: `USDC.approve(<bountyPool>, 50000000)`, `BountyPool.fund(50000000)`, then `BountyPool.approveReviewer(<agentId>, true)` ([reviews-runbook step 3](reviews-runbook.md#3-safe-caps-funding-reviewer-approval)). Only attestations made after the approval are covered.

### 6. Reviewer container (reviews-runbook step 5)

Deploy it as in [reviews-runbook step 5](reviews-runbook.md#5-deploy-the-reviewer-container-and-turn-on-the-copy-bots-reviews) (env names there and in `agents/reviewer/README.md`). Two checks specific to Entmoot:

- **`ENTMOOT_ORIGIN` must be unset or a bare origin, never empty.** Unset means the default `https://entmoot.blossom.deno.net`, which is the right value for the demo. A bare origin has a scheme and host, with no path and no trailing slash. An empty value makes the reviewer refuse to start.
- **x402 facilitator `/supported` (finding F4).** The facilitator must list x402 v2 `exact` on `eip155:42161`. A clean reviewer start (the `listening on` line) is the confirmation: the reviewer refuses to start without it. For a facilitator with a public `/supported`, check by hand as in reviews-runbook step 5. Never test with a real payment.

Then, optionally, turn on the copy bot's review hook (`REVIEW_ENDPOINT`, `REVIEW_PAY_TO`, `REVIEW_BUDGET_USDC_PER_DAY`, `REVIEW_MAX_PRICE_USDC` in the Deno Deploy secrets; reviews-runbook step 5, last part). If the reviewer's registration file is not pinned or indexed yet, rebuild the app with `VITE_REVIEWER_URL`, `VITE_REVIEWER_AGENT_ID` and `VITE_REVIEWER_PAY_TO` so the Request a review page can still reach it.

### 7. `security-contact` (reviews-runbook step 6)

Create the apex resolver with the record, then send `setConfig` again on mainnet with it ([reviews-runbook step 6](reviews-runbook.md#6-set-security-contact-on-dappnodeblossomlabseth)). The Bounty page shows the record once the proof window has passed (about 3 hours).

### 8. Smoke checklist, per screen

Test in a supported browser (below), against `https://entmoot.blossom.deno.net`.

- **Home `/`:** the latest reviews load and search goes to Packages. Light and dark mode both render.
- **Packages `/packages/dnp`, `/packages/public`:** cards show avatars, names, latest versions and review badges, all labelled as from Entmoot's index. Search filters.
- **Package `/packages/dnp/prysm`:** the header comes from the verified `latest` manifest, tags `latest` and `quickbeam` show, and the version list loads.
- **Version `/packages/dnp/prysm/<version>`:** the steps Colibri → resolver proof → IPFS CID check all pass and show **Verified** and **Content-checked**. "Get this release" downloads with progress. Reviews and open claims show as **Not yet proven**.
- **Request a review `/review/dnp/<name>/<version>`:** the reviewer picker shows the approved reviewer and its price. Pay 1 USDC with a real wallet, then the job status runs until the attestation tx. Requesting again for an attested release is free.
- **Reviewers `/reviewers`:** the agent, its ERC-8004 identity, its reputation summary and recent reviews.
- **Bounty `/bounty`:** pool balance 50 USDC and caps 30/10/3. The verified `security-contact` shows (after step 7). Open and settled claims are listed.
- **(a) Real wallet on the wrong chain (deferred from review):** MetaMask on **Ethereum mainnet**. Open the Request a review page and the Bounty claim form. Both must offer "Switch to Arbitrum One" and must not ask MetaMask to sign anything (no signature or transaction prompt) until you have switched.
- **(b) Claim simulate and send from a real wallet (deferred from review):** on Arbitrum One, pick a release with **no** covered review. The form warns "Probably not covered" (from Entmoot's index). Filing stays enabled: click it once with a short report, and the simulation must revert with NotCovered and the wallet must not open. On a covered release (after step 6), file a short demo report. The simulation runs first, then the wallet asks for exactly `claim(releaseHash, evidenceHash)` on the `BountyPool`. After sending, the Arbiscan link opens. "Download claim receipt" saves a JSON with `releaseHash`, `claimant`, `salt`, `reportHash`, `evidenceHash`, `chainId`, `pool` and `txHash`. "File another claim" warns while the receipt has not been downloaded, and so does closing or reloading the tab.
- **Colibri state across a rebuild with a new checkpoint (R5):** open a Version page and let it verify. In DevTools, Application, Cache Storage, note the one `colibri-…` cache. Rebuild and redeploy (`deno task build` fetches a newer checkpoint), then hard-reload the same page. Expect exactly one `colibri-…` cache with a **different** name (the old one and any `colibri-storage` are deleted), and the page verifies again with **Verified** labels and no errors in the console.

## Bug-claim procedure

The full procedure, with every command, is [reviews-runbook step 7](reviews-runbook.md#7-demo-script) items 4–6. In short:

1. **File first.** Use the Bounty page, or the hunter (`agents/hunter`), or `cast` by hand. Only `evidenceHash = keccak256(abi.encode(claimant, salt, keccak256(report)))` goes on chain (ruling R17). The commitment binds the claimant and a fresh random salt, so a copied hash or report can't be claimed by anyone else.
2. **Keep the receipt.** The Bounty page offers it as a download, with the tx hash. The hunter writes the report and the receipt as `agents/hunter/out/<releaseHash>.<evidenceHash>.md` and `….claim.json`, and never overwrites either, so a receipt always matches its report. Without the salt the claim can't be checked.
3. **Then send** the report and the receipt privately to the `security-contact`.
4. **The pool owner checks** that `cast keccak $(cast abi-encode "f(address,bytes32,bytes32)" <claimant> <salt> $(bun scripts/report-hash.ts report.md))` equals the claim's on-chain `evidenceHash`, then accepts or rejects. `scripts/report-hash.ts` hashes the file's raw bytes, whatever their size or content. Never use `cast keccak < report.md`: it reads a file that starts with `0x` as hex. For a file up to about 60 KiB, `cast keccak 0x$(xxd -p report.md | tr -d '\n')` gives the same hash. Among several valid claims for the same bug, the **earliest valid `filedAt` wins**.

## Browser support

The app needs `AbortSignal.any` (Safari 17.4+, Chrome 116+, Firefox 124+) and WebAssembly (Colibri). Older browsers can't run the verification steps, so demo on a current Chrome, Brave or Safari.
