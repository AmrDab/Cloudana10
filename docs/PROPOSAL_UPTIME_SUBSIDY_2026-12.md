# Proposal: pay idle providers a small, shrinking uptime subsidy

Status: **decided by the owner 2026-12-17: all three recommendations accepted** (switch protocol work on at mainnet launch,
cap idle nodes at half the pot with `PROTOCOL_B_MAX_SHARE` = 0.5 (live in the API), keep the 1 % floor). The testnet
keeps its 3-wallet gate.
Verified against `CloudanaSettlementMainnet.sol`, `CloudanaSettlementV2.sol`, `ledger.service.ts` (`splitFee`,
`fitProtocolB`), `chain-allowance.service.ts`, `jobs.service.ts` (`issueProtocolWork`) and `env.ts` (`MAINNET_OVERRIDES`).

## The idea (owner, 2026-12-17)

A node that stays online should earn a small amount of CLD even when nobody rents it, so providers keep machines up
while demand is still small. The subsidy must not be "a percentage of fees" (that is zero when there are no fees). It
should cost a shrinking share of the economy as paid work grows.

## What already exists

The mainnet contract and the API already implement almost exactly this. It is switched off at launch only because of
the decision of 2026-12-16 (`tasks/todo.md`: "Protocol-work subsidy stays off at mainnet launch").

1. **A fixed pot, not a share of fees.** Each epoch the contract allows at most `allowance(epoch)` of new CLD for
   lane B (the subsidy lane). On mainnet that is a fixed share of the 100,000,000 CLD genesis supply, not of the
   current supply:

   | Years after genesis | Rate per year | CLD per year | CLD per day (one mainnet epoch) |
   |---|---|---|---|
   | 0–3 | 4 % | 4,000,000 | ≈ 10,959 |
   | 4–7 | 2 % | 2,000,000 | ≈ 5,479 |
   | 8 onward | 1 % (floor) | 1,000,000 | ≈ 2,740 |

   Unused allowance is never minted later: each year's total is capped (`subsidyByYear`).

2. **Paid jobs first, idle nodes get what is left.** At each epoch close the API pays paid compute jobs their subsidy
   first (ρ = 4 % of their fee, `SUBSIDY_RHO`, never above `RHO_MAX`). Whatever is left of the pot goes to idle nodes,
   pro rata by the checked work they did (`fitProtocolB`). So:
   - **When demand is low**, almost the whole pot goes to idle nodes: the uptime subsidy.
   - **As paid compute grows**, paid jobs take more of the pot and idle nodes get less. Once paid compute fees reach
     about 274,000 CLD a day (4 % of that = the daily pot), idle nodes get nothing and the subsidy is purely 4 % of
     paid work. This is the "costs a specific fraction of the paid workload" property.
   - Hosting earns no subsidy (it is probed, not proven: `recordHostingRewards`), so hosting volume does not shrink
     the idle share; only paid compute jobs do.

3. **Uptime is proven, not claimed.** An idle node earns only by answering small checked math jobs (protocol work,
   `issueProtocolWork`), one per idle node while no user job is waiting. A heartbeat alone is easy to fake (1,000
   "nodes" on one server); a checked job proves real, available hardware. GPUs get a larger share because they finish
   more checked work.

4. **Anti-farming gates.** Nothing is paid unless at least 5 different payout wallets did protocol work in the epoch
   (`CLUSTER_N_MIN`), and no wallet gets more than 34 % of the pot (`CLUSTER_S_CAP`); the rest lapses, never minted.

## One correction to the intuition

A fixed amount of CLD is worth *more* in dollars when CLD rises, not less. What makes the cost shrink is the schedule
(it halves every 4 years) and point 2 above (paid work takes the pot over). Dilution is set by the schedule alone:
4 % of genesis supply per year at most, whatever the price.

## What it costs

At the testnet reference rate of $0.10 per CLD, the full pot in years 0–3 is about $1,096 a day. Split over 50 idle
nodes that is about 219 CLD (≈ $22) per node per day; over 500 nodes, about 22 CLD (≈ $2.20). It is a fixed total, so
more nodes means a smaller share each, never more CLD.

## Decisions for the owner

1. **Switch protocol work on at mainnet launch?** This reverses the 2026-12-16 decision. Recommended: **yes**, with
   the gates above. It is the uptime subsidy you described, and it is already built and capped.
2. **Cap the idle share of the pot?** Today idle nodes may take everything that paid jobs leave. The October review
   panel suggested capping it (`REVIEW_PANEL_2026-10.md`: protocol work at most 25–50 % of the allowance). Recommended:
   **cap at 50 %**, so idle nodes can mint at most 2,000,000 CLD a year in years 0–3 and the unused half lapses.
   This is a small API change (`PROTOCOL_B_MAX_SHARE`, default 0.5), not a contract change.
3. **Keep the 1 % floor forever, or end the subsidy?** The contract pays 1 % of genesis supply a year from year 8 on,
   forever. Ending it instead would cap all subsidy at 24,000,000 CLD. Recommended: **keep the floor**. It keeps
   providers online in quiet years, and with point 2 most of it goes to paid jobs once the network is busy. Changing it
   means changing the contract before the audit; after deployment it cannot change.

## Testnet now (no transaction needed)

The testnet pot is not zero: the contract allows about 9 test CLD per hour and the API's budget is 7.3 test CLD per hour.
Idle nodes earn 0 today only because of gate 4: the testnet needs 3 different payout wallets doing protocol work, and
both live nodes pay into the owner's single wallet. The pot starts paying by itself once three providers with
separate wallets are online, for example beta providers. Lowering the gate on testnet (one setting) would show it
working sooner, at the cost of not testing the gate.
