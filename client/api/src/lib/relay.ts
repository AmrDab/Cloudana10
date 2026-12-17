// The relay (docs/V4_RELAY_CONTRACT.md): the API reaches a node's RelayNode Durable Object for probes and status.
// worker.ts installs the Worker binding per request/cron, the Node runtime an HTTP client (RELAY_INTERNAL_URL), tests a
// fake. Unset → relayed probes fail (safe: billing pauses rather than charging for something nobody checked).

export type RelayPath = "/proxy" | "/status" | "/kick";
export type RelayFetch = (node: string, path: RelayPath, init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }) => Promise<Response>;

let relay: RelayFetch | null = null;

export function setRelay(fetcher: RelayFetch | null): void {
  relay = fetcher;
}

export function getRelay(): RelayFetch | null {
  return relay;
}

/** A RelayFetch over the `RELAY` Durable Object namespace (script_name binding to cloudana-relay). */
export function relayFromBinding(ns: DurableObjectNamespace): RelayFetch {
  return (node, path, init = {}) =>
    ns.get(ns.idFromName(node)).fetch(`https://relay${path}`, {
      method: init.method ?? "GET",
      headers: { ...init.headers, "x-relay-node": node },
      signal: init.signal,
    });
}

/**
 * A RelayFetch over HTTP to the Node relay (self-hosted, RELAY_INTERNAL_URL e.g. http://relay:8788): the same paths and
 * x-relay-* headers the Durable Object binding receives, plus X-Internal-Key (the relay answers 401 without it).
 */
export function relayOverHttp(baseUrl: string, internalKey: string, fetchImpl: typeof fetch = fetch): RelayFetch {
  const base = baseUrl.replace(/\/+$/, "");
  return (node, path, init = {}) =>
    fetchImpl(`${base}${path}`, {
      method: init.method ?? "GET",
      headers: { ...init.headers, "x-relay-node": node, "x-internal-key": internalKey },
      signal: init.signal,
      // A redirect is answered as is, never followed: the internal key must not reach another host.
      redirect: "manual",
    });
}
