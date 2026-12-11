# Abuse desk — abuse@cloudana.io

How Cloudana answers abuse reports. Data-center partners require it (Computus: **a response within 2 business days**),
and it protects every provider whose IP address tenant traffic leaves from (docs/TRUST_TIERS.md §4).

## Promise

| Step | Deadline |
|---|---|
| Acknowledge the reporter (template A) | 1 business day |
| Act (stop or decline with reasons) and answer (template B or C) | 2 business days |
| Child sexual abuse material, active malware or phishing, an attack in progress | immediately: stop first, then answer |

## Mailbox

`abuse@cloudana.io` (also `security@`, `privacy@`) lives in **Microsoft 365**: cloudana.io's mail (MX) is
`cloudana-io.mail.protection.outlook.com`. Do **not** enable Cloudflare Email Routing; it would replace that MX and break
the existing mail. Set-up steps are at the end of this file.

## 1. Find what the report is about

Reports name either a **URL** or an **IP address and a time**.

- A URL under `cloudana.run`: the first label is the deployment id.
  `node scripts/abuse/lookup.mjs https://<id>.cloudana.run/…`
- An IP address: work out which node it is (the Computus R440's addresses, a home node's IP from the node's network
  record), then list the tenants running on it at that moment:
  `node scripts/abuse/lookup.mjs --node <0x node address> --at <ISO time, with timezone>`

The lookup is read-only and prints the deployment, its owner wallet, the node, other live deployments of that wallet
and the latest events. It needs `npx wrangler login` on the Cloudflare account.

**Which tenant made the connection (egress log).** Tenant traffic leaves from the node's IP. Nodes on agent ≥ 1.15.0
(capability `egress-log`) record every new outbound connection their tenant containers open, so a report naming a
destination (the reporter's IP, optionally a port) is traced to the exact deployment:

`CLOUDANA_INTERNAL_KEY=… node scripts/abuse/lookup.mjs --node <0x node address> --at <ISO time> --dst <ip>[:port]`

The script asks the node (POST `/v1/admin/nodes/{address}/egress-query`, window `--at` ± 5 minutes); the node's next
heartbeat carries the query, signed, and the node answers from its own log, usually within 15–30 seconds (the query
expires after 10 minutes if the node is offline). It prints each deployment that connected to that destination, how
often and when, in two groups:

- **Verified:** Cloudana's own records agree. The deployment's run was on that node at that time, within 60 s of
  clock skew. Only these are actionable; their details are printed as above.
- **Unverified:** the node's claim only. A faulty or dishonest node could name any deployment. A deployment that was
  re-placed or resumed since also lands here, because only its current run is on record. Check its events before acting.

It then always lists the deployments Cloudana's records show on that node in the window. Without the key, or when the
node has no log or does not answer, it lists every deployment running at that time; decide from the report's details.

What is recorded, per connection: the time it opened, the deployment id, the protocol, the destination IP and port.
Not recorded: content, byte counts, inbound traffic, DNS names, the tenant's identity (the deployment id leads to the
owner wallet only through Cloudana's database), and connections the node's egress rules drop (private ranges, mail
ports: those never left). The log stays on the node (30 days, at most 200 MB, oldest day deleted first) and is read
only to answer such a query; answers are kept by the API for 30 days.

## 2. Decide

Credible and on Cloudana → act. Not ours (another provider's IP, an expired deployment, a forged report) → template C.
Unclear → ask the reporter for timestamps with timezone, full URLs, headers or logs (template C).

Never send the tenant's identity, wallet or data to the reporter; never send the reporter's identity to the tenant
unless the law requires it.

## 3. Act: the abuse switch

`CLOUDANA_INTERNAL_KEY=… node scripts/abuse/stop.mjs <deployment id> "<reason>"`

It stops the deployment, suspends the owner's wallet (new deployments refused with the reason) and stops every other
live deployment of that wallet. A machine's encrypted volume is **kept** for its keep period, not wiped: purge it only
when the case is closed and nothing must be preserved. Lift a suspension with
`DELETE /v1/admin/accounts/{address}/suspend` (same `x-internal-key` header). The key is the owner's; it is never
printed or stored in the repo.

Child sexual abuse material: stop immediately, do not open or copy the content, preserve the record, and report it to
NCMEC's CyberTipline (US law requires providers to report); speak to counsel.

## 4. Record

Keep a private case log (date, reporter, deployment id, owner wallet, action, reply sent). Not in this repository.

## Templates

**A — acknowledgement**
> Thank you for your report. We've received it and are investigating. We'll follow up within two business days.
> Reference: CLD-<yyyymmdd>-<n>.

**B — resolved**
> Thank you. We identified the workload you reported and have stopped it; the account responsible has been suspended
> pending review. Reference: CLD-<…>.

**C — need more information / not ours**
> Thank you. We couldn't match this to a workload on Cloudana from the details given. Could you send the full URL or the
> IP address, the time of the activity with its timezone, and any relevant logs or headers? Reference: CLD-<…>.

**D — to the tenant (shown with the stop reason; e-mail only if they contact us)**
> Your deployments were stopped and your account suspended after an abuse report about <deployment id> (<category>).
> If you believe this is a mistake, reply with the details and we will review it.

## Set-up (owner, once)

1. **Mailboxes, Microsoft 365** (admin.microsoft.com, signed in as the cloudana.io admin): *Users → Active users →
   (your user) → Manage username and email* → add the aliases `abuse`, `security`, `privacy` @cloudana.io → Save.
   They arrive in your inbox. (Or create a free shared mailbox "Abuse" under *Teams & groups → Shared mailboxes* if
   others will help answer.) Send a test mail to each.
2. **DNS in Cloudflare** (cloudana.io → DNS → Records), so mail from @cloudana.io isn't treated as spam:
   - TXT `@` — `v=spf1 include:spf.protection.outlook.com -all`
   - TXT `_dmarc` — `v=DMARC1; p=none`  (tighten to `p=quarantine` after a few weeks of clean sending)
   - DKIM: Microsoft Defender portal → *Email & collaboration → Policies → Threat policies → Email authentication
     settings → DKIM* → cloudana.io → it shows two CNAME records (`selector1._domainkey`, `selector2._domainkey`); add
     both in Cloudflare with the proxy **off** (DNS only), then press *Enable* in Defender.
3. **The admin key** for `stop.mjs`: the API's `INTERNAL_API_KEY`, which you already hold (runbook step 8). Keep it in
   your password manager; set it in the shell only when running the script.
