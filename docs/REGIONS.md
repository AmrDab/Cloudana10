# Regions — choosing where a workload runs

Status: built 2026-12-10 (`client/api/src/services/regions.ts`). A container, workstation, machine or endpoint may
name one region; it then runs only on nodes in that region. Without one it runs anywhere, exactly as before.

## 1. The list

| id | label | covers |
|---|---|---|
| `us-east` | US East · Virginia | US states not listed below, and DC |
| `us-central` | US Central · Texas | AL AR IA IL KS LA MN MO MS ND NE OK SD TN TX WI |
| `us-west` | US West · California | AK AZ CA CO HI ID MT NM NV OR UT WA WY |
| `ca` | Canada | CA |
| `eu-west` | Europe West · Paris | AD BE ES FR GI IE LU MC NL PT |
| `eu-central` | Europe Central · Frankfurt | every other European country (DE, AT, CH, IT, PL, the Nordics, …) |
| `uk` | UK · London | GB, IM, JE, GG |
| `asia-east` | Asia East · Tokyo | every other Asian country (JP, KR, CN, TW, HK, SG, …) |
| `asia-south` | Asia South · Mumbai | IN PK BD LK NP BT MV, and the Middle East (AE SA IL QA …) |
| `oceania` | Oceania · Sydney | continent OC |
| `sa` | South America · São Paulo | continent SA |
| `africa` | Africa · Johannesburg | continent AF |
| `other` | Other | anything else: Mexico, Central America and the Caribbean, Antarctica, Tor, unknown, a US request without a state |

A label names the area by a well-known place in it; it is not the node's city, and never a provider.

## 2. How a node's region is decided

1. **From its requests.** At announce and on every heartbeat the API maps Cloudflare's view of the request
   (`request.cf`: `country`, `regionCode`, `continent`) to a region (`regionFromCf`) and stores it on the node
   (`nodes.region`; a heartbeat writes only when it changed). Off Cloudflare (local stacks, tests) there is no
   `request.cf` and the stored region is kept.
2. **An admin's fleet region wins.** `POST /v1/admin/fleets/{id}/region {"region": "us-east"}` (X-Internal-Key) sets
   `fleets.region_override`: every node of that fleet is then in that region, whatever its requests say.
   `DELETE /v1/admin/fleets/{id}/region` drops it. A revoked fleet cannot be given one (409).

The effective region is `fleets.region_override` when the node's fleet has one, else `nodes.region`.

**VPN caveat.** A node behind a VPN (or a tunnel, or a proxy) is placed where the VPN exits, not where the machine is.
A home node routed through a VPN in Frankfurt is `eu-central`. Verified fleets should therefore always carry an admin
region, set when the fleet is verified, from where its machines actually are (the provider agreement says where).

## 3. Placement

- `spec.placement.region` (one id from §1) on `container`, `workstation` (machines too) and `endpoint`; it combines
  with `spec.placement.fleetId` and with the trust tier. An unknown id is 400. Static sites take no placement (400).
- Enforced in the statement that places the work (`nodeTakes` in `deployment-duties.service.ts`), so both a claim and
  a resume (`POST /v1/deployments/{id}/start`) honour it; the scheduler's and preemption's pre-checks use the same rule.
  A machine whose node is no longer in its region cannot be started again there (409 "its node is no longer in
  region …").
- Changing a fleet's region moves nothing that is already running; it applies to new placements and resumes.
- A new deployment with no online node in its region gets the event "waiting for a node in region …".

## 4. API

- `GET /v1/network` → `regions: [{ id, label, nodesOnline, threadsFree?, memFreeMb? }]`: the regions with at least
  one bound node, in the order of §1. `threadsFree` (threads − 1-minute load) and `memFreeMb` sum the online nodes'
  latest usage reports; they are absent when no online node in the region reported one.
- The console's region select (machines, workstations, containers, endpoints) lists the regions with nodes online,
  with their free capacity; "Anywhere" sends no region.
