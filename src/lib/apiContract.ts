/**
 * The single definition of the client <-> Worker API contract.
 *
 * Every rule the Worker enforces on a request body used to be re-implemented
 * in the client (and in a second, slightly different spelling in the Worker
 * itself). The duplication was not harmless: the client accepted a `baseValue`
 * that the Worker rejects with HTTP 400, so an imported index could never be
 * calculated or saved again, and two spellings of the ticker rule meant a
 * ticker could be accepted by one form and refused by another.
 *
 * This module is the only place the boundary is described. It has no imports
 * on purpose: the Worker bundles it through `src/lib`, so it must stay free of
 * browser and Node specific dependencies. The single exception is
 * `./yahooSymbol`, which is itself dependency-free pure string handling and
 * therefore equally safe to bundle into the Worker.
 */

import { normalizeTicker } from "./yahooSymbol";
import type { PricePoint, StockSeries } from "../types";

/** Maximum length of a ticker symbol. */
export const MAX_TICKER_LENGTH = 20;

/**
 * Characters a ticker may consist of.
 *
 * The set covers plain equity tickers (`AAPL`, `7203`), exchange suffixes
 * (`7203.T`, `BRK_A`), index symbols (`^N225`), currency pairs (`USDJPY=X`)
 * and crypto pairs (`BTC-USD`).
 */
export const TICKER_PATTERN = /^[A-Za-z0-9.^=_-]+$/;

/** Maximum length of a user-supplied index id. */
export const MAX_INDEX_ID_LENGTH = 100;

/** Characters an index id may consist of. */
export const INDEX_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

/** Maximum number of constituents a single index may hold. */
export const MAX_BASKET_ITEMS = 500;

/** Maximum length of a constituent name. */
export const MAX_STOCK_NAME_LENGTH = 100;

/** Maximum length of a constituent theme / sector label. */
export const MAX_THEME_LENGTH = 100;

/** Maximum length of an index description. */
export const MAX_DESCRIPTION_LENGTH = 500;

/** Exclusive lower bound of a constituent weight. */
export const MIN_WEIGHT = 0;

/** Inclusive upper bound of a constituent weight (percent). */
export const MAX_WEIGHT = 100;

/**
 * Exclusive lower bound of the base value an index is scaled to.
 *
 * The contract check is `baseValue > MIN_BASE_VALUE` (a base value of 0 would
 * make every calculated point 0/0), so the bound itself is rejected.
 */
export const MIN_BASE_VALUE = 0;

/** Inclusive upper bound of the base value an index is scaled to. */
export const MAX_BASE_VALUE = 1_000_000;

/** Inclusive lower bound of an index sort order. */
export const MIN_SORT_ORDER = 0;

/** Inclusive upper bound of an index sort order. */
export const MAX_SORT_ORDER = 9999;

/** Maximum length of an owner token. */
export const MAX_OWNER_TOKEN_LENGTH = 256;

/**
 * Whether a (already normalized) ticker satisfies the contract.
 *
 * Callers normalize the value first — `normalizeTicker` in `./yahooSymbol`
 * does the trimming, the full-width to half-width conversion and the
 * upper-casing — and this predicate then only judges the character set and
 * the length.
 */
export function isValidTicker(ticker: string): boolean {
  return (
    ticker.length > 0 &&
    ticker.length <= MAX_TICKER_LENGTH &&
    // The character class alone accepts "..." / "---": syntactically legal
    // strings that are not symbols. Requiring at least one letter or digit
    // keeps every real equity/index/FX/crypto ticker while rejecting a value
    // that can only poison the price cache and produce an empty calculation.
    /[A-Za-z0-9]/.test(ticker) &&
    TICKER_PATTERN.test(ticker)
  );
}

/** Whether an index id satisfies the contract. */
export function isValidIndexId(indexId: string): boolean {
  return (
    indexId.length > 0 &&
    indexId.length <= MAX_INDEX_ID_LENGTH &&
    INDEX_ID_PATTERN.test(indexId)
  );
}

/** Whether a constituent weight satisfies the contract. */
export function isValidWeight(weight: unknown): weight is number {
  return (
    typeof weight === "number" &&
    Number.isFinite(weight) &&
    weight > MIN_WEIGHT &&
    weight <= MAX_WEIGHT
  );
}

/** Whether a base value satisfies the contract. */
export function isValidBaseValue(baseValue: unknown): baseValue is number {
  return (
    typeof baseValue === "number" &&
    Number.isFinite(baseValue) &&
    baseValue > MIN_BASE_VALUE &&
    baseValue <= MAX_BASE_VALUE
  );
}

/** Whether a sort order satisfies the contract. */
export function isValidSortOrder(sortOrder: unknown): sortOrder is number {
  return (
    typeof sortOrder === "number" &&
    Number.isFinite(sortOrder) &&
    sortOrder >= MIN_SORT_ORDER &&
    sortOrder <= MAX_SORT_ORDER
  );
}

/**
 * Clamp a base value into the range the Worker accepts.
 *
 * Used when importing an index: an out-of-range value is repaired instead of
 * being carried over, because the Worker would reject the whole request and
 * leave the imported index permanently unsaveable.
 */
export function clampBaseValue(baseValue: number, fallback = 1000): number {
  if (!Number.isFinite(baseValue)) return fallback;
  if (baseValue <= MIN_BASE_VALUE) return fallback;
  return Math.min(baseValue, MAX_BASE_VALUE);
}

/** A constituent of an index, in the shape the Worker stores and returns. */
export interface BasketItemInput {
  ticker: string;
  name: string;
  theme: string;
  weight: number;
}

/**
 * Weight assigned when a legacy D1 row carries a NULL, zero or negative
 * weight.
 *
 * Pre-contract rows predate the `weight > 0` rule, and `GET /api/indices`
 * must still return a basket that `POST /api/indices` accepts. The single
 * repair value is stated here so the Worker reader and the client sanitizer
 * cannot drift apart again (one repairing to 1 while the other keeps 0).
 */
export const LEGACY_REPAIRED_WEIGHT = 1;

/** A single constituent in the shape `POST /api/indices/stock` accepts. */
export interface SingleStockItemInput {
  ticker: string;
  name: string;
  theme: string;
  weight: number;
}

/** Outcome of {@link validateSingleStockItem}. */
export type SingleStockValidationResult =
  | { ok: true; item: SingleStockItemInput }
  | { ok: false; error: string };

/**
 * Validate one constituent exactly the way `POST /api/indices/stock` does.
 *
 * The endpoint used to hand-roll this loop (ticker/name/theme/weight checks
 * with Japanese messages) while `validateBasketItems` described the same
 * rules for the bulk endpoints, so a change to one spelling silently produced
 * two boundaries. This is the single spelling; the Worker delegates to it.
 *
 * The intentional differences from the bulk contract are preserved: a missing
 * theme defaults to `"カスタム"` (the single-item form predates the theme
 * requirement) and a missing/empty weight defaults to 10.
 */
export function validateSingleStockItem(stock: unknown): SingleStockValidationResult {
  if (!stock || typeof stock !== "object" || Array.isArray(stock)) {
    return { ok: false, error: "銘柄情報 (stock) は必須です" };
  }
  const raw = stock as Record<string, unknown>;

  const ticker = typeof raw.ticker === "string" ? normalizeTicker(raw.ticker) : "";
  if (!isValidTicker(ticker)) {
    return { ok: false, error: "無効な銘柄コードです" };
  }

  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > MAX_STOCK_NAME_LENGTH) {
    return { ok: false, error: "銘柄名は1〜100文字で入力してください" };
  }

  // An absent theme keeps the historical default, while a whitespace-only
  // one is treated as absent too: storing "" produced an index whose theme
  // rendered as an empty badge and could never be repaired by the form.
  const rawTheme = typeof raw.theme === "string" ? raw.theme.trim() : "";
  if (rawTheme.length > MAX_THEME_LENGTH) {
    return { ok: false, error: "テーマは100文字以内で入力してください" };
  }
  const theme = rawTheme || "カスタム";

  const rawWeight =
    raw.weight === undefined || raw.weight === null || raw.weight === ""
      ? 10
      : typeof raw.weight === "number"
        ? raw.weight
        : typeof raw.weight === "string"
          ? Number(raw.weight)
          : Number.NaN;
  if (!isValidWeight(rawWeight)) {
    return { ok: false, error: "銘柄の構成比率 (weight) は0超100以下の数値を指定してください" };
  }

  return { ok: true, item: { ticker, name, theme, weight: rawWeight } };
}

/** Outcome of {@link validateBasketItems}. */
export type BasketValidationResult =
  | { ok: true; basket: BasketItemInput[] }
  | { ok: false; error: string };

/**
 * Validate a basket exactly the way the Worker does.
 *
 * Both `POST /api/indices` and `POST /api/calculate` used to carry their own
 * copy of this loop. The two copies accepted exactly the same payloads and
 * answered with exactly the same messages, so every future change to the
 * contract had to be made twice — and a change made in only one of them
 * silently produced two different boundaries.
 *
 * `requireTheme` encodes the one intentional difference between the two
 * endpoints: `POST /api/calculate` requires a theme, while the single-item
 * stock endpoint predates that rule and defaults an absent theme for
 * backwards compatibility.
 */
export function validateBasketItems(
  items: readonly unknown[],
  options: { requireTheme?: boolean } = {},
): BasketValidationResult {
  const basket: BasketItemInput[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: "Invalid basket item" };
    }
    const r = item as Record<string, unknown>;

    // Normalize here (not only at the callers): direct API callers send raw
    // full-width tickers that the UI path had already normalized, so judging
    // the raw text produced a second, stricter boundary (HTTP 400) for the
    // same value the UI accepted.
    const ticker = typeof r.ticker === "string" ? normalizeTicker(r.ticker) : "";
    if (!isValidTicker(ticker)) {
      return { ok: false, error: "Invalid basket item: ticker" };
    }
    if (seen.has(ticker)) {
      return { ok: false, error: `Duplicate ticker in basket: ${ticker}` };
    }
    seen.add(ticker);

    if (
      typeof r.name !== "string" ||
      r.name.trim().length === 0 ||
      r.name.trim().length > MAX_STOCK_NAME_LENGTH
    ) {
      return { ok: false, error: "Invalid basket item: name" };
    }

    const theme = typeof r.theme === "string" ? r.theme.trim() : "";
    if (options.requireTheme) {
      // "Requires a theme" must not be satisfied by an empty label: an
      // all-whitespace theme is not a theme and used to pass here while a
      // missing one was rejected.
      if (!theme || theme.length > MAX_THEME_LENGTH) {
        return { ok: false, error: "Invalid basket item: theme" };
      }
    } else if (r.theme !== undefined && (typeof r.theme !== "string" || theme.length > MAX_THEME_LENGTH)) {
      return { ok: false, error: "Invalid basket item: theme" };
    }

    if (!isValidWeight(r.weight)) {
      return { ok: false, error: "Invalid basket item: weight must be > 0 and <= 100" };
    }

    basket.push({
      ticker,
      name: r.name.trim(),
      theme: theme || "カスタム",
      weight: r.weight,
    });
  }

  return { ok: true, basket };
}

/**
 * Read a JSON body from a fetch Response, returning `null` when the body is
 * not valid JSON.
 *
 * Several callers await `res.json()` on the success path without guarding it
 * (`useCalculation`, `useSimulation`, `useIndices`). When a proxy or an error
 * page answers HTTP 200 with HTML, that threw a raw `SyntaxError` whose
 * message ("Unexpected token '<' …") reached the user or, worse, skipped the
 * graceful fallback the surrounding code had prepared. This helper is the one
 * place that decision is made: a non-JSON body is a failed response, not an
 * exception. A `FetchTimeoutError` is the one exception it rethrows: that is
 * the caller's deadline path, not a malformed body.
 *
 * Like the rest of this module it must stay free of browser/Node specific
 * imports: the Worker typecheck compiles this file too, and `Response` exists
 * in both runtime type worlds.
 */
/**
 * Parse a JSON text body without throwing on a non-JSON body.
 *
 * 「非 JSON 本文 (HTML のエラーページや空ボディ) は例外にせず null」という規約の
 * 唯一の実装。本文テキストを既に手にしている呼び出し側 (useBenchmark の 304
 * リトライ経路など) も、このヘルパーを通して同じ規約に従う。
 */
export function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export async function readJsonBody<T = unknown>(res: Response): Promise<T | null> {
  let text: string;
  try {
    text = await res.text();
  } catch (error) {
    // A deadline is not a malformed body: the caller's timeout branch must
    // run instead of the graceful "empty/non-JSON response" fallback. The
    // lifecycle wrapper throws this marker when a stalled body reaches the
    // deadline, and the reader must preserve it.
    if (isFetchTimeoutError(error)) throw error;
    return null;
  }
  return parseJsonText(text) as T | null;
}

/**
 * Whether a parsed JSON value is a plain object record.
 *
 * Response bodies are untrusted (proxies and error pages answer 200 with
 * HTML, which `readJsonBody` already maps to `null`, but a JSON array or
 * primitive is still valid JSON). Narrowing through this predicate keeps
 * callers from casting `res.json()` straight to `Record<string, unknown>`.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Whether a parsed response body carries a usable string `error` field.
 *
 * The Worker answers failures as `{ error: string, ... }` (sometimes with
 * extra fields such as `ok`, `locked` or `remainingSeconds`), while proxies
 * and error pages answer with HTML or empty bodies. Narrowing the parsed body
 * through this predicate keeps every caller from casting `res.json()` straight
 * to `Record<string, unknown>` and reading `.error` off whatever came back.
 */
export function isApiErrorBody(value: unknown): value is { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const error = (value as Record<string, unknown>).error;
  return typeof error === "string";
}

const DAYS_PER_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/** Whether `year` is a leap year in the proleptic Gregorian calendar. */
export function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/**
 * Number of days in a Gregorian month, or 0 for a month outside 1-12.
 *
 * Pure arithmetic instead of `new Date(Date.UTC(year, month, 0))`: `Date.UTC`
 * remaps years 0-99 to 1900-1999, so the `Date` trick reports 29 days for
 * February in those years even when the year is not a leap year. The Worker and
 * the browser must agree on the calendar for every `YYYY-MM-DD` they accept.
 */
export function daysInMonth(year: number, month: number): number {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return 0;
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return DAYS_PER_MONTH[month - 1];
}

/**
 * Whether `value` is a `YYYY-MM-DD` string that names a real calendar date.
 *
 * A shape-only `/^\d{4}-\d{2}-\d{2}$/` test, which the boundaries used to apply
 * directly, accepted `2024-02-30` and `2024-13-01`: the point survived and was
 * plotted at a date the calendar does not contain (rolling over into the next
 * month on the chart). Price dates are stored as calendar dates, so the shape
 * test alone is not a contract; a caller that means "a trading date" must use
 * this predicate, and the Worker and the browser share it.
 */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const month = Number(match[2]);
  const day = Number(match[3]);
  return day >= 1 && day <= daysInMonth(Number(match[1]), month);
}

/**
 * Whether one entry of a stored price series is usable.
 *
 * The rule is shared by the Worker (when it reads D1 rows) and the browser
 * (when it reads a calculation response): a point without a real calendar
 * date or with a non-positive, non-finite close is not market data and must
 * not reach the chart or the index calculation.
 */
export function isPricePoint(value: unknown): value is PricePoint {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const point = value as Record<string, unknown>;
  return (
    isCalendarDate(point.date) &&
    typeof point.close === "number" &&
    Number.isFinite(point.close) &&
    point.close > 0 &&
    (point.volume === undefined ||
      (typeof point.volume === "number" && Number.isFinite(point.volume) && point.volume >= 0))
  );
}

/**
 * Validate and canonicalize a stored price series.
 *
 * Duplicate dates keep the last entry and the result is sorted ascending, so
 * downstream code can rely on date order instead of re-checking each point.
 * Invalid entries are dropped rather than allowed to poison the calculation.
 */
export function sanitizePriceSeries(value: unknown): PricePoint[] {
  if (!Array.isArray(value)) return [];
  const byDate = new Map<string, PricePoint>();
  for (const point of value) {
    if (!isPricePoint(point)) continue;
    byDate.set(point.date, {
      date: point.date,
      close: point.close,
      ...(typeof point.volume === "number" ? { volume: point.volume } : {}),
    });
  }
  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Validate a calculated index series (`/api/calculate.series`).
 *
 * Calculated points carry the index value in both `value` and `close`, but
 * older payloads may carry only one of them. A point is usable when the date
 * is valid and at least one of the two numbers is finite and positive.
 */
export function sanitizeIndexSeries(value: unknown): PricePoint[] {
  if (!Array.isArray(value)) return [];
  const byDate = new Map<string, PricePoint>();
  for (const point of value) {
    if (!point || typeof point !== "object" || Array.isArray(point)) continue;
    const entry = point as Record<string, unknown>;
    const date = isCalendarDate(entry.date) ? entry.date : "";
    if (!date) continue;
    const close =
      typeof entry.close === "number" && Number.isFinite(entry.close) && entry.close > 0
        ? entry.close
        : undefined;
    const indexValue =
      typeof entry.value === "number" && Number.isFinite(entry.value) && entry.value > 0
        ? entry.value
        : undefined;
    const fallback = close ?? indexValue;
    if (fallback === undefined) continue;
    byDate.set(date, {
      date,
      close: fallback,
      ...(indexValue !== undefined ? { value: indexValue } : {}),
      ...(typeof entry.volume === "number" &&
      Number.isFinite(entry.volume) &&
      entry.volume >= 0
        ? { volume: entry.volume }
        : {}),
    });
  }
  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Validate `/api/calculate.stockUniverse`.
 *
 * The hook used to store whatever array the server returned, so a single
 * `null` entry (or an entry without a ticker) made `calculateStockDetails`
 * throw during render and crashed the dashboard. Entries are now validated
 * one by one; malformed entries are dropped and a missing display field gets
 * a safe default. An empty series is kept on purpose: it is how the Worker
 * reports a ticker with no cached prices, which the coverage warnings must
 * still disclose.
 */
export function sanitizeStockUniverse(value: unknown): StockSeries[] {
  if (!Array.isArray(value)) return [];
  const universe: StockSeries[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const stock = item as Record<string, unknown>;
    const ticker = typeof stock.ticker === "string" ? normalizeTicker(stock.ticker) : "";
    if (!isValidTicker(ticker)) continue;
    const series = sanitizePriceSeries(stock.series);
    const latestPrice =
      typeof stock.latestPrice === "number" &&
      Number.isFinite(stock.latestPrice) &&
      stock.latestPrice >= 0
        ? stock.latestPrice
        : (series[series.length - 1]?.close ?? 0);
    universe.push({
      ticker,
      name: typeof stock.name === "string" ? stock.name : "",
      theme: typeof stock.theme === "string" ? stock.theme : "",
      sector: typeof stock.sector === "string" ? stock.sector : "",
      latestPrice,
      series,
      ...(typeof stock.isDemoData === "boolean" ? { isDemoData: stock.isDemoData } : {}),
    });
  }
  return universe;
}

/** The validated payload of `POST /api/calculate` the hooks consume. */
export interface CalculateResponse {
  series: PricePoint[];
  stockUniverse: StockSeries[];
}

/**
 * Validate a `/api/calculate` response body before a client consumes it.
 *
 * HTTP 200 does not make the body the contract's object: proxies and SPA
 * fallbacks answer 200 with HTML (already mapped to null by `readJsonBody`),
 * but a JSON array or primitive is still valid JSON. Every caller reads
 * `series` / `stockUniverse` off the parsed value; without this guard an array
 * body silently produced an empty series/universe that the dashboard rendered
 * as "no data" and the preview replaced with demo values without a reason.
 * A body that is not a record carrying at least one of the two response keys
 * is not a calculate response and yields null so the caller reports it.
 */
export function parseCalculateResponse(value: unknown): CalculateResponse | null {
  if (!isRecord(value)) return null;
  if (!("series" in value) && !("stockUniverse" in value)) return null;
  return {
    series: sanitizeIndexSeries(value.series),
    stockUniverse: sanitizeStockUniverse(value.stockUniverse),
  };
}

/**
 * Extract the displayable `error` message from an already-parsed body.
 *
 * The pure, synchronous half of the error pipeline: a body that carries no
 * usable string `error` yields `fallback`. The status-suffixed variant for
 * privileged calls lives in `src/lib/auth.ts` (`readApiErrorMessage`) and
 * delegates to this predicate, so the "what counts as an error body" rule is
 * stated once.
 */
export function extractApiErrorMessage(body: unknown, fallback: string): string {
  if (isApiErrorBody(body)) {
    const message = body.error.trim();
    if (message) return message;
  }
  return fallback;
}

/**
 * Read the `error` message of a failed API response, single-sourced.
 *
 * Every failure path used to do `(await res.json().catch(() => ({})))` and
 * then read `.error` off an unchecked cast, so a non-JSON body produced an
 * empty object and the real fallback message handling was duplicated at each
 * call site. A body that is not JSON, or that carries no string `error`,
 * yields `fallback` — the caller states its context message once.
 */
export async function readResponseErrorMessage(res: Response, fallback: string): Promise<string> {
  const body = await readJsonBody<unknown>(res);
  return extractApiErrorMessage(body, fallback);
}

/**
 * Shown when the request never reached the server (DNS, offline, refused,
 * or an opaque CORS rejection such as LAN testing against a loopback-only
 * origin). `fetch()` reports all of these as a `TypeError` with no status,
 * so without a marker they were indistinguishable from a server failure and
 * the raw English browser text ("Failed to fetch") reached the UI.
 */
export const NETWORK_UNREACHABLE_MESSAGE =
  "サーバーに接続できませんでした。ネットワーク接続を確認して再試行してください。";

/**
 * Marker for a `fetch()` rejection, thrown only around the `fetch()` call.
 *
 * Scoping matters: a `TypeError` raised later (a genuine bug in response
 * handling) must keep its own message instead of being mislabeled as a
 * network failure, so callers wrap just the transport, never the parsing.
 * The original rejection rides along as `cause` for diagnostics.
 */
export class FetchNetworkError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(NETWORK_UNREACHABLE_MESSAGE, options);
    this.name = "FetchNetworkError";
  }
}

/** Shown when the request was still pending at the deadline. */
export const REQUEST_TIMEOUT_MESSAGE =
  "サーバーからの応答がタイムアウトしました。しばらくしてから再試行してください。";

/**
 * Deadline used by the endpoints that declare one.
 *
 * The helper itself has no deadline unless a caller passes one: imposing a
 * default here would silently cap endpoints that never had a deadline (e.g.
 * a calculate request over a large basket) and change their behaviour.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 8000;

/**
 * Deadline for administrator reads and mutations.
 *
 * Account creation/update may run bounded PBKDF2 collision checks in the
 * Worker, so it needs more time than a metadata GET. The value is explicit
 * because {@link fetchWithNetworkMark} has no default deadline: a request that
 * is not given a budget can hang its view forever.
 */
export const ADMIN_REQUEST_TIMEOUT_MS = 20_000;

/**
 * Deadline for `POST /api/calculate`.
 *
 * Calculating an index over a large basket legitimately takes longer than a
 * metadata GET, but it still needs a bound: without one, a stalled Worker left
 * the dashboard and the builder preview in their loading state forever, with a
 * reload as the only recovery. Chosen to give a large basket room to finish
 * while still releasing the UI from an indefinitely stalled request.
 */
export const CALCULATION_REQUEST_TIMEOUT_MS = 30_000;

/** Marker for a request aborted by the client's own deadline. */
export class FetchTimeoutError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(REQUEST_TIMEOUT_MESSAGE, options);
    this.name = "FetchTimeoutError";
  }
}

/** Whether `error` is the client-side deadline marker. */
export function isFetchTimeoutError(error: unknown): error is FetchTimeoutError {
  return error instanceof FetchTimeoutError;
}

/** `RequestInit` plus the deadline enforced by {@link fetchWithNetworkMark}. */
export interface ApiRequestInit extends RequestInit {
  /**
   * Deadline in milliseconds. Omitted or `0` means no deadline — callers opt
   * in with {@link DEFAULT_REQUEST_TIMEOUT_MS} or their own budget.
   */
  timeoutMs?: number;
}

/** Body readers whose work is covered by the request deadline. */
type BodyReader = "json" | "text" | "arrayBuffer" | "blob" | "formData";

interface ResponseLifecycle {
  timedOut: () => boolean;
  timeoutPromise: Promise<never> | null;
  abortPromise: Promise<never> | null;
  release: () => void;
}

const BODY_READERS = new Set<PropertyKey>([
  "json",
  "text",
  "arrayBuffer",
  "blob",
  "formData",
]);
const responseLifecycles = new WeakMap<Response, ResponseLifecycle>();

/**
 * Release a response whose body the caller will not read.
 *
 * A discarded error/304 response must not keep the request timer or the
 * caller's abort listener alive until the deadline. Calling this on a raw
 * response (or twice) is a no-op.
 */
export function releaseResponse(res: Response): void {
  const lifecycle = responseLifecycles.get(res);
  if (!lifecycle) return;
  lifecycle.release();
  responseLifecycles.delete(res);
}

/**
 * Run one body reader under the same deadline as the transport.
 *
 * `fetch()` settling means the headers arrived, not that the whole request is
 * over: a body can stall while `res.json()`/`res.text()` waits. Racing the
 * reader against the lifecycle promises keeps the deadline effective through
 * consumption, and the `finally` clears the timer and caller listener on
 * success, parse failure, abort and deadline alike.
 */
async function readResponseBody(
  target: Response,
  reader: BodyReader,
  args: unknown[],
  lifecycle: ResponseLifecycle,
): Promise<unknown> {
  const read = () =>
    (target[reader] as (...params: unknown[]) => Promise<unknown>).apply(target, args);

  try {
    const readers: Promise<unknown>[] = [read()];
    if (lifecycle.timeoutPromise) readers.push(lifecycle.timeoutPromise);
    if (lifecycle.abortPromise) readers.push(lifecycle.abortPromise);
    return await Promise.race(readers);
  } catch (error) {
    if (lifecycle.timedOut()) {
      if (error instanceof FetchTimeoutError) throw error;
      throw new FetchTimeoutError({ cause: error });
    }
    throw error;
  } finally {
    lifecycle.release();
  }
}

function wrapResponseLifecycle(res: Response, lifecycle: ResponseLifecycle): Response {
  const proxy = new Proxy(res, {
    get(target, property) {
      if (BODY_READERS.has(property)) {
        return (...args: unknown[]) =>
          readResponseBody(target, property as BodyReader, args, lifecycle);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  responseLifecycles.set(proxy, lifecycle);
  return proxy;
}

/**
 * The single client request entry point: timeout, caller abort, and transport
 * error classification all live here.
 *
 * A rejection from `fetch()` (DNS, offline, refused, opaque CORS) carries no
 * status, so callers must not sniff `err.message` (browser-locale English,
 * brittle); it is marked as `FetchNetworkError`. A caller abort (unmount or a
 * superseded request) rethrows untouched so those paths keep their silence.
 * The helper's own deadline is a distinct `FetchTimeoutError` so a caller can
 * decide between the endpoint's timeout UI and a generic network message.
 * Status checks and payload validation stay outside; the returned response's
 * body readers are wrapped only to keep the deadline, not to interpret their
 * content.
 *
 * The deadline and the caller listener stay installed after the headers and
 * until the response body settles; a caller that will not read the body must
 * call {@link releaseResponse}. This is what makes a stalled `res.json()`
 * behave like a stalled connection instead of escaping the deadline.
 */
export async function fetchWithNetworkMark(
  input: RequestInfo | URL,
  init: ApiRequestInit = {},
): Promise<Response> {
  const { timeoutMs = 0, signal, ...requestInit } = init;
  const controller = new AbortController();
  let timedOut = false;
  let released = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Held in objects because the Promise executor assigns them from a
  // callback; a bare `let` is narrowed to `null` by the compiler's control
  // flow even though the executor runs synchronously.
  const timeoutControl: { reject: ((reason: FetchTimeoutError) => void) | null } = {
    reject: null,
  };
  const abortControl: { reject: ((reason: unknown) => void) | null } = { reject: null };

  const timeoutPromise =
    timeoutMs > 0
      ? new Promise<never>((_, reject) => {
          timeoutControl.reject = reject;
        })
      : null;
  // A rejection is observed by readResponseBody only when a body is read. The
  // no-op handler keeps a timed-out abandoned response from becoming an
  // unhandled rejection at the module level.
  timeoutPromise?.catch(() => {});

  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        abortControl.reject = reject;
      })
    : null;
  abortPromise?.catch(() => {});

  function release(): void {
    if (released) return;
    released = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    signal?.removeEventListener("abort", abortFromCaller);
  }

  function abortFromCaller(): void {
    controller.abort();
    abortControl.reject?.(new DOMException("The operation was aborted.", "AbortError"));
    release();
  }

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      timeoutControl.reject?.(new FetchTimeoutError());
      release();
    }, timeoutMs);
  }

  if (signal) {
    if (signal.aborted) {
      controller.abort();
      abortControl.reject?.(new DOMException("The operation was aborted.", "AbortError"));
      release();
    } else {
      signal.addEventListener("abort", abortFromCaller, { once: true });
    }
  }

  let response: Response;
  try {
    response = await fetch(input, { ...requestInit, signal: controller.signal });
  } catch (fetchErr) {
    release();
    if (timedOut) throw new FetchTimeoutError({ cause: fetchErr });
    if (signal?.aborted) throw fetchErr;
    if (fetchErr instanceof DOMException && fetchErr.name === "AbortError") throw fetchErr;
    throw new FetchNetworkError({ cause: fetchErr });
  }

  if (timedOut) {
    release();
    throw new FetchTimeoutError();
  }

  // A body-less response (204/304) has no consumption window left, and a
  // request with neither a deadline nor a caller listener owns no resources.
  if (response.body === null || (!timeoutPromise && !abortPromise)) {
    release();
    return response;
  }

  return wrapResponseLifecycle(response, {
    timedOut: () => timedOut,
    timeoutPromise,
    abortPromise,
    release,
  });
}
