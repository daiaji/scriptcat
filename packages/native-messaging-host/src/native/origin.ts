// Verifies the caller identity the browser passes as an argv entry against the host's own
// configured allow-list — defense in depth independent of the browser's manifest-based check.
//
// Chrome (Linux/macOS): passes `chrome-extension://[32 a-p chars]/` (exact format, trailing slash).
// Firefox (55+): passes the add-on ID from browser_specific_settings.gecko.id (e.g. `{uuid}`).
// Exact string match only — no wildcards, no case normalization.

export type OriginCheckResult = { ok: true; origin: string } | { ok: false; reason: string };

const CHROME_EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}\/$/;
// Firefox addon IDs: email-style, or braced UUID (ScriptCat uses {uuid}), or temporary-addon IDs.
const FIREFOX_ADDON_ID_RE =
  /^(?:\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}|[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+)$/;

/**
 * Scans argv for a Chrome extension origin or Firefox add-on ID. Position is not assumed stable
 * (Chrome documents origin as one of the trailing args; Firefox passes path + addon id).
 */
export function extractCallerOrigin(argv: readonly string[]): string | undefined {
  return argv.find((arg) => CHROME_EXTENSION_ORIGIN_RE.test(arg) || FIREFOX_ADDON_ID_RE.test(arg));
}

export function verifyCallerOrigin(argv: readonly string[], allowedOrigins: readonly string[]): OriginCheckResult {
  const origin = extractCallerOrigin(argv);
  if (!origin) {
    return { ok: false, reason: "NO_ORIGIN_ARGUMENT" };
  }
  if (allowedOrigins.length === 0) {
    return { ok: false, reason: "NO_ALLOWED_ORIGINS_CONFIGURED" };
  }
  if (!allowedOrigins.includes(origin)) {
    return { ok: false, reason: "ORIGIN_NOT_ALLOWED" };
  }
  return { ok: true, origin };
}

/** Truncates an untrusted string to a bounded length before it's ever written to a log line. */
export function truncateForLog(value: string, maxLength = 128): string {
  return value.length > maxLength ? value.slice(0, maxLength) + "…" : value;
}
