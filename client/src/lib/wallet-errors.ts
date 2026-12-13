/** EIP-1193 4100: the wallet hasn't authorized this site for the remembered account (locked, or another account picked). */
export function isUnauthorized(e: unknown): boolean {
  for (let c = e as { code?: unknown; cause?: unknown } | undefined; c; c = c.cause as typeof c) if (c.code === 4100) return true;
  return false;
}
