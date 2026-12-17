# Monthly spend caps

An owner can set one monthly ceiling on hosting spend. Nothing they run can take them past it. Each API key can
carry a ceiling of its own too, and a webhook tells the owner when a ceiling is near or reached.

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

## API key caps

A key may carry its own monthly cap, for an agent or a CI job that should spend less than the whole account.

- **Set.** At creation (`POST /v1/keys` with `monthlyCapUcld` or `monthlyCapUsd`; dollars convert as above, rounded
  up), or later with `PUT /v1/keys/{id}/cap` (same body, exactly one). `DELETE /v1/keys/{id}/cap` removes it.
- **Who.** The owner's wallet session only. A key cannot reach `/v1/keys`, so it can never change its own cap or
  another key's.
- **What counts.** Every deployment records the key that created it (`deployments.created_by_key`; null when the
  wallet created it). A key's month-to-date spend is this month's hosting bills of the deployments it created plus
  what they hold now. Same month, same rule as the account cap.
- **Where it is checked.** At the same points as the account cap, after it: create and start again answer **422**;
  the hourly re-hold bills the hour served and stops the deployment with the reason `API key spend cap reached`.
  Kept-volume storage hours are not charged past it either. The account cap still applies to every key.
- **Revoked keys.** The cap of a revoked key still holds for the deployments it created.
- **Only its own starts.** A key with a cap may start again only deployments it created (others answer **403**):
  a start's spend counts to the creator, so it would otherwise spend outside the calling key's cap. Keys without a
  cap and wallet sessions start any of the owner's deployments.
- **Seen.** `GET /v1/keys` shows each key's `monthlyCapUcld` and `monthToDateUcld`. `POST /v1/quote` with a key
  answers `keyCap: { allowed, monthlyCapUcld, monthToDateUcld }` (null for a wallet session).

A key limited to one deployment (`deploymentId`, see `client/api/README.md`) cannot carry a cap: it creates
nothing, so nothing would count to it. Cap the account or the key that created the deployment.

## Webhooks

An owner can register one https URL that hears about spend.

| Method | Path | Body / answer |
|---|---|---|
| PUT | `/v1/account/webhook` | `{ url }`. A new webhook answers with `secret`, once. Changing the URL keeps the secret; delete and register again for a new one |
| GET | `/v1/account/webhook` | `{ url \| null, createdAt, updatedAt }`, never the secret |
| DELETE | `/v1/account/webhook` | `{ removed }`; events not yet delivered are dropped |
| POST | `/v1/account/webhook/test` | sends one `webhook.test` event now: `{ delivered, responseStatus }` only (no error text, no receiver body) |

All four need the wallet session; no API key reaches them, whatever its scopes. The URL must be https on the default
port (443), at most 2048 characters, with a public host name: no IP address, no `localhost`, `.local`, `.internal`
or similar names, no user name or password. These checks run when the URL is set; the name is not resolved then. At
delivery: the Worker's fetch cannot reach private networks. The Node runtime (local development and self-hosted
servers, `client/api/README.md` "Run without Cloudflare") delivers through `src/lib/public-https.ts`: an IP literal or a
single-label name is refused, and every address the name resolves to is checked inside the connection's own DNS lookup,
which hands the socket exactly the addresses it checked (so DNS rebinding cannot swap in another one). A name that
resolves to any loopback, private (10/8, 172.16/12, 192.168/16, fc00::/7), link-local (169.254/16, fe80::/10), CGNAT
(100.64/10), unspecified, multicast or reserved address, also in IPv4-mapped or NAT64 form, is not contacted; the
delivery fails as "does not resolve to a public address". Redirects are never followed on either runtime: a 3xx answer
is a failed delivery.

**Events.**

- `spend_cap.80`, `spend_cap.100`: the account cap. `data`: `monthlyCapUcld`, `monthToDateUcld`, `monthStartedAt`.
- `key_cap.80`, `key_cap.100`: a key's cap, the same fields plus `keyId`.
- `deployment.stopped`: billing stopped a deployment. `data`: `deploymentId` (and `replicaId` for an endpoint
  replica), `name`, `reason` (`out of credits`, `monthly spend cap reached` or `API key spend cap reached`).

80 is sent once spend (with the hold about to be made) reaches 80 % of the cap; 100 once it reaches the cap or the
cap refuses a hold (then `refusedUcld` says how much was refused). Each is sent at most once per cap and month,
even if the cap changes. An event raised while no webhook is set is not kept.

**Delivery.** `POST` with JSON `{ id, type, createdAt, data }` (`createdAt` in ms) and the header
`Cloudana-Signature: t=<unix seconds>,v1=<hex>`. Events are queued where they happen and sent by the minute cron, so
billing never waits on your endpoint. A 2xx answer within 5 s counts; redirects are not followed. A failure is
retried once, a minute later, then dropped and logged.

**Verify a delivery.** Take `t` and `v1` from the header. Compute HMAC-SHA256 over `"<t>.<raw body>"` with the
secret as the key, in hex. Compare it with `v1` in constant time, and refuse a `t` more than five minutes old. In
Node:

```js
const [, t, v1] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(req.headers["cloudana-signature"]);
const want = crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
const ok = crypto.timingSafeEqual(Buffer.from(want), Buffer.from(v1)) && Date.now() / 1000 - Number(t) < 300;
```

The secret is stored sealed (AES-256-GCM under a key derived from `STORAGE_KEK`), not in the clear. Without
`STORAGE_KEK` (outside `DEV_MODE`) `PUT` answers 503.

## Limits, said plainly

- **Soft by at most one hour.** Two creates that race each other can both pass the check, and the top-up after a
  re-queue (`settleElapsed`) does not check the cap. Either way the overshoot is at most one hour per deployment and
  the next hourly re-hold ends it.
- **Hosting only.** Compute jobs (`/v1/jobs`) are not counted; each job already carries its own price ceiling
  (`maxPriceUcld`). Counting them would need their captured fees summed by month, which is a follow-up.
- **Alerts arrive within about a minute.** They go out with the minute cron, not at the moment of the charge. There
  is no email; the stop also shows in the deployment's events and status reason.

## Code

`client/api/src/services/spend-caps.service.ts` (the rule, account and key caps, alerts), `deployments.service.ts`
(create), `deployment-duties.service.ts` (`startAgain`, `bill`), `webhooks.service.ts` (outbox, delivery),
`routes/v1/account.ts` and `routes/v1/keys.ts` (endpoints), `tests/spend-caps.test.ts`, `tests/agent-budgets.test.ts`.
