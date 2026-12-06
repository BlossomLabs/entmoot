# Reviewer agent (x402)

A paid reviewer for DAppNode releases. A client pays about 1 USDC over [x402](https://x402.org) on Arbitrum One. The
service fetches the release from IPFS and checks it against its CID. It runs the deterministic checks
(`checks/*`), adds a review written by `claude-sonnet-5-5`, pins the report to IPFS and attests `Pass` or `Problems`
in `ReviewRegistry` from the agent wallet. See `docs/superpowers/specs/2026-12-06-agent-reviews-design.md` §4.4.

## API

`POST /review` with `{ "name": "v3-0-29.prysm.dnp.dappnode.blossomlabs.eth" }` or `{ "contenthash": "0xe301…" }`

| Answer | When |
|---|---|
| `400` | malformed body, or a contenthash that is not a raw ENSIP-7 IPFS contenthash |
| `404` | unknown namespace, package, version or tag |
| `200 { attestation }` | this agent already attested the release. No payment is asked. |
| `202 { jobId }` | a job for the release is queued or running. No payment is asked and nothing is charged. |
| `402` | no payment, or a payment that is refused. The `PAYMENT-REQUIRED` header and the JSON body hold the x402 v2 requirements: `exact` scheme, `network: eip155:42161`, native USDC `0xaf88…5831`, `amount` = `PRICE_USDC`, `payTo` = agent wallet, `extra.releaseHash`. |
| `202 { jobId }` + `PAYMENT-RESPONSE` | the payment was verified and settled, and a job started |
| `502` | the chain, or the facilitator during settlement, failed. The body says only what failed and never carries URLs or keys. |

Names are `<version label | tag>.<package>.<dnp|public>.dappnode.blossomlabs.eth`. The service resolves them on
Arbitrum through `PackageRegistry.repoByLabel` and then `PackageRepo.getByVersion` (or `getTag` for tags such as
`latest`). v1 reads Arbitrum directly. The spec's Colibri path arrives with the CLI in the web app plan. A raw
contenthash is reviewed as given, with no previous version to compare against.

`GET /review/:jobId` returns `{ status: queued|running|done|failed, releaseHash, attestationTx?, reportURI?, verdict?, error? }`.

## Payments

- **Bound to the release.** The requirements carry `extra.releaseHash`. A payment payload must match the
  requirements built for the release in the request, so a payment made for release A is refused for release B.
- **Used once.** Each EIP-3009 authorization is recorded as `payer:nonce` in the job store before it goes to the
  facilitator, and the store survives restarts. A second use is refused (`402 payment already used`) before the
  facilitator is called. On chain, USDC also refuses a reused nonce.
- **Settled before the job.** The handler verifies the payment, settles it, and only then creates the job. If
  verification fails or the facilitator refuses settlement, the reservation is released and nothing is charged. If
  settlement fails in an unknown way (timeout, network), the payment stays marked as used and the client gets a `502`.
  The operator settles those cases by hand.
- **No double charge.** The service first checks for an existing attestation, then for a queued or running job, and
  only then reads the payment. Paid requests for the same release are serialised in the process. A second paid
  request that arrives while the first is being verified or settled waits for it, then gets the first job's id. Its
  own payment is never verified or settled and stays unused.
- **Two payments racing.** In one process they cannot both be charged (see above). Run **one instance** only: the
  job store is a local JSON file, and two instances could each charge for the same release.
- **Failed jobs are not refunded automatically.** The job keeps the payer and the settlement transaction, so the
  operator can refund. A new review of the same release needs a new payment.

The facilitator is Coinbase's hosted one, with CDP API keys. Tests use a local stub facilitator.

## Job pipeline

1. If this agent already attested the release (for example after a restart), the job is marked `done`.
2. Fetch `/ipfs/<cid>?format=car` from the gateway into a temporary file, with a byte cap. Each block is hashed
   against its CID before use (`ipfs.ts`). A missing or mismatched block, an unsafe entry name, too many files or
   too many bytes fail the job.
3. `loadRelease` reads the release and records any shipped env files. A release-shipped `.env`, or an `env_file`
   that compose names and the release ships, is a **medium** finding. Deploy-time compose loads it and it can change
   interpolation, but the checks interpolate as if variables were unset.
4. The deterministic checks run: manifest, compose, secrets and vulns (syft and grype, with OSV publication dates).
   If any of them throws, the job fails.
5. The model review sees compose, wizard, manifest, file list, the automated findings, and line diffs against the
   previous version. For the previous version, only these three files are fetched, and each is verified the same
   way. If the previous version cannot be read, the report gets an `info` finding.
6. `buildReport` builds the report. The pinned JSON is the report plus its Markdown, the subject (contenthash,
   releaseHash, name), the reviewer (agentId, model) and `reviewedAt`.
7. `ReviewRegistry.attest(contenthash, agentId, verdict, reportURI)` is sent and its receipt awaited.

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
| `PACKAGE_REGISTRY_DNP`, `PACKAGE_REGISTRY_PUBLIC` | `PackageRegistry` addresses on Arbitrum. A namespace whose variable is unset answers `404`. |
| `PRICE_USDC` | price per review, default `1` |
| `X402_FACILITATOR_URL` | optional override of Coinbase's facilitator URL |
| `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET` | CDP keys for the facilitator |
| `ANTHROPIC_API_KEY` | model API key |
| `PIN_PROVIDER`, `PINATA_JWT` | pinning: `pinata` (the only provider in v1) and its JWT |
| `IPFS_GATEWAY` | trustless gateway, default `https://gateway.ipfs.dappnode.io` |
| `MAX_RELEASE_BYTES` | download cap, default 1 GiB (the unpacked size has the same cap) |
| `MAX_CONCURRENT_JOBS` | default 1 |
| `DATA_DIR` | where `reviewer-jobs.json` (jobs and used payments) lives, default `.` |
| `PORT` | default 8080 |

## Running

Locally: `bun run reviewer`. This needs `syft`, `grype` and `xz` on `PATH`.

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
- **CPU and time.** Each external tool times out after 10 minutes, and the IPFS download after 15 minutes.
- Raise `MAX_CONCURRENT_JOBS` only together with these limits.

## Tests

`bun run test:agents`. The app tests use a local anvil with chain id 42161, a stub x402 facilitator, and a stub
trustless gateway serving CARs built from `test/agents/fixtures/releases`. Checks, model and pin are mocked. With
`RPC_URL_ARB` set, one more case forks Arbitrum One, registers an agent in the real ERC-8004 Identity registry and
attests. Without it, that case is skipped.
