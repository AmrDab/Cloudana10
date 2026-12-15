// Regions (docs/REGIONS.md): run a container, workstation, machine or endpoint only on nodes in one region. The list
// comes from GET /network `regions` (labels and free capacity included), so the console never keeps its own copy.
import { cn } from "@/lib/utils";
import { useNetwork, type NetworkRegion } from "@/hooks/useNetwork";

const input = "h-10 w-full rounded-md border border-line-2 bg-bg-2 px-3 text-sm text-text placeholder:text-faint";

/** "US East · Virginia · 2 online · 14 threads, 7 GB free" (capacity only when the nodes reported it). */
export function regionOption(r: NetworkRegion): string {
  const free = [
    r.threadsFree !== undefined && `${r.threadsFree} threads`,
    r.memFreeMb !== undefined && `${Math.floor(r.memFreeMb / 1024)} GB`,
  ].filter(Boolean);
  return `${r.label} · ${r.nodesOnline} online${free.length ? ` · ${free.join(", ")} free` : ""}`;
}

/** "Region": anywhere (the default), or one of the regions that has nodes online now. Value "" = anywhere. */
export function RegionSelect({ value, onChange, id }: { value: string; onChange: (region: string) => void; id: string }) {
  const { data } = useNetwork();
  const online = (data?.regions ?? []).filter((r) => r.nodesOnline > 0);
  // A chosen region whose nodes went offline stays chosen (and shown): it waits until one is back.
  const gone = value !== "" && !online.some((r) => r.id === value);
  return (
    <div className="space-y-2">
      <select id={id} aria-label="Region" value={value} onChange={(e) => onChange(e.target.value)} className={cn(input, "font-mono text-[13px]")}>
        <option value="">Anywhere</option>
        {online.map((r) => (
          <option key={r.id} value={r.id}>{regionOption(r)}</option>
        ))}
        {gone && <option value={value}>{`${data?.regions?.find((r) => r.id === value)?.label ?? value} (no node online now)`}</option>}
      </select>
      <p className="text-[12px] leading-4 text-faint" aria-live="polite">
        {gone ? "No node in this region is online right now: it waits until one is." : "Only nodes in the chosen region run it. Anywhere places it on any node that fits."}
      </p>
    </div>
  );
}
