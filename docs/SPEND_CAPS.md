# Monthly spend caps

An owner can set one monthly ceiling on hosting spend. Nothing they run can take them past it.

## The rule

- **Month.** The UTC calendar month: from 00:00 UTC on the 1st.
- **Month-to-date spend.** Every hosting charge billed to the owner this month (`deployment_bills` by owner since
  the 1st) plus everything held right now for their live deployments (`deployments.held_ucld`).
- **Refused.** Any new hold that would take month-to-date spend past the cap:
  - creating a deployment (container, site, endpoint, machine, workstation) answers **422** with the cap in the
    message, and nothing is held;
  - starting a stopped machine or workstation again (`POST /v1/deployments/{id}/start`) answers **422** the same way;
  - the hourly re-hold (heartbeat billing, N4) bills the hour that was served, holds nothing more and stops the
    deployment with the reason `monthly spend cap reached`, exactly as when credits run out. Nothing is left held.
- **At the cap is allowed.** Spend equal to the cap passes; one µCLD more does not.
- **No cap, no change.** Owners who never set one are billed exactly as before.

## Endpoints

| Method | Path | Who | Body / answer |
|---|---|---|---|
| GET | `/v1/account/spend-cap` | wallet session or a key with `read` | `{ monthlyCapUcld \| null, monthToDateUcld, monthStartedAt, updatedAt \| null }` |
| PUT | `/v1/account/spend-cap` | wallet session only | `{ monthlyCapUsd }` or `{ monthlyCapUcld }`, exactly one; dollars convert at the reference rate (`USD_PER_CLD`), rounded up |
| DELETE | `/v1/account/spend-cap` | wallet session only | `{ removed }` |

An API key cannot raise or remove a cap (`scopeFor` gives it no scope on `/v1/account` writes), so a leaked key in
CI cannot lift the ceiling it runs under. A cap of 0 is allowed: it stops every new hold.

## Limits, said plainly

- **Soft by at most one hour.** Two creates that race each other can both pass the check, and the top-up after a
  re-queue (`settleElapsed`) does not check the cap. Either way the overshoot is at most one hour per deployment and
  the next hourly re-hold ends it.
- **Hosting only.** Compute jobs (`/v1/jobs`) are not counted; each job already carries its own price ceiling
  (`maxPriceUcld`). Counting them would need their captured fees summed by month, which is a follow-up.
- **No alerts yet.** The owner sees the stop in the deployment's events and status reason. An email or webhook at
  80% and 100% is a follow-up (ENGINEERING_BACKLOG B-27).

## Code

`client/api/src/services/spend-caps.service.ts` (the rule), `deployments.service.ts` (create),
`deployment-duties.service.ts` (`startAgain`, `bill`), `routes/v1/account.ts` (endpoints),
`tests/spend-caps.test.ts`.
