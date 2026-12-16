// Console · OAuth consent (/control/oauth/consent?request=…). An MCP client (claude.ai, Claude Desktop, …) sent the owner
// here from the API's /oauth/authorize. The page only holds an opaque request id: the API keeps the client, redirect URI,
// PKCE challenge and scopes, and shows them back to the signed-in wallet. Allow mints nothing here: the API answers the
// URL to send the browser to (with a one-time code, or error=access_denied). Refused inside a frame (no clickjacking).
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Check, Loader2, Wallet, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { api, ApiError } from "@/lib/cld";
import { isFramed, parseCapUsd, scopeWords } from "@/lib/oauth-consent";
import { btn, MonoLabel, PageHeader, Panel } from "@/components/console/primitives";
import { useSession } from "@/components/console/data";
import { errText, signInWithToast } from "@/components/console/actions";

type PendingRequest = { id: string; clientId: string; clientName: string; redirectUri: string; redirectHost: string; scopes: string[]; expiresAt: number };
const input = "h-9 w-full rounded-md border border-line-2 bg-bg-2 px-3 text-sm text-text placeholder:text-faint";
const GONE = "This request expired or was already answered. Go back to the app and connect again.";

export default function OAuthConsentPage() {
  const session = useSession();
  const request = typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("request") ?? "";
  const framed = isFramed();
  const q = useQuery({
    queryKey: ["cld", "oauth-request", request, session?.address],
    queryFn: () => api<{ request: PendingRequest }>(`/oauth/requests/${encodeURIComponent(request)}`, { auth: true }).then((r) => r.request),
    enabled: !!session && !!request && !framed,
    retry: false,
  });
  const [cap, setCap] = useState("10");
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const capUsd = parseCapUsd(cap);

  async function answer(allow: boolean) {
    if (allow && capUsd === undefined) return;
    setBusy(allow ? "allow" : "deny");
    try {
      const r = await api<{ redirect: string }>("/oauth/consent", { method: "POST", auth: true, body: { request, allow, ...(allow && { monthlyCapUsd: capUsd }) } });
      window.location.assign(r.redirect);
    } catch (err) {
      toast.error(allow ? "Couldn't allow access" : "Couldn't send the answer", { description: errText(err) });
      setBusy(null);
    }
  }

  let body: React.ReactNode;
  if (framed) {
    body = <p className="text-sm text-muted-foreground">This page can't be shown inside another site. Open it in its own tab.</p>;
  } else if (!request) {
    body = <p className="text-sm text-muted-foreground">{GONE}</p>;
  } else if (!session) {
    body = (
      <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
        Sign in with the wallet whose account the app should use.
        <button type="button" className={cn(btn.primary, btn.sm)} onClick={() => signInWithToast()}><Wallet /> Sign in</button>
      </div>
    );
  } else if (q.isLoading) {
    body = <p className="font-mono text-[12px] text-faint">Loading…</p>;
  } else if (q.isError || !q.data) {
    const gone = q.error instanceof ApiError && q.error.code === "not_found";
    body = <p className={cn("text-sm", gone ? "text-muted-foreground" : "text-burn")}>{gone ? GONE : errText(q.error)}</p>;
  } else {
    const r = q.data;
    body = (
      <div className="grid gap-5">
        <div>
          <p className="text-[15px] leading-6 text-text">
            <b className="font-medium">{r.clientName}</b> wants to use your Cloudana account.
          </p>
          <p className="mt-1 text-[12px] leading-4 text-faint">The app chose this name itself; Cloudana does not check it. Trust the address below.</p>
        </div>
        <div>
          <MonoLabel>The answer goes to</MonoLabel>
          <p className="mt-1 break-all font-mono text-lg text-text">{r.redirectHost}</p>
          <p className="mt-0.5 break-all font-mono text-[12px] text-faint">{r.redirectUri}</p>
        </div>
        <div>
          <MonoLabel>It will be able to</MonoLabel>
          <ul className="mt-1.5 grid gap-1">
            {scopeWords(r.scopes).map((w) => (
              <li key={w} className="flex items-start gap-2 text-[13px] leading-5 text-text">
                <Check className="mt-0.5 size-3.5 shrink-0 text-ok" aria-hidden />
                {w}
              </li>
            ))}
          </ul>
        </div>
        <label className="grid max-w-xs gap-1.5">
          <MonoLabel>Monthly spend cap, US dollars</MonoLabel>
          <input value={cap} onChange={(e) => setCap(e.target.value)} inputMode="decimal" placeholder="No cap" aria-label="Monthly spend cap in US dollars" className={input} />
          <span className={cn("text-[12px] leading-4", capUsd === undefined ? "text-burn" : "text-faint")}>
            {capUsd === undefined
              ? "Enter an amount in dollars, or leave it empty for no cap."
              : capUsd === null
                ? "No cap of its own: only your account cap applies."
                : "What the app's deployments may spend each month. Leave it empty for no cap."}
          </span>
        </label>
        <p className="text-[12px] leading-4 text-faint">
          The app gets an API key named <span className="font-mono">OAuth: {r.clientName}</span>, listed under Docs → API keys, where you can
          revoke it at any time. It can never manage keys, buy credits or touch provider settings.
        </p>
        <div className="flex flex-wrap gap-3">
          <button type="button" className={btn.primary} disabled={busy !== null || capUsd === undefined} onClick={() => answer(true)}>
            {busy === "allow" ? <Loader2 className="animate-spin" /> : <Check />} Allow
          </button>
          <button type="button" className={btn.ghost} disabled={busy !== null} onClick={() => answer(false)}>
            {busy === "deny" ? <Loader2 className="animate-spin" /> : <X />} Deny
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      <PageHeader kicker="Connect an app" title="Allow access?" lede="An app is asking to act on your Cloudana account with an API key of this wallet." />
      <Panel className="max-w-2xl p-5">{body}</Panel>
    </>
  );
}
