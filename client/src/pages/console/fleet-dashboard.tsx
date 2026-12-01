// Console · Provide → dashboard (concepts A and B, owner pick "all three", 2026-12-01): the fleet at a glance and one
// node in detail, from GET /nodes/mine (uptime, last usage report) and GET /nodes/mine/{address}/stats (hours, events,
// what runs on it, earnings by epoch). Tenants stay anonymous: short ids, sizes and usage only.
import type { ReactNode } from "react";
import { Link, useParams } from "wouter";
import { AlertTriangle, ArrowLeft, Server, Wallet } from "lucide-react";
import { cn } from "@/lib/utils";
import { cld, int, short } from "@/lib/cld";
import {
  btn, Empty, Hash, MonoLabel, PageHeader, Panel, PanelHeader, Pill, RelTime, Tile, Unavailable, Updated, useDelayed, Bone,
} from "@/components/console/primitives";
import { isUnavailable, useLedger, useMyNodes, useNodeStats, useSession, type MyNode, type NodeStats } from "@/components/console/data";
import { errText, signInWithToast } from "@/components/console/actions";
import { NodeActions } from "@/pages/console/provide";

const HOUR = 3_600_000;
/** The agent heartbeats every 15 s: 240 beats is a whole hour online (API node-stats.service.ts BEATS_PER_HOUR). */
const BEATS = 240;
const pct = (x: number | null | undefined) => (x == null ? null : Math.round(x * 1000) / 10);
const ratio = (a?: number, b?: number) => (a != null && b ? Math.min(1, a / b) : null);
const cpuOf = (n: MyNode) => ratio(n.usage?.load1, n.usage?.threads ?? n.manifest?.cpuThreads);
const memOf = (n: MyNode) => ratio(n.usage?.memUsedMb, n.usage?.memTotalMb);
const diskOf = (n: MyNode) => ratio(n.usage?.diskUsedGb, n.usage?.diskTotalGb);
const upTone = (u: number | null | undefined) => (u == null ? "text-faint" : u >= 0.99 ? "text-ok" : u >= 0.9 ? "text-work" : "text-burn");
const fmtUp = (u: number | null | undefined) => (u == null ? "—" : `${pct(u)!.toFixed(1)}%`);

/** Uptime per bucket (hour or day) from the stats hours; null before the node's first heartbeat in the window. */
function buckets(stats: NodeStats | undefined, count: number, size: number, now: number): (number | null)[] {
  const cur = Math.floor(now / HOUR);
  const by = new Map((stats?.hours ?? []).map((h) => [h.hour, Math.min(h.beats, BEATS)]));
  const first = stats?.hours.length ? Math.min(...stats.hours.map((h) => h.hour)) : Infinity;
  const out: (number | null)[] = [];
  for (let b = count - 1; b >= 0; b--) {
    const end = cur - b * size; // last hour in this bucket
    let beats = 0;
    let expected = 0;
    for (let h = end - size + 1; h <= end; h++) {
      if (h < first) continue;
      beats += by.get(h) ?? 0;
      expected += h === cur ? ((now % HOUR) / HOUR) * BEATS : BEATS;
    }
    out.push(expected > 0 ? Math.min(1, beats / expected) : null);
  }
  return out;
}

const cellColor = (u: number | null) =>
  u == null ? "bg-panel-2" : u >= 0.99 ? "bg-ok" : u >= 0.5 ? "bg-work" : "bg-burn";

function UptimeCells({ values, label, tall }: { values: (number | null)[]; label: string; tall?: boolean }) {
  return (
    <div className="grid gap-[3px]" style={{ gridTemplateColumns: `repeat(${values.length}, minmax(0, 1fr))` }} role="img" aria-label={label}>
      {values.map((u, i) => (
        <span key={i} className={cn("rounded-[2px]", tall ? "h-7" : "h-4", cellColor(u), u != null && u < 0.99 ? "opacity-90" : "opacity-70")} title={u == null ? "no data" : `${(u * 100).toFixed(1)}% online`} />
      ))}
    </div>
  );
}

function Bar({ value, tone }: { value: number | null; tone: "work" | "chain" | "ok" }) {
  const bg = { work: "bg-work", chain: "bg-chain", ok: "bg-ok" }[tone];
  return (
    <div className="h-2 overflow-hidden rounded-full bg-panel-2" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={value == null ? undefined : Math.round(value * 100)}>
      {value != null && <div className={cn("h-full rounded-full", bg)} style={{ width: `${Math.max(2, value * 100)}%` }} />}
    </div>
  );
}

function Gauge({ value, label, detail, color }: { value: number | null; label: string; detail: ReactNode; color: string }) {
  const r = 44;
  const c = 2 * Math.PI * r;
  const arc = c * 0.75;
  return (
    <Panel as="div" className="p-4 text-center">
      <svg viewBox="0 0 120 104" className="mx-auto h-[104px] w-[120px]" role="img" aria-label={`${label} ${value == null ? "unknown" : `${Math.round(value * 100)}%`}`}>
        <g transform="rotate(135 60 60)">
          <circle cx="60" cy="60" r={r} fill="none" stroke="currentColor" className="text-panel-2" strokeWidth="9" strokeDasharray={`${arc} ${c}`} strokeLinecap="round" />
          {value != null && <circle cx="60" cy="60" r={r} fill="none" stroke={color} strokeWidth="9" strokeDasharray={`${arc * value} ${c}`} strokeLinecap="round" />}
        </g>
        <text x="60" y="66" textAnchor="middle" className="fill-text font-mono text-[20px]">{value == null ? "—" : `${Math.round(value * 100)}%`}</text>
      </svg>
      <MonoLabel>{label}</MonoLabel>
      <div className="mt-1 font-mono text-[12px] tabular-nums text-muted-foreground">{detail}</div>
    </Panel>
  );
}

function SignedOut() {
  return (
    <Panel>
      <Empty icon={Wallet} title="Sign in to see your fleet." action={<button className={btn.ghost} onClick={() => signInWithToast()}>Sign in</button>} />
    </Panel>
  );
}

// ── A · fleet dashboard ────────────────────────────────────────────────────
export function FleetDashboardPage() {
  const session = useSession();
  const q = useMyNodes();
  const ledger = useLedger(session?.address);
  const nodes = q.data ?? [];
  const sum = (f: (n: MyNode) => number | undefined) => nodes.reduce((a, n) => a + (f(n) ?? 0), 0);
  const withUp = nodes.filter((n) => n.uptime?.d7 != null);
  const up7 = withUp.length ? withUp.reduce((a, n) => a + n.uptime!.d7!, 0) / withUp.length : null;
  const threads = sum((n) => n.usage?.threads ?? n.manifest?.cpuThreads);
  const load = sum((n) => (n.online ? n.usage?.load1 : 0));
  const pending = ledger.data ? ledger.data.pending.A + ledger.data.pending.B : null;
  return (
    <>
      <PageHeader
        kicker="Provide · dashboard"
        title="Your fleet"
        lede="Live from your nodes' heartbeats. Uptime counts every 15-second heartbeat; usage is reported once a minute."
        right={<div className="flex items-center gap-3"><Updated at={q.dataUpdatedAt || null} offline={q.isError} /><Link href="/provide" className={btn.ghost}>Add a node</Link></div>}
      />
      {!session ? (
        <SignedOut />
      ) : q.isError ? (
        <Panel>{isUnavailable(q.error) ? <Unavailable what="Your nodes" /> : <Empty icon={AlertTriangle} title={errText(q.error)} />}</Panel>
      ) : !q.isLoading && nodes.length === 0 ? (
        <Panel><Empty icon={Server} title="No nodes bound to this wallet yet." action={<Link href="/provide" className={btn.ghost}>Set one up</Link>} /></Panel>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            <Tile label="Nodes online" value={q.data ? nodes.filter((n) => n.online).length : null} loading={q.isLoading} caption={`of ${nodes.length} bound`} />
            <Tile label="Uptime · 7 d" value={pct(up7)} unit="%" loading={q.isLoading} tone={up7 == null || up7 >= 0.99 ? "ok" : up7 >= 0.9 ? "work" : "burn"} caption="Fleet average" />
            <Tile label="CPU in use" value={pct(threads ? Math.min(1, load / threads) : null)} unit="%" loading={q.isLoading} tone="work" caption={`${load.toFixed(1)} of ${int(threads)} threads`} />
            <Tile label="Earned" value={q.data ? sum((n) => n.earnedUcld) : null} unit="cld" loading={q.isLoading} caption="All time, your nodes" />
            <Tile label="Pending payout" value={pending} unit="cld" loading={ledger.isLoading} tone="chain" caption={<Link href="/earnings" className="hover:text-text hover:underline">Settles per epoch →</Link>} className="max-md:col-span-2" />
          </div>
          <div className="mt-4 grid gap-4 xl:grid-cols-[1.4fr_1fr]">
            <Panel>
              <PanelHeader title="Uptime · last 30 days" kicker="One cell per day" right={<span className="text-[12px] text-faint"><span className="text-ok">■</span> ≥ 99% <span className="text-work">■</span> partial <span className="text-burn">■</span> mostly down</span>} />
              <div className="space-y-2.5 p-5">{nodes.map((n) => <UptimeRow key={n.address} n={n} />)}</div>
            </Panel>
            <Panel>
              <PanelHeader title="Capacity now" kicker="Online nodes, last report" />
              <div className="space-y-4 p-5">
                <CapRow label="CPU" text={`${load.toFixed(1)} / ${int(threads)} threads`} value={threads ? Math.min(1, load / threads) : null} tone="work" />
                <CapRow label="Memory" text={`${(sum((n) => (n.online ? n.usage?.memUsedMb : 0)) / 1024).toFixed(1)} / ${(sum((n) => n.usage?.memTotalMb) / 1024).toFixed(1)} GB`} value={ratio(sum((n) => (n.online ? n.usage?.memUsedMb : 0)), sum((n) => n.usage?.memTotalMb))} tone="chain" />
                <CapRow label="Tenant disk" text={`${sum((n) => n.usage?.diskUsedGb).toFixed(0)} / ${sum((n) => n.usage?.diskTotalGb).toFixed(0)} GB`} value={ratio(sum((n) => n.usage?.diskUsedGb), sum((n) => n.usage?.diskTotalGb))} tone="ok" />
                <p className="font-mono text-[12px] text-faint">{int(sum((n) => n.deploymentsRunning))} deployments running</p>
              </div>
            </Panel>
          </div>
          <Panel className="mt-4 overflow-x-auto">
            <PanelHeader title="Nodes" kicker="Open one for live detail" />
            <table className="w-full min-w-[760px] text-sm">
              <thead>
                <tr className="border-b border-line text-left font-mono text-[11px] uppercase tracking-[.07em] text-faint">
                  <th className="px-5 py-2.5 font-normal">Node</th><th className="px-3 py-2.5 font-normal">Hardware</th><th className="px-3 py-2.5 font-normal">CPU</th>
                  <th className="px-3 py-2.5 font-normal">Memory</th><th className="px-3 py-2.5 font-normal">Uptime 7 d</th><th className="px-3 py-2.5 font-normal">Running</th>
                  <th className="px-3 py-2.5 font-normal">Earned</th><th className="px-5 py-2.5 font-normal">Agent</th>
                </tr>
              </thead>
              <tbody>{nodes.map((n) => <NodeRow key={n.address} n={n} />)}</tbody>
            </table>
          </Panel>
        </>
      )}
    </>
  );
}

function CapRow({ label, text, value, tone }: { label: string; text: string; value: number | null; tone: "work" | "chain" | "ok" }) {
  return (
    <div>
      <div className="mb-1.5 flex justify-between text-[13px]"><span>{label}</span><span className="font-mono tabular-nums text-muted-foreground">{text}</span></div>
      <Bar value={value} tone={tone} />
    </div>
  );
}

function UptimeRow({ n }: { n: MyNode }) {
  const stats = useNodeStats(n.address);
  const days = buckets(stats.data, 30, 24, Date.now());
  return (
    <div className="grid grid-cols-[110px_1fr_56px] items-center gap-3">
      <Link href={`/provide/nodes/${n.address}`} className="font-mono text-[12px] text-faint hover:text-text">{short(n.address)}</Link>
      {stats.isLoading ? <Bone className="h-4 w-full" /> : <UptimeCells values={days} label={`Daily uptime of ${n.address}, last 30 days`} />}
      <span className={cn("text-right font-mono text-[12px] tabular-nums", upTone(n.uptime?.d30))}>{fmtUp(n.uptime?.d30)}</span>
    </div>
  );
}

function NodeRow({ n }: { n: MyNode }) {
  const m = n.manifest;
  const cpu = n.online ? cpuOf(n) : null;
  const mem = n.online ? memOf(n) : null;
  return (
    <tr className="border-b border-line last:border-0 hover:bg-panel-2/40">
      <td className="px-5 py-3">
        <Link href={`/provide/nodes/${n.address}`} className="flex items-center gap-2.5">
          <span className={cn("size-2 shrink-0 rounded-full", n.online ? "bg-ok shadow-[0_0_0_3px_rgba(63,214,194,.18)]" : "bg-faint")} aria-label={n.online ? "online" : "offline"} role="img" />
          <span className="font-mono text-[13px] text-text">{short(n.address)}</span>
        </Link>
      </td>
      <td className="px-3 py-3 font-mono text-[12px] text-muted-foreground">{m ? `${m.cpuThreads} thr · ${m.ramGB} GB${m.gpus.length ? ` · ${m.gpus[0].name}` : ""}` : "—"}</td>
      <td className="w-36 px-3 py-3"><Bar value={cpu} tone="work" /><div className="mt-1 font-mono text-[11px] text-faint">{cpu == null ? "—" : `${Math.round(cpu * 100)}%`}</div></td>
      <td className="w-36 px-3 py-3"><Bar value={mem} tone="chain" /><div className="mt-1 font-mono text-[11px] text-faint">{mem == null ? "—" : `${Math.round(mem * 100)}%`}</div></td>
      <td className={cn("px-3 py-3 font-mono tabular-nums", upTone(n.uptime?.d7))}>{fmtUp(n.uptime?.d7)}</td>
      <td className="px-3 py-3 font-mono tabular-nums">{int(n.deploymentsRunning ?? 0)}</td>
      <td className="px-3 py-3 font-mono tabular-nums text-ok">{cld(n.earnedUcld, 3)}</td>
      <td className="px-5 py-3">{n.agentVersion ? <Pill>{n.agentVersion}</Pill> : <span className="text-faint">—</span>}</td>
    </tr>
  );
}

// ── B · one node ───────────────────────────────────────────────────────────
/** What the node proved at its last boot, from the capabilities it announced (node-agent README). */
const CHECKS: [workType: string, label: string][] = [
  ["sandbox", "gVisor sandbox"],
  ["egress-v2", "Outbound blocks (LAN, metadata, mail)"],
  ["encrypted-volumes", "Encrypted volumes (LUKS)"],
  ["container", "Containers · disk quotas"],
  ["relay-streams", "Relay · SSH streams"],
];

export function NodeDetailPage() {
  const { address = "" } = useParams<{ address: string }>();
  const session = useSession();
  const q = useMyNodes();
  const stats = useNodeStats(address);
  const n = q.data?.find((x) => x.address.toLowerCase() === address.toLowerCase());
  const bone = useDelayed(q.isLoading);
  const back = <Link href="/provide/dashboard" className={btn.quiet}><ArrowLeft /> Fleet</Link>;
  if (!session) return <><PageHeader kicker="Provide · node" title="Node" right={back} /><SignedOut /></>;
  if (q.isLoading) return <><PageHeader kicker="Provide · node" title="Node" right={back} />{bone && <Bone className="h-64 w-full" />}</>;
  if (!n) return <><PageHeader kicker="Provide · node" title="Node" right={back} /><Panel><Empty icon={Server} title="No such node is bound to this wallet." /></Panel></>;
  const m = n.manifest;
  const s = stats.data;
  const hours = buckets(s, 24, 1, Date.now());
  const e = s?.earnings;
  const total = e ? e.pendingUcld + e.closedUcld + e.postedUcld + e.settledUcld : 0;
  const share = (x: number) => (total ? `${(x / total) * 100}%` : "0%");
  return (
    <>
      <PageHeader
        kicker="Provide · node"
        title="Node"
        lede={
          <span className="flex flex-wrap items-center gap-2">
            <span className={cn("size-2 rounded-full", n.online ? "bg-ok" : "bg-faint")} aria-hidden />
            <Hash value={n.address} head={8} tail={6} className="text-text" />
            <Pill tone={n.online ? "ok" : "muted"}>{n.online ? "online" : "offline"} · <RelTime ms={n.lastSeen} className="text-[11px]" /></Pill>
            {n.fleetId && <Pill tone="chain">fleet</Pill>}
            {n.agentVersion && <Pill>agent {n.agentVersion}</Pill>}
          </span>
        }
        right={<div className="flex items-center gap-3"><Updated at={stats.dataUpdatedAt || null} offline={stats.isError} />{back}</div>}
      />
      <p className="-mt-5 mb-6 font-mono text-[12px] text-muted-foreground">
        {m ? `${m.cpuThreads} threads · ${m.ramGB} GB RAM${m.gpus.length ? ` · ${m.gpus.map((g) => g.name).join(", ")}` : " · no GPU"} · ${m.os}` : "hardware not announced yet"}
        {n.usageAt ? <> · usage reported <RelTime ms={n.usageAt} className="text-[12px]" /></> : " · no usage report yet (agent ≥ 1.13.0)"}
      </p>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Gauge value={n.online ? cpuOf(n) : null} label="CPU" color="var(--color-work)" detail={n.usage?.load1 != null ? `${n.usage.load1.toFixed(2)} of ${n.usage.threads ?? m?.cpuThreads ?? "?"} threads` : "—"} />
        <Gauge value={n.online ? memOf(n) : null} label="Memory" color="var(--color-chain)" detail={n.usage?.memTotalMb ? `${((n.usage.memUsedMb ?? 0) / 1024).toFixed(1)} of ${(n.usage.memTotalMb / 1024).toFixed(1)} GB` : "—"} />
        <Gauge value={diskOf(n)} label="Tenant disk" color="var(--color-ok)" detail={n.usage?.diskTotalGb ? `${(n.usage.diskUsedGb ?? 0).toFixed(1)} of ${n.usage.diskTotalGb.toFixed(0)} GB` : "—"} />
        <Panel as="div" className="flex flex-col items-center justify-center p-4 text-center">
          <div className="font-mono text-[34px] tabular-nums text-text">{int(n.deploymentsRunning ?? 0)}</div>
          <MonoLabel>Running</MonoLabel>
          <div className="mt-1 font-mono text-[12px] text-muted-foreground">deployments on this node</div>
        </Panel>
      </div>
      <div className="mt-4 grid gap-4 xl:grid-cols-[1.5fr_1fr]">
        <div className="space-y-4">
          <Panel>
            <PanelHeader title="Uptime · last 24 hours" kicker="One cell per hour" right={<span className={cn("font-mono text-sm tabular-nums", upTone(n.uptime?.h24))}>{fmtUp(n.uptime?.h24)}</span>} />
            <div className="p-5">
              {stats.isLoading ? <Bone className="h-7 w-full" /> : <UptimeCells values={hours} label="Hourly uptime, last 24 hours" tall />}
              <div className="mt-2 flex justify-between font-mono text-[11px] text-faint"><span>24 h ago</span><span>now</span></div>
              <div className="mt-3 flex gap-6 font-mono text-[12px] text-muted-foreground">
                <span>7 d <b className={upTone(n.uptime?.d7)}>{fmtUp(n.uptime?.d7)}</b></span>
                <span>30 d <b className={upTone(n.uptime?.d30)}>{fmtUp(n.uptime?.d30)}</b></span>
              </div>
            </div>
          </Panel>
          <Panel className="overflow-x-auto">
            <PanelHeader title="Running on this node" kicker="Tenants are anonymous to you: size and usage only" />
            {!s?.deployments.length ? (
              <p className="px-5 py-6 text-sm text-faint">{stats.isLoading ? "…" : "Nothing running right now."}</p>
            ) : (
              <table className="w-full min-w-[560px] text-sm">
                <thead>
                  <tr className="border-b border-line text-left font-mono text-[11px] uppercase tracking-[.07em] text-faint">
                    <th className="px-5 py-2.5 font-normal">Id</th><th className="px-3 py-2.5 font-normal">Kind</th><th className="px-3 py-2.5 font-normal">Size</th>
                    <th className="px-3 py-2.5 font-normal">Using</th><th className="px-3 py-2.5 font-normal">Since</th><th className="px-5 py-2.5 font-normal">You earn</th>
                  </tr>
                </thead>
                <tbody>
                  {s.deployments.map((d) => (
                    <tr key={d.id} className="whitespace-nowrap border-b border-line last:border-0">
                      <td className="px-5 py-3 font-mono">{d.id}</td>
                      <td className="px-3 py-3"><Pill>{d.kind}</Pill></td>
                      <td className="px-3 py-3 font-mono text-[12px]">{(d.cpu / 1000).toFixed(d.cpu % 1000 ? 1 : 0)} vCPU · {d.memMb >= 1024 ? `${(d.memMb / 1024).toFixed(d.memMb % 1024 ? 1 : 0)} GB` : `${d.memMb} MB`}</td>
                      <td className="px-3 py-3 font-mono text-[12px] text-muted-foreground">{d.usage ? `${d.usage.cpuPct.toFixed(0)}% · ${Math.round(d.usage.memMb)} MB` : "—"}</td>
                      <td className="px-3 py-3"><RelTime ms={d.startedAt} className="text-[12px]" /></td>
                      <td className="px-5 py-3 font-mono text-[12px] text-ok">{cld(d.earningUcldPerHour, 4)}/h</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>
        </div>
        <div className="space-y-4">
          <Panel>
            <PanelHeader title="Health" kicker="Checks it passed at its last boot" />
            <ul className="divide-y divide-line px-5">
              {CHECKS.map(([wt, label]) => {
                const on = n.workTypes.includes(wt);
                return (
                  <li key={wt} className="flex justify-between py-2.5 text-[13px]">
                    <span>{label}</span>
                    <span className={cn("font-mono text-[12px]", on ? "text-ok" : "text-faint")}>{on ? "✓ passed" : "not offered"}</span>
                  </li>
                );
              })}
              <li className="flex justify-between py-2.5 text-[13px]"><span>Heartbeat</span><span className={cn("font-mono text-[12px]", n.online ? "text-ok" : "text-burn")}>{n.online ? "✓ live" : "offline"}</span></li>
            </ul>
          </Panel>
          <Panel>
            <PanelHeader title="Earnings · this node" kicker="On the way to your wallet" right={<span className="font-mono text-sm text-ok">{cld(n.earnedUcld, 3)}</span>} />
            <div className="p-5">
              <div className="flex h-2.5 overflow-hidden rounded-full bg-panel-2" role="img" aria-label="Earnings by stage">
                {e && (<><span className="bg-work" style={{ width: share(e.pendingUcld) }} /><span className="bg-faint" style={{ width: share(e.closedUcld) }} /><span className="bg-chain" style={{ width: share(e.postedUcld) }} /><span className="bg-ok" style={{ width: share(e.settledUcld) }} /></>)}
              </div>
              <dl className="mt-3 grid grid-cols-2 gap-2 font-mono text-[12px]">
                <div><dt className="text-faint"><span className="text-work">■</span> Pending</dt><dd className="tabular-nums">{cld(e?.pendingUcld, 3)}</dd></div>
                <div><dt className="text-faint"><span className="text-faint">■</span> Cycle closed</dt><dd className="tabular-nums">{cld(e?.closedUcld, 3)}</dd></div>
                <div><dt className="text-faint"><span className="text-chain">■</span> Posted on Base</dt><dd className="tabular-nums">{cld(e?.postedUcld, 3)}</dd></div>
                <div><dt className="text-faint"><span className="text-ok">■</span> Settled</dt><dd className="tabular-nums">{cld(e?.settledUcld, 3)}</dd></div>
              </dl>
              <p className="mt-3 text-[12px] text-faint">You keep 86 % of what tenants pay for work on this node.</p>
            </div>
          </Panel>
          <Panel>
            <PanelHeader title="Events" kicker="Latest first" />
            {!s?.events.length ? (
              <p className="px-5 py-6 text-sm text-faint">{stats.isLoading ? "…" : "No events yet."}</p>
            ) : (
              <ul className="divide-y divide-line px-5">
                {s.events.slice(0, 12).map((ev, i) => (
                  <li key={i} className="flex items-start gap-3 py-2.5 text-[13px]">
                    <span className={cn("mt-1.5 size-2 shrink-0 rounded-full", ev.level === "warn" ? "bg-work" : "bg-ok")} aria-hidden />
                    <span className="flex-1">{ev.message}</span>
                    <RelTime ms={ev.at} className="shrink-0 text-[12px]" />
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          <NodeActions n={n} />
        </div>
      </div>
    </>
  );
}

// ── C · earnings by node (on /earnings) ────────────────────────────────────
/** Per node: uptime, what runs on it, and its earnings by stage. Renders nothing for a wallet without nodes. */
export function NodeEarningsPanel() {
  const q = useMyNodes();
  const nodes = q.data ?? [];
  if (!nodes.length) return null;
  return (
    <Panel className="mt-6 overflow-x-auto">
      <PanelHeader title="By node" kicker="What each of your nodes earned · you keep 86 % of what tenants pay" right={<Link href="/provide/dashboard" className={cn(btn.ghost, btn.sm)}>Fleet dashboard</Link>} />
      <table className="w-full min-w-[720px] text-sm">
        <thead>
          <tr className="border-b border-line text-left font-mono text-[11px] uppercase tracking-[.07em] text-faint">
            <th className="px-5 py-2.5 font-normal">Node</th><th className="px-3 py-2.5 font-normal">Uptime 30 d</th><th className="px-3 py-2.5 font-normal">Running</th>
            <th className="px-3 py-2.5 font-normal">Pending</th><th className="px-3 py-2.5 font-normal">Posted</th><th className="px-3 py-2.5 font-normal">Settled</th><th className="px-5 py-2.5 font-normal">Total</th>
          </tr>
        </thead>
        <tbody>{nodes.map((n) => <EarningsRow key={n.address} n={n} />)}</tbody>
      </table>
    </Panel>
  );
}

function EarningsRow({ n }: { n: MyNode }) {
  const e = useNodeStats(n.address).data?.earnings;
  return (
    <tr className="border-b border-line last:border-0">
      <td className="px-5 py-3">
        <Link href={`/provide/nodes/${n.address}`} className="flex items-center gap-2.5">
          <span className={cn("size-2 rounded-full", n.online ? "bg-ok" : "bg-faint")} aria-label={n.online ? "online" : "offline"} role="img" />
          <span className="font-mono text-[13px]">{short(n.address)}</span>
        </Link>
      </td>
      <td className="w-40 px-3 py-3">
        <div className="flex items-center gap-2"><div className="w-20"><Bar value={n.uptime?.d30 ?? null} tone={n.uptime?.d30 != null && n.uptime.d30 < 0.9 ? "work" : "ok"} /></div><span className={cn("font-mono text-[12px] tabular-nums", upTone(n.uptime?.d30))}>{fmtUp(n.uptime?.d30)}</span></div>
      </td>
      <td className="px-3 py-3 font-mono tabular-nums">{int(n.deploymentsRunning ?? 0)}</td>
      <td className="px-3 py-3 font-mono tabular-nums text-work">{cld(e?.pendingUcld, 3)}</td>
      <td className="px-3 py-3 font-mono tabular-nums text-chain">{cld(e?.postedUcld, 3)}</td>
      <td className="px-3 py-3 font-mono tabular-nums">{cld(e?.settledUcld, 3)}</td>
      <td className="px-5 py-3 font-mono tabular-nums text-ok">{cld(n.earnedUcld, 3)}</td>
    </tr>
  );
}
