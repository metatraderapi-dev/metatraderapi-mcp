/** Anything that looks like a MetaTrader API credential. */
const KEY_PATTERN = /\b(mt5api|mt5mgmt)_[A-Za-z0-9_\-]+/g;

/**
 * Removes credentials from text before it leaves the server: the configured key itself
 * (wherever it appears) and anything shaped like an API or management key.
 */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join("[REDACTED]");
  }
  return out.replace(KEY_PATTERN, "$1_[REDACTED]");
}
