/**
 * Portfolio & Watchlist Storage Engine
 * 実保有株式の損益計算、アセットアロケーション、およびオリジナル指数化連携
 */

import { getStockFundamentals, isMacroAsset } from "./marketDataService";
import { isValidTicker } from "./apiContract";
import { safeRandomId } from "./randomId";
import { getStockCurrency } from "./currency";
import { allocateIntegerWeights } from "./weights";
import { normalizeTicker } from "./yahooSymbol";
import { jstDateString } from "./marketCache";
import { DEFAULT_USD_JPY_RATE } from "../data/marketConstants";
import type { BasketItem } from "../types";

export interface PortfolioPosition {
  id: string;
  ticker: string;
  name: string;
  shares: number; // 保有株数
  averageCost: number; // 取得単価
  currentPrice?: number;
  acquiredAt?: string;
  notes?: string;
}

/**
 * 取得日として記録する当日の暦日 (YYYY-MM-DD, JST)。
 * `new Date().toISOString().split("T")[0]` は UTC 暦日を返すため、
 * JST の早朝 (00:00-08:59) に追加したポジションが前日付で記録される。
 *
 * 暦日の計算は `src/lib/marketCache` の `jstDateString` に一本化している。
 * Worker のスナップショット日付も同じ関数を使うため、画面・保存データ・
 * サーバ応答が別の暦日を指すことはない。
 */
export function todayJstDateString(): string {
  return jstDateString();
}

export interface PositionCalculation extends PortfolioPosition {
  currentPrice: number;
  marketValue: number; // 評価額
  totalCost: number; // 取得総額
  unrealizedProfit: number; // 含み損益 (円)
  unrealizedProfitPercent: number; // 含み損益率 (%)
  dailyChange: number; // 前日比損益
  weightPercent: number; // ポートフォリオ内構成比率 (%)
  annualDividend: number; // 年間予想配当金
  currency?: string;
  fxRate?: number;
  marketValueJpy?: number;
  totalCostJpy?: number;
  dailyChangeJpy?: number;
  annualDividendJpy?: number;
  theme: string;
  sector: string;
  isDemoData?: boolean;
}

export interface PortfolioSummary {
  totalMarketValue: number; // 総評価額
  totalCost: number; // 総取得額
  totalProfit: number; // トータル含み損益
  totalProfitPercent: number; // トータル損益率 (%)
  dailyTotalChange: number; // 本日前日比損益
  totalAnnualDividend: number; // 年間配当金合計
  dividendYield: number; // ポートフォリオ配当利回り (%)
  positions: PositionCalculation[];
}

export const STORAGE_KEY_PORTFOLIO = "indexforge_user_portfolio_positions";
export const STORAGE_KEY_WATCHLIST = "indexforge_user_watchlist";

/**
 * Read the raw persisted JSON of a list.
 *
 * The auto-save path compares the content it is about to write with the
 * content that is already stored. Writing an identical payload is a no-op
 * that still fires a `storage` event in the other tabs, which would start a
 * cross-tab write loop.
 */
export function readPersistedJson(key: string): string | null {
  const storage = getLocalStorage();
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

// Default preset positions for first-time user preview
const DEFAULT_PRESET_POSITIONS: PortfolioPosition[] = [
  {
    id: "pos-1",
    ticker: "7203",
    name: "トヨタ自動車",
    shares: 200,
    averageCost: 2450,
  },
  {
    id: "pos-2",
    ticker: "8035",
    name: "東京エレクトロン",
    shares: 50,
    averageCost: 23800,
  },
  {
    id: "pos-3",
    ticker: "8306",
    name: "三菱UFJ FG",
    shares: 500,
    averageCost: 1250,
  },
  {
    id: "pos-4",
    ticker: "8058",
    name: "三菱商事",
    shares: 300,
    averageCost: 2680,
  },
];

const DEFAULT_PRESET_WATCHLIST: string[] = ["6857", "6920", "9984", "NVDA", "AAPL"];

/**
 * The browser's local storage, or `null` when it is unavailable.
 *
 * The `localStorage` *getter* itself throws when storage is blocked (Safari
 * private mode, blocked cookies, sandboxed iframe). Reading it outside a
 * `try` let that `SecurityError` escape from the lazy `useState` initialiser
 * of the portfolio page and took the whole application down, so this accessor
 * must never throw.
 */
function getLocalStorage(): Storage | null {
  try {
    if (typeof globalThis === "undefined" || !("localStorage" in globalThis)) return null;
    return (globalThis as unknown as { localStorage: Storage }).localStorage;
  } catch {
    return null;
  }
}

/**
 * Mints position ids. Deliberately not exported: the only way to obtain a
 * position is `createPortfolioPosition`, so no call site can derive an id
 * from a value that repeats (a millisecond timestamp, a ticker, or a share
 * count).
 *
 * The randomness (64 bits) is the uniqueness mechanism — not the timestamp
 * and not a counter. The previous `Date.now()+counter` scheme reset its
 * counter on every reload, so two identical lots added in the same
 * millisecond after a reload collided: duplicate React keys and a delete
 * that removed both lots. Two lots of the same ticker with the same share
 * count are a normal portfolio shape, so the id must not be derived from
 * those two fields alone.
 */
function createPortfolioPositionId(ticker: string, shares: number): string {
  return `pos-${ticker}-${shares}-${safeRandomId(8)}`;
}

export interface NewPortfolioPosition {
  ticker: string;
  name?: string;
  shares: number;
  averageCost: number;
  acquiredAt?: string;
  notes?: string;
}

/** Single constructor for a position; the id is the only externally supplied part. */
function buildPortfolioPosition(
  fields: NewPortfolioPosition & { name: string },
  id: string,
): PortfolioPosition {
  const position: PortfolioPosition = {
    id,
    ticker: fields.ticker,
    name: fields.name,
    shares: fields.shares,
    averageCost: fields.averageCost,
  };
  if (fields.acquiredAt) position.acquiredAt = fields.acquiredAt;
  if (fields.notes) position.notes = fields.notes;
  return position;
}

/**
 * Creates a new portfolio position with a unique id.
 *
 * Callers supply the economic fields only. This is the single owner of
 * position identity, so two positions added within the same millisecond (or
 * two identical lots) cannot collide.
 */
export function createPortfolioPosition(input: NewPortfolioPosition): PortfolioPosition {
  const ticker = normalizeTicker(input.ticker);
  const name = input.name?.trim() || ticker;
  return buildPortfolioPosition(
    {
      ticker,
      name,
      shares: input.shares,
      averageCost: input.averageCost,
      acquiredAt: input.acquiredAt,
      notes: input.notes,
    },
    createPortfolioPositionId(ticker, input.shares),
  );
}

/**
 * Validates one stored position. localStorage content can be stale or
 * hand-edited, and an unvalidated array reaches `.shares`/`.averageCost`
 * arithmetic in the summary, so malformed entries are dropped here instead
 * of crashing the portfolio page.
 */
function sanitizePosition(raw: unknown): PortfolioPosition | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;

  const ticker = typeof record.ticker === "string" ? normalizeTicker(record.ticker) : "";
  if (!isValidTicker(ticker)) return null;

  // JSON numbers only: `Number(value)` also coerces booleans (`true` -> 1),
  // single-element arrays (`[100]` -> 100) and numeric strings. Persisted
  // positions are written by this module as numbers, so accepting those forms
  // would turn a hand-edited/corrupt row into a fabricated holding instead of
  // dropping it at the load boundary.
  const shares = record.shares;
  const averageCost = record.averageCost;
  if (typeof shares !== "number" || !Number.isFinite(shares) || shares <= 0) return null;
  if (typeof averageCost !== "number" || !Number.isFinite(averageCost) || averageCost <= 0) {
    return null;
  }

  const id =
    typeof record.id === "string" && record.id.trim()
      ? record.id.trim()
      : createPortfolioPositionId(ticker, shares);
  const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : ticker;

  return buildPortfolioPosition(
    {
      ticker,
      name,
      shares,
      averageCost,
      acquiredAt: typeof record.acquiredAt === "string" ? record.acquiredAt.trim() || undefined : undefined,
      notes: typeof record.notes === "string" ? record.notes.trim() || undefined : undefined,
    },
    id,
  );
}

/**
 * Upper bound for random id repair. A deterministic or broken id source must
 * not turn loading the portfolio into an infinite loop; after this many
 * collisions the repair falls back to a suffix on the stored id.
 */
const MAX_POSITION_ID_REPAIR_ATTEMPTS = 8;

/**
 * Sanitize a persisted position list and repair duplicate ids.
 *
 * Legacy data (the old timestamp+counter id scheme) can contain two positions
 * with the same id. React treats duplicate keys as one list identity and
 * `filter(p => p.id !== id)` deletes both lots, so the load boundary must make
 * ids unique just like it already does for missing ids.
 *
 * Random minting is attempted a bounded number of times. If the generator is
 * deterministic and keeps returning a seen id, the fallback is
 * `${storedId}-2`, `${storedId}-3`, ... — deterministic, based only on the
 * finite set of ids already loaded, so it cannot loop forever.
 */
function sanitizeStoredPositions(parsed: unknown[]): PortfolioPosition[] {
  const seenIds = new Set<string>();
  const positions: PortfolioPosition[] = [];
  for (const raw of parsed) {
    const position = sanitizePosition(raw);
    if (!position) continue;
    let id = position.id;
    let attempts = 0;
    while (seenIds.has(id) && attempts < MAX_POSITION_ID_REPAIR_ATTEMPTS) {
      id = createPortfolioPositionId(position.ticker, position.shares);
      attempts += 1;
    }
    if (seenIds.has(id)) {
      let suffix = 2;
      let fallback = `${position.id}-${suffix}`;
      while (seenIds.has(fallback)) {
        suffix += 1;
        fallback = `${position.id}-${suffix}`;
      }
      id = fallback;
    }
    seenIds.add(id);
    positions.push(id === position.id ? position : { ...position, id });
  }
  return positions;
}

/** Normalizes a raw watchlist array to unique, non-empty ticker strings. */
export function sanitizeWatchlist(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const ticker = normalizeTicker(entry);
    if (!isValidTicker(ticker) || seen.has(ticker)) continue;
    seen.add(ticker);
    result.push(ticker);
  }
  return result;
}

/**
 * True when the user has a persisted portfolio. The preset list returned by
 * loadPortfolioPositions() is a first-visit preview; callers must not write it
 * back to storage before the user actually edits the list, or the preview
 * silently becomes real (fake holdings in P&L, weights and index conversion).
 */
export function hasPersistedPortfolio(): boolean {
  const storage = getLocalStorage();
  if (!storage) return false;
  try {
    return storage.getItem(STORAGE_KEY_PORTFOLIO) !== null;
  } catch {
    return false;
  }
}

/** Same as hasPersistedPortfolio, for the watchlist key. */
export function hasPersistedWatchlist(): boolean {
  const storage = getLocalStorage();
  if (!storage) return false;
  try {
    return storage.getItem(STORAGE_KEY_WATCHLIST) !== null;
  } catch {
    return false;
  }
}

// Load positions from localStorage
export function loadPortfolioPositions(): PortfolioPosition[] {
  const storage = getLocalStorage();
  if (!storage) return DEFAULT_PRESET_POSITIONS;
  try {
    const raw = storage.getItem(STORAGE_KEY_PORTFOLIO);
    if (raw !== null) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        // An explicit empty list is an intended user action (cleared positions).
        if (parsed.length === 0) return [];

        const positions = sanitizeStoredPositions(parsed);
        // A fully corrupt non-empty list falls back to presets.
        if (positions.length > 0) return positions;
      }
    }
  } catch {
    // Ignore storage parse error
  }
  return DEFAULT_PRESET_POSITIONS;
}

/**
 * 直近の保存失敗を自動保存 effect へ渡すためのモジュール内フラグ。
 * 保存ヘルパーは boolean を返すが、PortfolioManagerPage の自動保存 effect は
 * 既存の文言テストにより `savePortfolioPositions(positions);` という生の呼び出しを
 * if ブロック先頭に置く必要があるため、直後の consumeSaveFailure() で成否を受け取る。
 * 各 save 関数は成功時に必ず false へ戻すので、consume は直前の自分の保存結果だけを観測する。
 */
let lastSaveFailed = false;

/** 直近の保存失敗フラグを取得してクリアする。save 直後に必ず呼ぶこと。 */
export function consumeSaveFailure(): boolean {
  const failed = lastSaveFailed;
  lastSaveFailed = false;
  return failed;
}

// Save positions to localStorage. The payload is sanitized through the same
// boundary the load path uses: writing a row verbatim (e.g. `shares: NaN`,
// which JSON.stringify turns into `null`) would report success and then drop
// the holding silently on the next load.
export function savePortfolioPositions(positions: PortfolioPosition[]): boolean {
  const storage = getLocalStorage();
  if (!storage) {
    lastSaveFailed = true;
    return false;
  }
  const sanitized = sanitizeStoredPositions(positions);
  try {
    storage.setItem(STORAGE_KEY_PORTFOLIO, JSON.stringify(sanitized));
    // A dropped *or repaired* row (duplicate/missing id rewritten by the
    // sanitizer) means the persisted shape differs from what the caller
    // holds, so the id-based post-write verification would compare against
    // the wrong id. Report it as a failure instead of claiming success.
    lastSaveFailed =
      sanitized.length !== positions.length ||
      sanitized.some((position, index) => position.id !== positions[index]?.id);
    return !lastSaveFailed;
  } catch {
    lastSaveFailed = true;
    return false;
  }
}

/**
 * Reads only what the user has actually persisted, with no preset fallback.
 * Used by the write paths: `loadPortfolioPositions()` returns the demo preset
 * list when nothing is stored yet, and persisting that list on the first
 * addition would silently inject holdings the user never entered (they would
 * then appear in P&L, weights and the portfolio→index conversion).
 */
function parsePersistedPositions(raw: string | null): PortfolioPosition[] {
  if (raw === null) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return sanitizeStoredPositions(parsed);
    }
  } catch {
    // Ignore storage parse error
  }
  return [];
}

/** Same as parsePersistedPositions, for the watchlist key. */
function parsePersistedWatchlist(raw: string | null): string[] {
  if (raw === null) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return sanitizeWatchlist(parsed);
    }
  } catch {
    // Ignore storage parse error
  }
  return [];
}

/**
 * Number of read-modify-write attempts for the "add" helpers.
 *
 * Two tabs can append between this tab's read and its write. localStorage has
 * no compare-and-swap, so the write is re-read and retried once; a second
 * concurrent write landing inside that window is rare enough to accept.
 */
const MAX_ADD_ATTEMPTS = 2;

/**
 * Appends a position to the portfolio. Returns `true` when successful.
 *
 * DATA-23: the list is re-read immediately before the write and the new entry
 * is merged by id, so a concurrent tab's addition is not lost. A changed
 * storage value (or a write that was clobbered) triggers one retry.
 */
export function addPortfolioPosition(position: NewPortfolioPosition): boolean {
  const sanitized = sanitizePosition(createPortfolioPosition(position));
  if (!sanitized) return false;

  for (let attempt = 0; attempt < MAX_ADD_ATTEMPTS; attempt++) {
    const before = readPersistedJson(STORAGE_KEY_PORTFOLIO);
    const current = parsePersistedPositions(before);
    if (current.some((existing) => existing.id === sanitized.id)) return true;

    // Re-read right before writing: another tab may have appended while this
    // one was parsing, in which case the write must be based on that value.
    if (readPersistedJson(STORAGE_KEY_PORTFOLIO) !== before) continue;

    if (!savePortfolioPositions([...current, sanitized])) return false;

    // Verify the entry survived: if a concurrent tab wrote after us, merge onto
    // its value instead of silently losing either addition.
    const persisted = parsePersistedPositions(readPersistedJson(STORAGE_KEY_PORTFOLIO));
    if (persisted.some((existing) => existing.id === sanitized.id)) return true;
  }

  lastSaveFailed = true;
  return false;
}

// Load watchlist from localStorage
export function loadWatchlist(): string[] {
  const storage = getLocalStorage();
  if (!storage) return DEFAULT_PRESET_WATCHLIST;
  try {
    const raw = storage.getItem(STORAGE_KEY_WATCHLIST);
    if (raw !== null) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        // An explicit empty list is an intended user action (cleared watchlist).
        if (parsed.length === 0) return [];

        const tickers = sanitizeWatchlist(parsed);
        // A fully corrupt non-empty list falls back to presets.
        if (tickers.length > 0) return tickers;
      }
    }
  } catch {
    // Ignore storage parse error
  }
  return DEFAULT_PRESET_WATCHLIST;
}

/** Why an `addWatchlistTickerDetailed` call did not change the list. */
export type AddWatchlistFailureReason = "invalid" | "exists" | "failed";

/** Outcome of an add, with enough detail to report the real reason. */
export type AddWatchlistResult =
  | { ok: true; ticker: string }
  | { ok: false; reason: AddWatchlistFailureReason };

/**
 * Appends a ticker to the watchlist and explains the outcome.
 *
 * The boolean wrapper below conflates "already present" with "storage
 * failed", which made the UI tell the user a quota/blocked-storage failure
 * was a duplicate registration. Callers that show a message use this variant
 * so each outcome has its own message.
 *
 * DATA-23: same merge-retry contract as addPortfolioPosition — the persisted
 * list is re-read immediately before the write and the ticker is merged by
 * value, so a concurrent tab's addition is not overwritten.
 */
export function addWatchlistTickerDetailed(ticker: string): AddWatchlistResult {
  const normalized = sanitizeWatchlist([ticker]);
  if (normalized.length === 0) return { ok: false, reason: "invalid" };
  const target = normalized[0];

  for (let attempt = 0; attempt < MAX_ADD_ATTEMPTS; attempt++) {
    const before = readPersistedJson(STORAGE_KEY_WATCHLIST);
    const watchlist = parsePersistedWatchlist(before);
    if (watchlist.includes(target)) return { ok: false, reason: "exists" };

    if (readPersistedJson(STORAGE_KEY_WATCHLIST) !== before) continue;

    if (!saveWatchlist([...watchlist, target])) return { ok: false, reason: "failed" };

    const persisted = parsePersistedWatchlist(readPersistedJson(STORAGE_KEY_WATCHLIST));
    if (persisted.includes(target)) return { ok: true, ticker: target };
  }

  lastSaveFailed = true;
  return { ok: false, reason: "failed" };
}

/**
 * Appends a ticker to the watchlist. Returns `true` when the list changed and
 * was saved, `false` when it was invalid, already present or storage failed.
 *
 * Use {@link addWatchlistTickerDetailed} when the caller needs to tell those
 * outcomes apart.
 */
export function addWatchlistTicker(ticker: string): boolean {
  return addWatchlistTickerDetailed(ticker).ok;
}

// Save watchlist to localStorage (same sanitization discipline as positions).
export function saveWatchlist(tickers: string[]): boolean {
  const storage = getLocalStorage();
  if (!storage) {
    lastSaveFailed = true;
    return false;
  }
  const sanitized = sanitizeWatchlist(tickers);
  try {
    storage.setItem(STORAGE_KEY_WATCHLIST, JSON.stringify(sanitized));
    lastSaveFailed =
      sanitized.length !== tickers.length ||
      sanitized.some((ticker, index) => ticker !== tickers[index]);
    return !lastSaveFailed;
  } catch {
    lastSaveFailed = true;
    return false;
  }
}

export interface PortfolioLiveQuote {
  price: number;
  change?: number;
  dps?: number | null;
  dividendYield?: number | null;
  name?: string;
  isDemoData?: boolean;
}

export interface PortfolioSummaryOptions {
  liveQuotes?:
    | Map<string, PortfolioLiveQuote>
    | ReadonlyMap<string, PortfolioLiveQuote>;
  quotesMap?:
    | Map<string, PortfolioLiveQuote>
    | ReadonlyMap<string, PortfolioLiveQuote>;
  usdJpyRate?: number;
}

// Calculate entire portfolio financials and breakdown
export function calculatePortfolioSummary(
  positions: PortfolioPosition[],
  optionsOrQuotes?:
    | PortfolioSummaryOptions
    | Map<string, PortfolioLiveQuote>
    | ReadonlyMap<string, PortfolioLiveQuote>
    | number,
  usdJpyRate?: number,
): PortfolioSummary {
  let quotesMap:
    | ReadonlyMap<string, PortfolioLiveQuote>
    | undefined;
  let effectiveUsdJpyRate = usdJpyRate;

  if (typeof optionsOrQuotes === "number") {
    effectiveUsdJpyRate = optionsOrQuotes;
    quotesMap = undefined;
  } else if (
    optionsOrQuotes &&
    typeof optionsOrQuotes === "object" &&
    !("get" in optionsOrQuotes) &&
    ("liveQuotes" in optionsOrQuotes || "quotesMap" in optionsOrQuotes || "usdJpyRate" in optionsOrQuotes)
  ) {
    quotesMap =
      optionsOrQuotes.liveQuotes ??
      (optionsOrQuotes as { quotesMap?: ReadonlyMap<string, PortfolioLiveQuote> }).quotesMap;
    effectiveUsdJpyRate = optionsOrQuotes.usdJpyRate ?? usdJpyRate;
  } else {
    quotesMap = optionsOrQuotes as ReadonlyMap<string, PortfolioLiveQuote> | undefined;
  }
  if (!positions || positions.length === 0) {
    return {
      totalMarketValue: 0,
      totalCost: 0,
      totalProfit: 0,
      totalProfitPercent: 0,
      dailyTotalChange: 0,
      totalAnnualDividend: 0,
      dividendYield: 0,
      positions: [],
    };
  }

  // 1. Calculate each position
  const enriched = positions.map((pos) => {
    const normTicker = normalizeTicker(pos.ticker);
    const live =
      quotesMap && typeof quotesMap.get === "function"
        ? quotesMap.get(normTicker) || quotesMap.get(pos.ticker.toUpperCase())
        : undefined;
    const fund = getStockFundamentals(normTicker);
    const curr = getStockCurrency(normTicker);
    const isUSD = curr === "$";
    const rawQuoteRate = quotesMap?.get?.("USDJPY=X")?.price;
    const fallbackRate =
      typeof rawQuoteRate === "number" && Number.isFinite(rawQuoteRate) && rawQuoteRate > 0
        ? rawQuoteRate
        : DEFAULT_USD_JPY_RATE;
    const validCustomRate =
      typeof effectiveUsdJpyRate === "number" &&
      Number.isFinite(effectiveUsdJpyRate) &&
      effectiveUsdJpyRate > 0
        ? effectiveUsdJpyRate
        : undefined;
    const fxRate = isUSD ? (validCustomRate ?? fallbackRate) : 1;

    const hasLiveQuote =
      typeof live?.price === "number" && Number.isFinite(live.price) && live.price > 0;
    const hasPersistedPrice =
      typeof pos.currentPrice === "number" &&
      Number.isFinite(pos.currentPrice) &&
      pos.currentPrice > 0;
    const currentPrice = hasLiveQuote
      ? (live?.price as number)
      : hasPersistedPrice
        ? (pos.currentPrice as number)
        : fund.price && Number.isFinite(fund.price) && fund.price > 0
          ? fund.price
          : pos.averageCost && Number.isFinite(pos.averageCost) && pos.averageCost > 0
            ? pos.averageCost
            : 0;
    const marketValue = isUSD
      ? Number((pos.shares * currentPrice).toFixed(2))
      : Math.round(pos.shares * currentPrice);
    const totalCost = isUSD
      ? Number((pos.shares * pos.averageCost).toFixed(2))
      : Math.round(pos.shares * pos.averageCost);
    const unrealizedProfit = isUSD
      ? Number((marketValue - totalCost).toFixed(2))
      : marketValue - totalCost;
    const unrealizedProfitPercent =
      totalCost > 0 ? Number(((unrealizedProfit / totalCost) * 100).toFixed(2)) : 0;
    // `change` and `dps` come from an untrusted quote map: a NaN/Infinity
    // would propagate into the per-position daily P&L and dividend totals
    // (the JPY totals coerce it to 0, hiding the corruption). Validate them
    // the same way as every other numeric quote field above.
    const liveChange = live?.change;
    const fallbackChange = Number.isFinite(fund.change) ? fund.change : 0;
    const change =
      typeof liveChange === "number" && Number.isFinite(liveChange) ? liveChange : fallbackChange;
    const dailyChange = isUSD
      ? Number((pos.shares * change).toFixed(2))
      : Math.round(pos.shares * change);
    const liveDps = live?.dps;
    const dps =
      typeof liveDps === "number" && Number.isFinite(liveDps)
        ? liveDps
        : live?.dividendYield === 0
          ? 0
          : typeof fund.dps === "number" && Number.isFinite(fund.dps)
            ? fund.dps
            : 0;
    const annualDividend = isUSD
      ? Number((pos.shares * dps).toFixed(2))
      : Math.round(pos.shares * dps);

    const marketValueJpy = Math.round(marketValue * fxRate) || 0;
    const totalCostJpy = Math.round(totalCost * fxRate) || 0;
    const dailyChangeJpy = Math.round(dailyChange * fxRate) || 0;
    const annualDividendJpy = Math.round(annualDividend * fxRate) || 0;

    // DATA-21: with neither a live quote nor a persisted currentPrice the
    // market value is built from a static anchor (KNOWN_STOCK_ANCHORS) or the
    // acquisition cost. That number must never read as live market data.
    const usedAnchorPrice = !hasLiveQuote && !hasPersistedPrice;
    // A live quote is real unless it explicitly says isDemoData: true. The
    // sanitized API row omits the flag (undefined) for live data, so testing
    // only `live?.isDemoData !== undefined` fell through to the static
    // baseline's isDemoData (true for unanchored tickers) and mislabeled live
    // holdings as reference values.
    const isDemoData = usedAnchorPrice
      ? true
      : live
        ? live.isDemoData === true
        : fund.isDemoData === true;

    return {
      ...pos,
      name: live?.name || fund.name,
      currency: curr,
      fxRate,
      currentPrice,
      marketValue,
      totalCost,
      unrealizedProfit,
      unrealizedProfitPercent,
      dailyChange,
      annualDividend,
      marketValueJpy,
      totalCostJpy,
      dailyChangeJpy,
      annualDividendJpy,
      theme: fund.theme,
      sector: fund.sector,
      isDemoData,
      weightPercent: 0, // will compute below
    };
  });

  // 2. Compute aggregate totals (converted to JPY base)
  const totalMarketValue = enriched.reduce((sum, p) => sum + (Number.isFinite(p.marketValueJpy) ? p.marketValueJpy : 0), 0);
  const totalCost = enriched.reduce((sum, p) => sum + (Number.isFinite(p.totalCostJpy) ? p.totalCostJpy : 0), 0);
  const totalProfit = totalMarketValue - totalCost;
  const totalProfitPercent =
    totalCost > 0 ? Number(((totalProfit / totalCost) * 100).toFixed(2)) : 0;
  const dailyTotalChange = enriched.reduce((sum, p) => sum + (Number.isFinite(p.dailyChangeJpy) ? p.dailyChangeJpy : 0), 0);
  const totalAnnualDividend = enriched.reduce((sum, p) => sum + (Number.isFinite(p.annualDividendJpy) ? p.annualDividendJpy : 0), 0);
  const dividendYield =
    totalMarketValue > 0 ? Number(((totalAnnualDividend / totalMarketValue) * 100).toFixed(2)) : 0;

  // 3. Normalize weights
  const finalPositions: PositionCalculation[] = enriched.map((p) => ({
    ...p,
    weightPercent:
      totalMarketValue > 0 ? Number(((p.marketValueJpy / totalMarketValue) * 100).toFixed(1)) : 0,
  }));

  return {
    totalMarketValue,
    totalCost,
    totalProfit,
    totalProfitPercent,
    dailyTotalChange,
    totalAnnualDividend,
    dividendYield,
    positions: finalPositions,
  };
}

/**
 * ★【キラー機能】保有株式ポートフォリオをオリジナル指数（CustomIndex）のBasketItem[]へ変換
 * 評価額比率に応じて比率（ウェイト%）を自動計算し、合計100%に正規化します。
 */
export function convertPortfolioToCustomIndexBasket(
  positions: PortfolioPosition[],
  usdJpyRate?: number,
): BasketItem[] {
  const summary = calculatePortfolioSummary(positions, undefined, usdJpyRate);
  if (summary.positions.length === 0) return [];

  // Group by ticker to prevent duplicate constituents in the index basket
  const grouped = new Map<
    string,
    { ticker: string; name: string; theme: string; marketValue: number }
  >();
  for (const pos of summary.positions) {
    const normTicker = normalizeTicker(pos.ticker);
    if (!normTicker || isMacroAsset(normTicker)) continue;
    const posMv = pos.marketValueJpy ?? pos.marketValue;
    const validMv = typeof posMv === "number" && Number.isFinite(posMv) && posMv > 0 ? posMv : 0;
    const existing = grouped.get(normTicker);
    if (existing) {
      existing.marketValue += validMv;
    } else {
      const posName = typeof pos.name === "string" ? pos.name.trim() : "";
      const posTheme = typeof pos.theme === "string" ? pos.theme.trim() : "";
      grouped.set(normTicker, {
        ticker: normTicker,
        name: posName || normTicker,
        theme: posTheme || "カスタム",
        marketValue: validMv,
      });
    }
  }

  const items = Array.from(grouped.values());
  if (items.length === 0) return [];
  const weights = allocateIntegerWeights(items.map((item) => item.marketValue));

  return items.map((item, index) => ({
    ticker: item.ticker,
    name: item.name,
    theme: item.theme,
    weight: weights[index],
  }));
}
