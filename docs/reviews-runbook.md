# Agent reviews and bug bounties: mainnet demo runbook

The whole demo on Arbitrum One (reviews, pool, payments, feedback) and Ethereum mainnet (names), with small real amounts: reviews at 1 USDC, a 50 USDC pool, caps 30 / 10 / 3 USDC (agent-reviews spec §9). Steps run in this order.

Rules for every step:
- Nothing in this repo broadcasts for you. Every transaction is a command **you** run with your own Foundry keystore (`--account <keystore>`), or a Safe transaction. Never put a private key in a command-line flag or a committed file. Service keys (mirror bot, reviewer, hunter) come from the environment (a host secret) or a runtime secret mount outside the repository, mode 600.
- RPC URLs carry API keys: never paste them into logs, tickets or chat. The tools redact them (`dkey=` included).
- Env variables are named below without values; keep them in the git-ignored `.env` or the host's secret store.

Addresses used throughout (Arbitrum One): ERC-8004 Identity `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`, Reputation `0x8004BAa17C55a88189AE136b182e5fdA19dE9b63`, native USDC `0xaf88d065e77c8cC2239327C5EDb3A432268e5831` (6 decimals). Severity enum in `BountyPool`: `0` medium, `1` high, `2` critical.

Rehearsal first: `bun run test:reviews` runs the whole loop below on an Arbitrum One fork (`test/reviews/e2e.test.ts`: package tree, `ReviewRegistry`, `BountyPool`, the reviewer registered in the real Identity registry, the copy bot paying the reviewer over x402 with real USDC, attestation, hunter claim, the Safe's accept, payout and `getSummary` = `(1, -100)`). It needs `RPC_URL_ARB` and is skipped without it.

## 1. Packages live

Follow `docs/packages-runbook.md` to the end of its step 9: verifier, `DeployL2Names`, the import with a temporary namespace-admin key that is removed right after, `DeployEnsResolver` (with its linked library), `dappnode.blossomlabs.eth` configured in ENSv2, and the hosted mirror running as a publisher only. Version text records (the `security` notice, packages spec §15) are part of the ENSv2 `PackageController` (`setVersionText`); no other package contract is needed.

Result: `deployments/arbitrum.l2names.json` (`factory`, `root`, `dnp`, `public`, …) and `deployments/mainnet.json` (`resolver`).

## 2. DeployReviews on Arbitrum One

1. In `contracts/script/reviews.json` set `arbitrum.owner` to the Safe. Leave `reviewers` empty (the agent is registered in step 4) and the demo caps as they are (`30000000` / `10000000` / `3000000`).
2. Dry run (writes `deployments/arbitrum.reviews.dryrun.json` and `arbitrum.reviews.safe.dryrun.json`):
   ```sh
   cd contracts && forge script script/DeployReviews.s.sol --rpc-url $RPC_URL_ARB
   ```
3. Broadcast (you):
   ```sh
   forge script script/DeployReviews.s.sol --rpc-url $RPC_URL_ARB --account <keystore> --broadcast
   ```
   It writes `deployments/arbitrum.reviews.json` (`reviewRegistry`, `bountyPool`) and, because the broadcaster is not the Safe, `deployments/arbitrum.reviews.safe.json` (Safe Transaction Builder batch: `setCap` ×3). Commit both. Note the deployment block (from the receipts in `broadcast/DeployReviews.s.sol/42161/run-latest.json`) as `REVIEW_FROM_BLOCK`.

## 3. Safe: caps, funding, reviewer approval

From the Safe on Arbitrum One:
1. Import `deployments/arbitrum.reviews.safe.json` in the Transaction Builder: `setCap(2, 30000000)`, `setCap(1, 10000000)`, `setCap(0, 3000000)`.
2. Fund 50 USDC: `USDC.approve(<bountyPool>, 50000000)`, then `BountyPool.fund(50000000)`.
3. `BountyPool.approveReviewer(<agentId>, true)` with the agentId from step 4 (register the agent first if you have not yet; only attestations made **after** this call are covered).

Check: `cast call <bountyPool> "cap(uint8)(uint256)" 2 --rpc-url $RPC_URL_ARB` and `cast call <bountyPool> "isApproved(uint256)(bool)" <agentId> --rpc-url $RPC_URL_ARB`.

## 4. Register the reviewer agent and set its agent wallet

The reviewer's agent wallet is a dedicated keystore (`<reviewer-keystore>`): it owns the ERC-8004 agent, attests in `ReviewRegistry` and receives the x402 payments (`payTo`). Fund it with a little ETH for attest gas (above `MIN_GAS_WEI`, default 0.0005 ETH).

1. Fill `agents/reviewer/registration.json` (every `REPLACE_ME`: image, the reviewer's public URL), pin it to IPFS.
2. Register from the agent wallet (you):
   ```sh
   cast send 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432 "register(string)" ipfs://<registration CID> --account <reviewer-keystore> --rpc-url $RPC_URL_ARB
   ```
   The agentId is the token id of the ERC-721 `Transfer` log in the receipt (`cast receipt <tx> --rpc-url $RPC_URL_ARB`, fourth topic).
3. Agent wallet: registering from the agent wallet makes it the owner and the registry's agent wallet. Check `cast call 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432 "getAgentWallet(uint256)(address)" <agentId> --rpc-url $RPC_URL_ARB` returns the agent wallet (the e2e test pins this). If the agent is owned by another account instead, that owner must `setApprovalForAll(<agent wallet>, true)` (so the wallet may attest) and `setAgentWallet(<agentId>, <agent wallet>, <deadline>, <EIP-712 signature by the agent wallet>)`.
4. Put the agentId into `registrations[0].agentId` of the registration file, re-pin it, and `setAgentURI(<agentId>, ipfs://<new CID>)` from the agent wallet. Optionally link the ENS name back (ENSIP-25: text `agent-registration[0x8004A169FB4a3325136EB29fA0ceB6D2e539a432][<agentId>]` = `1`).
5. Now do step 3.3 (`approveReviewer`).

## 5. Deploy the reviewer container, and turn on the copy bot's reviews

Reviewer (a small VM or container host; it unpacks image archives and runs syft and grype). Build and run as in `agents/reviewer/README.md` (Docker, uid 10001, read-only root, resource limits). Env:

| Variable | Value |
|---|---|
| `RPC_URL_ARB` | Arbitrum One RPC (secret) |
| `AGENT_ID` | agentId from step 4 |
| `AGENT_KEY_FILE` | path of the agent wallet key inside the container: a runtime secret mount outside the repository (a Docker/Podman secret or a read-only bind of a file under e.g. `/srv/reviewer`, mode 600, owned by uid 10001), filled from your keystore at deploy time (for example `cast wallet decrypt-keystore <reviewer-keystore> \| awk '{print $NF}'` written there under `umask 077`). Never committed, never in a command-line flag. |
| `REVIEW_REGISTRY` | `reviewRegistry` from step 2 |
| `PACKAGE_CONTROLLER_DNP`, `PACKAGE_CONTROLLER_PUBLIC` | `dnp`, `public` from `deployments/arbitrum.l2names.json` (checked at startup) |
| `PRICE_USDC` | `1` |
| `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET` | Coinbase CDP keys for the hosted x402 facilitator (`X402_FACILITATOR_URL` optional) |
| `ANTHROPIC_API_KEY` | model key |
| `PIN_PROVIDER`, `PINATA_JWT` | `pinata` and its JWT |
| `IPFS_GATEWAY`, `MAX_RELEASE_BYTES`, `MAX_CONCURRENT_JOBS`, `MIN_GAS_WEI`, `REVIEW_JOB_TIMEOUT_MS`, `REVIEW_SECRETS_TIMEOUT_MS`, `DATA_DIR`, `PORT` | optional, see the reviewer README |

Run one instance only (the job store is a local file). Check `GET /` returns the agentId, `eip155:42161`, the price and `payTo` = the agent wallet.

**x402 facilitator on Arbitrum One (checked 2026-12-06: not determined).** Reviews are paid with the x402 `exact` scheme on `eip155:42161`; the facilitator must list that pair in its `/supported` answer. A read-only check without keys was not possible: Coinbase's hosted facilitator answers `GET https://api.cdp.coinbase.com/platform/v2/x402/supported` with `401 Unauthorized` (its `/supported` needs CDP auth headers), and the CDP network-support docs page could not be read during the check. Do not assume support: confirm it before step 7, either in the CDP x402 docs (network support page) or by starting the reviewer with the real CDP keys and no payment involved. At startup the reviewer reads the facilitator's `/supported` (authenticated with the CDP keys) and **refuses to start** with `the x402 facilitator does not list the x402 v2 "exact" scheme on eip155:42161 …` if the pair is missing; a clean start (the `listening on` line) is the confirmation. For a facilitator with a public `/supported` (set as `X402_FACILITATOR_URL`), the same check by hand:

```sh
curl -s "$X402_FACILITATOR_URL/supported" | jq -e '.kinds[] | select(.x402Version == 2 and .scheme == "exact" and .network == "eip155:42161")'
```

(exit status 0 and one printed kind = supported). Never test it with a real payment. If Coinbase's facilitator does not support Arbitrum One, set `X402_FACILITATOR_URL` to one that does and re-run the check.

**Before turning on the copy bot's budget, dry-run the verdict policy (ruling R22) on 2–3 real mirrored releases.** On the reviewer host (syft, grype and xz on `PATH`; no agent key, CDP keys or RPC needed; `ANTHROPIC_API_KEY` optional — without it the model review is skipped and the report says so):

```sh
# the contenthash of a mirrored version, e.g. from Entmoot's version page or `cast call <resolver> "contenthash(bytes32)(bytes)" <node>`
bun --env-file=.env agents/reviewer/main.ts review --dry-run 0xe301…
```

It fetches and verifies the release, runs every check and prints the Markdown report with its verdict; it pins nothing, attests nothing and pays nothing. Pick releases of different kinds (a client with large images, a small web UI package). Expect `Pass` unless a finding is `medium` or above: known vulnerabilities are `high` only for Critical/High advisories with a fix published before today, Medium advisories are `low`, and PEM header literals in library code are `info`. If a routine release still comes out `Problems`, read its findings before enabling the budget (each paid `Problems` review is public).

Copy bot (the hosted mirror from `docs/packages-runbook.md` step 9): add to its Deno Deploy secrets
`REVIEW_ENDPOINT` (the reviewer's base URL), `REVIEW_PAY_TO` (the agent wallet: the only payee the bot signs for), `REVIEW_BUDGET_USDC_PER_DAY` (for the demo `3`; `0` or unset = off) and `REVIEW_MAX_PRICE_USDC` (`1`; the bot never signs a higher price). Send the bot wallet (the mirror key's address) a few USDC: it pays from its own key. Run **one review-enabled runner per key**: only the hosted bot requests reviews (a CLI `sync` never does), and its budget ledger lives in the project's Deno KV. It requests reviews only for versions it has just published, never during the bulk import, and its roles stay as in R18 (publisher only). Every review failure is logged as `review: …` and never fails the mirror pass. A `404` or `503` from the reviewer (name not visible to it yet, agent wallet low on gas) defers that release to the next pass once, then drops it. Today's spending is read back from the chain (USDC the bot sent in the last 24 hours) plus every authorization it signed that is not settled or expired yet; each signed authorization is persisted (Deno KV on Deno Deploy) before it is sent, so a restart keeps the budget (rulings R19, R20).

## 6. Set `security-contact` on `dappnode.blossomlabs.eth`

Hunters send full reports privately to this contact (spec §6). The record lives in the tree's apex resolver on Arbitrum, which the L1 config names.

1. Create the apex resolver with the record, admin = the Safe (you send it; the setter runs inside the initialisation):
   ```sh
   cast send <factory from arbitrum.l2names.json> "newResolver(address,uint256,bytes[])" <Safe> 0x1000000000000000000000000000000010 \
     "[$(cast calldata 'setText(bytes32,string,string)' $(cast namehash dappnode.blossomlabs.eth) security-contact '<contact, e.g. mailto:security@…>')]" \
     --account <keystore> --rpc-url $RPC_URL_ARB
   ```
   `0x1000…0010` grants the Safe `ROLE_SET_TEXT` and its admin bit, so the Safe can change the record later with `setText`. The new resolver is in the `ResolverCreated` log of the receipt.
2. On mainnet, send `setConfig` again exactly as in `docs/packages-runbook.md` step 8.3 with this resolver as the apex resolver (you, as the controller of `dappnode.blossomlabs.eth`).
3. After about 3 hours (proof window), check with a real client: text `security-contact` of `dappnode.blossomlabs.eth`.

## 7. Demo script

1. **Seed the test release in `public`.** Pin the release directory (CIDv0) and compute its contenthash:
   ```sh
   CID=<release CID> bun -e "import { CID } from 'multiformats/cid'; console.log('0xe301' + Buffer.from(CID.parse(process.env.CID).toV1().bytes).toString('hex'))"
   ```
   From the Safe on the `public` controller: `createPackage("seeded", <Safe>, [])`, `publish("seeded", "0.1.0", <contenthash>)`, `setTag("seeded", "latest", "0.1.0")`. The Safe is the package admin (owner of the package token), which may publish and tag without being listed as a publisher (`test/e2e/runbook.test.ts` runs this sequence). The name is `v0-1-0.seeded.public.dappnode.blossomlabs.eth`.
2. **Request a review.** From Entmoot's version page ("Request a review", paid with x402 from the connected wallet), or by hand: `POST <reviewer>/review` with `{"name":"v0-1-0.seeded.public.dappnode.blossomlabs.eth"}` returns `402` and the payment requirements; paying returns `202 { jobId }`. Real releases the copy bot mirrors are requested by the bot itself (step 5).
3. **Attestation appears.** `GET <reviewer>/review/<jobId>` until `done` (attestation tx, report URI, verdict). On chain: `cast call <reviewRegistry> "attestation(bytes32,uint256)((uint256,uint8,uint64,string))" $(cast keccak <contenthash>) <agentId> --rpc-url $RPC_URL_ARB` (verdict `0` = Pass). Entmoot's version page shows the review and "covered until".
4. **Hunter files a claim.** Hunter env: `RPC_URL_ARB`, `REVIEW_REGISTRY`, `BOUNTY_POOL`, `REVIEW_FROM_BLOCK`, `HUNTER_KEY_FILE` (a runtime secret outside the repository, mode 600, filled from the hunter's keystore like the reviewer's; never committed, never in a flag), optional `IPFS_GATEWAY`, `POLL_SECONDS`, `HUNTER_STATE_FILE`. Dry run first, then live (the dry run reads the state file but never advances the cursor or writes the file, so the live run that follows scans the same releases and files what the dry run previewed):
   ```sh
   bun --env-file=.env agents/hunter/main.ts --once
   bun --env-file=.env agents/hunter/main.ts --live --yes --once
   ```
   It writes the full report to `agents/hunter/out/<releaseHash>.<evidenceHash>.md` and the claim receipt to `agents/hunter/out/<releaseHash>.<evidenceHash>.claim.json` (release hash, claimant, a random `salt`, report hash, evidence hash, chain id, pool; mode 600, the salt is never logged; one file per commitment, never overwritten, so a later dry run or retry with a new salt cannot destroy the receipt of a filed claim: send the one whose `evidenceHash` is on chain), then files `claim(releaseHash, evidenceHash)` with `evidenceHash = keccak256(abi.encode(claimant, salt, keccak256(report)))` (ruling R17, `reviews/evidence.ts`): the commitment names the claimant, so nobody who sees the report or the hash can claim it as their own. Entmoot's Bounty page does the same in the browser and offers the receipt as a download. **File first, then** send the report and the receipt privately to the `security-contact`. The hunter only claims findings the reviewer could have caught and did not report; if it reports `clean` for the seeded release, file the demo claim by hand from the hunter's keystore (hash the report file's exact bytes with `scripts/report-hash.ts`, which works for any size and content; `$(cat …)` would drop trailing newlines, and `cast keccak < file` reads a file that starts with `0x` as hex. For a file up to about 60 KiB, `cast keccak 0x$(xxd -p report.md | tr -d '\n')` gives the same hash):
   ```sh
   CLAIMANT=$(cast wallet address --account <hunter-keystore>)
   SALT=0x$(openssl rand -hex 32)   # keep it with the report
   REPORT_HASH=$(bun scripts/report-hash.ts report.md)   # keccak256 of the file's raw bytes
   EVIDENCE=$(cast keccak $(cast abi-encode "f(address,bytes32,bytes32)" $CLAIMANT $SALT $REPORT_HASH))
   cast send <bountyPool> "claim(bytes32,bytes32)" $(cast keccak <contenthash>) $EVIDENCE --account <hunter-keystore> --rpc-url $RPC_URL_ARB
   ```
5. **The Safe accepts.** First check the claim against what the hunter sent privately (report and receipt): the commitment must name the on-chain claimant, the receipt's salt and the report's exact bytes, or the claim is rejected (`reject(<claimId>, <reasonURI>)`):
   ```sh
   cast call <bountyPool> "claims(uint256)((bytes32,address,bytes32,uint64,uint8))" <claimId> --rpc-url $RPC_URL_ARB   # releaseHash, claimant, evidenceHash, filedAt, status
   cast keccak $(cast abi-encode "f(address,bytes32,bytes32)" <claimant from the call> <salt from the receipt> $(bun scripts/report-hash.ts report.md))   # must equal evidenceHash
   ```
   Several valid claims for the same bug (each commitment checks out against its own claimant, salt and report): the **earliest valid `filedAt` wins**; reject the later ones. A claim whose commitment does not check out never counts, however early it was filed.

   Then `BountyPool.accept(<claimId>, 2, <amount ≤ 30000000>, [<agentId>])` from the Safe, with the wallet's normal gas estimate. `accept` (and `close`) give the Reputation call a fixed gas stipend and revert as a whole when that much gas is not available, so an estimate can never land on a limit at which the payout goes through while the feedback is starved (ruling R20). A `FeedbackFailed` log then means the registry itself refused the feedback (for example the agent authorised the pool, which ERC-8004 rejects as self-feedback).
6. **Payout and reputation.** The claimant's USDC balance rose by the amount; `cast call 0x8004BAa17C55a88189AE136b182e5fdA19dE9b63 "getSummary(uint256,address[],string,string)(uint64,int128,uint8)" <agentId> "[<bountyPool>]" dappnode-review "" --rpc-url $RPC_URL_ARB` returns `1`, `-100`, `0`. Entmoot's version page shows the accepted claim and the reviewer's reputation (`reviews/read.ts`: the review is marked `missed`, the line reads "1 review, covered until …, 1 missed an accepted claim").
