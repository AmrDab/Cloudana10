# cloudana-keeper

Cloudflare Worker that settles `CloudanaSettlementV2` epochs on Base Sepolia and `CloudanaSettlementMainnet` epochs on
Base mainnet (chosen by `CHAIN_ID`, see [Base mainnet](#base-mainnet)). Cron every 5 minutes; the only HTTP route is
`GET /health`. Spec: `docs/IMPL_SPEC_2026-10.md` ("Keeper", "Admin epochs API", "Settlement contract v2");
mainnet contract: `docs/MAINNET_CONTRACTS.md`.

## What one pass does

1. `POST {API_URL}/v1/admin/epochs/close` (header `x-internal-key`), then `GET /v1/admin/epochs?status=closed` and `?status=posted`.
2. For each epoch (oldest first):
   - rebuild the Merkle tree from `leaves` (µCLD × 1e12, OZ double-hash leaf `keccak256(bytes.concat(keccak256(abi.encode(epoch, account, laneA, laneB))))`, sorted leaves, sorted pairs) and require `root == payload.root` and leaf sums == totals — otherwise **skip and log** (nothing is sent on-chain);
   - read the epoch on-chain and act on that state only:
     - not posted / vetoed → pre-check free escrow and `allowance(epoch)`, `postEpoch`, then `POST .../posted`. A root that was vetoed on-chain is never re-posted; a `posted` API epoch that is vetoed on-chain gets `POST .../vetoed` so the API re-closes it;
     - posted → after `postedAt + vetoDelaySeconds`: `finalize`;
     - finalized → `claimFor` for every leaf with unclaimed lane A, plus lane B once `finalizedAt + vestBSeconds` has passed (clawed/void lane B is skipped), in chunks of `CLAIM_CHUNK` (default 250);
     - when every lane is paid or void → `POST .../settled`.
3. Everything is re-derived from the API + chain each pass, so a crash or a failed API callback is repaired on the next run (e.g. "posted on-chain but API still `closed`" → it re-sends `/posted` with the tx hash found in the `EpochPosted` logs).

`/settled` is sent only after lane B is claimed (or void / zero), because a settled epoch is no longer returned by the admin API and lane B would otherwise be orphaned. On testnet (1 h vest) that is one extra cron cycle after finalize.

`CLAIM_CHUNK=250`: a cold lane-A claim costs ~62k gas, and EIP-7825 caps one transaction at 2^24 = 16,777,216 gas (≈270 leaves). 250 leaves ≈ 15.5M.

## `GET /health`

```json
{
  "ok": true,
  "settlement": "0x…", "chainId": 84532,
  "posterBalanceEth": "0.0421",
  "unsettledEpochs": 1, "oldestUnsettledEpoch": 497812, "oldestUnsettledAgeSeconds": 1320,
  "lastRun": { "startedAt": "…", "finishedAt": "…", "closedNow": 1, "epochs": [{ "epoch": 497812, "action": "posted", "txHash": "0x…" }] },
  "lastError": null
}
```
`lastRun` is in-isolate memory (best effort); balance and oldest-unsettled age are computed live. 503 when the API or RPC is unreachable,
an epoch is stuck (skipped, erroring or with failing claims) or the last pass raised an alert. The body above is only
returned with the keeper's `INTERNAL_API_KEY` in `x-internal-key`; without it the response keeps the status and counts
(`ok`, `now`, `chainId`, `contract`, `unsettledEpochs`, `oldestUnsettledAgeSeconds`, `stuckEpochs`, `parkedEpochs`,
`alerts`). `parkedEpochs` counts vetoed epochs waiting for the API to re-close them with a new root.

## Node (self-hosted)

`npm run start:node` (`src/node.ts`, image `keeper/Dockerfile.node`, service `keeper` in `deploy/selfhost/compose.yaml`)
runs the same pass as the Worker's `scheduled()` every `KEEPER_INTERVAL_SECONDS` (default 300); a tick while a pass is
still running is skipped, so passes never overlap. `GET /health` on `KEEPER_PORT` (default 8790) is the same handler
as above, and `lastRun` lives as long as the process. Environment: the Worker's bindings by the same names
(`API_URL`, `CHAIN_ID`, `RPC_URL` / `RPC_URL_8453`, `SETTLEMENT_ADDRESS`, `CLAIM_CHUNK`, `POSTER_PRIVATE_KEY`,
`VETOER_PRIVATE_KEY`, `INTERNAL_API_KEY`, ...). Alerts are the `KEEPER_ALERT` lines on stdout.

## Deploy (owner)

Prerequisites: `contract/scripts/v2/deploy.ts` has been run and `shared/addresses.baseSepolia.json` has a `v2` section; a **fresh** poster key (never the leaked 0xF292… key) funded with a little Base Sepolia ETH; `INTERNAL_API_KEY` equal to the API Worker's secret.

```sh
cd keeper
npm install
npm test                      # vitest: tree vector + orchestration

# vars (wrangler.toml [vars]; edit SETTLEMENT_ADDRESS to v2.CloudanaSettlementV2, or override per deploy):
#   API_URL=https://api.cloudana.io  RPC_URL=https://sepolia.base.org  SETTLEMENT_ADDRESS=0x…  CHAIN_ID=84532  CLAIM_CHUNK=250
npx wrangler secret put POSTER_PRIVATE_KEY   # 0x-prefixed secp256k1 key of POSTER_ADDRESS (holds POSTER_ROLE on the settlement)
npx wrangler secret put INTERNAL_API_KEY
npx wrangler deploy
curl https://cloudana-keeper.<account>.workers.dev/health
```

Local: `npx wrangler dev --test-scheduled` then `curl "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"` triggers one pass (needs `.dev.vars` with the two secrets).

Operations:
- Rotate the poster: admin Safe `grantRole(POSTER_ROLE, new)` / `revokeRole(POSTER_ROLE, old)` on the settlement, then `wrangler secret put POSTER_PRIVATE_KEY`.
- A skipped epoch with `root mismatch` means the API's persisted leaves no longer hash to the root it stored: nothing was posted; fix the ledger, `POST /vetoed` is not needed (it was never on-chain).
- After a guardian `veto(epoch)` on-chain the keeper calls `/vetoed`; the API re-closes the epoch. The same root is not re-posted — claw the offending entries (`/entries/:id/claw`) so the next close yields a corrected root.
- Low `posterBalanceEth` in `/health` → top up the poster.

## Base mainnet

`CHAIN_ID=8453` switches the same code to `CloudanaSettlementMainnet`; every other chain id keeps the v2 behaviour
above. **Gate:** do not deploy the mainnet keeper before the API emits mainnet epochs: roots from `epochRootMainnet`,
the refund fields and `chainId` on its epoch payloads (the keeper refuses payloads without it on 8453).

- **Leaf and payload.** The leaf has a refund last:
  `keccak256(bytes.concat(keccak256(abi.encode(epoch, account, laneA, laneB, refund))))`. The API's epoch payload may
  carry `totalRefundUcld` and each leaf `refundUcld` (µCLD, ×1e12 like the lanes); missing means 0. On v2 a non-zero
  refund is refused (the epoch is skipped and `/health` turns 503).
- **chainId.** A payload whose `chainId` (per epoch, or once at the top of the response) differs from `CHAIN_ID` makes
  the keeper act on no epoch that pass (`KEEPER_ALERT chain-mismatch`); on 8453 a missing `chainId` is refused too.
  This is what stops a testnet and a mainnet keeper from driving the same API.
- **Post.** `postEpoch(..., totalRefund)`, after checking `feesBurned + totalRefund <= totalEscrow - pendingBurn -
  pendingRefund`, and that no account's refunds (paid so far + unclaimed refunds of the other live epochs + this one)
  pass its `escrowOf` (else skipped, `refund-blocked`). While the guardian has paused the contract nothing is posted
  (logged, retried every pass); veto, finalize and claims carry on.
- **Claims.** Refunds are claimed with lane A right after finalize (refund-only leaves too); an epoch is `/settled`
  once lane A, lane B (claimed or void) and the refund (flag 8) are done for every leaf. Chunks of 100 leaves on
  mainnet (`CLAIM_CHUNK`; a leaf with the refund leg costs up to ~130k gas, so 100 ≈ 13M, under the 16.7M cap).
- **Batch fallback (both chains).** If a `claimFor` batch reverts, each entry is simulated alone: the ones that revert
  are skipped and logged (`KEEPER_ALERT claim-failed: epoch … account 0x… skipped: <error>`), `NothingToClaim` counts as
  already claimed, and the rest are claimed. If every entry passes alone, the batch is halved and retried; a single
  entry that still fails makes the epoch an error (`epoch-error`), retried next pass. An epoch with a failing entry is
  not settled, is retried every pass, and shows in `/health` as stuck.
- **Guardian watcher (H3, `src/watch.ts`).** Runs first in every pass, before the keeper calls the API, and each of its
  sections has its own error handling (a failed read is retried once, then alerted). It checks that the settlement has
  code and that the poster and vetoer still hold `POSTER_ROLE` / `VETOER_ROLE`, and whether the contract is paused.
  For each epoch Posted on-chain and inside its veto window (every epoch since genesis is read, so a post the API never
  asked for is found too) it rebuilds the root from the API's leaves and checks: the API has the epoch; the roots
  match; the on-chain totals (lane A, lane B, treasury, fees, refunds) equal the API's; the leaves sum to the totals;
  and no account's refunds pass its `escrowOf`. Any mismatch: `veto(epoch)` from the vetoer key, then
  `POST /v1/admin/epochs/:epoch/vetoed` with the reason and tx hash. **Fail closed:** an epoch it cannot check (API
  down, API for another chain, a read that keeps failing) is vetoed after `WATCH_UNVERIFIED_PASSES` consecutive passes
  (default 3, i.e. ~15 min), or at once when less than a quarter of its veto window is left.

Alerts are log lines that start with `KEEPER_ALERT <kind>:` (Workers Logs; alert on that prefix). The last pass's
alerts are in `lastRun.alerts` of the internal `GET /health` (the public one shows their count), which answers 503
while there are any:

| Kind | When |
|---|---|
| `veto` | the watcher vetoed an epoch that disagrees with the API (reason in the line) |
| `veto-unverified` | the watcher vetoed an epoch it could not check in time (fail closed) |
| `veto-failed` | a veto was needed but the transaction failed (no ETH, role revoked): act by hand from the Safe now |
| `unverified` | an in-window epoch could not be checked this pass (n of `WATCH_UNVERIFIED_PASSES`) |
| `api-unreachable` | the watcher could not read the API |
| `chain-mismatch` | the API's epochs are for another chain, or (mainnet) carry no `chainId`: nothing is acted on |
| `role-missing` | no code at the settlement address, or the vetoer (watcher inert) / poster lost its role |
| `paused` | the settlement is paused (nothing can be posted until the timelock unpauses) |
| `late` | an epoch ended more than 2 epoch lengths ago and is still not posted |
| `low-balance` | the poster or vetoer has less ETH than `POSTER_MIN_BALANCE_ETH` (default 0.005) |
| `foreign-tx` | the poster's nonce moved by more than the keeper's own transactions: the key is used elsewhere |
| `claim-failed` | one claim entry reverts on its own (a bad leaf) and is skipped |
| `refund-blocked` | an epoch was not posted because a refund would pass the account's deposits |
| `epoch-error` | processing an epoch failed (RPC, nonce, gas); retried next pass |
| `watcher-error` | part of the watcher pass failed (it retries next pass) |

Limits: the expected poster nonce and the unverified-pass counts are kept in the isolate's memory, so a fresh isolate
starts over (the quarter-window rule still vetoes in time; a foreign transaction between two isolates is missed); a
keeper that does not run raises nothing, so watch `GET /health` from outside (e.g. `scripts/monitor`). The watcher
shares the Worker with the poster key: whoever takes the Worker has both keys (the vetoer can only delay payouts, and
the Safe revokes it at once).

Bindings on mainnet (`[env.mainnet]` in `wrangler.toml`, Worker `cloudana-keeper-mainnet`): `CHAIN_ID=8453`,
`RPC_URL_8453` (never falls back to `RPC_URL`), `API_URL`, `CLAIM_CHUNK` (100), `POSTER_MIN_BALANCE_ETH`,
`WATCH_UNVERIFIED_PASSES`. The settlement address, the poster and the vetoer come from `shared/addresses.base.json`
(written by `contract/scripts/mainnet/deploy.ts`), compiled into the bundle by `scripts/sync-addresses.mjs` (run by
every `wrangler deploy`; `npm test` fails if the committed copy is stale). The keeper refuses to start on 8453 if that
file is missing or not `"verified": true`, if `POSTER_PRIVATE_KEY` / `VETOER_PRIVATE_KEY` are not the poster / vetoer it
names, or if they are the same key. Secrets (names only): `POSTER_PRIVATE_KEY`, `VETOER_PRIVATE_KEY`,
`INTERNAL_API_KEY`.

Switching to mainnet (owner, M5, after the contracts are deployed and the API emits mainnet epochs, see the gate above):

```sh
git pull                                   # with shared/addresses.base.json committed
cd keeper && npm ci && npm run sync-addresses && npm test
npx wrangler secret put POSTER_PRIVATE_KEY --env mainnet   # the mainnet poster (roles.poster)
npx wrangler secret put VETOER_PRIVATE_KEY --env mainnet   # roles.vetoer; fund it with a little Base ETH too
npx wrangler secret put INTERNAL_API_KEY --env mainnet
npx wrangler deploy --env mainnet          # Worker cloudana-keeper-mainnet, its own secrets
curl -H "x-internal-key: …" https://cloudana-keeper-mainnet.<account>.workers.dev/health   # "contract": "CloudanaSettlementMainnet"
```

At switch-over, disable the testnet keeper's cron: Cloudflare dashboard → Workers → `cloudana-keeper` → Settings →
Triggers → delete the Cron Trigger (or `npx wrangler delete --name cloudana-keeper` to remove it). Even if it kept
running, it would refuse the API's mainnet epochs (chainId 8453), but it would raise `chain-mismatch` every pass.
The mainnet Worker has its own name, so its secrets never mix with the testnet ones and a plain `wrangler deploy`
only ever touches the testnet Worker.

## Layout

- `src/tree.ts` — Merkle (pure); tested against `test/fixtures/tree-vector.json`, which `contract/test/v2/gas-and-vector.test.ts` writes from Solidity `leafOf`, and against `@openzeppelin/merkle-tree`.
- `src/run.ts` — one pass (`runOnce`), dependency-injected (`Api`, `Chain`) so it is unit-tested with mocks.
- `src/watch.ts` — mainnet guardian watcher and alerts. `src/refunds.ts` — the refund-vs-deposits bound (watcher and keeper).
  `src/config.ts` — bindings and chain selection. `src/health.ts` — public / internal `/health` views.
- `src/chain.ts` — viem reads/writes for either contract (simulate → write → wait receipt). `src/abi.ts` — both ABIs.
  `src/api.ts` — admin API client. `src/index.ts` — Worker entry.
- `test/tree-mainnet.test.ts` — the 5-field leaf against the API's `epochRootMainnet` vectors and OZ; `test/mainnet.test.ts`
  — refunds, pause, batch fallback, watcher; `test/config.test.ts` — mainnet start-up refusals; `test/chain.test.ts` — encoding.
