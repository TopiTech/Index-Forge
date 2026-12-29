/**
 * Shared logger with secret redaction.
 *
 * Root cause: every Worker log site called `console.*` directly with the raw
 * error object or message. D1 / fetch / auth errors can embed a credential
 * (a bound parameter, an Authorization header, a URL query token, a JSON body)
 * and the runtime copies whatever reaches `console` into the log store, where
 * it outlives the request and is readable by anyone with log access. Route
 * every log through this module so:
 *
 * - credential-shaped key/value pairs (password, token, secret, cookie,
 *   Authorization, x-owner-token, ...) and `Bearer`/`Basic` values are masked;
 * - secret values registered from the Worker env are masked wherever they
 *   appear, even inside an otherwise unstructured message;
 * - objects are sanitised recursively (sensitive keys replaced, cycles and
 *   excessive depth handled, oversized arrays/strings truncated) before they
 *   reach the console.
 *
 * The module has no Node/DOM-specific dependency so both the Worker bundle and
 * the browser/test code can import it.
 */

export const REDACTED_VALUE = "[REDACTED]";

/** Maximum characters kept from one string before truncation. */
export const MAX_LOG_TEXT_LENGTH = 8000;
const MAX_LOG_DEPTH = 4;
const MAX_LOG_ARRAY_ITEMS = 50;
const MAX_LOG_OBJECT_KEYS = 100;
const MIN_SECRET_LENGTH = 4;

const SENSITIVE_KEY_SOURCE = [
  "(?:x[-_])?(?:auth[-_]?password|admin[-_]?(?:key|session)|owner[-_]?token)",
  "api[-_]?key",
  "(?:access|refresh|session|id|auth)[-_]?token",
  "password|passwd|pwd|passphrase",
  "secret(?:[-_]?(?:code|key))?",
  "token",
  "authorization",
  "(?:set[-_])?cookie",
  "credentials?",
].join("|");

const SENSITIVE_KEY_RE = new RegExp(`(?:^|[-_a-z0-9])(?:${SENSITIVE_KEY_SOURCE})$`, "i");

const KEY_VALUE_RE = new RegExp(
  `((["']?)([A-Za-z0-9_-]*(?:${SENSITIVE_KEY_SOURCE}))\\2)(\\s*[:=]\\s*)((?:(?:Bearer|Basic)\\s+)?(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,;&}\\]]+))`,
  "gi",
);

const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;

const registeredSecrets = new Set<string>();
let envSecretSeen = new WeakSet<object>();

function addSecret(target: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") return;
  const candidates = [raw, raw.trim()];
  for (const candidate of candidates) {
    if (candidate.length < MIN_SECRET_LENGTH) continue;
    if (candidate === REDACTED_VALUE) continue;
    target.add(candidate);
  }
}

function collectSecrets(extra?: readonly string[]): string[] {
  const secrets = new Set<string>(registeredSecrets);
  if (extra) {
    for (const candidate of extra) addSecret(secrets, candidate);
  }
  // Longest first: a secret that contains another secret must not leave part
  // of itself behind when the shorter one is replaced first.
  return Array.from(secrets).sort((a, b) => b.length - a.length);
}

/** Register a secret value that must be masked in every subsequent log line. */
export function registerLogSecret(value: unknown): void {
  addSecret(registeredSecrets, value);
}

export interface LogEnvSecretSource {
  ADMIN_PASSWORD?: unknown;
  ADMIN_SECRET_CODE?: unknown;
  TURNSTILE_SECRET_KEY?: unknown;
}

/**
 * Register the Worker secrets of an env binding. Idempotent per env object so
 * it can be called at every request boundary.
 */
export function registerEnvLogSecrets(env: LogEnvSecretSource | null | undefined): void {
  if (!env || typeof env !== "object") return;
  const key = env as object;
  if (envSecretSeen.has(key)) return;
  envSecretSeen.add(key);
  registerLogSecret(env.ADMIN_PASSWORD);
  registerLogSecret(env.ADMIN_SECRET_CODE);
  registerLogSecret(env.TURNSTILE_SECRET_KEY);
}

/** Test-only reset for the module-level secret registry. */
export function resetLogSecretsForTests(): void {
  registeredSecrets.clear();
  envSecretSeen = new WeakSet<object>();
}

export interface RedactLogTextOptions {
  /** Extra literals to mask in addition to the registered secrets. */
  secrets?: readonly string[];
  /** Override the string length cap (default `MAX_LOG_TEXT_LENGTH`). */
  maxLength?: number;
}

/**
 * Mask credential patterns and registered secrets in a text fragment.
 * Never throws: non-string input is coerced through `String`.
 */
export function redactLogText(input: unknown, options?: RedactLogTextOptions): string {
  const raw = typeof input === "string" ? input : String(input ?? "");
  let text = raw;
  for (const secret of collectSecrets(options?.secrets)) {
    if (text.includes(secret)) text = text.split(secret).join(REDACTED_VALUE);
  }
  // `scheme://user:password@host` — credentials embedded in a URL are not
  // key/value shaped, so mask the whole userinfo segment explicitly.
  text = text.replace(/(\/\/)[^/\s@]+@/g, `$1${REDACTED_VALUE}@`);
  text = text.replace(
    KEY_VALUE_RE,
    (match, keyWithQuotes: string, _quote: string, _key: string, separator: string, value: string) => {
      const trimmed = value.trimStart();
      const leading = value.slice(0, value.length - trimmed.length);
      if (trimmed.startsWith('"')) return `${keyWithQuotes}${separator}${leading}"${REDACTED_VALUE}"`;
      if (trimmed.startsWith("'")) return `${keyWithQuotes}${separator}${leading}'${REDACTED_VALUE}'`;
      const isAlreadyMasked =
        trimmed === REDACTED_VALUE ||
        trimmed === "Bearer " + REDACTED_VALUE ||
        trimmed === "Basic " + REDACTED_VALUE;
      return `${keyWithQuotes}${separator}${leading}${isAlreadyMasked ? trimmed : REDACTED_VALUE}`;
    },
  );
  text = text.replace(BEARER_RE, (_match, scheme: string) => `${scheme} ${REDACTED_VALUE}`);

  const maxLength =
    typeof options?.maxLength === "number" && Number.isFinite(options.maxLength) && options.maxLength > 0
      ? Math.floor(options.maxLength)
      : MAX_LOG_TEXT_LENGTH;
  if (text.length > maxLength) {
    return `${text.slice(0, maxLength)}… [truncated: ${text.length - maxLength} chars]`;
  }
  return text;
}

function isErrorLike(value: object): value is { name?: unknown; message?: unknown; stack?: unknown; cause?: unknown } {
  if (value instanceof Error) return true;
  const candidate = value as { name?: unknown; message?: unknown };
  return typeof candidate.message === "string" && typeof candidate.name === "string";
}

/**
 * Sanitise one log argument. Primitives pass through (strings are redacted),
 * Errors become plain records with redacted message/stack, and objects/arrays
 * are walked with cycle, depth and size limits.
 */
export function sanitizeLogValue(value: unknown): unknown {
  return sanitizeInner(value, 0, new WeakSet<object>());
}

function sanitizeInner(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactLogText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return redactLogText(value.toString());
  if (typeof value === "symbol" || typeof value === "function") return redactLogText(String(value));
  if (typeof value !== "object") return redactLogText(String(value));

  if (depth > MAX_LOG_DEPTH) return "[MaxDepth]";
  if (seen.has(value)) return "[Circular]";

  if (isErrorLike(value)) {
    const out: Record<string, unknown> = {
      name: typeof value.name === "string" ? redactLogText(value.name) : "Error",
      message: typeof value.message === "string" ? redactLogText(value.message) : "",
    };
    if (typeof value.stack === "string") out.stack = redactLogText(value.stack);
    if ("cause" in value && value.cause !== undefined) {
      seen.add(value);
      out.cause = sanitizeInner(value.cause, depth + 1, seen);
      seen.delete(value);
    }
    return out;
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value
        .slice(0, MAX_LOG_ARRAY_ITEMS)
        .map((item) => sanitizeInner(item, depth + 1, seen));
      if (value.length > MAX_LOG_ARRAY_ITEMS) {
        items.push(`[… ${value.length - MAX_LOG_ARRAY_ITEMS} more items]`);
      }
      return items;
    }
    const out: Record<string, unknown> = {};
    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      return "[Unreadable]";
    }
    for (const key of keys.slice(0, MAX_LOG_OBJECT_KEYS)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = REDACTED_VALUE;
        continue;
      }
      try {
        out[key] = sanitizeInner((value as Record<string, unknown>)[key], depth + 1, seen);
      } catch {
        out[key] = "[Unreadable]";
      }
    }
    if (keys.length > MAX_LOG_OBJECT_KEYS) {
      out["[truncated keys]"] = keys.length - MAX_LOG_OBJECT_KEYS;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function emit(method: "error" | "warn" | "info", args: readonly unknown[]): void {
  const sanitized = args.map((arg) => sanitizeLogValue(arg));
  if (method === "error") console.error(...sanitized);
  else if (method === "warn") console.warn(...sanitized);
  else console.info(...sanitized);
}

/** Redacting replacements for `console.error`, `console.warn` and `console.info`. */
export function logError(...args: unknown[]): void {
  emit("error", args);
}
export function logWarn(...args: unknown[]): void {
  emit("warn", args);
}
export function logInfo(...args: unknown[]): void {
  emit("info", args);
}
