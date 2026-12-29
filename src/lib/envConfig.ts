/**
 * Runtime validation/normalisation of Worker environment configuration.
 *
 * Root cause: the Worker read its env bindings ad hoc at each use site.
 * `env.ALLOWED_ORIGINS` was split on commas and each entry was fed to
 * `new URL()` inside `isAllowedOrigin` with per-entry try/catch, so a
 * misconfigured entry (typo, unsupported scheme such as `*`, or an empty
 * segment) was silently ignored and an operator had no signal that the
 * allow-list was not doing what they thought. Required bindings were used
 * without any check, producing an opaque `TypeError` deep in a handler when a
 * deployment forgot one. Secrets that were set to whitespace were treated as
 * unset independently at each call site.
 *
 * This module is the single normaliser: every allow-list entry becomes a
 * canonical `scheme://host[:port]` origin (deduplicated), invalid entries are
 * reported, missing required bindings are reported, and the resulting warnings
 * are logged once per env object.
 */
import { logWarn } from "./logger";

export interface WorkerEnvShape {
  DB?: unknown;
  ASSETS?: unknown;
  ADMIN_PASSWORD?: unknown;
  ADMIN_SECRET_CODE?: unknown;
  TURNSTILE_SITE_KEY?: unknown;
  TURNSTILE_SECRET_KEY?: unknown;
  ALLOWED_ORIGINS?: unknown;
}

export interface ParsedAllowedOrigins {
  /** Canonical origins (`https://host[:port]`), de-duplicated, input order. */
  readonly origins: readonly string[];
  /** Non-empty entries that could not be parsed as an http(s) origin. */
  readonly invalid: readonly string[];
}

export interface WorkerEnvConfig {
  readonly allowedOrigins: readonly string[];
  readonly invalidAllowedOrigins: readonly string[];
  readonly missingBindings: readonly string[];
  readonly adminPassword: string | null;
  readonly adminSecretCode: string | null;
  readonly turnstileSiteKey: string | null;
  readonly turnstileSecretKey: string | null;
  readonly warnings: readonly string[];
}

const REQUIRED_BINDINGS = ["DB", "ASSETS"] as const;

/**
 * Canonicalise one origin. Only http(s) origins without embedded credentials
 * are accepted; the browser sends the serialised origin (no path), so a
 * configured path is normalised away by `URL.origin` just as before.
 * Returns null for `*` (wildcards are deliberately not supported by the
 * allow-list), empty strings, non-URLs and opaque origins.
 */
export function normalizeOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname) return null;
  // Wildcards are not a supported allow-list syntax; accepting one as a literal
  // hostname would never match and would silently look like a configured rule.
  if (url.hostname.includes("*")) return null;
  if (url.username || url.password) return null;
  // `http://example.com` normalises to `http://example.com`; default ports
  // (`:443`/`:80`) are dropped and host casing is lower-cased, matching the
  // `Origin` header value the browser sends.
  return url.origin;
}

/** Parse the comma-separated `ALLOWED_ORIGINS` env value. */
export function parseAllowedOrigins(raw: unknown): ParsedAllowedOrigins {
  const origins: string[] = [];
  const invalid: string[] = [];
  if (typeof raw !== "string") return { origins, invalid };
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const normalized = normalizeOrigin(entry);
    if (normalized === null) {
      invalid.push(entry);
      continue;
    }
    if (!origins.includes(normalized)) origins.push(normalized);
  }
  return { origins, invalid };
}

function readOptionalValue(
  env: WorkerEnvShape,
  key: "ADMIN_PASSWORD" | "ADMIN_SECRET_CODE" | "TURNSTILE_SITE_KEY" | "TURNSTILE_SECRET_KEY",
  warnings: string[],
): string | null {
  const raw = env[key];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    warnings.push(`${key} must be a string; ignoring the non-string value`);
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    if (raw.length > 0) warnings.push(`${key} is set but blank after trimming`);
    return null;
  }
  return trimmed;
}

/** Validate an env binding and return its normalised configuration. */
export function resolveWorkerEnvConfig(env: WorkerEnvShape | null | undefined): WorkerEnvConfig {
  const source: WorkerEnvShape = env && typeof env === "object" ? env : {};
  const warnings: string[] = [];

  const missingBindings: string[] = [];
  for (const binding of REQUIRED_BINDINGS) {
    if (source[binding] === undefined || source[binding] === null) {
      missingBindings.push(binding);
      warnings.push(`Worker binding "${binding}" is not configured`);
    }
  }

  const rawAllowed = source.ALLOWED_ORIGINS;
  if (rawAllowed !== undefined && rawAllowed !== null && typeof rawAllowed !== "string") {
    warnings.push("ALLOWED_ORIGINS must be a comma-separated string; ignoring the non-string value");
  }
  const { origins: allowedOrigins, invalid: invalidAllowedOrigins } = parseAllowedOrigins(rawAllowed);
  if (invalidAllowedOrigins.length > 0) {
    // Cap the number/length of echoed entries: a malformed env value could be
    // arbitrarily long, and this warning is written to the log store.
    const MAX_ECHOED_INVALID_ORIGINS = 5;
    const MAX_ECHOED_ORIGIN_LENGTH = 120;
    const described = invalidAllowedOrigins
      .slice(0, MAX_ECHOED_INVALID_ORIGINS)
      .map((entry) =>
        entry.length > MAX_ECHOED_ORIGIN_LENGTH
          ? `${entry.slice(0, MAX_ECHOED_ORIGIN_LENGTH)}…`
          : entry,
      )
      .join(", ");
    const remainder =
      invalidAllowedOrigins.length > MAX_ECHOED_INVALID_ORIGINS
        ? `, … and ${invalidAllowedOrigins.length - MAX_ECHOED_INVALID_ORIGINS} more`
        : "";
    warnings.push(
      `ALLOWED_ORIGINS contains ${invalidAllowedOrigins.length} invalid entr${
        invalidAllowedOrigins.length === 1 ? "y" : "ies"
      } (ignored): ${described}${remainder}`,
    );
  }

  const adminPassword = readOptionalValue(source, "ADMIN_PASSWORD", warnings);
  const adminSecretCode = readOptionalValue(source, "ADMIN_SECRET_CODE", warnings);
  const turnstileSiteKey = readOptionalValue(source, "TURNSTILE_SITE_KEY", warnings);
  const turnstileSecretKey = readOptionalValue(source, "TURNSTILE_SECRET_KEY", warnings);

  return {
    allowedOrigins,
    invalidAllowedOrigins,
    missingBindings,
    adminPassword,
    adminSecretCode,
    turnstileSiteKey,
    turnstileSecretKey,
    warnings,
  };
}

let warnedEnvObjects = new WeakSet<object>();

/**
 * Log the validation warnings for an env object once. Per-request call sites
 * invoke this at the Worker boundary; repeated requests with the same env
 * object do not flood the log.
 */
export function logEnvConfigWarningsOnce(env: WorkerEnvShape | null | undefined): void {
  if (!env || typeof env !== "object") return;
  const key = env as object;
  if (warnedEnvObjects.has(key)) return;
  warnedEnvObjects.add(key);
  for (const warning of resolveWorkerEnvConfig(env).warnings) {
    logWarn(`[env] ${warning}`);
  }
}

/** Test-only reset for the once-per-env warning state. */
export function resetEnvConfigWarningStateForTests(): void {
  warnedEnvObjects = new WeakSet<object>();
}
