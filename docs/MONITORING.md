# Monitoring: knowing a node is down before a customer does

## What runs

`.github/workflows/uptime.yml` runs every 15 minutes on GitHub's own runners (no extra account; Actions minutes are
free for a public repository). Each run calls `GET https://api.cloudana.io/v1/network` twice at
most, 20 s apart, and fails when:

- the API does not answer with a success body, or
- a region listed in the repository variable `MONITOR_REGIONS` has no node online, or
- fewer nodes are online network-wide than the optional variable `MONITOR_MIN_NODES`;
- a node listed in the optional variable `MONITOR_NODES` (comma-separated addresses) is offline or unlisted;
- the last settled epoch (`lastSettledEpochAt`) is older than `MONITOR_MAX_EPOCH_AGE_MIN` minutes (default 120).

A failed run is the alert. GitHub emails the person who last changed the workflow's schedule (Settings →
Notifications → Actions decides where it goes), and the Actions tab shows when the failures started.

## Turning on the region check

Until the variables are set, the workflow only checks that the API answers and that the last epoch settled within 120 min. On the day the first data-center node
is online and its fleet carries the `us-east` region (docs/DATACENTER_DAY_ONE.md §3):

1. GitHub → the repository → Settings → Secrets and variables → Actions → Variables → New repository variable.
2. Name `MONITOR_REGIONS`, value `us-east`. More regions later: `us-east, us-west`.
3. Optional: `MONITOR_MIN_NODES`, e.g. `2` once the home node and the server are both meant to be up.
   Optional: `MONITOR_NODES`, the node addresses to watch one by one (each node's live heartbeat is public at
   `GET /v1/network/nodes`).
4. Actions → Uptime → Run workflow, and check the run is green and its summary shows `us-east: 1`.

## Before maintenance

Drain the node first (console: Provide → Nodes → Drain). A drained node still counts as online here, so a planned
reboot shows as one or two red runs; that is expected. For a longer outage, disable the workflow (Actions →
Uptime → ⋯ → Disable workflow) and enable it again afterwards.

## Limits

- Scheduled runs can start a few minutes late when GitHub is busy, and GitHub pauses schedules in a repository
  with no activity for 60 days.
- A node counts as online while its last heartbeat is recent (the API's own rule), so the alert comes a few
  minutes after a node stops, not the second it stops.
- Per-node alerts need `MONITOR_NODES`. Paging by phone and alerts to third-party providers are not built yet; the provider
  dashboard's events show "went offline" and "back online after …" for each node.

## Testing it

`node --test scripts/monitor/check.test.mjs` (runs in CI as "Scripts — node --test"). Against any URL:
`MONITOR_API_URL=https://… MONITOR_REGIONS=us-east node scripts/monitor/check.mjs` (exit 0 = healthy).
