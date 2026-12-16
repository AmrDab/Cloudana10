// OAuth consent (pages/console/oauth-consent.tsx): plain words for the scopes an app asks for, and the cap field.

export type OAuthScope = "read" | "jobs" | "deployments";

export const SCOPE_WORDS: Record<OAuthScope, string> = {
  read: "See your account, balance, deployments and jobs",
  deployments: "Create, change and stop deployments, which spends your credits",
  jobs: "Queue and cancel compute jobs, which spends your credits",
};

/** The scopes in a fixed order (read first), unknown ones dropped. */
export function scopeWords(scopes: readonly string[]): string[] {
  return (Object.keys(SCOPE_WORDS) as OAuthScope[]).filter((s) => scopes.includes(s)).map((s) => SCOPE_WORDS[s]);
}

/** The cap field: blank → null (no cap); a non-negative dollar amount → that number; anything else → undefined (invalid). */
export function parseCapUsd(text: string): number | null | undefined {
  const t = text.trim();
  if (t === "") return null;
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return undefined;
  const n = Number(t);
  return n <= 1_000_000 ? n : undefined;
}

/** True when the page is inside a frame: consent is then refused, so no other site can overlay or click it. */
export function isFramed(win: { top: unknown; self: unknown } = window): boolean {
  try {
    return win.top !== win.self;
  } catch {
    return true;
  }
}
