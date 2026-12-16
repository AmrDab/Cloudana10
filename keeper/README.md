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
`lastRun` is in-isolate memory (best effort); balance and oldest-unsettled age are computed live. 503 when the API or RPC is unreachable.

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
above unchanged. What changes on mainnet:

- **Leaf and payload.** The leaf has a refund last:
  `keccak256(bytes.concat(keccak256(abi.encode(epoch, account, laneA, laneB, refund))))`. The API's epoch payload may
  carry `totalRefundUcld` and each leaf `refundUcld` (µCLD, ×1e12 like the lanes); missing means 0. On v2 a non-zero
  refund is refused (the epoch is skipped and `/health` turns 503).
- **Post.** `postEpoch(..., totalRefund)`, after checking `feesBurned + totalRefund <= totalEscrow - pendingBurn -
  pendingRefund`. While the guardian has paused the contract nothing is posted (logged, retried every pass); veto,
  finalize and claims carry on.
- **Claims.** Refunds are claimed with lane A right after finalize (refund-only leaves too); an epoch is `/settled`
  once lane A, lane B (claimed or void) and the refund (flag 8) are done for every leaf.
- **Batch fallback (both chains).** If a `claimFor` batch reverts, each entry is simulated alone; the ones that revert
  are skipped and logged (`KEEPER_ALERT claim-failed: epoch … account 0x… skipped: <error>`), the rest are claimed in
  one batch. The epoch is not settled while any entry fails, is retried every pass, and shows in `/health` as stuck.
  If no entry fails alone (gas, RPC), the epoch errors and the next pass retries.
- **Guardian watcher (H3, `src/watch.ts`).** Runs first in every pass. For each epoch Posted on-chain and inside its
  veto window (every epoch since genesis is read, so a post the API never asked for is found too) it rebuilds the root
  from the API's leaves and checks: the API has the epoch; the roots match; the on-chain totals (lane A, lane B,
  treasury, fees, refunds) equal the API's; the leaves sum to the totals; and no account's refunds (paid so far +
  unclaimed refunds of epochs posted earlier + this one) pass its `escrowOf`. Any mismatch: `veto(epoch)` from the
  vetoer key, then `POST /v1/admin/epochs/:epoch/vetoed` with the reason and tx hash.

Alerts are log lines that start with `KEEPER_ALERT <kind>:` (Workers Logs; alert on that prefix). The same alerts are
in `lastRun.alerts` of `GET /health`, which answers 503 while the last pass raised any:

| Kind | When |
|---|---|
| `veto` | the watcher vetoed an epoch (reason in the line) |
| `veto-failed` | a veto was needed but the transaction failed (no ETH, role revoked): act by hand from the Safe now |
| `late` | an epoch ended more than 2 epoch lengths ago and is still not posted |
| `low-balance` | the poster or vetoer has less ETH than `POSTER_MIN_BALANCE_ETH` (default 0.005) |
| `foreign-tx` | the poster's nonce moved by more than the keeper's own transactions: the key is used elsewhere |
| `claim-failed` | one claim entry reverts on its own (a bad leaf) and is skipped |
| `watcher-error` | the watcher could not finish its pass (RPC or API failure); it retries next pass |

Limits: the expected poster nonce is kept in the isolate's memory, so a fresh isolate only takes a baseline and a
transaction sent between two isolates is missed; a keeper that does not run raises nothing, so watch `GET /health` from
outside (e.g. `scripts/monitor`). The watcher shares the Worker with the poster key: whoever takes the Worker has both
keys (the vetoer can only delay payouts, and the Safe revokes it at once).

Bindings on mainnet (`[env.mainnet]` in `wrangler.toml`): `CHAIN_ID=8453`, `RPC_URL_8453` (never falls back to
`RPC_URL`), `API_URL`, `CLAIM_CHUNK`, `POSTER_MIN_BALANCE_ETH`. The settlement address, the poster and the vetoer come
from `shared/addresses.base.json` (written by `contract/scripts/mainnet/deploy.ts`), compiled into the bundle by
`scripts/sync-addresses.mjs` (run by every `wrangler deploy`; `npm test` fails if the committed copy is stale). The
keeper refuses to start on 8453 if that file is missing or not `"verified": true`, or if `POSTER_PRIVATE_KEY` /
`VETOER_PRIVATE_KEY` are not the poster / vetoer it names. Secrets (names only): `POSTER_PRIVATE_KEY`,
`VETOER_PRIVATE_KEY`, `INTERNAL_API_KEY`.

Switching to mainnet (owner, M5, after the contracts are deployed and the API runs in mainnet mode):

```sh
git pull                                   # with shared/addresses.base.json committed
cd keeper && npm ci && npm run sync-addresses && npm test
npx wrangler secret put POSTER_PRIVATE_KEY --env mainnet   # the mainnet poster (roles.poster), not the testnet key
npx wrangler secret put VETOER_PRIVATE_KEY --env mainnet   # roles.vetoer; fund it with a little Base ETH too
npx wrangler secret put INTERNAL_API_KEY --env mainnet
npx wrangler deploy --env mainnet          # same Worker name: replaces the testnet keeper
curl https://cloudana-keeper.<account>.workers.dev/health    # "contract": "CloudanaSettlementMainnet", ok: true
```

`[env.mainnet]` keeps the Worker name `cloudana-keeper`, so the mainnet deploy replaces the testnet keeper and two
keepers never drive the same API. Going back is `npx wrangler deploy` plus the testnet `POSTER_PRIVATE_KEY`.

## Layout

- `src/tree.ts` — Merkle (pure); tested against `test/fixtures/tree-vector.json`, which `contract/test/v2/gas-and-vector.test.ts` writes from Solidity `leafOf`, and against `@openzeppelin/merkle-tree`.
- `src/run.ts` — one pass (`runOnce`), dependency-injected (`Api`, `Chain`) so it is unit-tested with mocks.
- `src/watch.ts` — mainnet guardian watcher and alerts. `src/config.ts` — bindings and chain selection.
- `src/chain.ts` — viem reads/writes for either contract (simulate → write → wait receipt). `src/abi.ts` — both ABIs.
  `src/api.ts` — admin API client. `src/index.ts` — Worker entry.
- `test/tree-mainnet.test.ts` — the 5-field leaf against the API's `epochRootMainnet` vectors and OZ; `test/mainnet.test.ts`
  — refunds, pause, batch fallback, watcher; `test/config.test.ts` — mainnet start-up refusals; `test/chain.test.ts` — encoding.
