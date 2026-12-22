# Capability matrix — the one registry

Every product capability with its **verified** maturity. The homepage, the console (`client/src/lib/services.ts`),
the docs and the waitlist must agree with this table; when they disagree, this table wins and the other is a bug.
Updated 2026-10-19 from code, tests and the owner runbook, not from the site (rows touched 2026-10-29: draw weight, ledger, protocol work, edge cache, CLI; 2026-12-19: settlement on testnet; 2026-12-22: nodes, protocol work, CLI, SDKs, idempotency, account charges, job cancel); verification tiers and work types
re-checked against code 2026-10-26.

Maturity classes (the directive's six, in order of trust):

1. **Operational and verified** — runs in production for real users and was observed working there. *Nothing is
   in this class today*: the v2 settlement runs on testnet only. Since 2026-10-18 the relay secrets are set and the gateway
   serves `https://<id>.cloudana.run`; nodes: a rented R440 (us-east, containers) and the owner's home node (us-west); online
   state: `GET /v1/network` (the Azure node #1 is dead since 2026-11-16), so hosting and storage can be observed as soon as real users arrive.
2. **Implemented, not deployed** — complete in code with passing tests; blocked on an owner step or a deploy.
3. **Partially implemented** — some of the path exists; honest label "early access".
4. **Broken or insecure** — exists but must not be used as is.
5. **Designed, not implemented** — a spec exists; nothing runs.
6. **Deprecated, remove** — dead or contradicting the product.

How it is checked ("proof"), the four tiers (`ARCHITECTURE.md` §6): **proven** (the answer checked exactly: Freivalds
on every matmul job + the transcript re-executed on a random 1 in 10 and on every job of a new node's first 10; drawn segments for int8) · **possession proven**
(storage: Merkle challenges on random 64 KiB leaves; retrievability, not replication) · **probed**
(reachability/content/health; pay only for time a probe saw working) · **planned** · **—** (not a checked service).

## Compute

| Capability | Class | Proof | Evidence | What blocks class 1 |
|---|---|---|---|---|
| Matrix compute jobs (`POST /v1/jobs`, n 8–256), USD quote settled in CLD, hold → capture | 2 | proven (Freivalds every job; transcript 1 in 10 and every job of a new node's first 10; pay held 24 h, wallet-wide claw + suspend on a failed sample) | e2e 43 checks; API tests `v1-submit`, `v1-assignment`, `pouw-verify`, `job-ceiling`, `pricing`, `sampled-verification`, `sampled-claw` | mainnet settlement |
| int8 MLP block jobs (`workType: "int8-mlp"`, the user's own weights), agent ≥ 1.7.0 | 2 | proven per segment: commit, then 2 of 4 segments opened within 30 s (a faked one caught with p = ½ per job); fail → owner refunded, claw, suspend | `int8-mlp`, `int8-mlp-gate`, `segment-verification`, `challenge-robustness` tests; a real 1.7.0 agent ran one locally (PROGRESS entry 26) | a public node on agent ≥ 1.7.0; mainnet settlement |
| int8 model jobs (`workType: "int8-model"`, L ≤ 16 chained blocks, d, h ≤ 64), agent ≥ 1.8.0 | 2 | proven per segment: max(3, L) of 4·L segments drawn uniformly (p ≥ ¼ per job) | `int8-model` tests; agent `int8-model` selftest | a public node on agent ≥ 1.8.0; mainnet settlement |
| Assignment by weighted random draw, replayable from the signed draw record; weight = verified units per second from delivery to submit (one sample capped) | 2 | — | `jobs.service.ts`; `public-replay`, `throughput-weight` tests; `client/api/scripts/verify/replay.ts` | the eligible set is attested, not pre-committed, and an expired-and-redrawn assignment leaves no trace (B-17, issue #84) |
| Provider agent: install, identify, benchmark, bind, heartbeat, signed instructions | 2 | — | agent selftests; image built and signed by CI (1.20.1 recommended; nodes: R440 (us-east) and the home node (us-west); online state: `GET /v1/network`) | — |
| Browser verifier (planted tasks, points) | 2 | — | e2e; `verify-feed` tests | — |
| Containers (curated images) on fleet nodes, hardened | 3 | probed | API tests `deployments`, `workstations`; agent security selftest 94 checks; the rented R440 in us-east is container-capable (xfs pquota + Docker ≥ 28) | real users on it (invite-only free beta); mainnet settlement |
| GPU workstations (Jupyter / code-server / desktop): relayed on agents ≥ 1.11.0 (`relay-streams`), direct (public IP) on older ones | 3 | probed · GPU reported by node | `workstations`, `relay-streams` tests | a GPU node; a 1.11.0 node to run one end to end |
| Machines (Run → Machines): Ubuntu 24.04, SSH as root by key (root inside gVisor, seven capabilities) only through the relay (`cloudana ssh <id>`), `/root` on a LUKS-encrypted volume whose key is sealed to the node (agent ≥ 1.12.0, `encrypted-volumes` + `sandbox` + `relay-streams`) | 3 | probed | `machines` API tests; agent volumes selftest (fake cryptsetup); image smoke-tested in CI under runc and runsc (`machine-image.yml`) | a verified fleet node with gVisor, xfs pquota, the relay and `CLOUDANA_ENCRYPTED_VOLUMES=1` (node #1, phase 5) |
| GPU endpoints (bring your own model server), replicas, keys, per-replica sealed secrets from the console | 3 | probed (health; the model itself is not verified) | `endpoints` tests; gateway tests | a GPU fleet node |
| Container logs on demand (`GET /deployments/{id}/logs`: live through the relay, failure tail otherwise, per-deployment limit) | 2 | — | `deployment-logs` tests; agent ops selftest (20 checks) and relay e2e logs case; console panel browser-tested on the direct-node error path (TEST_EVIDENCE §4b) | an end-to-end run on the container-capable R440 (us-east; relay live since 2026-10-18) |
| Spot-checked inference for endpoints (teacher-forced checks, B-19) | 5 | planned | `docs/V4_VERIFIED_SERVICES.md` §4 | a GPU node, a reference node, calibration |
| Edge functions | 5 | — | catalog entry only | — |

## Hosting and delivery

| Capability | Class | Proof | Evidence | What blocks class 1 |
|---|---|---|---|---|
| Static sites: upload ≤ 2 MB, served by a node through the relay, content-hash probed, billed per probed hour | 2 | probed | `deployments`, `hosting-gateway` tests; gateway 28 tests; relay e2e selftest | mainnet settlement; relay, gateway and a node are live since 2026-10-18 |
| Public URL `https://<id>.cloudana.run` with tenant isolation (sandbox CSP for sites, own origin for apps) | 2 | — | gateway tests | — (live on `cloudana.run` since 2026-10-18) |
| Outbound tunnels for nodes behind NAT (relay) | 2 | — | relay 14 tests + agent relay selftests 69 + e2e 27 | — (set 2026-10-18) |
| SSH and WebSocket tunnelling through the relay (byte streams; `cloudana ssh`, WebSocket passthrough), agents ≥ 1.11.0 | 3 | — | relay `stream` tests (20), gateway `streams` tests (9), agent relay e2e (byte streams through the real hub and agent), API `relay-streams` tests, CLI `ssh` tests; the Durable Object glue in workerd (`relay/test/workerd.streams.e2e.ts`) | the gateway and a live 1.11.0 node with an sshd container, end to end |
| Report a problem → immediate probe → forgiven time | 2 | probed | `deployments` tests | — |
| Custom domains, TLS for them | 5 | — | — | B-15 |
| Edge cache for relayed static sites (by deployment id and path, 5 min, route checked first) | 2 | — | gateway tests (31) | — (gateway deployed 2026-10-28) |
| CDN beyond static sites, cache invalidation, ETag beyond origin headers | 5 | — | gateway passes origin cache headers | B-21 |
| WAF, DDoS beyond Cloudflare defaults, per-site rate limits, request logs | 5 | — | — | B-21 |
| Authoritative DNS | 5 | — | — | B-23 |
| Bandwidth billing | 5 | — | — | — |

## Storage and data

| Capability | Class | Proof | Evidence | What blocks class 1 |
|---|---|---|---|---|
| Job artifacts to R2 (finished matrices leave D1) | 2 | — | `artifacts` tests; cron wired | R2 bucket exists (it does per wrangler.toml) |
| Encrypted provider copies with Merkle challenges (storage phase 1) | 2 | possession proven | `storage`, `storage-proof` tests; agent storage selftest | `STORAGE_KEK` (owner step 2) + storage nodes |
| Object storage (buckets, S3 API, signed URLs, lifecycle) | 5 | — | `docs/V4_STORAGE_SPEC.md` | DMCA agent (step 11), B-18 |
| KV, queues, databases | 5 | — | catalog entry only | — |

## Security and access

| Capability | Class | Proof | Evidence |
|---|---|---|---|
| Wallet sign-in (EIP-191 over a single-use nonce), session JWT 24 h with logout revocation and secret rotation | 2 | — | `auth`, `api-keys` tests, e2e |
| Tenant isolation at the API (owner-scoped rows, 404 for others) | 2 | — | `deployments` "another owner's deployment is 404", e2e |
| Node request authentication (signature + nonce + window) | 2 | — | `node-auth`, `node-security` tests, e2e replay refused |
| Node state model: owner drain/resume, admin suspend (live deployments re-queued, no relay ticket), every placement path skips non-active nodes | 2 | — | `node-state` tests; console Provide drain/resume browser-tested (TEST_EVIDENCE §4b) |
| Signed node instructions with pinned signer | 2 | — | `node-security` tests, agent selftest |
| Sealed secrets bound to deployment, node key verified in the browser | 2 | — | agent sealed selftest 26 checks; API tests; browser pass: sealed in Chromium, opened by the node for that deployment only (TEST_EVIDENCE §4b) |
| Container hardening (cap-drop, no-new-privileges, pids/mem/disk caps, egress DROP, non-root, NVIDIA env) | 2 | — | agent security selftest; **no kernel-level test** |
| Endpoint keys (`cld_ek_`), per-key rate limit at the gateway | 2 | — | gateway tests |
| User API keys (`cld_sk_`: scopes read/jobs/deployments, hashed, expiring, revocable; console Docs → API) | 2 | — | `api-keys` tests (18 route→scope cases, allow/deny on real routes); panel browser-tested: mint, use, revoke (TEST_EVIDENCE §4b) |
| Zero-trust access, confidential VMs, TEE | 5 | — | — |

## Economics and settlement

| Capability | Class | Proof | Evidence | What blocks class 1 |
|---|---|---|---|---|
| Off-chain ledger: 86/12/2 split, lane B ρ ≤ 0.04 pro rata and never above the chain allowance, per-operator cluster gate over live operators, hourly epochs, Merkle roots, vetoed epochs parked until corrected | 2 | — | `v1-ledger`, `fee-split-bounds`, `epoch-merkle`, `epoch-veto`, `epoch-migration` tests; e2e | — |
| Protocol work for idle capacity (D1): the orchestrator's own matmul jobs to idle nodes, lane B from the unused epoch budget by verified units, cluster rule | 2 | proven (as paid matmul) | `protocol-work` tests; simulation phase 4 (`docs/POUW_SIMULATION_REPORT.md`) | on for testnet (`PROTOCOL_WORK=on`) but pays 0 until ≥ 3 distinct payout wallets (`CLUSTER_N_MIN`); on at mainnet launch with `PROTOCOL_B_MAX_SHARE` 0.5 and the 1 %/yr floor (owner, 2026-12-17) |
| Price controller (utilization, ±2 %/h, 5-min quote lock) | 2 | — | `pricing` tests | — |
| Testnet credits (10 CLD/day per wallet and IP, ASN cap) | 2 | — | `dev-credits` tests | remove before value |
| CLDTokenV2 + CloudanaSettlementV2 (post/veto/finalize/claim/claw, invariants, mint ceiling) | 2 | — | 224 Hardhat tests (offline solc); deployed on Base Sepolia 2026-12-14 (`shared/addresses.baseSepolia.json` `v2`), epochs settle hourly since 2026-12-17 (#203) | mainnet: audit and deploy (`tasks/todo.md` M2) |
| Keeper (close → post → finalize → claim, stateless, root re-verified) | 2 | — | keeper 28 tests; live on Base Sepolia since 2026-12-17, posting and finalizing hourly (#203) | mainnet settlement address + poster key |
| Deposit watcher (`Deposited` events → credits, 10 confirmations) | 2 | — | `deposit-watcher` tests; testnet settlement address set (`client/api/wrangler.toml`) | mainnet settlement address |
| Public settlement data: epochs with leaves + root (signed), draw records with the eligible set, signed network stats, replay script | 2 | — | `public-replay` tests; `scripts/verify/replay.ts` run in `TEST_EVIDENCE.md` §2b | `CHAIN_RPC_URL` deployed so seeds are block hashes; individual draws unsigned (B-17 makes them pull-based) |
| Card payments | 6 (off by decision) | — | 503 unless `STRIPE_ENABLED` | — |

## Developer experience

| Capability | Class | Evidence |
|---|---|---|
| OpenAPI generated from the routes (`/v1/doc`, `/v1/swagger`), one response envelope, stable error codes | 2 | Node runtime probe in this pass |
| Console: Run (jobs), Deploy (sites, containers), Workstations, Endpoints, Provide, Verify, Earnings, Economics, Docs | 3 | builds; re-verified in headless Chromium on the local stack in this pass: 29 checks across Run, Deploy, Provide and Docs (TEST_EVIDENCE §4b); Workstations and Endpoints tabs not exercised |
| ~~`/control/legacy/*` marketplace-era pages~~ | removed | B-3 done 2026-10-21; `/control/legacy/*` → `/control` (301) |
| CLI (`cli/`): login, deploy (a folder or any spec), quote, list, get, wait, logs, labels, account, stop, start, secrets, ssh | 2 | `cli` tests against a stub API; published on npm as `cloudana`; jobs, containers and generated types: issue #83 |
| Pagination and filtering on list endpoints | 3 | `epochs/{n}/jobs` paginates; `GET /jobs`, `GET /deployments` take a limit only |
| SDKs: TypeScript (`@cloudana/sdk`) and Python (`cloudana`), published 0.1.0 | 2 | `sdk/typescript/tests`, `sdk/python/tests` against fakes |
| Spend history (`GET /v1/account/charges`) and job cancel before a node starts it (`POST /v1/jobs/{id}/cancel`, else 409; hold released) | 2 | `account-charges`, `queue-starvation` tests |
| Idempotency-Key on POST /deployments, /jobs, /start; kept 24 h | 2 | `middleware/idempotency.ts` (5xx not kept; same key, different body 422); `agent-api` tests |

## Decentralization (litmus test: "if Cloudana vanished tonight")

| Component | Today | Note |
|---|---|---|
| Orchestration, pricing, verification, billing | Cloudana-operated Worker | FAIL — nothing continues |
| Settlement | Testnet only (Base Sepolia: contract 2026-12-14, epochs since 2026-12-17): one poster, guardian Safe, permissionless `finalize`/`claim` | PARTIAL on testnet; mainnet not deployed |
| Hosting ingress | Cloudana-operated gateway + relay on Cloudflare | centralized by design until B-23 |
| Node software, orchestrator software | Open source; the Node runtime can be run by anyone | an independent operator could run the API, but no node would trust its instruction key without re-pinning |

A capability moves up one class only with evidence recorded in `TEST_EVIDENCE.md` or `PROGRESS.md`.
