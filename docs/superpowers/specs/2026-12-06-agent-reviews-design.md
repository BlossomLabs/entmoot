# Agent reviews and bug bounties for DAppNode releases — design

Status: draft, 2026-12-06. Built for an agentic-markets hackathon that requires ERC-8004 and x402.
Related: `2026-12-05-dappnode-packages-design.md` (packages, version text records §15), the Entmoot canvas.

## 1. Intent

A DAppNode release (`v3-0-29.prysm.dnp.dappnode.blossomlabs.eth`) can be reviewed by an independent **reviewer agent**, hired and paid per review with **x402**. The reviewer posts an on-chain **attestation** that the release is good to go, with a public report. Attested releases are covered by a **bug bounty pool** funded by DAppNode / Blossom Labs: anyone, human or agent, who finds an in-scope bug in an attested release gets paid. Confirmed bugs become negative **ERC-8004 reputation** for the reviewer that missed them; clean coverage periods become positive reputation.

Why: today nobody vouches for a release except its publisher. This gives users a second opinion with a track record, gives reviewers a market, and gives bug hunters a reason to look.

## 2. Trust model (decided)

- **Reviews are opinions, not proofs.** They never affect name resolution or release verification; Entmoot's "no trusted server" promise stays about resolution. The page always says who vouched.
- **The bounty pool's owner decides claims and pays them.** That's a Safe held by Blossom Labs (and DAppNode after the handover), like a normal bug bounty programme: it works because the owner's reputation is on the line. No judge votes, no slashing, no reviewer bonds.
- Reviewer agents are run by DAppNode or Blossom Labs at first. Anyone registered in ERC-8004 may attest, but **the pool covers only attestations by reviewers the pool owner has approved**.

Rejected approaches (discussed 2026-12-06): reviewer bonds slashed by a judge-agent panel or by other attesters. With few reviewers that offers little real protection, invites collusion, and would be most of the hackathon's work, while users already trust the publisher.

## 3. Goals, non-goals, anti-goals

Goals:
- A reviewer agent that anyone can hire with x402 for a release, that attests on-chain and publishes a report.
- A bounty pool that pays in-scope bugs in attested releases, with outcomes written to ERC-8004 Reputation.
- Entmoot shows reviews, coverage, claims and `security` warnings on version pages, and lets a wallet request a review (x402) and report a bug.
- A clear, published definition of what counts as a bug (§5).

Non-goals: trustless claim judging; reviewer bonds; reviewing anything other than DAppNode releases in v1 (other subjects fit the same contract later); automatic payouts.

Anti-goals: anything that lets a review change what a name resolves to; presenting a review as a guarantee; paying bounties for problems that were not knowable at attestation time.

## 4. Pieces

All contracts on Arbitrum One, next to the package registries. USDC is Arbitrum native USDC.

### 4.1 ERC-8004 (existing, verified on-chain 2026-12-06)

- Identity registry `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` and Reputation registry `0x8004BAa17C55a88189AE136b182e5fdA19dE9b63`, live on Arbitrum One and Ethereum. The Validation registry exists only on Ethereum and is not used.
- A reviewer registers once (`register(agentURI)`). Its registration file (agentURI, on IPFS) lists the review endpoint, price, and what it reviews. Its ENS name may link back with ENSIP-25 (`agent-registration[<registry>][<agentId>]` = `1`).
- Feedback: `giveFeedback(agentId, value, valueDecimals, tag1, tag2, endpoint, feedbackURI, feedbackHash)`; feedback is keyed by the caller, so the bounty pool contract is the single "client" whose feedback Entmoot shows (`getSummary(agentId, [pool], "dappnode-review", "")`).

### 4.2 `ReviewRegistry` (new, no admin)

Records attestations. One per (release, reviewer).

- `attest(bytes contenthash, uint256 agentId, Verdict verdict, string reportURI)`; `Verdict` is `Pass` or `Problems`.
  - Caller must be authorised for `agentId` in the Identity registry (`isAuthorizedOrOwner`).
  - `contenthash` is the raw ENSIP-7 bytes the version name resolves to, exactly as `PackageRepo` stores them (e.g. `0xe301…`), not a CID string. Versions are immutable (packages spec §7), so an attestation keeps matching its name forever; a tag such as `latest` resolves to a version and shows that version's attestations.
  - The release is identified by `keccak256(contenthash)`, so an attestation can't be moved to other content. The contract does not check that the contenthash is a published version; Entmoot shows only attestations for contenthashes it finds through the package names.
  - Stores verdict, reportURI, agentId and `block.timestamp`. The timestamp is the bug-scope cutoff (§5).
  - A second call for the same (release, agentId) reverts. Attestations can't be edited or withdrawn.
- Views: `attestation(releaseHash, agentId)`, `reviewersOf(releaseHash)` (array of agentIds), event `Attested`.

### 4.3 `BountyPool` (new, owned by the Safe)

Holds USDC, covers attestations, decides claims.

- `approveReviewer(agentId, bool)` — owner only. The pool keeps each reviewer's approval intervals (approved-from / revoked-at). An attestation is covered if it is `Pass` and its timestamp falls inside an approved interval. Revoking is not retroactive: attestations made while approved stay covered (my call).
- Coverage: an attestation is covered for **90 days** from its timestamp (my call; a constant).
- `claim(releaseHash, bytes32 evidenceHash)` — anyone, while at least one attestation of that release is covered; no deposit. A claim is about the release, not one reviewer: one bug, one payout (the owner can reject spam at no cost to anyone else). Evidence is a private disclosure: the URI points to encrypted content or a placeholder, and full details go to the owner off-chain, so an unpatched bug isn't published (§6).
- `accept(claimId, Severity, uint256 amount, uint256[] agentIds)` — owner only. Pays `amount` USDC to the claimant, at most the severity cap and the pool balance. `agentIds` are the covered `Pass` attesters that missed the bug: each must have been covered when the claim was filed, and whose attestation came after the advisory date (§5) — the owner judges that; the contract only checks coverage. Each gets `giveFeedback(agentId, -100, 0, "dappnode-review", "<severity>", "", reportURI, evidenceHash)`. Distinct bugs are distinct claims; the owner rejects duplicates and pays the first valid one. A claim filed inside the window may be accepted after it ends.
- `reject(claimId, string reasonURI)` — owner only.
- `close(releaseHash, agentId)` — anyone, after that attestation's coverage ends, when no claim on the release is still pending and no accepted claim named that agent: gives `+100` feedback with tag2 `clean`. Callable once. `Problems` attestations are never covered and get no feedback from the pool.
- Severity caps: critical / high / medium, set by the owner (`setCap`). Placeholders for production: 5,000 / 1,500 / 300 USDC; the demo uses small caps (§9).
- `fund(amount)` — anyone can top up.

### 4.4 Reviewer agent (demo, run by Blossom Labs)

- Anyone may hire it for any published release. If this reviewer has already attested that release, the endpoint returns the existing attestation without asking for payment (attestations are one per reviewer and release). A paid review ends in an attestation, `Pass` or `Problems`, when it completes; a job that fails (a check, the model, pinning or the IPFS fetch fails) ends without an attestation — never a `Pass` without a full report — and the payer and settlement transaction are recorded for a manual refund (R14); a `Problems` verdict about someone else's release is intended — it is a public opinion with its report, and the pool never pays on it.

- HTTP endpoint `POST /review` with `{ "name": "v3-0-29.prysm.dnp.dappnode.blossomlabs.eth" }` (or a contenthash). A raw contenthash is reviewed without a publication check (ruling R15): attestations are keyed by contenthash, and coverage only matters for releases Entmoot finds through package names. Without payment it answers `402` with x402 payment requirements: price in USDC on Arbitrum One (`eip155:42161`), settled through Coinbase's hosted facilitator (needs CDP API keys on the reviewer's side). After payment it returns a job id; `GET /review/:id` returns status and, when done, the attestation tx and report.
- It resolves the name itself (through the package resolver and Colibri, like the CLI; **ruling for v1 (R4):** the reviewer reads the package tree directly on Arbitrum One, `PackageController.packageOf` → the package resolver's `contenthash` at the version's node (ENSv2 stack, `2026-12-06-ensv2-l2-registries-design.md` §5), so it trusts its own Arbitrum RPC for which bytes it reviews; the attestation is keyed by those bytes anyway. The Colibri path arrives with the CLI in the web app plan), fetches the release from IPFS, checks it against its CIDs, then runs the checks in §5's "pays" list:
  - manifest vs. files (upstream version, platforms, listed files);
  - compose and setup wizard: privileged mode, host mounts, exposed ports, default values that move funds, compared to what the manifest discloses;
  - secrets scan of every file and image layer;
  - an SBOM of each image and its known vulnerabilities **published before now**;
  - a model-written review of compose, wizard and changes since the previous version, as part of the report.
- Writes the report (JSON + Markdown) to IPFS, then calls `attest`. Verdict `Problems` when any check fails.
- Hosting: it must unpack ~100–200 MB image archives and run SBOM tools, which Deno Deploy can't. A small VM or container host; the builder picks.

### 4.5 Bug-hunter agent (demo)

Watches `Attested` events, re-scans covered releases for vulnerabilities whose advisories were published **before** the attestation, and files a claim when it finds one. It shows the loop end to end; humans use Entmoot's "Report a bug".

### 4.6 Copy bot

After it publishes a new version it hires the reviewer with x402 (budget capped per day, configurable). Off by default; turned on for the demo.

### 4.7 `security` text record

When a vulnerability is disclosed **after** a release (not a bounty, §5), the publisher sets the version text record `security` (Markdown, e.g. "CVE-2027-1234 in geth — update to 3.0.30"). This uses version text records already designed in the packages spec §15; no new contract change.

## 5. What counts as a bug (decided)

A review vouches for the release **as of its attestation timestamp**. The bounty pays for what a careful reviewer could have caught that day.

Pays:
- Something malicious or hidden: an image not built from the upstream version the manifest names, extra binaries, undisclosed data sent elsewhere.
- Packaging mistakes that put users at risk: keys or secrets shipped; admin panels or RPC ports exposed by default; privileged containers or host access the manifest doesn't disclose; setup-wizard defaults that can lose funds (e.g. a wrong fee recipient).
- Vulnerabilities already public at attestation time: an advisory (CVE / GitHub advisory) published before the attestation timestamp, with a fixed version available.
- The release not matching what it claims: upstream version, platforms, listed files.

Doesn't pay:
- Vulnerabilities disclosed after the attestation, in dependencies or upstream — they get a patched release and a `security` record.
- Bugs in the upstream software itself (e.g. a Prysm bug) — upstream's own bounty programme.
- Risks the release discloses itself (manifest, warnings, disclaimer).
- Attacks that require control of the box already (e.g. root).

Severity: **critical** — funds or keys at risk, or malicious content; **high** — users exposed by default; **medium** — a mismatch with no direct harm. The owner picks the amount up to the cap. The advisory's publish date settles "already public".

Reviewer verdict policy (ruling R22), so routine findings in real releases do not make every review `Problems`. The reviewer's report has five severities: `critical`, `high` and `medium` make the verdict `Problems`; `low` and `info` are listed and leave it `Pass`. Known vulnerabilities (grype matches whose advisory was published before the attestation and has a fixed version) take the scanner's severity: Critical or High → `high`; Medium → `low`; Low, Negligible or Unknown → `info`; a vulnerability with no fix is not reported. A private key BEGIN line with no key body after it is `info` in source files (`.py`, `.js`, `.go`, `.rs`, `.c`, `.h`, `.java`, `.rb`) and under library install roots anchored at the image root (`usr/lib/python3/dist-packages/`, `usr/[local/]lib/python3.N/{site,dist}-packages/`, `usr/[local/]lib/node_modules/`, and `node_modules/` directly under `app`, `usr/src/app`, `usr/app`, `home/node/app` or `opt/<name>`), where it is a parser or test constant. "No key body" means that nowhere in the **whole file** (ruling R23), neither in the raw text nor once `\n`/`\r`/`\t` escapes, comments outside string literals (`/* */`, `#`, `//`), `${…}` interpolations, quotes, string-concatenation syntax and line breaks are removed, is there a base64 run of 64 or more characters (pure hex does not count); a file with such a run anywhere (before or after the header, split across literals or lines) keeps the header `medium` whatever the path or extension. Cost: library files that also carry long base64 blobs keep their header literals `medium`. Elsewhere a bare header stays `medium`, and a complete PEM block with a body stays `critical` (subject to the executables rule below). The pool pays only on severities it has a cap for (critical, high, medium), so `low` and `info` findings are never claimable. The cost: fewer findings flagged. Before the copy bot's budget is turned on, `review --dry-run` is run on a few real mirrored releases (reviewer README) to check the verdicts.

The same text is published on Entmoot's bounty page and linked from every claim.

Keys inside executables (reviewer policy): a complete PEM private key is `critical` wherever it is found, except inside a program or library, where libraries ship real self-test keys. It is listed as `info` (with its path) only when the file is a structurally valid ELF / Mach-O / PE, the key lies inside a non-executable data section (ELF `.rodata`/`.data`, Mach-O `__TEXT,__const`/`__cstring`/`__DATA`, PE initialised data), and the file plausibly is a program (execute bit in the image, a `.so`/`.dylib`/`.dll`/`.exe` name, or a `bin`/`sbin`/`lib`/`lib64` directory). Accepted residual: a hand-built valid executable wrapper with a key in a data section, at such a path, is downgraded to `info` and listed, not flagged; a careful reviewer reading the listed paths can still catch it, so it remains in scope for the bounty.

## 6. Disclosure

Claims are filed on-chain but the details aren't: the claim carries only `evidenceHash`, the keccak256 of the full report, which the hunter sends privately to the pool owners through a contact listed on the bounty page (text record `security-contact` on `dappnode.blossomlabs.eth`). The hash proves later that the report existed when the claim was filed. No on-chain encryption in v1 (my call). After `accept`/`reject` the owner may publish the report.

## 7. Entmoot

New on the canvas (built in the web app plan):
- **Version page, "Reviews" section:** each reviewer (ENS name or agent id, reputation from the pool's feedback), verdict, date, report link, and "covered until"; total bounty cap; open/accepted claims count; a banner for the `security` text record. Buttons: **Request a review** (pays the reviewer with x402 from the connected wallet) and **Report a bug** (files a claim; explains scope §5 first).
- **Reviewers page:** approved reviewers, their price, reputation and recent attestations.
- **Bounty page:** scope (§5), caps, pool balance, accepted claims.
- **CLI:** `entmoot pull` prints the reviews line ("2 reviews, covered until 2027-03-06") and the `security` record, without blocking the pull.

The screens are built in the Entmoot web app plan (React Router + Vite SPA on the octocash stack, Colibri for Ethereum reads), not in this one; this plan delivers the contracts, agents, CLI line and a typed read module the app will use.

Where the data comes from: the `security` record and release data follow the existing proof path. Review data (attestations, claims, pool) is read from Arbitrum with a plain RPC call in v1 and labelled "not yet proven" (my call); exposing it through the package resolver with proofs is a later step.

## 8. Testing

ERC-8004 calls were checked against the registries' source (erc-8004/erc-8004-contracts @ b9e466c): `giveFeedback` takes free-form tags and an empty endpoint, rejects callers authorised for the agent, and `getSummary` requires a non-empty client list. Fork tests pin this; if the live registry differs, adapt locally and note it in the spec.

- Foundry: `ReviewRegistry` (auth via a mock and a fork of the real Identity registry, one-per-reviewer, immutability, timestamp); `BountyPool` (approval, coverage window boundaries, caps, balance limits, `close` once, feedback calls against the real Reputation registry on an Arbitrum fork, including the self-feedback rule — the pool must never be authorised for a reviewer's agent).
- Reviewer agent: unit tests for each check against fixture releases (a clean one, one with a secret, one with a privileged undisclosed container, one with an old CVE); an x402 test against the public testnet facilitator.
- End to end on an Arbitrum fork: register a reviewer → pay → attest → claim → accept → feedback visible in `getSummary`.

As built (deviations):
- No test pays through the public testnet facilitator: every x402 test uses a local stub facilitator (no real payment in tests). In the end-to-end test (`test/reviews/e2e.test.ts`) the stub settles the EIP-3009 authorization with real native USDC on the Arbitrum fork; the copy bot (§4.6) is the payer, the package tree is the ENSv2 one (`mirror/fork.ts` `deployPackageStack`), and Identity and Reputation are the live registries.
- `accept` and `close` call `giveFeedback` inside `try/catch`; with all gas forwarded, a gas estimate settled on a limit at which the outer call succeeded and the feedback call ran out of gas (EIP-150, `FeedbackFailed`, no feedback), which the end-to-end test met with viem's estimate. Ruling R20: the call gets a fixed stipend (`FEEDBACK_GAS` 300,000 plus `FEEDBACK_GAS_PER_BYTE` 16 per report-URI byte; measured on the live registry: about 182k for a first feedback, about 9 gas per URI byte) and the pool reverts with `InsufficientGasForFeedback` when the stipend is not available, so the estimate always leaves room for it; `try/catch` still absorbs genuine registry reverts. If the (upgradeable) registry ever needs more than the stipend, feedback fails as `FeedbackFailed`.
- Copy bot (§4.6): `REVIEW_BUDGET_USDC_PER_DAY` (default 0 = off) is read back from the chain each pass (USDC the bot wallet sent in the last 24 hours) plus the authorizations it signed that are neither settled nor expired, reserved atomically and persisted in Deno KV before sending (rulings R20, R21: only the hosted bot requests reviews, one review-enabled runner per key); every signed authorization counts from signing and is checked again after signing (signer, payee, value, validity), a `402` after signing stops the pass, and the bot signs only for `REVIEW_PAY_TO`, native USDC on Arbitrum One, at most `REVIEW_MAX_PRICE_USDC` and a validity of at most 600 s (ruling R19).

## 9. Hackathon scope

Network (decided 2026-12-06): **Arbitrum One and Ethereum mainnet, with small real amounts** — reviews priced around 1 USDC, a demo pool of about 50 USDC, demo caps scaled down accordingly (e.g. 30 / 10 / 3 USDC). This requires the package contracts, the import, the package resolver and the ENS wiring to be live first (packages runbook). The user supplies Coinbase CDP API keys, gas ETH and the USDC; every broadcast is run by the user. Development and tests use Arbitrum and mainnet forks.

Demo path, in order: register the reviewer in ERC-8004 → request a review from Entmoot with x402 → attestation appears on the version page → bug-hunter agent files a claim on a seeded release → the Safe accepts → payout and reputation change shown. Real releases on Arbitrum One where possible; the seeded bad release can be a test package in `public`.

## 10. Decided vs. left to the builder

Decided by the user: reviewers are agents hired with x402 and registered in ERC-8004; DAppNode / Blossom Labs run the reviewers and honour the bounties; only attested releases are covered; the bug scope in §5, with later-disclosed vulnerabilities as patches (`security` record), not bounties.

My calls (check while reading): 90-day coverage; no claim deposit; reviewer approval list in the pool; `Pass`/`Problems` verdicts; feedback values ±100 with tag `dappnode-review`; encrypted evidence; review data read by plain RPC in v1; demo on mainnet with small amounts (decided by the user); production caps 5,000 / 1,500 / 300 USDC as placeholders; reviewer hosted outside Deno Deploy.

Left to the builder: SBOM / vulnerability tools, model and prompt for the written review, x402 library choice, report format details, job storage for the reviewer.
