# Mainnet contracts (Base, milestone M1)

The contract set Cloudana deploys on Base mainnet (chain 8453). Testnet keeps running the v2 contracts
(`contract/contracts/v2/`) unchanged. Owner decisions M0.1 to M0.5 were decided on 2026-12-16 (the recommended option
for all five); this is how the code implements them.

| Contract | File | What it is |
|---|---|---|
| `CLDTokenMainnet` | `contract/contracts/mainnet/CLDTokenMainnet.sol` | The CLD token. Same code as `CLDTokenV2`, renamed. |
| `CloudanaSettlementMainnet` | `contract/contracts/mainnet/CloudanaSettlementMainnet.sol` | Escrow, epochs, claims. `CloudanaSettlementV2` plus the M0 changes. |
| `TimelockController` | OpenZeppelin 5.4.0, unchanged | Holds the admin role on both contracts, 48 h delay. |
| `CLDVestingWalletCliff` | `contract/contracts/mainnet/CLDVestingWalletCliff.sol` | OpenZeppelin `VestingWalletCliff`, made deployable. No logic of its own. |
| `VestingWallet` | OpenZeppelin 5.4.0, unchanged | Ecosystem vesting and the retro holder. |

## Roles

| Who | Holds | Can do | Cannot do |
|---|---|---|---|
| Timelock (48 h) | `DEFAULT_ADMIN_ROLE` on token and settlement | Grant and revoke roles (rotate the poster, guardian, minter), unpause | Anything faster than 48 h; grant `VETOER_ROLE` directly (that is the guardian's) |
| Safe | Timelock proposer, executor and canceller; settlement `GUARDIAN_ROLE`, which is also the admin of `VETOER_ROLE` | Propose, execute and cancel timelock operations; instantly veto, claw lane B, pause, and revoke or replace the vetoer | Act as admin directly; unpause without the timelock; grant itself admin or poster |
| Vetoer (watcher hot key) | settlement `VETOER_ROLE` | Veto a posted epoch inside the veto window | Post, claw, pause, grant roles. Worst case if stolen: it vetoes epochs until the Safe revokes it (no timelock wait) |
| Poster (keeper key) | settlement `POSTER_ROLE` | Post epochs | Veto, claw, pause, grant roles |
| Settlement | token `MINTER_ROLE` | Mint lane A, lane B and the treasury share | Mint past the token's yearly net ceiling |
| Deployer | nothing | Nothing, once the script finishes | |

The deploy script renounces every deployer role and the deployer ends with no CLD. The script then reads the roles back
from the chain and stops with an error if anything is off (`verifyMainnet`; it can be re-run against the live
deployment). The timelock has no admin other than itself, so even its own settings change only through a 48 h
proposal from the Safe.

## Parameters

| Parameter | Value |
|---|---|
| Epoch | 86400 s (1 day) |
| Veto window | 86400 s (1 day) |
| Lane-B vest | 604800 s (7 days) |
| Genesis timestamp | Set at deploy. Script: seconds, 1 day before to 30 days after now. Contract: no more than 1 day in the past, no more than 365 days ahead |
| Timelock delay | 172800 s (48 h) |
| Genesis supply | 100,000,000 CLD |
| Token net mint ceiling | 1000 bps (10%) of supply at the start of each token year |
| Fee split | treasury at least 3% of fees burned; lane A + treasury at most 98% (so at least 2% of fees stays burned) |
| ρ (self-dealing cap) | 0.04, enforced off-chain by the API; the contracts do not see it |

Why the ceiling stays at 10%: lane A and the treasury share are re-minted from fees the settlement burned, and the
ceiling is net (burns credit it back), so in a year where fees are burned and paid in the same year that path costs
nothing. What needs room is: this year's subsidy (4% of genesis), last year's subsidy claimed late (lane B has no
claim deadline, so up to another 4%), and lane A for fees burned just before a year boundary but claimed just after
it. 10% covers 4% + 4% + 2%. A lower ceiling could block provider claims at a year boundary; a higher one only
weakens the backstop. The ceiling does not limit the subsidy: the settlement's own schedule does that.

`finalize` can never be blocked by the ceiling: it burns the epoch's fees first, which credits the ceiling by the same
amount, and the treasury share it then mints is at most 98% of those fees (tested with the ceiling fully used before
finalize). A claim's lane A or lane B mint can hit the ceiling; that claim then reverts as a whole, including the
refund in the same leaf, and succeeds once there is room again (a new token year or more burns).

## Subsidy schedule (M0.1)

Lane B (the subsidy) per year is a share of the fixed genesis supply, not of the current supply. Years are counted
from `genesisTimestamp`; an epoch belongs to the year its start falls in.

| Schedule year | Rate | Lane B cap per year |
|---|---|---|
| 0 to 3 | 4% | 4,000,000 CLD |
| 4 to 7 | 2% | 2,000,000 CLD |
| 8 onwards | 1% (floor) | 1,000,000 CLD |

Each epoch may use at most `annual × epochSeconds / 365 days` (about 10,959 CLD a day in years 0 to 3), and never
more than what is left of its year. A vetoed epoch gives its share back. `allowance(epoch)` returns the current cap.

## Escrow and refunds (M0.4)

Users deposit CLD (`deposit` / `depositFor`) into one pooled escrow. Each epoch's Merkle leaf has three amounts:

```
leaf = keccak256(bytes.concat(keccak256(abi.encode(epoch, account, laneA, laneB, refund))))
```

`refund` is unspent escrow going back to the user. It uses the same root, the same veto window and the same claim
call as the provider lanes, so it adds no new trust.

1. **Post.** `postEpoch(epoch, root, totalLaneA, totalLaneB, treasuryAmount, feesBurned, totalRefund)`. Fees plus
   refunds must fit in free escrow: `feesBurned + totalRefund <= totalEscrow - pendingBurn - pendingRefund`.
   Both are reserved.
2. **Veto.** Inside the window the guardian or the vetoer cancels the epoch; both reservations are released and the
   epoch can be posted again with a corrected root.
3. **Finalize.** Anyone, after the window: fees are burned, the treasury share is minted, and `totalRefund` leaves
   `totalEscrow` and is set aside in `refundsOwed`.
4. **Claim.** `claim(epoch, account, laneA, laneB, refund, proof)` or `claimFor(...)` in batches. The refund is
   paid at once (no vest) by transfer, never minted. It has its own claimed flag, so it is paid once. Per epoch, the
   refunds paid can never pass `totalRefund`. Per account, the refunds received over all epochs can never pass what
   was deposited for that account (`refundedTo <= escrowOf`), so a refund goes to the account a deposit was
   credited to (the `user` of `depositFor`), not to whoever paid for it. A leaf with only a refund works.
5. **Claw.** `clawLaneB` voids lane B only. Lane A and the refund in the same leaf stay claimable.

**One bad leaf blocks that account and the batch.** A leaf whose refund passes the account's deposits, or whose amounts
push the epoch past a paid cap, makes that account's whole `claim` revert (lanes and refund together), and a
`claimFor` batch containing it reverts too. So:

- the watcher must check, before the veto window closes, that each lane and refund total equals the sum of its leaves
  and that no account's refunds (this epoch plus earlier ones) pass its `escrowOf`, and veto otherwise;
- the keeper must fall back to claiming entry by entry when a batch reverts, so one bad leaf does not hold up the rest.

Accounting identity, checked after every step of the property test:

```
cld.balanceOf(settlement) == totalEscrow + refundsOwed
pendingBurn + pendingRefund <= totalEscrow
```

(Anyone can send CLD straight to the contract, which would only make the balance larger; such CLD is stuck.)

## Pause (M0.3)

The guardian (Safe) can `pause()` at once. While paused, `deposit`, `depositFor` and `postEpoch` revert. `veto`,
`finalize`, `claim`, `claimFor` (lane A, lane B and refunds) and `clawLaneB` keep working, so money already owed can
always leave. Pausing also stops new refunds being posted, since refunds are only reserved by `postEpoch`; refunds
of epochs already posted can still be finalized and claimed. Only the admin (the timelock, so at least 48 h) can
`unpause()`, so a pause holds up new refunds for at least 48 h.

## Genesis distribution

All five allocations start at `genesisTimestamp`. A month is a twelfth of a 365-day year (2,628,000 s), so 12 months
is exactly one contract year.

| Allocation | Amount | Holder | Schedule |
|---|---|---|---|
| Treasury | 40M | `CLDVestingWalletCliff` | 6-month cliff, 48 months linear from the start: 0 before month 6, 5M (12.5%) at month 6, 20M at month 24, all at month 48 |
| Team | 20M | `CLDVestingWalletCliff` | 12-month cliff, 48 months linear from the start: 0 before month 12, 5M (25%) at month 12, then the other 15M linearly over months 12 to 48 (10M at month 24, 15M at month 36) |
| Ecosystem | 25M | `VestingWallet` | Linear over 10 years: 2.5M (10%) a year |
| Liquidity | 10M | the Safe | No vesting |
| Testnet retro | 5M | `VestingWallet` owned by the Safe, duration 0 | Held in its own wallet until counsel decides. Anyone can call `release`, but it can only ever pay the Safe |

Formula for the cliff wallets: vested(t) = 0 before start + cliff, total × (t − start) / duration from the cliff to
the end, total after. Anyone can call `release(token)`; it always pays the wallet's owner (the beneficiary), who can
hand the wallet to a new owner with `transferOwnership`.

## Deploy steps (owner)

Nothing here runs in CI and nobody else deploys. Do these in order:

1. Create the mainnet Safe on Base (2-of-3, one signer who is not you). Create three fresh keys that never touch the
   repo: the deployer, the poster and the vetoer. Fund the deployer with a little ETH on Base.
2. Copy `contract/scripts/mainnet/params.example.json` to `params.json` and fill it in: `safe`, `poster`, `vetoer`,
   `genesisTimestamp` (unix seconds, not milliseconds; between 1 day before and 30 days after the deploy; epochs,
   the subsidy schedule and all vesting count from it), and the `beneficiaries` for the treasury, team and ecosystem
   wallets. None of them may be the deployer; safe, poster and vetoer must all differ; no beneficiary may be the
   poster or vetoer.
3. In `contract/.env` set `PRIVATE_KEY` (the deployer), `BASE_RPC_URL` and `BASESCAN_API_KEY`.
4. Dry run on a local node: `npx hardhat node`, then in another terminal
   `MAINNET_PARAMS=scripts/mainnet/params.json npx hardhat run scripts/mainnet/deploy.ts --network localhost`.
   Read the printed genesis date (UTC) before going on. `MAINNET_ALLOW_ANY_GENESIS=1` lifts the date window, on
   localhost only.
5. Deploy: `MAINNET_PARAMS=scripts/mainnet/params.json npx hardhat run scripts/mainnet/deploy.ts --network base`.
   The script refuses a Safe address with no code, deploys, distributes, wires the roles, renounces the deployer's
   admin, writes `shared/addresses.base.json` with `"verified": false`, checks the result on-chain and rewrites it
   with `"verified": true`. A file left at `false` means the check failed: read the error before doing anything else.
6. Run the verify commands it prints (the timelock needs the small `timelock-args.js` file it also prints).
7. On Basescan, check by hand: the deployer holds no role and no CLD; the timelock is admin of both contracts with a
   48 h delay; the Safe is proposer, executor and canceller of the timelock and guardian of the settlement. Roles are
   not enumerable on-chain, so also read every `RoleGranted` and `RoleRevoked` event of the token, the settlement and
   the timelock since deployment: the only holders should be the ones listed in the roles table above.
8. Commit `shared/addresses.base.json`. The keeper and API switch to mainnet in M3.

## The API in mainnet mode (M3)

One codebase. `CHAIN_ID=8453` (or `CHAIN_NETWORK=base`; when both are set they must agree, or the API refuses to start)
switches the API to mainnet; anything else is testnet and behaves exactly as before.

| Setting | Testnet (as configured) | Mainnet (forced, whatever the env says) |
|---|---|---|
| `TESTNET_CREDITS`, `DEV_MODE`, `STRIPE_ENABLED` | as set | off: `POST /v1/dev/credits` is 404, no card top-ups; the only way to get credits is an on-chain deposit |
| `EPOCH_SECONDS` / `VEST_B_SECONDS` | 3600 / 3600 | 86400 / 604800 (the contract's immutables) |
| `CLUSTER_N_MIN` / `CLUSTER_S_CAP` | 3 / 0.5 | 5 / 0.34 |
| Heartbeat | agents beat every 15 s; online for `NODE_ACTIVE_SECONDS` 45 | the heartbeat answer carries `heartbeatSeconds: 30`; `NODE_ACTIVE_SECONDS` and `RELAY_FRESH_SECONDS` 90; best-fit grace 60 s |
| Lane-B budget per epoch | min(`EPOCH_SUBSIDY_BUDGET_UCLD`, chain allowance) | the chain's `allowance(epoch)`; if it cannot be read, the same schedule computed from `GENESIS_TIMESTAMP`; with neither the close fails and is retried (never a guessed budget) |
| Epoch payload | 4-field leaf | 5-field leaf; `totalRefundUcld` and each leaf's `refundUcld` (decimal strings) |

Every admin epochs payload (close and list) carries `chainId` (84532 or 8453), so the keeper refuses an API on the
other network. Once an epoch is posted, its leaves and totals as `GET /v1/admin/epochs` returns them never change: a
claw of a posted entry is refused (409), and late entries and refunds move to the open epoch. Only a veto reopens it;
it then leaves the posted list and is closed again under the same id. The watcher rebuilds the root from those leaves
during the veto window.

**Fresh database.** Testnet balances are not carried over: mainnet runs on a new D1 database (and its own KV namespace).
On its first request a mainnet API stamps an empty database `schema_meta.chain_id = 8453`; it refuses a database that
already holds balances, rewards, epochs, jobs, nodes or deployments, before any migration touches it. A testnet API
refuses a mainnet-stamped database. On such a mismatch every `/v1` and `/oauth` request gets 503 `not_configured` and
the cron runs no job at all (no duties, deposit watcher, price step or epoch work), until the binding is fixed. The
check reads the database before any table is created or altered. A mainnet API that cannot run the check at all (D1
unreachable) also serves nothing until the check has passed once in that isolate; testnet keeps serving through a
transient schema error, as before. So
testnet credits can never be spent, refunded or posted on mainnet, and the epoch-length migration (`migrateEpochs`, which voids unsettled entries
when `EPOCH_SECONDS` changes) only ever stamps 86400 on the empty mainnet database; testnet's pending entries stay
untouched in the testnet database. The deposit watcher keeps its block cursor under its own KV key on mainnet, and on
mainnet it does not start at all (an `ALERT` error line on every tick) until `DEPOSIT_WATCHER_START_BLOCK` is set to
the settlement's deploy block, so no deposit is ever skipped by starting at the chain head.

**Refunds (M0.4).** `GET /v1/payments/refunds` shows what a user can ask back; `POST /v1/payments/refunds
{ amountUcld }` (wallet session only, no API keys; at least 10000 µCLD = 0.01 CLD) asks for it. Withdrawable =
min(spendable credits, deposits credited to the user − refunds requested, posted or settled; cancelled ones excluded). Spendable credits already exclude what was spent and
what is held for running work. The amount leaves the credits at once and is booked into the epoch open a minute from
now (never one about to close). A user's requests in one epoch add up into one row, so an epoch holds at most one
refund per depositor and its close is bounded. The close reads the epoch's requested rows without changing them; its
batch writes the epoch and posts those rows only while they are still exactly the ones read (same ids and amounts), so a
cancel or a late request in between makes that close write nothing and the next pass reads again. A parked close
(vetoed, root unchanged) leaves them requested, so the operator can cancel one. When that
epoch closes it goes into the user's leaf as `refund` (a refund-only leaf if they earned nothing) and into
`totalRefund`. A veto puts it back to requested for the re-close; settling marks it settled. The leaf always names
the credited user (the `user` of `depositFor`). The API does not read `escrowOf`: it checks refunds against the
`Deposited` logs its watcher credited, which never exceed `escrowOf`, so `refundedTo <= escrowOf` holds on-chain.

**Cancelling a refund (operator).** If the guardian vetoes an epoch because of a refund, a re-close with the same
refund would rebuild the same root and park again. After the veto (which makes the epoch's refunds requested again),
`POST /v1/admin/refunds/{id}/cancel` with `x-internal-key` cancels one: in one transaction it becomes `cancelled`, its
amount goes back to the user's spendable credits and a credit line lands in their history; the next close builds the
epoch without it. A posted or settled refund gets 409 (veto first), a repeat is a no-op, testnet gets 404. Refund ids
are in the user's `GET /v1/payments/refunds` and in the `escrow_refunds` table.

**Pause (M0.3).** The API reads `paused()` (cached 30 s). While paused, or when it cannot tell, refund requests get 503
`contract_paused`. Deposits need no API check: the contract itself refuses them, and the watcher still credits deposits
that landed before the pause. Epochs keep closing; the keeper posts them after the unpause.

Mainnet env: `CHAIN_ID=8453`, `CHAIN_NETWORK=base`, `CHAIN_RPC_URL` (Base mainnet), `SETTLEMENT_ADDRESS`,
`DEPOSIT_WATCHER_START_BLOCK` (required: the watcher does not start without it), `GENESIS_TIMESTAMP` (fallback for the
budget: the epoch's share, capped at what the schedule year has left after the lane B already closed in it), a fresh
D1 `DB` and KV `CLOUDANA_KV`. An epoch with no lane-B entries (refunds or hosting only) closes without the budget, so
an RPC outage only holds back epochs that mint lane B.

## Keeper and guardian watcher (M3)

The keeper (`keeper/`, Cloudflare Worker) runs this contract when `CHAIN_ID=8453` and keeps running `CloudanaSettlementV2`
on every other chain. On mainnet it builds the 5-field leaf above, posts `totalRefund`, skips posting while the
contract is paused, claims refunds right after finalize and settles an epoch only when lane A, lane B (claimed or
void) and the refund are done for every leaf. When a `claimFor` batch reverts it simulates each entry alone, skips and
reports the ones that revert, and claims the rest, so one bad leaf never holds up an epoch.

The H3 watcher runs in the same Worker and cron, first in each pass and independently of the API. For every epoch
Posted on-chain and inside the veto window it checks the root, the five totals, the leaf sums and each account's
refunds against `escrowOf` (the checks listed under "Escrow and refunds"), and on any mismatch calls `veto(epoch)` from
the vetoer key (`VETOER_ROLE`) and tells the API. An epoch it cannot check (API down) is vetoed after 3 passes or when a
quarter of the window is left (fail closed). It also checks the roles and raises alerts: a late keeper, a low poster or
vetoer ETH balance, the poster key used from elsewhere, a lost role. The keeper itself does not post an epoch that
would break the refund bound, and refuses API payloads whose `chainId` is not 8453.

New secret (names only): `VETOER_PRIVATE_KEY`, next to `POSTER_PRIVATE_KEY` and `INTERNAL_API_KEY`. The keeper reads
the settlement, poster and vetoer addresses from `shared/addresses.base.json` and will not start on mainnet without
it. Alert names, limits and the switch-over commands: `keeper/README.md`, "Base mainnet".

## Tests

`contract/test/mainnet/`: settlement unit tests (schedule at years 0, 3, 4, 7, 8, 20; refunds; pause; roles), the
deploy script run against the hardhat network (end roles, 48 h delay, vesting at cliff − 1 s, cliff, middle and end),
the token ceiling, and a property soak (`PROP_EPOCHS`, default 240 weekly epochs, crossing the year-4 halving) that
checks the supply bound, the fee split, the refund bounds and the accounting identity after every epoch.
