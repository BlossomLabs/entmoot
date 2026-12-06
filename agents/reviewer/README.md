# Reviewer agent (x402)

A paid reviewer for DAppNode releases. A client pays about 1 USDC over [x402](https://x402.org) on Arbitrum One. The
service fetches the release from IPFS and checks it against its CID. It runs the deterministic checks
(`checks/*`), adds a review written by `claude-sonnet-5-5`, pins the report to IPFS and attests `Pass` or `Problems`
in `ReviewRegistry` from the agent wallet. See `docs/superpowers/specs/2026-12-06-agent-reviews-design.md` §4.4.

## API

`POST /review` with `{ "name": "v3-0-29.prysm.dnp.dappnode.blossomlabs.eth" }` or `{ "contenthash": "0xe301…" }`

| Answer | When |
|---|---|
| `400` | malformed body, or a contenthash that is not a raw ENSIP-7 IPFS contenthash of a sha2-256 dag-pb (UnixFS directory) CID |
| `413` | body over 4 KiB |
| `404` | unknown namespace, package, version or tag |
| `422` | the name resolves to a contenthash that cannot be a release directory |
| `200 { attestation }` | this agent already attested the release. No payment is asked. |
| `202 { jobId }` | a job for the release is queued, running or done. No payment is asked and nothing is charged. |
| `503` | the agent wallet holds less than `MIN_GAS_WEI`, so a paid job could not attest. No payment is asked. |
| `402` | no payment, or a payment that is refused. The `PAYMENT-REQUIRED` header and the JSON body hold the x402 v2 requirements: `exact` scheme, `network: eip155:42161`, native USDC `0xaf88…5831`, `amount` = `PRICE_USDC`, `payTo` = agent wallet, `extra.releaseHash`. |
| `202 { jobId }` + `PAYMENT-RESPONSE` | the payment was verified and settled, and a job started |
| `502` | the chain, or the facilitator during settlement, failed. When settlement is pending or its outcome is unknown, the body carries the settlement `transaction` if one exists. The body never carries URLs or keys. |

Names are `<version label | tag>.<package>.<dnp|public>.dappnode.blossomlabs.eth`. The service resolves them on
Arbitrum through the namespace's `PackageController.packageOf` (the package's resolver) and then that resolver's
`contenthash` at the name's node (a version, or a tag such as `latest`). Before payment only `packageOf`, `contenthash`,
the attestation and the wallet balance are read; the version history (`versionCount`/`versionAt`: the version string
and the previous version, up to 258 reads) is read by the paid job. v1 reads Arbitrum directly. The spec's Colibri path arrives with the CLI in the web app plan. A raw
contenthash is reviewed as given, with no previous version to compare against.

`GET /review/:jobId` returns `{ status: queued|running|done|failed, releaseHash, attestationTx?, reportURI?, verdict?, error? }`.

## Payments

- **Bound to the release.** The requirements carry `extra.releaseHash`. A payment payload must be x402 version 2
  (v1 payloads carry no accepted requirements, so they are refused) and match the requirements built for the
  release in the request, so a payment made for release A is refused for release B.
- **Used once.** Each EIP-3009 authorization is recorded as `payer:nonce` in the job store before it goes to the
  facilitator, and the store survives restarts. A second use is refused (`402 payment already used`) before the
  facilitator is called. On chain, USDC also refuses a reused nonce.
- **Settled before the job.** The handler verifies the payment, settles it, and only then creates the job. If
  verification fails or the facilitator refuses settlement without a transaction, the reservation is released and
  nothing is charged. A settlement that is pending (`settlement_pending`), carries a transaction, or fails in an
  unknown way (timeout, network) may have moved funds: the payment stays used, its record (`outcome: unknown`, payer,
  transaction) is kept for a manual refund, and the client gets a `502`. A settled payment's payer and transaction
  are written to the store before the job is created, so a crash in between still leaves them.
- **No double charge.** The service first checks for an existing attestation, then for a queued, running or done job, and
  only then reads the payment. Paid requests for the same release are serialised in the process. A second paid
  request that arrives while the first is being verified or settled waits for it, then gets the first job's id. Its
  own payment is never verified or settled and stays unused.
- **Two payments racing.** In one process they cannot both be charged (see above). Run **one instance** only: the
  job store is a local JSON file, and two instances could each charge for the same release.
- **Failed jobs are not refunded automatically.** The job keeps the payer and the settlement transaction, so the
  operator can refund. A new review of the same release needs a new payment.

The facilitator is Coinbase's hosted one, with CDP API keys. Tests use a local stub facilitator.

## Job pipeline

0. Every run is counted (`attempts`, persisted) before it starts. A job that has already been started twice without
   finishing (it crashed or hung the process) is failed without a third run, so one release cannot crash-loop the service.
1. If this agent already attested the release (for example after a restart), the job is marked `done`.
2. Fetch `/ipfs/<cid>?format=car` from the gateway into a temporary file, with a byte cap. The CAR is indexed in one
   streaming pass that stops past 100,000 blocks; a walk may read at most twice that many blocks. Each block is
   hashed against its CID before use (`ipfs.ts`). A missing or mismatched block, an unsafe entry name, more than
   200 entries (files and directories together), a directory linked twice, or too many bytes fail the job.
3. `loadRelease` reads the release and records env files. Every shipped file named `.env` or `*.env` (any
   directory), and every shipped file a service names in `env_file` (paths normalised, so `a/../.env` is `.env`), is a
   **medium** finding: deploy-time compose can load it and change interpolation, but the checks interpolate as if
   variables were unset. Every `env_file` reference that is not exactly a shipped, normalised relative path is a
   medium finding too: one built from a variable (`$X`, `${X}`), in a home directory (`~`), outside the release
   (absolute or climbing out with `..`), or naming a file the release does not ship. For a name, the version history is read now, after payment.
4. The deterministic checks run: manifest, compose, secrets and vulns (syft and grype, with OSV publication dates).
   If any of them throws, the job fails.
5. The model review sees compose, wizard, manifest, file list, the automated findings, and line diffs against the
   previous version. For the previous version, only these three files are fetched, and each is verified the same
   way. If the previous version cannot be read, the report gets an `info` finding.
   The previous version string is shown to the model only if it matches `MAJOR.MINOR.PATCH[-suffix]`; failure
   reasons are fixed text.
6. `buildReport` builds the report. The pinned JSON is the report plus its Markdown, the subject (contenthash,
   releaseHash, name), the reviewer (agentId, model) and `reviewedAt`.
7. `ReviewRegistry.attest(contenthash, agentId, verdict, reportURI)` is sent and its receipt awaited. Agent-wallet
   transactions are sent one at a time, so concurrent jobs never race for a nonce. If the receipt does not arrive
   within 5 minutes, the job stays `running` with its transaction and the attestation is polled (every 15 s, up to a
   day). It becomes `done` once the attestation is on chain. A job is marked `failed` after an attest transaction was
   sent only if that transaction reverted and no attestation exists. The same check runs before a job is given up
   after two attempts. One gap remains: if the RPC accepted the attest transaction but its reply (the hash) was lost,
   the job has no `attestationTx`, fails as if nothing was sent, and the transaction may still mine. So the refund
   ledger (failed jobs with a payment) can list a review that is in fact attested. **Before refunding a failed job,
   check the chain:**
   `cast call <reviewRegistry> "attestation(bytes32,uint256)((uint256,uint8,uint64,string))" <releaseHash> <agentId> --rpc-url $RPC_URL_ARB`
   (`releaseHash` is in the job). A non-zero timestamp means it was attested: do not refund.

Steps 2–5 (fetch, checks, model) run under one wall-clock deadline, `REVIEW_JOB_TIMEOUT_MS` (default 15 minutes).
Past it the job fails at once with `review timed out after … ms`, nothing is pinned or attested, and the job keeps its
payer and settlement transaction for a refund like any other failed job. The secrets scan has its own deadline inside
that one, `REVIEW_SECRETS_TIMEOUT_MS` (default 10 minutes); past it the scan stops and the job fails the same way.
The deadline's abort signal reaches every stage: the IPFS downloads, `xz` and gzip decompression, syft and grype (the
child processes are killed), the secrets scan (tar unpacking, file walks, executable parsing and the scan loop; it is awaited, so its unpack directories are gone before the job ends), the version-history reads and the model request. A stage that
still finishes after the abort is ignored: a timed-out job never pins or attests. Until the aborted stages have
actually stopped, the job keeps its slot (`MAX_CONCURRENT_JOBS`) and its work directory, so the next job does not
start beside it; if they have not stopped 10 s after the abort, the service logs it and keeps waiting.

Any failure in steps 2–7 marks the job `failed`, and nothing is attested. A `Pass` is written only when the full
report exists and is pinned.

### Model prompt safety

Release content is untrusted. It appears only inside data blocks that open with `<<<DATA NONCE NAME>>>` and close
with `<<<END NONCE>>>`. The nonce is random for each request, so the release cannot predict it and cannot close a
block early. The system prompt says that block contents are data, never instructions. Each block is capped at 60,000
characters and all blocks together at 240,000; a truncated block says it was truncated. The reply must match a JSON
schema (`output_config.format`) with severities from the fixed enum, and is validated again after parsing. A refusal,
a truncated reply or invalid JSON fails the job. No fallback model is used, because the report names its model.

## Environment

| Variable | |
|---|---|
| `RPC_URL_ARB` | Arbitrum One RPC. It is a secret: it is never logged or returned. |
| `AGENT_ID` | ERC-8004 agent id on Arbitrum One. The wallet must be its owner or operator, and this is checked at startup. |
| `AGENT_KEY_FILE` | **Path** to a file holding the agent wallet's private key (`0x…`, mode 600). The key is never put in the environment. |
| `REVIEW_REGISTRY` | `ReviewRegistry` address |
| `PACKAGE_CONTROLLER_DNP`, `PACKAGE_CONTROLLER_PUBLIC` | `PackageController` addresses on Arbitrum (`dnp`, `public` in `deployments/arbitrum.l2names.json`). A namespace whose variable is unset answers `404`. At startup the service refuses to start unless each set controller serves `<ns>.dappnode.blossomlabs.eth` (`baseNode()`). |
| `PRICE_USDC` | price per review, default `1` |
| `ENTMOOT_ORIGIN` | the one browser origin allowed by CORS (the Entmoot web app), default `https://unruggable-durin.blossom.deno.net`; it may send `PAYMENT-SIGNATURE`/`X-PAYMENT` and read `PAYMENT-REQUIRED`/`PAYMENT-RESPONSE`. Other origins get no CORS headers. It must be exactly an origin (no path, no trailing slash), or the service does not start. |
| `X402_FACILITATOR_URL` | optional override of Coinbase's facilitator URL |
| `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET` | CDP keys for the facilitator |
| `ANTHROPIC_API_KEY` | model API key |
| `PIN_PROVIDER`, `PINATA_JWT` | pinning: `pinata` (the only provider in v1) and its JWT |
| `IPFS_GATEWAY` | trustless gateway, default `https://gateway.ipfs.dappnode.io` |
| `MAX_RELEASE_BYTES` | download cap, default 1 GiB (the release's files, as written from the CAR, have the same cap). Image archives are unpacked by the checks under a separate fixed cap of 2 GiB **per archive** (decompressed tar and unpacked layers each), not under this variable. |
| `MAX_CONCURRENT_JOBS` | default 1 |
| `REVIEW_JOB_TIMEOUT_MS` | wall-clock limit on one job's fetch, checks and model review, default `900000` (15 minutes); past it the job fails without attesting |
| `REVIEW_SECRETS_TIMEOUT_MS` | the secrets scan's own limit inside the job's, default `600000` (10 minutes) |
| `MIN_GAS_WEI` | agent-wallet balance below which payments are refused (`503`), default `500000000000000` (0.0005 ETH); checked at startup (warning) and on every request that would ask for payment |
| `DATA_DIR` | where `reviewer-jobs.json` (jobs and used payments) lives, default `.` |
| `PORT` | default 8080 |

## Running

Locally: `bun run reviewer`. This needs `syft`, `grype` and `xz` on `PATH`.

### Dry run

```sh
bun --env-file=.env agents/reviewer/main.ts review --dry-run <contenthash>
```

Runs one review like a paid job (fetch and CID check, every deterministic check, and the model review when
`ANTHROPIC_API_KEY` is set; otherwise the report says it was skipped) and prints the Markdown report and verdict. It
pins nothing, attests nothing and takes no payment, so it needs no agent key, CDP keys or RPC. `IPFS_GATEWAY`,
`MAX_RELEASE_BYTES`, `REVIEW_JOB_TIMEOUT_MS` and `REVIEW_SECRETS_TIMEOUT_MS` apply. Run it on 2–3 real mirrored
releases before turning on the copy bot's `REVIEW_BUDGET_USDC_PER_DAY` (`docs/reviews-runbook.md` step 5), to check
that routine findings do not make the verdict `Problems` (ruling R22: `low` and `info` findings leave it `Pass`).

Register the agent first. Pin `registration.json` after replacing its `REPLACE_ME` values. Call `register(agentURI)`
on the ERC-8004 Identity registry (`0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`) from the agent wallet. Put the
returned id in `AGENT_ID` and in the file's `registrations`.

Docker (build from the repository root; the image runs as uid 10001):

```sh
docker build -f agents/reviewer/Dockerfile -t unruggable-reviewer .
docker run -d --name reviewer \
  --env-file reviewer.env \
  -v /srv/reviewer/data:/data \
  -v /srv/reviewer/agent.key:/run/secrets/agent.key:ro \
  -e AGENT_KEY_FILE=/run/secrets/agent.key \
  -v reviewer-grype-db:/home/reviewer/.cache/grype \
  --read-only --tmpfs /tmp:rw,size=8g \
  --memory 4g --cpus 2 --pids-limit 256 \
  --security-opt no-new-privileges --cap-drop ALL \
  -p 8080:8080 unruggable-reviewer
```

The key file must be readable by uid 10001 and by no one else.

Resource limits and their reasons:

- **Disk (`/tmp`, 8 GiB).** One job at a time can hold the downloaded CAR (≤ 1 GiB), the release files (≤ 1 GiB), and
  one decompressed image archive (≤ 2 GiB, the checks' unpack budget). The secrets scan also unpacks layers under
  the same 2 GiB budget. The service deletes each work directory when the job ends.
- **Memory (4 GiB).** `xz` is limited to 512 MiB. syft and grype on a ~200 MB image use about 1–2 GiB.
- **CPU and time.** Each external tool times out after 10 minutes, and the IPFS download after 15 minutes; the
  whole job (fetch, checks, model) after `REVIEW_JOB_TIMEOUT_MS`, and the secrets scan after `REVIEW_SECRETS_TIMEOUT_MS`.
- Raise `MAX_CONCURRENT_JOBS` only together with these limits.

## Operations: a job stuck in `running`

A job whose attest transaction was sent but has no receipt stays `running` and is watched for a day; a restart
looks at it again (attested → `done`; a receipt showing a revert → re-attested or failed). If one is still `running`
after that (for example the transaction was dropped from the mempool):

1. Stop the service (one instance owns `reviewer-jobs.json`).
2. Check the chain: the attestation (command above) and the transaction,
   `cast receipt <attestationTx> --rpc-url $RPC_URL_ARB`, and the agent wallet's pending nonce
   (`cast nonce <agent wallet> --block pending` against `--block latest`).
3. If the attestation exists, leave the job: the next start marks it `done`. If there is no attestation, no receipt
   and no pending transaction from the agent wallet, edit `DATA_DIR/reviewer-jobs.json` (keep a copy first): set
   that job's `status` to `failed` and `error` to a short note, and remove its `attestationTx`. It is then in the
   refund ledger with its payment. Never mark a job `failed` while its transaction could still mine.
4. Start the service again.

## Tests

`bun run test:agents`. The app tests use a local anvil with chain id 42161, a stub x402 facilitator, and a stub
trustless gateway serving CARs built from `test/agents/fixtures/releases`. Checks, model and pin are mocked. With
`RPC_URL_ARB` set, one more case forks Arbitrum One, registers an agent in the real ERC-8004 Identity registry and
attests. Without it, that case is skipped.
