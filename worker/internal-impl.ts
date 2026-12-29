// Per-attempt budget for PBKDF2 password verifications during login. This is a
// CPU safety valve, NOT an account limit: it must stay far above any realistic
// number of active accounts. A previous value of 15 silently rejected the
// correct password of every account past the 15th row (they were told the
// password was wrong, which is undiagnosable). At ~10-20ms per PBKDF2
// verification the full budget still fits comfortably inside the Workers CPU
// limit, and login attempts are separately rate limited per IP.
export const MAX_AUTH_ROW_VERIFICATIONS = 200;
import { calculateCustomIndex } from "../src/lib/indexEngine";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { SYSTEM_INDICES as SHARED_SYSTEM_INDICES } from "../src/data/indices";
import { POPULAR_STOCKS } from "../src/data/popularStocks";
import {
  BASELINE_ASSET_QUOTES,
  type BaselineAssetQuote,
} from "../src/data/marketConstants";
import {
  BOJ_MEETING_SCHEDULE,
  FOMC_MEETING_SCHEDULE,
  getNextScheduledMeetings,
  MACRO_METRICS_DEFAULTS,
} from "../src/data/macroSchedule";
import { getUniverseStockByTicker } from "../src/data/stockUniverse";
import {
  getStockFundamentals,
  type MarketOverviewData,
  type MarketAssetQuote,
  type SectorPerformance,
  type StockQuoteFundamentals,
  type CalendarEvent,
} from "../src/lib/marketDataService";
import {
  JST_OFFSET_MS,
  MAX_CACHE_CLOCK_SKEW_SECONDS,
  getMarketAwareCacheDuration as getMarketAwareCacheDurationShared,
  isPriceCacheFresh as isPriceCacheFreshShared,
  jstDateString,
} from "../src/lib/marketCache";
import { safeRandomId } from "../src/lib/randomId";
import { logError, logInfo, logWarn, registerEnvLogSecrets } from "../src/lib/logger";
import { logEnvConfigWarningsOnce, parseAllowedOrigins } from "../src/lib/envConfig";
import { normalizeTicker, toYahooSymbol } from "../src/lib/yahooSymbol";
import {
  LEGACY_REPAIRED_WEIGHT,
  MAX_BASKET_ITEMS,
  MAX_DESCRIPTION_LENGTH,
  MAX_OWNER_TOKEN_LENGTH,
  MAX_STOCK_NAME_LENGTH,
  isPricePoint,
  isValidBaseValue,
  isValidIndexId,
  isValidSortOrder,
  isValidTicker,
  sanitizePriceSeries,
  validateBasketItems,
  validateSingleStockItem,
} from "../src/lib/apiContract";
import type { BasketItemInput } from "../src/lib/apiContract";

// Re-exported so the Worker's internal test surface keeps importing the price
// validation from here, while the rule itself lives in the shared API
// contract (also used by the browser to validate calculation responses).
export { isPricePoint, sanitizePriceSeries };
import type { BasketItem, PricePoint, StockSeries } from "../src/types";
import {
  formatMacroCalendarValue,
  parseMacroCalendarApiItem,
  type MacroCalendarApiItem,
} from "./macroCalendarProvider";

import {
  OWNER_TOKEN_ISSUED_AT_BACKFILL_SQL,
  PROBED_COLUMN_TABLES,
  REQUIRED_SCHEMA_STEPS,
  type SchemaStep,
} from "./schemaSteps.generated";

/**
 * The static-assets binding.
 *
 * Modelled locally instead of importing the runtime `Fetcher` type: that type
 * ties the request to the Workers `Request` shape (which carries a `fetcher`
 * property), which conflicts with the DOM `Request` that the browser-facing
 * code and the tests use. The Worker only needs `fetch`.
 */
export interface AssetsBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

/**
 * The subset of the Workers execution context the Worker actually uses.
 *
 * Declared locally for the same reason as `AssetsBinding`: the runtime type
 * carries `tracing`/`abort` members that are irrelevant here.
 */
export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export interface WorkerScheduledController {
  readonly scheduledTime: number;
  readonly cron: string;
  noRetry?(): void;
}

export interface Env {
  ASSETS: AssetsBinding;
  DB: D1Database;
  ADMIN_PASSWORD?: string;
  ADMIN_SECRET_CODE?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  ALLOWED_ORIGINS?: string;
}

export interface AuthResult {
  authenticated: boolean;
  role?: "admin" | "user";
  name?: string;
  maxStocks?: number | null;
  maxIndices?: number | null;
  id?: string;
  error?: string;
  /**
   * True when the attempt was refused by the rate limiter (or the limiter
   * could not be evaluated and the check failed closed).
   *
   * The distinction matters: a limiter refusal is an infrastructure/rate
   * condition, not a wrong credential. Reporting it as "wrong password"
   * hid a D1 outage from both the user and the operator.
   */
  rateLimited?: boolean;
  /**
   * True when the credential store could not be read (D1 failure): the password
   * was neither accepted nor rejected, so request boundaries must answer 503
   * instead of "wrong password" (401) and must not spend lockout budget (W-01).
   */
  unavailable?: boolean;
}

export interface YahooChartResponse {
  chart?: {
    result?: {
      meta?: {
        regularMarketPrice?: number;
        regularMarketChange?: number;
        regularMarketChangePercent?: number;
        chartPreviousClose?: number;
        regularMarketVolume?: number;
        regularMarketDayHigh?: number;
        regularMarketDayLow?: number;
        fiftyTwoWeekHigh?: number;
        fiftyTwoWeekLow?: number;
      };
      timestamp: number[];
      indicators: {
        quote: { close: (number | null)[]; volume?: (number | null)[] }[];
      };
    }[];
  };
}

export interface D1Row {
  [key: string]: unknown;
}

export interface SnapshotResponseData {
  snapshot: {
    symbol: string;
    label: string;
    current: number;
    change: number;
    changePct: number;
    updatedAt: string;
    description: string;
  };
  series: PricePoint[];
}

export function parseSnapshotResponseData(
  value: unknown,
  symbol: string,
  benchmark: { label: string; desc: string },
): SnapshotResponseData | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!raw.snapshot || typeof raw.snapshot !== "object" || Array.isArray(raw.snapshot)) return null;

  const snapshot = raw.snapshot as Record<string, unknown>;
  const current = snapshot.current;
  const change = snapshot.change;
  const changePct = snapshot.changePct;
  const series = sanitizePriceSeries(raw.series);
  if (
    typeof current !== "number" ||
    !Number.isFinite(current) ||
    current <= 0 ||
    typeof change !== "number" ||
    !Number.isFinite(change) ||
    typeof changePct !== "number" ||
    !Number.isFinite(changePct) ||
    series.length === 0
  ) {
    return null;
  }

  return {
    snapshot: {
      symbol:
        typeof snapshot.symbol === "string" && snapshot.symbol.length > 0
          ? snapshot.symbol
          : symbol,
      label: typeof snapshot.label === "string" ? snapshot.label : benchmark.label,
      current,
      change,
      changePct,
      updatedAt: typeof snapshot.updatedAt === "string" ? snapshot.updatedAt : "",
      description: typeof snapshot.description === "string" ? snapshot.description : benchmark.desc,
    },
    series,
  };
}

export function isMissingColumnError(error: unknown, column: string): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return (
    message.toLowerCase().includes(column.toLowerCase()) &&
    /no column|no such column|does not exist/i.test(message)
  );
}

export function isMissingTableError(error: unknown, table: string): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return (
    message.toLowerCase().includes(table.toLowerCase()) &&
    /no such table|no table|does not exist/i.test(message)
  );
}

export function isUniqueConstraintError(error: unknown, target?: string): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (!/UNIQUE constraint failed/i.test(message)) return false;
  return target ? message.toLowerCase().includes(target.toLowerCase()) : true;
}

export function isTseStockIdentifier(ticker: string, rawSymbol?: string): boolean {
  const sym = typeof rawSymbol === "string" ? rawSymbol.trim().toUpperCase() : "";
  if (sym.endsWith(".T")) return true;
  const normalized = normalizeTicker(ticker);
  if (!normalized) return false;
  return (
    normalized.startsWith("TSE:") ||
    normalized.startsWith("TYO:") ||
    normalized.endsWith(".T") ||
    /^\d/.test(normalized)
  );
}

export type { BasketItemInput };

export interface IndexWriteColumns {
  ownerTokenHash: boolean;
  creatorId: boolean;
  createdAt: boolean;
  sortOrder?: boolean;
  ownerTokenIssuedAt?: boolean;
}

export interface IndexWriteValues {
  id: string;
  name: string;
  description: string;
  baseValue: number;
  ownerTokenHash: string | null;
  /** Unix seconds at which `ownerTokenHash` was issued; null when unowned. */
  ownerTokenIssuedAt: number | null;
  creatorId: string | null;
  createdAt: number;
  sortOrder: number | null;
  /** Use REPLACE only for an existing row or a legacy schema without ownership metadata. */
  useReplace: boolean;
  /** When set, insert only while this creator is below the quota. */
  creationLimit?: number;
}

/**
 * Build the index upsert for the columns available on the deployed schema.
 *
 * D1 deployments can briefly be on different migration revisions. Keeping
 * optional columns out of the statement is safe only when the columns are
 * explicitly known to be unavailable; when they are present, the subqueries
 * preserve existing ownership/creation metadata during an admin edit.
 */
export function prepareIndexUpsert(
  env: Env,
  values: IndexWriteValues,
  columns: IndexWriteColumns,
): D1PreparedStatement {
  const columnNames = ["id", "name", "description", "base_value"];
  const valueExpressions = ["?", "?", "?", "?"];
  const params: (string | number | null)[] = [
    values.id,
    values.name,
    values.description,
    values.baseValue,
  ];

  if (columns.ownerTokenHash) {
    columnNames.push("owner_token_hash");
    valueExpressions.push("?");
    params.push(values.ownerTokenHash);
  }
  if (columns.ownerTokenIssuedAt !== false) {
    columnNames.push("owner_token_issued_at");
    valueExpressions.push("?");
    params.push(values.ownerTokenIssuedAt);
  }
  if (columns.creatorId) {
    columnNames.push("creator_id");
    valueExpressions.push("COALESCE((SELECT creator_id FROM indices WHERE id = ?), ?)");
    params.push(values.id, values.creatorId);
  }
  if (columns.createdAt) {
    columnNames.push("created_at");
    valueExpressions.push("COALESCE((SELECT created_at FROM indices WHERE id = ?), ?)");
    params.push(values.id, values.createdAt);
  }

  if (columns.sortOrder !== false) {
    columnNames.push("sort_order");
    valueExpressions.push("COALESCE(?, (SELECT sort_order FROM indices WHERE id = ?), 99)");
    params.push(values.sortOrder, values.id);
  }

  const insertPrefix = values.useReplace ? "INSERT OR REPLACE" : "INSERT";
  const insertSource =
    values.creationLimit !== undefined
      ? `SELECT ${valueExpressions.join(", ")} WHERE (SELECT COUNT(*) FROM indices WHERE creator_id = ?) < ?`
      : `VALUES (${valueExpressions.join(", ")})`;
  if (values.creationLimit !== undefined) {
    params.push(values.creatorId, values.creationLimit);
  }

  return env.DB.prepare(
    `${insertPrefix} INTO indices (${columnNames.join(", ")}) ${insertSource}`,
  ).bind(...params);
}

export interface IndexOwnershipLookup {
  exists: boolean;
  ownerTokenHash: string | null;
  /**
   * Unix seconds at which the stored hash was issued.
   *
   * `undefined` means the deployed schema has no `owner_token_issued_at`
   * column, so expiry cannot be evaluated and the pre-expiry behaviour is kept.
   * `null` means the column exists but the row predates issuance tracking; the
   * token is grandfathered (kept working) and the runtime backfill records the
   * migration time for it.
   *
   * A present but non-numeric value (corrupted/tampered cell) is normalized
   * to `0`, which `isOwnerTokenExpired` treats as expired: an unreadable age
   * must fail closed instead of being laundered into the `null`
   * grandfathering path.
   */
  ownerTokenIssuedAt: number | null | undefined;
  creatorId: string | null;
  hasOwnerTokenHashColumn: boolean;
  hasOwnerTokenIssuedAtColumn: boolean;
}

/**
 * Column sets tried in order when reading an index' ownership metadata.
 *
 * D1 deployments can sit on different migration revisions, so a single query
 * cannot assume every optional column exists. The order matters: the later sets
 * drop `creator_id` first (quota provenance only), then all ownership metadata.
 */
const INDEX_OWNERSHIP_COLUMN_SETS: readonly (readonly string[])[] = [
  ["owner_token_hash", "owner_token_issued_at", "creator_id"],
  ["owner_token_hash", "owner_token_issued_at"],
  ["owner_token_hash", "creator_id"],
  ["owner_token_hash"],
  [],
];

/**
 * Read the owner token hash / issuance time / creator of an index.
 *
 * Every owner-token authorization path uses this so the hash and its issuance
 * timestamp are always read together: verifying a token against a hash while
 * ignoring when it was issued would let an expired token keep authorizing
 * mutations.
 */
export async function lookupIndexOwnership(
  env: Env,
  indexId: string,
): Promise<IndexOwnershipLookup> {
  for (let candidateIndex = 0; candidateIndex < INDEX_OWNERSHIP_COLUMN_SETS.length; candidateIndex++) {
    const columns = INDEX_OWNERSHIP_COLUMN_SETS[candidateIndex];
    const sql = columns.length
      ? `SELECT id, ${columns.join(", ")} FROM indices WHERE id = ?`
      : "SELECT id FROM indices WHERE id = ?";
    let row: D1Row | undefined;
    try {
      const { results } = await env.DB.prepare(sql).bind(indexId).all();
      row = ((results || []) as D1Row[])[0];
    } catch (err) {
      const missingColumn = columns.find((column) => isMissingColumnError(err, column));
      if (missingColumn === undefined) throw err;
      // Jump to the first later column set that does not reference the missing
      // column, so a stale migration cannot turn an ownership check into a 500.
      const nextIndex = INDEX_OWNERSHIP_COLUMN_SETS.findIndex(
        (set, i) => i > candidateIndex && !set.includes(missingColumn),
      );
      if (nextIndex === -1) throw err;
      candidateIndex = nextIndex - 1;
      continue;
    }

    const hasOwnerTokenHashColumn = columns.includes("owner_token_hash");
    const hasOwnerTokenIssuedAtColumn = columns.includes("owner_token_issued_at");
    if (!row) {
      return {
        exists: false,
        ownerTokenHash: null,
        ownerTokenIssuedAt: undefined,
        creatorId: null,
        hasOwnerTokenHashColumn,
        hasOwnerTokenIssuedAtColumn,
      };
    }

    const rawHash = row.owner_token_hash;
    const rawIssuedAt = row.owner_token_issued_at;
    let ownerTokenIssuedAt: number | null | undefined;
    if (!hasOwnerTokenIssuedAtColumn) {
      ownerTokenIssuedAt = undefined;
    } else if (rawIssuedAt === null) {
      ownerTokenIssuedAt = null;
    } else if (rawIssuedAt === undefined) {
      // A lightweight test double returned a row without the column value.
      ownerTokenIssuedAt = undefined;
    } else {
      const numericIssuedAt = Number(rawIssuedAt);
      // Fail closed: only a finite number carries a trustworthy age. SQL NULL
      // (pre-tracking row) stays `null` and grandfathered above, but garbage
      // such as 'not-a-date' or Infinity must expire rather than inherit that
      // leniency. `0` is already treated as expired by `isOwnerTokenExpired`
      // (`issued <= 0`), binds cleanly to D1, and round-trips back to expired.
      ownerTokenIssuedAt = Number.isFinite(numericIssuedAt) ? numericIssuedAt : 0;
    }

    return {
      exists: true,
      ownerTokenHash: typeof rawHash === "string" && rawHash.length > 0 ? rawHash : null,
      ownerTokenIssuedAt,
      creatorId:
        typeof row.creator_id === "string" && row.creator_id.length > 0 ? row.creator_id : null,
      hasOwnerTokenHashColumn,
      hasOwnerTokenIssuedAtColumn,
    };
  }
  // Unreachable: the final column set is the empty one, which cannot reference
  // a missing column. Kept to satisfy the return contract.
  return {
    exists: false,
    ownerTokenHash: null,
    ownerTokenIssuedAt: undefined,
    creatorId: null,
    hasOwnerTokenHashColumn: false,
    hasOwnerTokenIssuedAtColumn: false,
  };
}

// D1 allows at most 100 bound parameters per SQL statement. A basket row has
// five values, and quota-guarded writes reserve two additional bindings for
// the creator check. Chunking also keeps a 500-item save below the Workers
// Free plan's per-invocation D1 query limit.
export const D1_MAX_BOUND_PARAMETERS = 100;
export const BASKET_ITEM_BINDINGS = 5;

export function prepareBasketItemWrites(
  env: Env,
  items: BasketItemInput[],
  indexId: string,
  quotaGuarded: boolean,
  creatorId: string | null,
): D1PreparedStatement[] {
  const needsGuard = quotaGuarded && creatorId !== null;
  const rowsPerStatement = Math.floor(
    (D1_MAX_BOUND_PARAMETERS - (needsGuard ? 2 : 0)) / BASKET_ITEM_BINDINGS,
  );

  // Upsert on the table UNIQUE(index_id, ticker) instead of INSERT OR REPLACE:
  // REPLACE deletes and re-inserts the row, burning AUTOINCREMENT ids on
  // every save and transiently removing the row identity. The conflict target
  // keeps the row in place and updates only the mutable columns (the same
  // reason seed.sql uses ON CONFLICT DO UPDATE).
  const upsertTail =
    "ON CONFLICT(index_id, ticker) DO UPDATE SET name = excluded.name, weight = excluded.weight, theme = excluded.theme";
  const prepareSingleWrite = (item: BasketItemInput): D1PreparedStatement => {
    if (!needsGuard) {
      return env.DB.prepare(
        `INSERT INTO basket_items (index_id, ticker, name, weight, theme) VALUES (?, ?, ?, ?, ?) ${upsertTail}`,
      ).bind(indexId, item.ticker, item.name, item.weight, item.theme);
    }

    return env.DB.prepare(
      `INSERT INTO basket_items (index_id, ticker, name, weight, theme) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM indices WHERE id = ? AND creator_id = ?) ${upsertTail}`,
    ).bind(indexId, item.ticker, item.name, item.weight, item.theme, indexId, creatorId);
  };

  // Preserve the simple statement shape for normal small baskets while
  // switching larger writes to multi-row statements before they can exhaust
  // the Worker/D1 query budget.
  if (items.length <= rowsPerStatement) {
    return items.map(prepareSingleWrite);
  }

  const statements: D1PreparedStatement[] = [];
  for (let offset = 0; offset < items.length; offset += rowsPerStatement) {
    const chunk = items.slice(offset, offset + rowsPerStatement);
    const placeholders = chunk.map(() => "(?, ?, ?, ?, ?)").join(", ");
    const params: (string | number)[] = [];
    for (const item of chunk) {
      params.push(indexId, item.ticker, item.name, item.weight, item.theme);
    }

    if (!needsGuard) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO basket_items (index_id, ticker, name, weight, theme) VALUES ${placeholders} ${upsertTail}`,
        ).bind(...params),
      );
      continue;
    }

    statements.push(
      env.DB.prepare(
        `WITH incoming(index_id, ticker, name, weight, theme) AS (VALUES ${placeholders})
         INSERT INTO basket_items (index_id, ticker, name, weight, theme)
         SELECT index_id, ticker, name, weight, theme FROM incoming
         WHERE EXISTS (SELECT 1 FROM indices WHERE id = ? AND creator_id = ?) ${upsertTail}`,
      ).bind(...params, indexId, creatorId),
    );
  }

  return statements;
}

// Built-in system index IDs live in src/data/indices (single source of truth).
// Re-exported here so existing worker consumers and tests keep importing from
// the worker without drifting into a duplicate definition.
export const SYSTEM_INDICES = SHARED_SYSTEM_INDICES;

/**
 * Description suffix per baseline category.
 *
 * The snapshot endpoint renders the label and the description next to the
 * chart, so the description states what kind of instrument the symbol is.
 */
const BASELINE_CATEGORY_DESCRIPTIONS: Record<BaselineAssetQuote["category"], string> = {
  INDEX: "株価指数 (日足)",
  FX: "為替レート",
  COMMODITY: "商品先物 (日足)",
  BOND: "金利指標 (日足)",
  CRYPTO: "暗号資産 (日足)",
};

/**
 * Build the benchmark entries for every asset the market UI renders.
 *
 * The UI treats indices, FX, commodities, bonds and crypto as benchmarks, so
 * the allow-list is derived from BASELINE_ASSET_QUOTES instead of a hand
 * maintained list that could drift away from the UI. The label and the
 * description come from the same baseline definition, which keeps the
 * snapshot metadata and the offline fallback consistent.
 */
function buildBaselineBenchmarkEntries(): Record<string, { label: string; desc: string }> {
  const entries: Record<string, { label: string; desc: string }> = {};
  for (const asset of BASELINE_ASSET_QUOTES) {
    if (Object.prototype.hasOwnProperty.call(entries, asset.symbol)) continue;
    entries[asset.symbol] = {
      label: asset.name,
      desc: `${asset.name} ${BASELINE_CATEGORY_DESCRIPTIONS[asset.category]}`,
    };
  }
  return entries;
}

/**
 * Benchmarks /api/snapshot may serve.
 *
 * The map doubles as the allow-list: a symbol that is not listed is rejected
 * with 400 instead of being proxied to Yahoo Finance.
 */
export const BENCHMARK_MAP: Record<string, { label: string; desc: string }> = {
  ...buildBaselineBenchmarkEntries(),
  // Explicit entries keep the historical label/description of the four
  // symbols the endpoint has always served.
  "^N225": { label: "日経225", desc: "日経平均株価 (日足)" },
  "^GSPC": { label: "S&P 500", desc: "S&P 500 米国株価指数" },
  "USDJPY=X": { label: "米ドル/円", desc: "USD/JPY 為替レート" },
  "BTC-USD": { label: "ビットコイン", desc: "Bitcoin / USD (日足)" },
};

export interface TickerPriceQuote {
  proName: string;
  symbol: string;
  price: number;
  change: number;
  changePercent: number;
  formattedPrice: string;
  formattedChange: string;
  formattedChangePercent: string;
  isPositive: boolean;
  updatedAt?: string;
  /** True when the quote is a static/previous fallback, not a fresh Yahoo fetch. */
  stale?: boolean;
}

export interface TickerMappingItem {
  proName: string;
  symbol: string;
  defaultPrice: number;
  defaultChange: number;
  defaultChangePercent: number;
}

export const TICKER_MAPPINGS: TickerMappingItem[] = [
  {
    proName: "INDEX:NKY",
    symbol: "^N225",
    defaultPrice: 38980.5,
    defaultChange: 145.2,
    defaultChangePercent: 0.37,
  },
  {
    proName: "FOREXCOM:DJI",
    symbol: "^DJI",
    defaultPrice: 43825.1,
    defaultChange: 210.4,
    defaultChangePercent: 0.48,
  },
  {
    proName: "FOREXCOM:SPXUSD",
    symbol: "^GSPC",
    defaultPrice: 5860.25,
    defaultChange: 18.9,
    defaultChangePercent: 0.32,
  },
  {
    proName: "FOREXCOM:NSXUSD",
    symbol: "^NDX",
    defaultPrice: 20410.8,
    defaultChange: 95.3,
    defaultChangePercent: 0.47,
  },
  {
    proName: "FX_IDC:USDJPY",
    symbol: "USDJPY=X",
    defaultPrice: 155.2,
    defaultChange: 0.15,
    defaultChangePercent: 0.1,
  },
  {
    proName: "FX_IDC:XAUUSD",
    symbol: "GC=F",
    defaultPrice: 2680.5,
    defaultChange: -8.4,
    defaultChangePercent: -0.31,
  },
  {
    proName: "TVC:USOIL",
    symbol: "CL=F",
    defaultPrice: 71.45,
    defaultChange: -0.65,
    defaultChangePercent: -0.9,
  },
  {
    proName: "BITSTAMP:BTCUSD",
    symbol: "BTC-USD",
    defaultPrice: 91240.0,
    defaultChange: 1250.0,
    defaultChangePercent: 1.39,
  },
  {
    proName: "BITSTAMP:ETHUSD",
    symbol: "ETH-USD",
    defaultPrice: 3340.5,
    defaultChange: 45.2,
    defaultChangePercent: 1.37,
  },
];

// Upper bound for a single index basket. The save path chunks basket writes so
// this remains below D1 statement-parameter and Worker invocation limits while
// comfortably accommodating the largest built-in index (175 stocks).
//
// The value now lives in the shared API contract (`src/lib/apiContract.ts`)
// because the client has to apply the very same limit: a basket the Worker
// refuses to store must never be offered as "saved".
export { MAX_BASKET_ITEMS };
// `sync_logs.last_synced_at` is positive for a successful synchronization.
// A negative value records a transient Yahoo failure at its absolute timestamp.
// This lets us apply a short retry backoff without ever treating failed data
// retrieval as fresh price data.
export const SYNC_FAILURE_RETRY_SECONDS = 5 * 60;

// Maximum number of tickers a single /api/sync-prices request may refresh.
// Every ticker costs one Yahoo Finance chart request plus D1 writes, and the
// endpoint is unauthenticated, so the cap keeps one request far below the
// Workers subrequest limit.
export const MAX_SYNC_TICKERS_PER_REQUEST = 12;

// Daily per-IP ticker budget for /api/sync-prices, tracked in `sync_quota`.
// The per-request rate limiter only caps the number of requests, so a caller
// could otherwise repeat the same request until the Yahoo/D1 budget is gone.
// The budget covers the largest built-in index (175 constituents) roughly 28
// times a day, so a legitimate forced refresh never exhausts it while an
// unattended caller still hits a hard ceiling.
export const SYNC_DAILY_TICKER_BUDGET = 5000;

/**
 * Recent price-fetch failures per ticker (Unix seconds).
 *
 * The negative `sync_logs` marker is no longer written: an unauthenticated
 * caller could turn every failed Yahoo fetch into a D1 write. Legacy negative
 * markers are still read so an already-provisioned database keeps its
 * back-off, while new failures are tracked in memory for the lifetime of the
 * isolate.
 */
const syncFailureTimestamps = new Map<string, number>();

/** Upper bound of the in-memory failure map. */
export const MAX_SYNC_FAILURE_ENTRIES = 2000;

/** Drop the failures whose retry window has already passed. */
function pruneSyncFailureTimestamps(now: number): void {
  for (const [ticker, failedAt] of syncFailureTimestamps) {
    if (now - failedAt >= SYNC_FAILURE_RETRY_SECONDS) {
      syncFailureTimestamps.delete(ticker);
    }
  }
}

/** Record a failed fetch so the ticker is not fetched again immediately. */
function recordSyncFailure(ticker: string, now: number): void {
  pruneSyncFailureTimestamps(now);
  if (syncFailureTimestamps.size >= MAX_SYNC_FAILURE_ENTRIES) {
    // The map is bounded: drop the oldest entry so a burst of failures on
    // distinct tickers cannot grow it without limit.
    const oldestKey = syncFailureTimestamps.keys().next().value;
    if (oldestKey !== undefined) syncFailureTimestamps.delete(oldestKey);
  }
  syncFailureTimestamps.set(ticker, now);
}

/** True while the ticker is still inside its retry back-off window. */
function isSyncFailureBackedOff(ticker: string, now: number): boolean {
  const failedAt = syncFailureTimestamps.get(ticker);
  if (failedAt === undefined) return false;
  if (now - failedAt >= SYNC_FAILURE_RETRY_SECONDS) {
    syncFailureTimestamps.delete(ticker);
    return false;
  }
  return true;
}

/** Forget a failure after the ticker has been fetched successfully. */
function clearSyncFailure(ticker: string): void {
  syncFailureTimestamps.delete(ticker);
}

/**
 * Forget every remembered sync failure.
 *
 * The back-off map is module state, so it survives between requests inside one
 * isolate (that is the point) and also between test cases in the same file.
 * Tests need a way to start from a clean slate, otherwise a ticker that
 * failed in one case silently skips the network in the next one.
 */
export function resetSyncFailureState(): void {
  syncFailureTimestamps.clear();
}

/**
 * Read the stored price series of the given tickers.
 *
 * The rows are fetched with a single `IN (...)` statement (chunked to stay
 * below D1's bound-parameter limit) instead of one SELECT per ticker: the
 * previous per-ticker lookup multiplied the D1 query count of a sync request
 * by the number of tickers.
 */
async function loadStockSeriesByTicker(
  env: Env,
  tickers: string[],
): Promise<Map<string, string>> {
  const seriesByTicker = new Map<string, string>();
  if (tickers.length === 0) return seriesByTicker;
  try {
    for (let offset = 0; offset < tickers.length; offset += D1_MAX_BOUND_PARAMETERS) {
      const chunk = tickers.slice(offset, offset + D1_MAX_BOUND_PARAMETERS);
      const placeholders = chunk.map(() => "?").join(", ");
      const { results } = await env.DB.prepare(
        `SELECT ticker, prices FROM stock_series WHERE ticker IN (${placeholders})`,
      )
        .bind(...chunk)
        .all();
      for (const row of (results || []) as D1Row[]) {
        const ticker = typeof row.ticker === "string" ? row.ticker : "";
        const prices = typeof row.prices === "string" ? row.prices : "";
        if (ticker && prices) seriesByTicker.set(ticker, prices);
      }
    }
  } catch (err) {
    // Comparing against the stored series is an optimisation only: when the
    // rows cannot be read the sync simply writes the freshly fetched series.
    if (!isMissingTableError(err, "stock_series")) {
      logWarn("sync-prices: failed to read the stored stock_series:", err);
    }
  }
  return seriesByTicker;
}

export const PASSWORD_HASH_PREFIX = "pbkdf2-sha256";
export const PASSWORD_HASH_ITERATIONS = 100_000;
export const AUTH_RATE_LIMIT_MAX = 10;

/**
 * Per-IP in-memory budget for logout writes. Logout stays idempotent and
 * unauthenticated by design, but an unauthenticated caller must not be able to
 * drive unbounded D1 DELETEs by looping this endpoint.
 */
export const LOGOUT_RATE_LIMIT_MAX = 30;

/** Shared 429 message for a refused password attempt (distinct from `RATE_LIMIT_ERROR_MESSAGE`, the entry-limiter message). */
export const AUTH_RATE_LIMIT_ERROR_MESSAGE =
  "認証試行回数が上限に達しました。しばらくしてから再試行してください";

/** Shared message for "the credential store could not be read" (503) responses. */
export const AUTH_SERVICE_UNAVAILABLE_MESSAGE =
  "認証サービスが一時的に利用できません。しばらくしてから再試行してください";

// Owner tokens authorize mutations of one index without an account; the token
// itself is the only secret, so a guessable value is equivalent to no ownership
// check at all. Newly issued/chosen tokens must therefore be long and random.
// Legacy short tokens keep *verifying* (backward compatibility) but can no
// longer be *set*, and they are upgraded on the next token replacement.
export const OWNER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;
export const OWNER_TOKEN_MAX_AGE_SECONDS = 90 * 24 * 60 * 60;
export const OWNER_TOKEN_EXPIRED_MESSAGE =
  "所有者トークンの有効期限が切れています。管理者に再発行を依頼してください。";
export const OWNER_TOKEN_FORMAT_MESSAGE =
  "所有者トークンは32文字以上の英数字・ハイフン・アンダースコアで指定してください";

/** Cryptographically strong owner token: 32 random bytes as 64 hex characters. */
export function generateOwnerToken(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
}

export function isValidOwnerTokenFormat(token: string): boolean {
  return OWNER_TOKEN_PATTERN.test(token.trim());
}

/**
 * Whether a stored `owner_token_issued_at` must be treated as expired.
 *
 * Invariant: `undefined` means the queried column is absent (a legacy database
 * or a minimal test double) — expiry cannot be evaluated, so ownership keeps
 * working as before. An explicit `null` means the column exists but the row
 * predates issuance tracking, so the age is unknown: the row is *grandfathered*
 * (treated as valid) because the alternative silently locks every pre-existing
 * owner out of their own index. The migration and the runtime provisioner
 * backfill the issue date of those rows, after which the normal 90-day window
 * applies. `lookupIndexOwnership` normalizes a present-but-unparsable cell to
 * `0`, so only a present, unparsable (`0`/negative/non-positive) or outdated
 * timestamp expires a token.
 */
export function isOwnerTokenExpired(issuedAt: unknown, nowSeconds: number): boolean {
  if (issuedAt === undefined || issuedAt === null) return false;
  const issued = Number(issuedAt);
  if (!Number.isFinite(issued) || issued <= 0) return true;
  return nowSeconds - issued > OWNER_TOKEN_MAX_AGE_SECONDS;
}

// Hash an owner token or password for secure storage
export async function hashToken(token: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(token.trim());
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time string comparison to prevent timing attacks.
// Unlike a naive implementation that early-returns on length mismatch, this
// always iterates over the longer input so that differing lengths do not leak
// information through timing differences.
export function timingSafeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let result = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0xff;
    const cb = i < b.length ? b.charCodeAt(i) : 0xff;
    result |= ca ^ cb;
  }
  return result === 0;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) return null;
  const bytes = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Password hashes use a per-password salt and PBKDF2. The legacy SHA-256
 * format remains verifiable so existing accounts can be upgraded on login.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"],
  );
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations: PASSWORD_HASH_ITERATIONS,
      hash: "SHA-256",
    },
    key,
    256,
  );
  return `${PASSWORD_HASH_PREFIX}$${PASSWORD_HASH_ITERATIONS}$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(derivedBits))}`;
}

export function parsePasswordHash(storedHash: string): {
  iterations: number;
  salt: Uint8Array<ArrayBuffer>;
  digest: string;
} | null {
  const [prefix, iterationsText, saltHex, digest] = storedHash.split("$");
  const iterations = Number(iterationsText);
  const salt = saltHex ? hexToBytes(saltHex) : null;
  if (
    prefix !== PASSWORD_HASH_PREFIX ||
    !Number.isSafeInteger(iterations) ||
    iterations < 10_000 ||
    iterations > 2_000_000 ||
    !salt ||
    salt.length < 16 ||
    !/^[0-9a-f]{64}$/i.test(digest || "")
  ) {
    return null;
  }
  return { iterations, salt, digest: digest.toLowerCase() };
}

export async function verifyPasswordHash(password: string, storedHash: string): Promise<boolean> {
  const parsed = parsePasswordHash(storedHash);
  if (!parsed) {
    // Legacy hashes were unsalted SHA-256 digests. Keep this path only for
    // migration compatibility; new writes always use PBKDF2.
    return timingSafeEqual(await hashToken(password), storedHash);
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"],
  );
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: parsed.salt,
      iterations: parsed.iterations,
      hash: "SHA-256",
    },
    key,
    256,
  );
  return timingSafeEqual(bytesToHex(new Uint8Array(derivedBits)), parsed.digest);
}

export function isModernPasswordHash(storedHash: string): boolean {
  return storedHash.startsWith(`${PASSWORD_HASH_PREFIX}$`);
}

export let isPasswordTableEnsured = false;
export const PROVISION_RETRY_INTERVAL_MS = 30_000;
let passwordTableProvisionFailedAt = 0;
/** N-8: 実行中のプロビジョニング。並行リクエストはこれを共有して二重実行を防ぐ。 */
let passwordTableEnsuring: Promise<void> | null = null;

export function getPasswordTableProvisionFailedAt(): number {
  return passwordTableProvisionFailedAt;
}

export function resetPasswordTableEnsured(): void {
  isPasswordTableEnsured = false;
  passwordTableProvisionFailedAt = 0;
  passwordTableEnsuring = null;
}

export async function runStatement(env: Env, sql: string): Promise<void> {
  const stmt = env.DB.prepare(sql);
  if (typeof stmt.run === "function") {
    await stmt.run();
  } else if (typeof stmt.bind === "function") {
    const bound = stmt.bind();
    if (typeof bound.run === "function") {
      await bound.run();
    }
  }
}

// The runtime provisioning steps are generated from schema.sql (the single
// source of truth) by `npm run db:schema:generate`; this module only consumes
// and re-exports them.
export { OWNER_TOKEN_ISSUED_AT_BACKFILL_SQL, PROBED_COLUMN_TABLES, REQUIRED_SCHEMA_STEPS };
export type { SchemaStep };

/**
 * Creates one canonical table if it is missing.
 *
 * The DDL is read from the generated projection of schema.sql, so an ad-hoc
 * `CREATE TABLE` in a fallback path cannot drift from the canonical shape.
 */
async function ensureRequiredTable(env: Env, name: string): Promise<void> {
  const step = REQUIRED_SCHEMA_STEPS.find(
    (candidate) => candidate.existing?.kind === "table" && candidate.existing.name === name,
  );
  if (!step) throw new Error(`No schema step for table ${name}`);
  await runStatement(env, step.sql);
}

/** Distinguishes "another request already created it" from a real DDL failure. */
export function isAlreadyExistsError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /already exists|duplicate column name/i.test(message);
}

interface SchemaProbe {
  tables: Set<string>;
  indexes: Set<string>;
  columns: Map<string, Set<string>>;
}

async function probeSchemaObjects(env: Env): Promise<SchemaProbe | null> {
  try {
    const masterStmt = env.DB.prepare(
      "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index')",
    );
    const { results } =
      typeof masterStmt.all === "function" ? await masterStmt.all() : await masterStmt.bind().all();
    const tables = new Set<string>();
    const indexes = new Set<string>();
    for (const row of (results || []) as { type?: unknown; name?: unknown }[]) {
      const name = typeof row.name === "string" ? row.name : "";
      if (!name) continue;
      if (row.type === "table") tables.add(name);
      else if (row.type === "index") indexes.add(name);
    }
    const columns = new Map<string, Set<string>>();
    for (const table of PROBED_COLUMN_TABLES) {
      if (!tables.has(table)) continue;
      const infoStmt = env.DB.prepare(`PRAGMA table_info(${table})`);
      const info =
        typeof infoStmt.all === "function" ? await infoStmt.all() : await infoStmt.bind().all();
      const names = new Set<string>();
      for (const row of (info.results || []) as { name?: unknown }[]) {
        if (typeof row.name === "string") names.add(row.name);
      }
      columns.set(table, names);
    }
    return { tables, indexes, columns };
  } catch (err) {
    // A failed probe is not fatal: the DDL below is idempotent, so falling
    // back to "apply everything" is safe. It stays retryable because the
    // ensured flag is only set for steps that actually succeeded.
    logWarn("ensurePasswordTable: schema probe failed, applying idempotent DDL:", err);
    return null;
  }
}

/**
 * Backfill `owner_token_issued_at` for rows that predate issuance tracking.
 *
 * The API treats a missing issue date as "grandfathered" so that no existing
 * owner is locked out of their own index, but recording the date gives those
 * rows the normal rotation window instead of an eternal exemption. The write
 * only happens when a row actually needs it, so a provisioned database costs
 * one extra read per cold start.
 */
async function backfillOwnerTokenIssuedAt(env: Env, probe: SchemaProbe | null): Promise<void> {
  const columnPresent = probe
    ? probe.tables.has("indices") &&
      Boolean(probe.columns.get("indices")?.has("owner_token_issued_at"))
    : true;
  if (!columnPresent) return;
  try {
    const stmt = env.DB.prepare(
      "SELECT COUNT(*) AS pending FROM indices WHERE owner_token_issued_at IS NULL AND owner_token_hash IS NOT NULL",
    );
    const { results } = typeof stmt.all === "function" ? await stmt.all() : await stmt.bind().all();
    const row = (results || [])[0] as { pending?: unknown } | undefined;
    const pending = Number(row?.pending ?? 0);
    if (!Number.isFinite(pending) || pending <= 0) return;
    await runStatement(env, OWNER_TOKEN_ISSUED_AT_BACKFILL_SQL);
  } catch (err) {
    // A failed backfill leaves the rows grandfathered (still usable), so it
    // must not block the rest of the provisioning.
    logWarn("ensurePasswordTable: owner_token_issued_at backfill failed:", err);
  }
}

export function ensurePasswordTable(env: Env): Promise<void> {
  if (isPasswordTableEnsured) return Promise.resolve();
  // N-8: in-flight 共有。コールドスタートで並行した複数リクエストがそれぞれ
  // DDL 一式を実行していた (冪等なので破壊的ではないが D1 往返が二重化)。
  // 実行中のプロビジョニングがあれば、同じ Promise を待つだけにする。
  if (passwordTableEnsuring) return passwordTableEnsuring;
  const now = Date.now();
  if (passwordTableProvisionFailedAt > 0 && now - passwordTableProvisionFailedAt < PROVISION_RETRY_INTERVAL_MS) {
    return Promise.resolve();
  }
  const started: Promise<void> = (async () => {
  let allRequiredStepsApplied = true;

  try {
    const probe = await probeSchemaObjects(env);

    for (const step of REQUIRED_SCHEMA_STEPS) {
      if (probe) {
        if (step.existing) {
          const present =
            step.existing.kind === "table"
              ? probe.tables.has(step.existing.name)
              : probe.indexes.has(step.existing.name);
          if (present) continue;
        }
        if (step.column) {
          // A missing table means the CREATE TABLE step above (schema.sql on a
          // fresh database) owns every column; there is nothing to ALTER yet.
          if (!probe.tables.has(step.column.table)) continue;
          if (probe.columns.get(step.column.table)?.has(step.column.name)) continue;
        }
      }

      try {
        await runStatement(env, step.sql);
      } catch (err) {
        if (isAlreadyExistsError(err)) continue;
        if (step.column && isMissingTableError(err, step.column.table)) continue;
        allRequiredStepsApplied = false;
        logError("ensurePasswordTable: failed to provision schema object:", err);
      }
    }

    await backfillOwnerTokenIssuedAt(env, probe);
  } catch (err) {
    allRequiredStepsApplied = false;
    logError("ensurePasswordTable: unexpected error during schema provisioning:", err);
  }

  if (allRequiredStepsApplied) {
    isPasswordTableEnsured = true;
    passwordTableProvisionFailedAt = 0;
  } else {
    // Latch the failure with cooldown: the next authentication attempt must not
    // repeat the whole batch within the retry window. Its own D1 query will fail
    // and be classified as 503 by the caller's unavailable path.
    passwordTableProvisionFailedAt = Date.now();
  }
  })();
  passwordTableEnsuring = started;
  // 完了 (成功・失敗を問わず) したら共有を解消する。次回呼び出しは成功なら
  // ensured 短絡、失敗ならクールダウン明けの再試行になる。
  const clearInFlight = () => {
    if (passwordTableEnsuring === started) passwordTableEnsuring = null;
  };
  started.then(clearInFlight, clearInFlight);
  return started;
}

export const ADMIN_LOGIN_MAX_ATTEMPTS = 5;
export const ADMIN_LOGIN_LOCKOUT_SECONDS = 15 * 60; // 900 seconds (15 minutes)
export const TURNSTILE_DEFAULT_SITE_KEY = "1x00000000000000000000AA";
export const TURNSTILE_DEFAULT_SECRET_KEY = "1x0000000000000000000000000000000AA";
export const DEFAULT_DEV_ADMIN_SECRET_CODE = "indexforge-admin-secret-2026";

/**
 * True only for local development hostnames. Purely host-based (no runtime
 * detection) so the rule can be asserted directly.
 */
export function isLocalHostname(hostname: string): boolean {
  const raw = (hostname || "").trim().toLowerCase();
  // IPv6 literals arrive bracketed ("[::1]:8787") — splitting on ":" first
  // would destroy them.
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    const inside = end > 0 ? raw.slice(1, end) : raw.slice(1);
    return inside === "::1" || inside === "0:0:0:0:0:0:0:1";
  }
  const host = raw.split(":")[0];
  return host === "localhost" || host === "127.0.0.1" || host.endsWith(".localhost");
}

/**
 * True for the contexts where the repository's built-in development
 * credentials (the default Turnstile test keys and `DEFAULT_DEV_ADMIN_SECRET_CODE`)
 * may be used: local development and the unit-test runtime.
 *
 * On any other host those defaults would make the admin second factor a
 * publicly known constant, so the handlers fail closed instead and tell the
 * operator which Worker Secret to configure.
 */
export function isLocalOrTestHost(hostname: string): boolean {
  return isTestRuntime() || isLocalHostname(hostname);
}

/**
 * Verify Cloudflare Turnstile token via Cloudflare siteverify endpoint.
 *
 * `allowTestKeys` gates the two development conveniences that would otherwise
 * silently disable CAPTCHA in production: the official always-passing test
 * secret and the offline/mock-token fallbacks. Callers pass `false` for
 * non-local hosts, where a missing `TURNSTILE_SECRET_KEY` must be reported
 * instead of treated as success.
 */
export async function verifyTurnstileToken(
  secretKey: string | undefined,
  token: string | undefined,
  remoteIp?: string,
  allowTestKeys: boolean = isTestRuntime(),
): Promise<{ success: boolean; error?: string; unavailable?: boolean }> {
  const configuredSecret = secretKey?.trim();
  const effectiveSecret = configuredSecret || TURNSTILE_DEFAULT_SECRET_KEY;
  const trimmedToken = token?.trim();

  if (!trimmedToken) {
    return { success: false, error: "Turnstile認証トークンが指定されていません" };
  }

  const isTestSecret =
    !configuredSecret || configuredSecret === TURNSTILE_DEFAULT_SECRET_KEY;
  if (isTestSecret && !allowTestKeys) {
    return {
      success: false,
      error:
        "Turnstileが未設定です。CloudflareのTurnstileシークレットキーをWorker Secret「TURNSTILE_SECRET_KEY」(と公開用の「TURNSTILE_SITE_KEY」)に設定してください。",
    };
  }
  const isMockToken =
    trimmedToken === "dummy-turnstile-token" ||
    trimmedToken === "test-token" ||
    trimmedToken.startsWith("XXXX.");

  try {
    const formData = new URLSearchParams();
    formData.append("secret", effectiveSecret);
    formData.append("response", trimmedToken);
    if (remoteIp) formData.append("remoteip", remoteIp);

    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: formData,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      // siteverify is the only external call without a deadline otherwise; a
      // hung connection would hold the admin-login request open indefinitely.
      signal: AbortSignal.timeout(5000),
    });

    const data = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      "error-codes"?: string[];
    };
    if (data.success) {
      return { success: true };
    }

    // In unit test or development environment using the official test secret key,
    // allow mock tokens to pass even if live siteverify returns false
    if (allowTestKeys && isTestSecret && isMockToken) {
      return { success: true };
    }

    // A siteverify 5xx is an outage, not a rejected token. Keep the test-key
    // fallback above intact; real deployments report `unavailable` so the
    // admin-login boundary can answer 503 instead of blaming the user.
    if (res.status >= 500 && !(allowTestKeys && isTestSecret)) {
      return {
        success: false,
        unavailable: true,
        error: "Turnstile認証通信エラーが発生しました",
      };
    }

    return {
      success: false,
      error: "Turnstile認証に失敗しました。もう一度お試しください",
    };
  } catch (err) {
    logError("Turnstile verification network error:", err);
    if (allowTestKeys && isTestSecret) {
      return { success: true };
    }
    return {
      success: false,
      unavailable: true,
      error: "Turnstile認証通信エラーが発生しました",
    };
  }
}

export interface AdminSecretCodeCheckResult {
  valid: boolean;
  /** True when the D1 lookup failed and the code could not be checked at all (W-01). */
  unavailable?: boolean;
  /** Operator-facing reason when the check could not be performed. */
  error?: string;
}

/**
 * Verify secret code for admin login. Checks D1 admin-master hash first,
 * then falls back to env.ADMIN_SECRET_CODE (and, only in local/test contexts,
 * to the built-in development code).
 */
export async function verifyAdminSecretCodeDetailed(
  env: Env,
  inputCode: string,
  allowDevDefault: boolean = isTestRuntime(),
): Promise<AdminSecretCodeCheckResult> {
  // Reject oversized input before NFC normalization and PBKDF2/SHA-256 hashing
  // to prevent CPU exhaustion, matching `authenticatePassword`.
  if (typeof inputCode !== "string" || inputCode.length > MAX_AUTH_PASSWORD_LENGTH) {
    return { valid: false };
  }
  const trimmed = inputCode.normalize("NFC").trim();
  if (!trimmed) return { valid: false };

  await ensurePasswordTable(env);

  try {
    const { results } = await env.DB.prepare(
      "SELECT secret_code_hash FROM access_passwords WHERE id = 'admin-master'",
    ).all();
    const row = results?.[0] as { secret_code_hash?: string | null } | undefined;
    if (row && typeof row.secret_code_hash === "string" && row.secret_code_hash.length > 0) {
      return { valid: await verifyPasswordHash(trimmed, row.secret_code_hash) };
    }
  } catch (err) {
    // A lookup failure must never fall back to a public default: the hash may
    // exist and simply be unreadable right now, in which case accepting the
    // development code would bypass the customized second factor.
    if (!isMissingColumnError(err, "secret_code_hash") && !isMissingTableError(err, "access_passwords")) {
      logError("Failed to query secret_code_hash from D1:", err);
      return { valid: false, unavailable: true };
    }
  }

  // Explicitly configured environment secret: valid on every host.
  const envSecret = env.ADMIN_SECRET_CODE?.trim();
  if (envSecret) {
    const inputHash = await hashToken(trimmed);
    const configuredHash = await hashToken(envSecret.normalize("NFC"));
    return { valid: timingSafeEqual(inputHash, configuredHash) };
  }

  // No secret configured at all: the committed development default is only
  // acceptable where the deployment cannot be a public one.
  if (!allowDevDefault) {
    return {
      valid: false,
      unavailable: true,
      error:
        "管理者ログインの第二要素が未設定です。Worker Secret「ADMIN_SECRET_CODE」を設定してください。",
    };
  }
  const inputHash = await hashToken(trimmed);
  const defaultHash = await hashToken(DEFAULT_DEV_ADMIN_SECRET_CODE.normalize("NFC"));
  return { valid: timingSafeEqual(inputHash, defaultHash) };
}

/** Boolean compatibility shim: collapses "unavailable" into `false`. Request boundaries use `verifyAdminSecretCodeDetailed` (W-01). */
export async function verifyAdminSecretCode(
  env: Env,
  inputCode: string,
  allowDevDefault: boolean = isTestRuntime(),
): Promise<boolean> {
  return (await verifyAdminSecretCodeDetailed(env, inputCode, allowDevDefault)).valid;
}

/**
 * Check whether the given IP is currently locked out from admin logins.
 */
export async function checkAdminLoginLockout(
  env: Env,
  ip: string,
): Promise<{ locked: boolean; remainingSeconds: number; remainingAttempts: number; failedCount: number }> {
  await ensurePasswordTable(env);
  const now = Math.floor(Date.now() / 1000);
  try {
    const { results } = await env.DB.prepare(
      "SELECT failed_count, last_failed_at, locked_until FROM admin_login_attempts WHERE ip = ?",
    )
      .bind(ip)
      .all();
    const row = results?.[0] as
      | { failed_count?: number; last_failed_at?: number; locked_until?: number }
      | undefined;
    if (!row) {
      return { locked: false, remainingSeconds: 0, remainingAttempts: ADMIN_LOGIN_MAX_ATTEMPTS, failedCount: 0 };
    }

    const lockedUntil = Number(row.locked_until) || 0;
    if (lockedUntil > now) {
      const remainingSeconds = lockedUntil - now;
      return {
        locked: true,
        remainingSeconds,
        remainingAttempts: 0,
        failedCount: Number(row.failed_count) || ADMIN_LOGIN_MAX_ATTEMPTS,
      };
    }

    if (lockedUntil > 0 && lockedUntil <= now) {
      return { locked: false, remainingSeconds: 0, remainingAttempts: ADMIN_LOGIN_MAX_ATTEMPTS, failedCount: 0 };
    }

    const lastFailedAt = Number(row.last_failed_at) || 0;
    if (now - lastFailedAt > ADMIN_LOGIN_LOCKOUT_SECONDS) {
      return { locked: false, remainingSeconds: 0, remainingAttempts: ADMIN_LOGIN_MAX_ATTEMPTS, failedCount: 0 };
    }

    const count = Number(row.failed_count) || 0;
    const remainingAttempts = Math.max(0, ADMIN_LOGIN_MAX_ATTEMPTS - count);
    return { locked: false, remainingSeconds: 0, remainingAttempts, failedCount: count };
  } catch (err) {
    // Fail closed: if the attempt table cannot be read, the lockout state is
    // unknown, and admitting the login would disable the only brute-force
    // protection on the admin second factor. The endpoint reports a lockout
    // (429) and the operator sees the error in the logs.
    logError("Failed to check admin login lockout:", err);
    return {
      locked: true,
      remainingSeconds: ADMIN_LOGIN_LOCKOUT_SECONDS,
      remainingAttempts: 0,
      failedCount: ADMIN_LOGIN_MAX_ATTEMPTS,
    };
  }
}

/**
 * Record a failed admin login attempt for the given IP and apply lockout if max reached.
 *
 * The increment happens inside the statement: the previous SELECT-then-write
 * sequence computed `failed_count` in JavaScript, so N concurrent wrong
 * guesses all read the same value and wrote the same `+1` result — a batch of
 * parallel attempts counted as a single failure and crossed the advertised
 * 5-attempt threshold far more often than 5 guesses. The response values are
 * read back afterwards (best-effort reporting; the authoritative gate is
 * `checkAdminLoginLockout`, which runs before every attempt).
 */
export async function recordAdminLoginFailure(
  env: Env,
  ip: string,
): Promise<{
  locked: boolean;
  remainingSeconds: number;
  remainingAttempts: number;
  failedCount: number;
  /** True when the attempt could not be recorded (D1 failure); callers must 503. */
  unavailable?: boolean;
}> {
  await ensurePasswordTable(env);
  const now = Math.floor(Date.now() / 1000);
  try {
    // Only continue incrementing an active (non-expired) attempt window; once a
    // lockout has elapsed (`locked_until <= now`), the next failure starts a
    // fresh 5-attempt window instead of immediately re-locking at 6 attempts.
    await env.DB.prepare(
      `INSERT INTO admin_login_attempts (ip, failed_count, last_failed_at, locked_until)
       VALUES (?, 1, ?, 0)
       ON CONFLICT(ip) DO UPDATE SET
         failed_count = CASE
           WHEN admin_login_attempts.last_failed_at >= ?
             AND (COALESCE(admin_login_attempts.locked_until, 0) <= 0 OR admin_login_attempts.locked_until > excluded.last_failed_at)
           THEN admin_login_attempts.failed_count + 1
           ELSE 1
         END,
         last_failed_at = excluded.last_failed_at,
         locked_until = CASE
           WHEN (
             CASE
               WHEN admin_login_attempts.last_failed_at >= ?
                 AND (COALESCE(admin_login_attempts.locked_until, 0) <= 0 OR admin_login_attempts.locked_until > excluded.last_failed_at)
               THEN admin_login_attempts.failed_count + 1
               ELSE 1
             END
           ) >= ? THEN ?
           ELSE 0
         END`,
    )
      .bind(ip, now, now - ADMIN_LOGIN_LOCKOUT_SECONDS, now - ADMIN_LOGIN_LOCKOUT_SECONDS, ADMIN_LOGIN_MAX_ATTEMPTS, now + ADMIN_LOGIN_LOCKOUT_SECONDS)
      .run();

    const { results } = await env.DB.prepare(
      "SELECT failed_count, last_failed_at, locked_until FROM admin_login_attempts WHERE ip = ?",
    )
      .bind(ip)
      .all();
    const row = results?.[0] as
      | { failed_count?: number; last_failed_at?: number; locked_until?: number }
      | undefined;

    const failedCount = Number(row?.failed_count) || 1;
    const lockedUntil = Number(row?.locked_until) || 0;
    const locked = lockedUntil > now;
    const remainingAttempts = Math.max(0, ADMIN_LOGIN_MAX_ATTEMPTS - failedCount);
    return {
      locked,
      remainingSeconds: locked ? lockedUntil - now : 0,
      remainingAttempts,
      failedCount,
    };
  } catch (err) {
    // Fail closed: an unrecordable failure must neither admit the attempt nor
    // be reported as a normal wrong-password (which would let an attacker
    // exhaust guesses while the counter stays at zero). The endpoint answers
    // 503 for `unavailable` attempts.
    logError("Failed to record admin login failure:", err);
    return {
      locked: true,
      remainingSeconds: ADMIN_LOGIN_LOCKOUT_SECONDS,
      remainingAttempts: 0,
      failedCount: ADMIN_LOGIN_MAX_ATTEMPTS,
      unavailable: true,
    };
  }
}

/**
 * D1-backed evaluation-slot budget for `/api/auth/admin-login`.
 *
 * The lockout counter (`admin_login_attempts`) is written only *after* a guess
 * has been verified. Every request checks the lockout with a read first, so a
 * parallel burst of requests all observed "not locked" and had every guess
 * evaluated: the advertised cap of `ADMIN_LOGIN_MAX_ATTEMPTS` limited how many
 * failures were *recorded*, not how many candidate secret codes / passwords
 * were *tried*. This slot budget is charged atomically (the same UPSERT
 * discipline as the rate limiter) before any credential is compared, so a
 * burst evaluates at most `ADMIN_LOGIN_MAX_ATTEMPTS` guesses per lockout
 * window, across isolates.
 *
 * The window length matches `ADMIN_LOGIN_LOCKOUT_SECONDS` so the slot budget
 * and the failure counter expire together. Non-guess outcomes (infrastructure
 * failures, the password limiter refusing an attempt) give the slot back, and
 * a successful login clears the budget together with the failure counter.
 */
export const ADMIN_LOGIN_SLOT_ENDPOINT = "admin-login-slot";

export interface AdminLoginSlotReservation {
  /** True when this request may evaluate one guess. */
  allowed: boolean;
  /** True when the slot budget could not be charged (D1 failure) — callers 503. */
  unavailable?: boolean;
}

/**
 * Atomically charge one credential-evaluation slot for `ip`.
 *
 * Fails closed: if the budget cannot be charged, admitting the request would
 * leave parallel guessing unbounded, so callers answer 503 instead of guessing.
 */
export async function reserveAdminLoginAttemptSlot(
  env: Env,
  ip: string,
): Promise<AdminLoginSlotReservation> {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - ADMIN_LOGIN_LOCKOUT_SECONDS;
  try {
    const result = await env.DB.prepare(
      "INSERT INTO rate_limits (ip, endpoint, request_count, window_start) VALUES (?, ?, 1, ?) ON CONFLICT(ip, endpoint) DO UPDATE SET request_count = CASE WHEN rate_limits.window_start <= ? THEN 1 ELSE rate_limits.request_count + 1 END, window_start = CASE WHEN rate_limits.window_start <= ? THEN excluded.window_start ELSE rate_limits.window_start END WHERE rate_limits.window_start <= ? OR rate_limits.request_count < ?",
    )
      .bind(
        ip,
        ADMIN_LOGIN_SLOT_ENDPOINT,
        now,
        windowStart,
        windowStart,
        windowStart,
        ADMIN_LOGIN_MAX_ATTEMPTS,
      )
      .run();
    const changes = (result as { meta?: { changes?: number } }).meta?.changes;
    // D1 always reports meta.changes; lightweight test adapters may omit it
    // and are treated as an admitted slot (same convention as checkRateLimit).
    return { allowed: changes === undefined || changes === 1 };
  } catch (err) {
    logError("Failed to reserve admin login evaluation slot:", err);
    return { allowed: false, unavailable: true };
  }
}

/** Give back one slot charged by `reserveAdminLoginAttemptSlot` for a non-guess outcome. */
export async function releaseAdminLoginAttemptSlot(env: Env, ip: string): Promise<void> {
  try {
    await env.DB.prepare(
      "UPDATE rate_limits SET request_count = CASE WHEN request_count > 1 THEN request_count - 1 ELSE 0 END WHERE ip = ? AND endpoint = ?",
    )
      .bind(ip, ADMIN_LOGIN_SLOT_ENDPOINT)
      .run();
  } catch (err) {
    // The slot expires with its window; failing to release it early only
    // removes one cheap retry from the budget.
    logWarn("Failed to release admin login evaluation slot:", err);
  }
}

/** Clear the evaluation-slot budget after a successful login. */
export async function clearAdminLoginAttemptSlots(env: Env, ip: string): Promise<void> {
  try {
    await env.DB.prepare("DELETE FROM rate_limits WHERE ip = ? AND endpoint = ?")
      .bind(ip, ADMIN_LOGIN_SLOT_ENDPOINT)
      .run();
  } catch (err) {
    logWarn("Failed to clear admin login evaluation slots:", err);
  }
}

/**
 * Reset failed admin login attempts upon successful login.
 */
export async function resetAdminLoginAttempts(env: Env, ip: string): Promise<void> {
  await ensurePasswordTable(env);
  try {
    await env.DB.prepare("DELETE FROM admin_login_attempts WHERE ip = ?")
      .bind(ip)
      .run();
  } catch (err) {
    logError("Failed to reset admin login attempts:", err);
  }
}

export const ADMIN_LOGIN_ATTEMPT_RETENTION_SECONDS = 24 * 60 * 60;
export const RATE_LIMIT_ROW_RETENTION_SECONDS = 3600;
export const SYNC_QUOTA_RETENTION_DAYS = 7;

/**
 * Purge rows that no longer gate anything.
 *
 * All four tables are written by unauthenticated traffic: rate limit windows,
 * administrator sessions (expired tokens must not linger), admin login
 * attempts (one row per attacking IP), and sync quota records. Without a purge
 * they grow without bound on a write-quota-limited D1 database.
 */
export async function purgeExpiredSecurityRows(
  env: Env,
  now: number = Math.floor(Date.now() / 1000),
): Promise<void> {
  const syncQuotaCutoffDay = jstDateString(
    new Date(now * 1000 - SYNC_QUOTA_RETENTION_DAYS * 86400 * 1000),
  );
  const jobs: { sql: string; params: (number | string)[]; table: string }[] = [
    {
      table: "rate_limits",
      sql: "DELETE FROM rate_limits WHERE window_start < ?",
      params: [now - RATE_LIMIT_ROW_RETENTION_SECONDS],
    },
    {
      table: "admin_sessions",
      sql: "DELETE FROM admin_sessions WHERE expires_at <= ?",
      params: [now],
    },
    {
      table: "admin_login_attempts",
      sql: "DELETE FROM admin_login_attempts WHERE last_failed_at < ? AND locked_until <= ?",
      params: [now - ADMIN_LOGIN_ATTEMPT_RETENTION_SECONDS, now],
    },
    {
      table: "sync_quota",
      sql: "DELETE FROM sync_quota WHERE day < ?",
      params: [syncQuotaCutoffDay],
    },
  ];

  if (typeof env.DB?.batch === "function") {
    try {
      await env.DB.batch(jobs.map((job) => env.DB.prepare(job.sql).bind(...job.params)));
      return;
    } catch {
      // Fallback to individual execution with missing table error handling
    }
  }

  await Promise.all(
    jobs.map(async (job) => {
      try {
        await env.DB.prepare(job.sql).bind(...job.params).run();
      } catch (err) {
        // A missing optional table (legacy database) is expected; anything else
        // is worth a log line but must not fail the request that triggered it.
        if (!isMissingTableError(err, job.table)) {
          logWarn(`purgeExpiredSecurityRows: failed to purge ${job.table}:`, err);
        }
      }
    }),
  );
}


export interface AuthCacheEntry {
  result: AuthResult;
  expiresAt: number;
}
export const authCache = new Map<string, AuthCacheEntry>();
export const MAX_AUTH_CACHE_SIZE = 200;

export const NEGATIVE_AUTH_CACHE_TTL_MS = 30 * 1000;
export const MAX_NEGATIVE_AUTH_CACHE_SIZE = 500;

export interface NegativeAuthCacheEntry {
  expiresAt: number;
  scope?: "all" | "non-admin";
}

export const negativeAuthCache = new Map<string, NegativeAuthCacheEntry>();

export function setNegativeAuthCache(key: string, entry: NegativeAuthCacheEntry): void {
  if (negativeAuthCache.size >= MAX_NEGATIVE_AUTH_CACHE_SIZE) {
    const oldestKey = negativeAuthCache.keys().next().value;
    if (oldestKey) negativeAuthCache.delete(oldestKey);
  }
  negativeAuthCache.set(key, entry);
}

// Incremented whenever the cache is cleared so a verification that started
// before a password change cannot re-populate the cache with the previous
// password's result afterwards (that would keep the old password valid for
// the full cache TTL).
let authCacheGeneration = 0;

export function setAuthCache(key: string, entry: AuthCacheEntry): void {
  if (authCache.size >= MAX_AUTH_CACHE_SIZE) {
    const oldestKey = authCache.keys().next().value;
    if (oldestKey) authCache.delete(oldestKey);
  }
  authCache.set(key, entry);
}

export function clearAuthCache(): void {
  authCache.clear();
  negativeAuthCache.clear();
  authCacheGeneration += 1;
}

export async function upgradeLegacyPasswordHash(
  env: Env,
  id: string,
  password: string,
  storedHash: string,
): Promise<void> {
  if (isModernPasswordHash(storedHash)) return;
  try {
    const upgradedHash = await hashPassword(password);
    // Guard the write with the verified hash: if the password was rotated
    // concurrently, this upgrade must not overwrite the new hash with one
    // derived from the previous password (which would silently revert the
    // rotation).
    await env.DB.prepare(
      "UPDATE access_passwords SET password_hash = ?, updated_at = ? WHERE id = ? AND password_hash = ?",
    )
      .bind(upgradedHash, Math.floor(Date.now() / 1000), id, storedHash)
      .run();
    // Migration visibility (P3): legacy unsalted SHA-256 hashes are upgraded
    // lazily on successful login. Emitting one log line per upgrade lets
    // operators watch the migration progress in Worker logs; once no more
    // "upgraded legacy password hash" lines appear, every active account has
    // been migrated to PBKDF2 and the legacy verification path is dormant.
    logInfo(`Upgraded legacy password hash to PBKDF2 for account: ${id}`);
  } catch (err) {
    // A successful login must not fail just because a best-effort migration
    // could not be persisted. The next login can retry the upgrade.
    logError("Failed to upgrade legacy password hash:", err);
  }
}

/**
 * Upper bound on full PBKDF2 verifications performed by a single
 * findPasswordCollision call. Each verification runs ~100k SHA-256 iterations,
 * so this cap keeps admin operations (password create/update) well inside the
 * Workers CPU limit even when the access_passwords table grows large.
 *
 * The cap must stay far above any realistic account count: it is a CPU guard,
 * and reaching it degrades collision detection (a collision beyond the cap is
 * reported as "no collision"). At ~10-20ms per verification, 200 checks still
 * complete in a few seconds.
 */
export const MAX_PASSWORD_COLLISION_VERIFICATIONS = 200;

export interface PasswordCollisionCheckResult {
  hasCollision: boolean;
  isMasterAdminCollision?: boolean;
  isAdminCollision?: boolean;
  collidingId?: string;
  collidingName?: string;
  collidingRole?: "admin" | "user";
  /** True when the collision check could not query D1; callers must 503. */
  unavailable?: boolean;
}

export async function findPasswordCollision(
  env: Env,
  candidatePassword: string,
  excludeId?: string | null,
): Promise<PasswordCollisionCheckResult> {
  // 1. Check against admin-master if excludeId is not admin-master
  if (excludeId !== "admin-master") {
    let masterRow: { id: string; name: string; password_hash: string } | undefined;
    try {
      const adminMasterRows = await env.DB.prepare(
        "SELECT id, name, password_hash FROM access_passwords WHERE id = 'admin-master'",
      ).all();
      masterRow = (adminMasterRows.results || []).find((r: D1Row) => r.id === "admin-master") as
        { id: string; name: string; password_hash: string } | undefined;
    } catch {
      // Table may not exist or query error; fallback to env check below
    }

    if (masterRow && masterRow.password_hash) {
      if (await verifyPasswordHash(candidatePassword, masterRow.password_hash)) {
        return {
          hasCollision: true,
          isMasterAdminCollision: true,
          isAdminCollision: true,
          collidingId: "admin-master",
          collidingName: masterRow.name || "マスター管理者",
          collidingRole: "admin",
        };
      }
    } else if (env.ADMIN_PASSWORD) {
      const trimmedEnvAdmin = env.ADMIN_PASSWORD.trim();
      if (
        trimmedEnvAdmin &&
        timingSafeEqual(await hashToken(trimmedEnvAdmin), await hashToken(candidatePassword))
      ) {
        return {
          hasCollision: true,
          isMasterAdminCollision: true,
          isAdminCollision: true,
          collidingId: "admin-master",
          collidingName: "管理者",
          collidingRole: "admin",
        };
      }
    }
  }

  // 2. Check against other accounts in access_passwords
  try {
    const query = excludeId
      ? "SELECT id, name, role, password_hash FROM access_passwords WHERE id != ? AND id != 'admin-master'"
      : "SELECT id, name, role, password_hash FROM access_passwords WHERE id != 'admin-master'";
    const stmt = excludeId ? env.DB.prepare(query).bind(excludeId) : env.DB.prepare(query);
    const { results } = await stmt.all();

    // Each PBKDF2 verification costs ~100k SHA-256 iterations. Verifying every
    // row unbounded would push admin operations past the Workers CPU limit as
    // the user count grows, so cap the number of full verifications per call.
    let verified = 0;
    for (const row of results || []) {
      const r = row as { id: string; name: string; role?: "admin" | "user"; password_hash: string };
      if (!r.password_hash) continue;
      if (verified >= MAX_PASSWORD_COLLISION_VERIFICATIONS) {
        logWarn(
          `findPasswordCollision: verification cap (${MAX_PASSWORD_COLLISION_VERIFICATIONS}) reached; ` +
            "remaining rows were not checked for password collisions",
        );
        break;
      }
      verified += 1;
      if (await verifyPasswordHash(candidatePassword, r.password_hash)) {
        const isAdmin = r.role === "admin";
        return {
          hasCollision: true,
          isMasterAdminCollision: false,
          isAdminCollision: isAdmin,
          collidingId: r.id,
          collidingName: r.name,
          collidingRole: r.role || "user",
        };
      }
    }
  } catch (err) {
    logError("findPasswordCollision DB error:", err);
    return { hasCollision: false, unavailable: true };
  }

  return { hasCollision: false };
}

// Maximum password length accepted at authentication. This bounds the CPU
// cost of SHA-256 hashing and PBKDF2 verification per request, preventing a
// single attacker from forcing the Worker to hash multi-megabyte payloads.
// This matches the maximum length enforced when creating passwords.
export const MAX_AUTH_PASSWORD_LENGTH = 100;

/**
 * Verify an account password.
 *
 * `allowAdmin` exists because `/api/auth/verify` is the unauthenticated
 * password oracle: it must never evaluate the master admin row or any account
 * whose role is "admin". Such rows are skipped entirely (no PBKDF2 work, no
 * distinguishable error) and every failure returns the same generic message.
 */
export async function authenticatePassword(
  request: Request,
  env: Env,
  explicitPassword?: string | null,
  rateLimitEndpoint = "auth-api",
  ctx?: WorkerExecutionContext,
  allowAdmin = true,
): Promise<AuthResult> {
  // Read the Authorization header once: calling `get` twice (once for the
  // `startsWith` guard, once for the value) needed a non-null assertion for
  // the second read, and the two reads can disagree when headers are mutated.
  // `x-admin-key` is a deprecated inbound alias of `x-auth-password`: the
  // client no longer sends it (C-2), but older cached frontends still do, so
  // the server keeps accepting it instead of breaking them. It grants nothing
  // `x-auth-password` does not grant; privileged paths ignore both and
  // require `x-admin-session` via `authenticateAdmin`.
  const authorizationHeader = request.headers.get("authorization");
  const bearerPassword =
    authorizationHeader?.startsWith("Bearer ")
      ? authorizationHeader.slice("Bearer ".length).trim()
      : null;
  const pwd =
    explicitPassword !== undefined && explicitPassword !== null
      ? typeof explicitPassword === "string"
        ? explicitPassword.trim()
        : ""
      : request.headers.get("x-auth-password")?.trim() ||
        request.headers.get("x-admin-key")?.trim() ||
        bearerPassword ||
        "";

  if (!pwd) {
    return { authenticated: false, error: "パスワードが指定されていません" };
  }

  // Reject oversized passwords before hashing to prevent CPU exhaustion.
  // The rate limit alone is not sufficient: a bounded number of long-password
  // requests can still consume a disproportionate share of Worker CPU.
  if (pwd.length > MAX_AUTH_PASSWORD_LENGTH) {
    return { authenticated: false, error: "パスワードが長すぎます" };
  }

  const pwdHash = await hashToken(pwd);

  // Schema bootstrap must happen BEFORE the fail-closed rate-limit check. On a
  // fresh, unmigrated database the rate_limits INSERT inside checkRateLimit
  // would fail, fail closed, and report a misleading "rate limit exceeded"
  // error on every login attempt, because the best-effort ensurePasswordTable()
  // call inside the try block below would never be reached.
  await ensurePasswordTable(env);

  const ip = getClientIp(request);
  // Keep login verification separate from authenticated API traffic. Otherwise
  // routine administration can exhaust the stricter login-attempt budget.
  const limitMax = rateLimitEndpoint === "auth-login" ? AUTH_RATE_LIMIT_MAX : RATE_LIMIT_MAX;
  if (!(await checkRateLimit(env, ip, rateLimitEndpoint, limitMax, true, ctx))) {
    return {
      authenticated: false,
      error: AUTH_RATE_LIMIT_ERROR_MESSAGE,
      rateLimited: true,
    };
  }

  // The cache read happens AFTER the rate limit: a cached credential used to
  // bypass the limiter entirely, so a hit was both unthrottled and able to keep
  // authenticating for the cache TTL from an isolate that had not seen the
  // password change.
  //
  // The cache is keyed by the SHA-256 of the raw password. Password uniqueness
  // is enforced on create/update (findPasswordCollision), so at most one account
  // can match a given key and caching user results cannot serve one account's
  // role/limits to another. Every mutation clears the cache, so deactivation and
  // limit changes take effect immediately; the TTL only bounds staleness for
  // isolates that missed the clear.
  const cachedAuth = authCache.get(pwdHash);
  if (cachedAuth && Date.now() < cachedAuth.expiresAt) {
    if (allowAdmin || cachedAuth.result.role !== "admin") {
      return cachedAuth.result;
    }
  }

  const cachedNegative = negativeAuthCache.get(pwdHash);
  if (cachedNegative) {
    if (Date.now() < cachedNegative.expiresAt) {
      if (cachedNegative.scope === "all" || !allowAdmin) {
        return { authenticated: false, error: INCORRECT_PASSWORD_MESSAGE };
      }
    } else {
      negativeAuthCache.delete(pwdHash);
    }
  }
  // Snapshot the generation before verifying: if a password change clears the
  // cache while this verification is in flight, the result must not be cached
  // (the old password would otherwise keep authenticating for the TTL).
  const cacheGenerationAtStart = authCacheGeneration;

  try {
    // 1. Check if customized master admin password exists in D1. Skipped
    // entirely when the caller may not receive admin results.
    if (allowAdmin) {
      const { results: adminMasterRows } = await env.DB.prepare(
        "SELECT id, name, password_hash, role, max_stocks, is_active FROM access_passwords WHERE id = 'admin-master'",
      ).all();

      const masterRow = (adminMasterRows || []).find((r: D1Row) => r.id === "admin-master") as
        | {
            id: string;
            name: string;
            password_hash: string;
            role: "admin";
            max_stocks: number | null;
            is_active: number;
          }
        | undefined;

      if (masterRow) {
        // Once a master row exists, only that row may authenticate the master
        // account. In particular, an unavailable D1 must never re-enable a
        // fallback password.
        if (
          masterRow.is_active === 1 &&
          typeof masterRow.password_hash === "string" &&
          (await verifyPasswordHash(pwd, masterRow.password_hash))
        ) {
          await upgradeLegacyPasswordHash(env, masterRow.id, pwd, masterRow.password_hash);
          const res: AuthResult = {
            authenticated: true,
            role: "admin",
            name: masterRow.name || "管理者",
            maxStocks: null,
            maxIndices: null,
            id: "admin-master",
          };
          if (cacheGenerationAtStart === authCacheGeneration) {
            setAuthCache(pwdHash, { result: res, expiresAt: Date.now() + 60 * 1000 });
            negativeAuthCache.delete(pwdHash);
          }
          return res;
        }
      } else {
        // A first deployment may use the secret configured in the Worker
        // environment. There is deliberately no built-in/default password.
        const masterAdminPassword = env.ADMIN_PASSWORD?.trim();
        if (masterAdminPassword && timingSafeEqual(await hashToken(masterAdminPassword), pwdHash)) {
          const res: AuthResult = {
            authenticated: true,
            role: "admin",
            name: "管理者",
            maxStocks: null,
            maxIndices: null,
            id: "admin-master",
          };
          if (cacheGenerationAtStart === authCacheGeneration) {
            setAuthCache(pwdHash, { result: res, expiresAt: Date.now() + 60 * 1000 });
            negativeAuthCache.delete(pwdHash);
          }
          return res;
        }
      }
    }

    // 2. D1 access_passwords check for standard users / secondary admins
    let passwordRows: D1Row[] | undefined;
    try {
      const dbRes = await env.DB.prepare(
        allowAdmin
          ? "SELECT id, name, role, max_stocks, max_indices, is_active, password_hash FROM access_passwords WHERE is_active = 1 AND id != 'admin-master' ORDER BY created_at ASC"
          : "SELECT id, name, role, max_stocks, max_indices, is_active, password_hash FROM access_passwords WHERE is_active = 1 AND id != 'admin-master' AND role != 'admin' ORDER BY created_at ASC",
      ).all();
      passwordRows = dbRes.results;
    } catch (lookupErr: unknown) {
      if (!isMissingColumnError(lookupErr, "max_indices")) throw lookupErr;
      const dbRes = await env.DB.prepare(
        allowAdmin
          ? "SELECT id, name, role, max_stocks, is_active, password_hash FROM access_passwords WHERE is_active = 1 AND id != 'admin-master' ORDER BY created_at ASC"
          : "SELECT id, name, role, max_stocks, is_active, password_hash FROM access_passwords WHERE is_active = 1 AND id != 'admin-master' AND role != 'admin' ORDER BY created_at ASC",
      ).all();
      passwordRows = dbRes.results;
    }

    let checkedCount = 0;
    let scanTruncated = false;
    for (const row of passwordRows || []) {
      const user = row as {
        id: string;
        name: string;
        role: "admin" | "user";
        max_stocks: number | null;
        max_indices?: number | null;
        is_active: number;
        password_hash: string;
      };
      if (typeof user.password_hash !== "string") {
        continue;
      }
      // Defence in depth: the SQL above already excludes admin rows for
      // non-admin callers, but a legacy adapter or an unexpected schema must
      // not turn this scan into an admin password oracle.
      if (!allowAdmin && user.role === "admin") {
        continue;
      }
      checkedCount++;
      if (!(await verifyPasswordHash(pwd, user.password_hash))) {
        if (checkedCount >= MAX_AUTH_ROW_VERIFICATIONS) {
          // The budget ran out before every active account was checked. Report
          // a distinct error so the operator can see the cause; reporting
          // "wrong password" here permanently locked out the remaining
          // accounts with no way to diagnose why.
          scanTruncated = true;
          break;
        }
        continue;
      }
      await upgradeLegacyPasswordHash(env, user.id, pwd, user.password_hash);
      const res: AuthResult = {
        authenticated: true,
        role: user.role,
        name: user.name,
        maxStocks:
          user.max_stocks !== null && user.max_stocks !== undefined
            ? Number(user.max_stocks)
            : null,
        maxIndices:
          user.max_indices !== null && user.max_indices !== undefined
            ? Number(user.max_indices)
            : null,
        id: user.id,
      };
      if (cacheGenerationAtStart === authCacheGeneration) {
        setAuthCache(pwdHash, { result: res, expiresAt: Date.now() + 60 * 1000 });
        negativeAuthCache.delete(pwdHash);
      }
      return res;
    }
    if (scanTruncated) {
      return {
        authenticated: false,
        error:
          "アカウント数が認証の検証上限を超えているため認証できません。管理者にお問い合わせください",
      };
    }
  } catch (err) {
    // Neither accepted nor rejected: an unreadable credential store is a 503,
    // never "wrong password" (W-01).
    logError("Auth DB error:", err);
    return {
      authenticated: false,
      error: AUTH_SERVICE_UNAVAILABLE_MESSAGE,
      unavailable: true,
    };
  }

  // A single generic message for every failure when admin results are not
  // allowed: the verify endpoint must not distinguish "no such account" from
  // "this is an admin password".
  if (cacheGenerationAtStart === authCacheGeneration) {
    setNegativeAuthCache(pwdHash, {
      expiresAt: Date.now() + NEGATIVE_AUTH_CACHE_TTL_MS,
      scope: allowAdmin ? "all" : "non-admin",
    });
  }
  return { authenticated: false, error: INCORRECT_PASSWORD_MESSAGE };
}

/**
 * Administrator sessions.
 *
 * The admin login (password + secret code + Turnstile) only proves the second
 * factor once; every privileged call afterwards presents the short-lived
 * session token issued here. The token is never stored: only its SHA-256 is
 * kept, so a database leak does not yield usable administrator credentials.
 */
export const ADMIN_SESSION_HEADER = "x-admin-session";
export const ADMIN_SESSION_TTL_SECONDS = 8 * 60 * 60;
export const ADMIN_SESSION_RATE_LIMIT_ENDPOINT = "admin-session";
// The dashboard issues a handful of privileged requests per view; the limit
// must not trip on ordinary use, only on an abusive loop.
export const ADMIN_SESSION_RATE_LIMIT_MAX = 120;

export function getAdminSessionToken(request: Request): string {
  return request.headers.get(ADMIN_SESSION_HEADER)?.trim() || "";
}

/**
 * Issue an administrator session and return the raw bearer token.
 *
 * `ip` is accepted for auditing: the account rate limiter keys on it, and the
 * only place a login IP is recorded is the Worker log (never the token row).
 */
export async function createAdminSession(
  env: Env,
  accountId: string,
  ip: string,
): Promise<string> {
  await ensurePasswordTable(env);
  const token = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await hashToken(token);
  const now = Math.floor(Date.now() / 1000);
  try {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO admin_sessions (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
    )
      .bind(tokenHash, accountId, now, now + ADMIN_SESSION_TTL_SECONDS)
      .run();
  } catch (err) {
    // Never report a successful 2FA login without a usable session: the caller
    // would render the admin surface and every request would 403.
    logError(`Failed to create admin session for ${accountId} from ${ip}:`, err);
    throw err;
  }
  return token;
}

/**
 * Resolve the presented `x-admin-session` header to an administrator.
 *
 * Fails closed on any infrastructure problem (rate limiter or D1), and requires
 * the account to still be an active admin: revoking the role or deactivating
 * the account invalidates every session it holds.
 */
export async function authenticateAdminSession(
  request: Request,
  env: Env,
  ctx?: WorkerExecutionContext,
): Promise<AuthResult> {
  const token = getAdminSessionToken(request);
  if (!token) {
    return { authenticated: false, error: "管理者セッションが必要です" };
  }
  if (token.length < 32 || token.length > 256) {
    return { authenticated: false, error: "管理者セッションが無効です" };
  }

  await ensurePasswordTable(env);
  const ip = getClientIp(request);
  if (
    !(await checkRateLimit(
      env,
      ip,
      ADMIN_SESSION_RATE_LIMIT_ENDPOINT,
      ADMIN_SESSION_RATE_LIMIT_MAX,
      true,
      ctx,
    ))
  ) {
    return {
      authenticated: false,
      error: "管理操作が多すぎます。しばらくしてから再試行してください",
      rateLimited: true,
    };
  }

  const tokenHash = await hashToken(token);
  const now = Math.floor(Date.now() / 1000);
  try {
    const { results } = await env.DB.prepare(
      `SELECT s.account_id, s.expires_at, p.id AS password_account_id, p.name, p.role, p.is_active, p.max_stocks, p.max_indices
       FROM admin_sessions s
       LEFT JOIN access_passwords p ON p.id = s.account_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
      .bind(tokenHash, now)
      .all();
    const row = (results || [])[0] as
      | {
          account_id?: string;
          expires_at?: number;
          password_account_id?: string | null;
          name?: string;
          role?: string;
          is_active?: number;
          max_stocks?: number | null;
          max_indices?: number | null;
        }
      | undefined;
    if (!row || typeof row.account_id !== "string" || row.account_id.length === 0) {
      return { authenticated: false, error: ADMIN_SESSION_INVALID_MESSAGE };
    }
    // If account_id is 'admin-master', it may exist purely from env.ADMIN_PASSWORD before being written to access_passwords
    if (row.account_id === "admin-master") {
      if (row.password_account_id) {
        if (row.role !== "admin" || row.is_active !== 1) {
          return { authenticated: false, error: ADMIN_SESSION_INVALID_MESSAGE };
        }
      } else {
        if (!env.ADMIN_PASSWORD?.trim()) {
          return { authenticated: false, error: ADMIN_SESSION_INVALID_MESSAGE };
        }
      }
      return {
        authenticated: true,
        role: "admin",
        name: typeof row.name === "string" && row.name.trim() ? row.name : "管理者",
        maxStocks: null,
        maxIndices: null,
        id: "admin-master",
      };
    }
    if (!row.password_account_id || row.role !== "admin" || row.is_active !== 1) {
      return { authenticated: false, error: ADMIN_SESSION_INVALID_MESSAGE };
    }
    return {
      authenticated: true,
      role: "admin",
      name: typeof row.name === "string" && row.name.trim() ? row.name : "管理者",
      maxStocks: row.max_stocks !== null && row.max_stocks !== undefined ? Number(row.max_stocks) : null,
      maxIndices:
        row.max_indices !== null && row.max_indices !== undefined ? Number(row.max_indices) : null,
      id: row.account_id,
    };
  } catch (err) {
    // The session lookup could not be evaluated, so this is neither an invalid
    // credential nor a permission failure: the request boundary must answer
    // 503, not "管理者権限が必要です" (B1).
    logError("Failed to validate admin session:", err);
    return {
      authenticated: false,
      error: AUTH_SERVICE_UNAVAILABLE_MESSAGE,
      unavailable: true,
    };
  }
}

/** Revoke one session (logout). Idempotent. */
export async function revokeAdminSession(env: Env, token: string): Promise<void> {
  const trimmed = typeof token === "string" ? token.trim() : "";
  if (!trimmed) return;
  try {
    const tokenHash = await hashToken(trimmed);
    await env.DB.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").bind(tokenHash).run();
  } catch (err) {
    if (!isMissingTableError(err, "admin_sessions")) {
      logError("Failed to revoke admin session:", err);
    }
  }
}

/** Revoke every session of one account (password change, account deletion). */
export async function revokeAdminSessionsForAccount(env: Env, accountId: string): Promise<void> {
  try {
    await env.DB.prepare("DELETE FROM admin_sessions WHERE account_id = ?").bind(accountId).run();
  } catch (err) {
    if (isMissingTableError(err, "admin_sessions")) return;
    // A revocation failure is a security failure: callers must not answer 200
    // as if the account's sessions were gone.
    logError("Failed to revoke admin sessions for account:", err);
    throw err;
  }
}

/** Revoke every administrator session (master password / secret code change). */
export async function revokeAllAdminSessions(env: Env): Promise<void> {
  try {
    await env.DB.prepare("DELETE FROM admin_sessions").run();
  } catch (err) {
    if (isMissingTableError(err, "admin_sessions")) return;
    logError("Failed to revoke all admin sessions:", err);
    throw err;
  }
}

export type AdminSessionRotationResult =
  | { ok: true; token: string }
  | { ok: false; reason: "revoke" | "issue" };

/**
 * Revoke every existing administrator session and issue a fresh one for the
 * caller after a master credential rotation.
 *
 * The two writes are reported separately so the endpoint never claims the
 * rotation fully succeeded when either half failed: a failed revocation must
 * not be hidden behind a new token, and a failed issuance must not be
 * reported as a generic 500 after the credential was already changed.
 */
export async function rotateAdminSessionsAfterCredentialChange(
  env: Env,
  accountId: string,
  ip: string,
): Promise<AdminSessionRotationResult> {
  try {
    await revokeAllAdminSessions(env);
  } catch {
    return { ok: false, reason: "revoke" };
  }
  try {
    return { ok: true, token: await createAdminSession(env, accountId, ip) };
  } catch {
    return { ok: false, reason: "issue" };
  }
}

/**
 * Cleanup statements run in the same batch as an account deletion.
 *
 * `owner_both` clears the ownership credentials of every index the account
 * created; without it, deleting a user left their owner tokens valid forever
 * (SEC-05). The remaining steps degrade gracefully on a schema that predates
 * the corresponding column/table.
 */
export type AccountCleanupStep = "owner_both" | "owner_hash" | "creator" | "sessions";

export const ACCOUNT_CLEANUP_SQL: Record<AccountCleanupStep, string> = {
  owner_both:
    "UPDATE indices SET owner_token_hash = NULL, owner_token_issued_at = NULL WHERE creator_id = ?",
  owner_hash: "UPDATE indices SET owner_token_hash = NULL WHERE creator_id = ?",
  creator: "UPDATE indices SET creator_id = NULL WHERE creator_id = ?",
  sessions: "DELETE FROM admin_sessions WHERE account_id = ?",
};

/**
 * Drop the cleanup steps a legacy schema cannot host.
 *
 * Returns false when the error is unrelated to an optional schema object, so
 * the caller rethrows instead of looping forever on a genuine failure.
 */
export function dropUnsupportedAccountCleanupStep(
  steps: AccountCleanupStep[],
  error: unknown,
): boolean {
  const hasOwnerStep = steps.includes("owner_both") || steps.includes("owner_hash");
  if (hasOwnerStep && isMissingColumnError(error, "creator_id")) {
    // Without `creator_id` the ownership statements cannot be scoped to the
    // account at all, and `creator` itself is unavailable too.
    const remaining = steps.filter((step) => step === "sessions");
    steps.length = 0;
    steps.push(...remaining);
    return true;
  }
  if (steps.includes("owner_both") && isMissingColumnError(error, "owner_token_issued_at")) {
    steps.splice(steps.indexOf("owner_both"), 1, "owner_hash");
    return true;
  }
  if (steps.includes("owner_both") && isMissingColumnError(error, "owner_token_hash")) {
    steps.splice(steps.indexOf("owner_both"), 1);
    return true;
  }
  if (steps.includes("owner_hash") && isMissingColumnError(error, "owner_token_hash")) {
    steps.splice(steps.indexOf("owner_hash"), 1);
    return true;
  }
  if (steps.includes("creator") && isMissingColumnError(error, "creator_id")) {
    steps.splice(steps.indexOf("creator"), 1);
    return true;
  }
  if (steps.includes("sessions") && isMissingTableError(error, "admin_sessions")) {
    steps.splice(steps.indexOf("sessions"), 1);
    return true;
  }
  return false;
}

/**
 * Test-only switch for the legacy "administrator password alone is enough"
 * path.
 *
 * Production can never reach it: `isAdminPasswordFallbackAllowed()` returns
 * false whenever `isTestRuntime()` is false, regardless of this override. Tests
 * keep working because the pre-existing suite authenticates admin endpoints
 * with `x-auth-password` only; a dedicated regression test disables the
 * fallback to assert that a password-only admin call is rejected in production
 * behaviour.
 */
let passwordAdminFallbackOverride: boolean | null = null;

export function setAllowPasswordAdminFallbackForTests(allow: boolean | null): void {
  passwordAdminFallbackOverride = allow;
}

export function isAdminPasswordFallbackAllowed(): boolean {
  if (!isTestRuntime()) return false;
  return passwordAdminFallbackOverride ?? true;
}

/**
 * The single gate for every privileged path.
 *
 * A valid `x-admin-session` is required; the password alone is never enough
 * (except for the test-only fallback above).
 */
export async function authenticateAdmin(
  request: Request,
  env: Env,
  ctx?: WorkerExecutionContext,
): Promise<AuthResult> {
  const sessionAuth = await authenticateAdminSession(request, env, ctx);
  if (sessionAuth.authenticated) return sessionAuth;
  if (!isAdminPasswordFallbackAllowed()) return sessionAuth;

  const passwordAuth = await authenticatePassword(request, env, null, "auth-api", ctx);
  if (passwordAuth.authenticated && passwordAuth.role === "admin") {
    return passwordAuth;
  }
  return sessionAuth;
}

/**
 * Response for a refused administrative request.
 *
 * A rate-limited attempt (or a limiter that failed closed) is a 429 carrying
 * the limiter's message; a missing or invalid administrator session is a 403.
 * Reporting both as "管理者権限が必要です" made a D1 outage indistinguishable
 * from a permission problem, for the user and for the operator.
 */
export function adminAuthFailureResponse(auth: AuthResult, request: Request): Response {
  if (auth.rateLimited) {
    return json({ error: auth.error || RATE_LIMIT_ERROR_MESSAGE }, 429, request);
  }
  if (auth.unavailable) {
    // A D1 outage is not an authorization decision. Keep the same `{ error }`
    // envelope the client already parses, but make the failure retryable.
    return json({ error: auth.error || AUTH_SERVICE_UNAVAILABLE_MESSAGE }, 503, request);
  }
  return json({ error: ADMIN_REQUIRED_MESSAGE }, 403, request);
}

/**
 * Refusal response for a password-authenticated mutation (W-01 / W-04).
 *
 * A refused limiter is a 429 and an unreadable credential store is a 503 —
 * neither may be reported as a wrong or missing password (401). `authorized`
 * absorbs each route's own rule; when it is false the route's own 401 message
 * is returned. Null means the attempt is allowed.
 */
function passwordAuthFailureResponse(
  auth: AuthResult,
  request: Request,
  unauthorizedMessage: string,
  authorized: boolean = auth.authenticated,
): Response | null {
  if (auth.rateLimited) {
    return json({ error: auth.error || RATE_LIMIT_ERROR_MESSAGE }, 429, request);
  }
  if (auth.unavailable) {
    return json({ error: auth.error || AUTH_SERVICE_UNAVAILABLE_MESSAGE }, 503, request);
  }
  return authorized ? null : json({ error: unauthorizedMessage }, 401, request);
}

// In-memory cache for warm worker isolates to minimize D1 reads
export interface MemoryCacheEntry<T> {
  data: T;
  expiresAt: number;
  /** Approximate payload size (JSON length) used for the byte budgets below. */
  bytes: number;
}
export const MAX_GENERAL_CACHE_SIZE = 400;
export const MAX_CALC_CACHE_SIZE = 100;
/**
 * Byte budgets for the in-memory caches.
 *
 * Counting entries alone is not enough: one `/api/calculate` response embeds
 * the full price series of every constituent (up to 500 × ~250 points), so 100
 * "small" entries can still be hundreds of MB of V8 heap. The isolate limit is
 * 128 MB, so an unauthenticated client that varies the basket fingerprint can
 * otherwise evict the isolate mid-request (HTTP 500 for every user in that
 * colo). Entries larger than a single-entry cap are simply not cached — the
 * request still succeeds, it is just recomputed next time.
 */
export const MAX_CALC_CACHE_BYTES = 32 * 1024 * 1024;
export const MAX_GENERAL_CACHE_BYTES = 16 * 1024 * 1024;
export const MAX_MEMORY_CACHE_ENTRY_BYTES = 8 * 1024 * 1024;
export const memoryCache = new Map<string, MemoryCacheEntry<unknown>>();
export const calcMemoryCache = new Map<string, MemoryCacheEntry<unknown>>();

export let allowMemoryCacheInTest = false;
export function setAllowMemoryCacheInTest(allow: boolean): void {
  allowMemoryCacheInTest = allow;
}

/**
 * Detects a test runner environment.
 *
 * `process.env.NODE_ENV` alone is not a reliable signal: the Workers runtime
 * does not define `process`, and a developer shell (or CI job) may export
 * `NODE_ENV=production`, which silently defeats a NODE_ENV-only check and lets
 * the in-memory cache leak between test cases. Vitest always sets
 * `process.env.VITEST` and `import.meta.env.MODE === "test"`, so those are
 * checked as well.
 */
export function isTestRuntime(): boolean {
  // `process` is not part of the Workers runtime (and is not in the Worker
  // tsconfig's lib). Reading it through globalThis keeps the Worker bundle free
  // of a bare Node global reference while still detecting vitest, which defines
  // it.
  const nodeProcess = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process;
  const nodeEnv = nodeProcess?.env;
  if (nodeEnv) {
    if (nodeEnv.VITEST) return true;
    if (nodeEnv.NODE_ENV === "test") return true;
  }
  try {
    return (import.meta as unknown as { env?: { MODE?: string } }).env?.MODE === "test";
  } catch {
    return false;
  }
}

export interface MemoryCacheLookup<T> {
  data: T;
  remainingSeconds: number;
}

export let cacheHits = 0;
export let cacheMisses = 0;
export function resetCacheMetrics(): void {
  cacheHits = 0;
  cacheMisses = 0;
}

export function getMemoryCacheEntry<T>(key: string): MemoryCacheLookup<T> | null {
  if (isTestRuntime() && !allowMemoryCacheInTest) {
    return null;
  }
  const targetMap = key.startsWith("calc:") ? calcMemoryCache : memoryCache;
  const entry = targetMap.get(key);
  if (!entry) {
    cacheMisses++;
    return null;
  }
  const remainingMs = entry.expiresAt - Date.now();
  if (remainingMs <= 0) {
    targetMap.delete(key);
    cacheMisses++;
    return null;
  }
  // LRU refresh: move the accessed entry to the end of the insertion order
  targetMap.delete(key);
  targetMap.set(key, entry);
  cacheHits++;
  return {
    data: entry.data as T,
    remainingSeconds: Math.max(1, Math.floor(remainingMs / 1000)),
  };
}


export function getMemoryCache<T>(key: string): T | null {
  const entry = getMemoryCacheEntry<T>(key);
  return entry ? entry.data : null;
}

/**
 * Approximate serialized size of a cache payload.
 *
 * `Infinity` means "must not be cached": a payload that cannot be serialized
 * would also never be servable through `json()`, and a payload above the
 * entry budget could push the isolate over its memory limit.
 */
export function approxMemoryCacheBytes(data: unknown): number {
  try {
    const json = JSON.stringify(data);
    return typeof json === "string" ? json.length : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export interface MemoryCacheStats {
  entries: number;
  bytes: number;
}

/** Current occupancy of the in-memory caches (optionally restricted by key prefix). */
export function getMemoryCacheStats(prefix?: string): MemoryCacheStats {
  const collect = (map: Map<string, MemoryCacheEntry<unknown>>): MemoryCacheStats => {
    const stats = { entries: 0, bytes: 0 };
    for (const [key, entry] of map) {
      if (prefix && !key.startsWith(prefix)) continue;
      stats.entries += 1;
      stats.bytes += entry.bytes || 0;
    }
    return stats;
  };
  const general = collect(memoryCache);
  const calc = collect(calcMemoryCache);
  return { entries: general.entries + calc.entries, bytes: general.bytes + calc.bytes };
}

export function setMemoryCache(key: string, data: unknown, ttlSeconds: number): void {
  const isCalc = key.startsWith("calc:");
  const targetMap = isCalc ? calcMemoryCache : memoryCache;
  const maxEntries = isCalc ? MAX_CALC_CACHE_SIZE : MAX_GENERAL_CACHE_SIZE;
  const maxTotalBytes = isCalc ? MAX_CALC_CACHE_BYTES : MAX_GENERAL_CACHE_BYTES;
  const bytes = approxMemoryCacheBytes(data);
  // Oversized or unserializable payloads are simply not cached: the request
  // still succeeds, it is only recomputed on the next call. Admitting them
  // would let one multi-MB basket response evict every other cached value (or
  // the whole isolate) instead of costing a single recomputation.
  if (bytes > MAX_MEMORY_CACHE_ENTRY_BYTES || bytes > maxTotalBytes) {
    // The previous value for this key must not survive an update that cannot
    // be cached: callers would keep reading the stale payload until its TTL.
    targetMap.delete(key);
    return;
  }

  const now = Date.now();
  // Delete first: overwriting an existing key must not corrupt byte tracking
  // during eviction and refreshes LRU insertion order when re-inserted below.
  targetMap.delete(key);

  let totalBytes = 0;
  for (const [existingKey, existing] of targetMap) {
    if (existing.expiresAt <= now) {
      targetMap.delete(existingKey);
      continue;
    }
    totalBytes += existing.bytes || 0;
  }

  // Evict oldest entries until both budgets (count and bytes) are satisfied.
  while (targetMap.size >= maxEntries || totalBytes + bytes > maxTotalBytes) {
    const oldestKey = targetMap.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = targetMap.get(oldestKey);
    targetMap.delete(oldestKey);
    totalBytes -= oldest?.bytes || 0;
  }

  targetMap.set(key, {
    data,
    expiresAt: now + ttlSeconds * 1000,
    bytes,
  });
}

export function clearMemoryCache(prefix?: string): void {
  if (!prefix) {
    memoryCache.clear();
    calcMemoryCache.clear();
    return;
  }
  for (const key of Array.from(calcMemoryCache.keys())) {
    if (key.startsWith(prefix)) {
      calcMemoryCache.delete(key);
    }
  }
  for (const key of Array.from(memoryCache.keys())) {
    if (key.startsWith(prefix)) {
      memoryCache.delete(key);
    }
  }
}

export function getMarketAwareCacheDuration(now: Date = new Date()): number {
  return getMarketAwareCacheDurationShared(now);
}

export function isPriceCacheFresh(nowSec: number, lastSyncedSec: number): boolean {
  return isPriceCacheFreshShared(nowSec, lastSyncedSec);
}

// Generate an ETag from arbitrary string or JSON data
export async function generateETag(content: string): Promise<string> {
  const hash = await hashToken(content);
  return `"${hash.slice(0, 16)}"`;
}

/**
 * Full-length SHA-256 fingerprint for cache keys. The 64-bit truncated ETag
 * above is fine as an HTTP validator but must not double as a cache key: a
 * collision would serve one basket's calculate payload for another. Keys use
 * the full digest; only the ETag header stays truncated.
 */
export async function generateCacheFingerprint(content: string): Promise<string> {
  return hashToken(content);
}

/**
 * Safely releases an upstream fetch response body when the worker will not consume it.
 * In Cloudflare Workers and standard Fetch environments, unconsumed response streams
 * can hold underlying TCP sockets open until garbage collection.
 */
export async function releaseWorkerResponse(res: Response | null | undefined): Promise<void> {
  if (!res) return;
  try {
    if (res.body && !res.bodyUsed) {
      await res.body.cancel();
    }
  } catch {
    // Best effort cleanup: ignore cancellation failures
  }
}

/** Whether a symbol represents a non-JPY FX pair priced with 4-decimal pip precision. */
function isSubTenFxSymbol(symbol: string): boolean {
  const upper = symbol.trim().toUpperCase();
  const isFx = upper.endsWith("=X") || upper.startsWith("FX_") || upper.startsWith("FX:");
  return isFx && !upper.includes("JPY");
}

// Yahoo Finance API fetcher
export async function fetchYahooFinance(symbol: string, range = "1y"): Promise<PricePoint[]> {
  const encodedSymbol = encodeURIComponent(symbol);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodedSymbol}?interval=1d&range=${range}`;
  try {
    const res = await fetch(url, {
      // Abort hung connections so a single slow Yahoo response cannot consume
      // the entire worker CPU/wall-clock budget for the calling request.
      signal: AbortSignal.timeout(8000),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
    });

    if (!res.ok) {
      await releaseWorkerResponse(res);
      throw new Error(`Yahoo Finance error: ${res.status}`);
    }

    const data: YahooChartResponse = await res.json();
    const result = data.chart?.result?.[0];
    if (!result) return [];

    const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
    const closes = Array.isArray(result.indicators?.quote)
      ? (result.indicators.quote[0]?.close ?? [])
      : [];
    const volumes = Array.isArray(result.indicators?.quote)
      ? (result.indicators.quote[0]?.volume ?? [])
      : [];

    const pointsByDate = new Map<string, { close: number; volume?: number }>();
    for (let i = 0; i < timestamps.length; i++) {
      const ts = timestamps[i];
      const close = closes[i];
      const vol = volumes[i];
      if (
        typeof ts === "number" &&
        Number.isFinite(ts) &&
        typeof close === "number" &&
        Number.isFinite(close) &&
        close > 0
      ) {
        const date = new Date(ts * 1000);
        // YYYY-MM-DD format: year-aware, sortable across year boundaries (UTC-consistent)
        const yyyy = date.getUTCFullYear();
        const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
        const dd = String(date.getUTCDate()).padStart(2, "0");
        const safeVol =
          typeof vol === "number" && Number.isFinite(vol) && vol >= 0 ? Math.round(vol) : undefined;
        const decimals = isSubTenFxSymbol(symbol) || close < 1 ? 4 : 2;
        pointsByDate.set(`${yyyy}-${mm}-${dd}`, {
          close: Number(close.toFixed(decimals)),
          volume: safeVol,
        });
      }
    }

    return Array.from(pointsByDate.entries())
      .map(([date, data]) => ({
        date,
        close: data.close,
        ...(data.volume !== undefined ? { volume: data.volume } : {}),
      }))
      .sort((a, b) => a.date.localeCompare(b.date));
  } catch (err) {
    logError(`Error fetching ${symbol}:`, err);
    return [];
  }
}

/** Clamp a caller-supplied fraction-digit count to what toLocaleString accepts. */
function normalizeFractionDigits(decimals: number, fallback = 2): number {
  if (!Number.isFinite(decimals)) return fallback;
  return Math.min(20, Math.max(0, Math.trunc(decimals)));
}

/** Zero rendered with the same precision as a real value (sign-free). */
function formatZeroWithDigits(digits: number): string {
  return (0).toFixed(digits);
}

export function formatTickerPrice(price: number, decimals: number = 2): string {
  const digits = normalizeFractionDigits(decimals);
  if (!Number.isFinite(price) || price < 0) {
    return formatZeroWithDigits(digits);
  }
  const normalizedPrice = Object.is(price, -0) ? 0 : price;
  return normalizedPrice.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export function formatTickerChange(change: number, decimals: number = 2): string {
  const digits = normalizeFractionDigits(decimals);
  // Half of the smallest displayed unit: values that would round to zero are
  // shown without a sign, and a precision other than 2/4 uses the same rule
  // instead of silently falling back to the 2-decimal threshold.
  const threshold = 0.5 / Math.pow(10, digits);
  if (!Number.isFinite(change) || Math.abs(change) < threshold || Object.is(change, -0)) {
    return formatZeroWithDigits(digits);
  }
  const formatted = Math.abs(change).toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  if (change > 0) return `+${formatted}`;
  if (change < 0) return `-${formatted}`;
  return formatZeroWithDigits(digits);
}

export function formatTickerChangePercent(pct: number): string {
  if (!Number.isFinite(pct) || Math.abs(pct) < 0.005 || Object.is(pct, -0)) {
    return "0.00%";
  }
  const formatted = Math.abs(pct).toFixed(2);
  if (pct > 0) return `+${formatted}%`;
  if (pct < 0) return `-${formatted}%`;
  return "0.00%";
}

export interface YahooQuoteSummary {
  price: number;
  change: number;
  changePercent: number;
}

export async function fetchYahooQuote(symbol: string): Promise<YahooQuoteSummary | null> {
  const encodedSymbol = encodeURIComponent(symbol);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodedSymbol}?interval=1d&range=5d`;
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(6000),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
    });
    if (!res.ok) {
      await releaseWorkerResponse(res);
      return null;
    }

    const data: YahooChartResponse & {
      chart?: {
        result?: {
          meta?: {
            regularMarketPrice?: number;
            chartPreviousClose?: number;
            previousClose?: number;
          };
          timestamp: number[];
          indicators: {
            quote: { close: (number | null)[] }[];
          };
        }[];
      };
    } = await res.json();

    const result = data.chart?.result?.[0];
    if (!result) return null;

    const meta = result.meta || {};
    const closes: (number | null)[] = result.indicators?.quote?.[0]?.close ?? [];
    const validCloses = closes.filter(
      (c): c is number => typeof c === "number" && Number.isFinite(c) && c > 0,
    );

    let price: number | null = null;
    if (
      typeof meta.regularMarketPrice === "number" &&
      Number.isFinite(meta.regularMarketPrice) &&
      meta.regularMarketPrice > 0
    ) {
      price = meta.regularMarketPrice;
    } else if (validCloses.length > 0) {
      price = validCloses[validCloses.length - 1];
    }

    if (price === null) return null;

    let prevClose: number | null = null;
    if (
      typeof meta.chartPreviousClose === "number" &&
      Number.isFinite(meta.chartPreviousClose) &&
      meta.chartPreviousClose > 0
    ) {
      prevClose = meta.chartPreviousClose;
    } else if (
      typeof meta.previousClose === "number" &&
      Number.isFinite(meta.previousClose) &&
      meta.previousClose > 0
    ) {
      prevClose = meta.previousClose;
    } else if (validCloses.length >= 2) {
      prevClose = validCloses[validCloses.length - 2];
    } else {
      prevClose = price;
    }

    const decimals = isSubTenFxSymbol(symbol) ? 4 : 2;

    const change = Number((price - prevClose).toFixed(decimals));
    const changePercent = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;

    return {
      price: Number(price.toFixed(decimals)),
      change,
      changePercent,
    };
  } catch (err) {
    logError(`fetchYahooQuote error for ${symbol}:`, err);
    return null;
  }
}

export async function fetchAllTickerQuotes(
  prevQuotes?: Map<string, TickerPriceQuote>,
): Promise<TickerPriceQuote[]> {
  const promises = TICKER_MAPPINGS.map(async (mapping) => {
    const decimals = isSubTenFxSymbol(mapping.symbol) ? 4 : 2;
    try {
      const quote = await fetchYahooQuote(mapping.symbol);
      if (quote) {
        return {
          proName: mapping.proName,
          symbol: mapping.symbol,
          price: quote.price,
          change: quote.change,
          changePercent: quote.changePercent,
          formattedPrice: formatTickerPrice(quote.price, decimals),
          formattedChange: formatTickerChange(quote.change, decimals),
          formattedChangePercent: formatTickerChangePercent(quote.changePercent),
          isPositive: quote.change >= 0,
          stale: false,
        };
      }
    } catch {
      // ignore
    }

    // Previous quote fallback: still usable, but must be flagged so the
    // client never badges a fully-stale tape as LIVE market data.
    const prev = prevQuotes?.get(mapping.proName);
    if (prev) {
      return { ...prev, stale: true };
    }

    // Default static fallback
    return {
      proName: mapping.proName,
      symbol: mapping.symbol,
      price: mapping.defaultPrice,
      change: mapping.defaultChange,
      changePercent: mapping.defaultChangePercent,
      formattedPrice: formatTickerPrice(mapping.defaultPrice, decimals),
      formattedChange: formatTickerChange(mapping.defaultChange, decimals),
      formattedChangePercent: formatTickerChangePercent(mapping.defaultChangePercent),
      isPositive: mapping.defaultChange >= 0,
      stale: true,
    };
  });

  return Promise.all(promises);
}

export const lastKnownTickerQuotes = new Map<string, TickerPriceQuote>();
export function resetLastKnownTickerQuotes(): void {
  lastKnownTickerQuotes.clear();
}

export const YAHOO_CRUMB_NEGATIVE_CACHE_MS = 30_000;
let yahooCrumbNegativeCacheUntil = 0;

export function getYahooCrumbNegativeCacheUntil(): number {
  return yahooCrumbNegativeCacheUntil;
}

export let cachedYahooCrumb: string | null = null;
export let cachedYahooCookie: string | null = null;
export let yahooCrumbExpiresAt = 0;

/**
 * Single-flight state for the crumb exchange.
 *
 * The crumb is an isolate-wide credential, so two concurrent requests that
 * both miss the cache used to run the whole fc.yahoo.com -> getcrumb exchange
 * (two or three upstream fetches each) in parallel and race to store it. One
 * exchange now serves every caller waiting at the same time.
 */
type YahooCrumbResult = { crumb: string; cookie: string } | null;
let inflightYahooCrumb: Promise<YahooCrumbResult> | null = null;
let yahooCrumbGeneration = 0;

export function resetYahooCrumbCache(): void {
  cachedYahooCrumb = null;
  cachedYahooCookie = null;
  yahooCrumbExpiresAt = 0;
  yahooCrumbNegativeCacheUntil = 0;
  // Detach any exchange that started before this reset: its result must not
  // repopulate the cache after an explicit invalidation (e.g. HTTP 401).
  yahooCrumbGeneration += 1;
  inflightYahooCrumb = null;
}

/**
 * Clamp a helper's own timeout to the caller's remaining wall-clock budget.
 *
 * `0` means the budget is exhausted and the caller must skip the request rather
 * than issuing a request with a fake minimum timeout. Callers without a
 * deadline keep the helper's historical fixed timeout.
 */
export function budgetedTimeoutMs(maxMs: number, deadlineMs?: number): number {
  if (deadlineMs === undefined || !Number.isFinite(deadlineMs)) return maxMs;
  return Math.max(0, Math.min(maxMs, deadlineMs - Date.now()));
}

async function exchangeYahooCrumb(
  forceRefresh = false,
  deadlineMs?: number,
): Promise<{ crumb: string; cookie: string } | null> {
  const now = Date.now();
  const generation = yahooCrumbGeneration;
  if (deadlineMs !== undefined && now >= deadlineMs) return null;
  if (!forceRefresh && now < yahooCrumbNegativeCacheUntil) {
    return null;
  }
  if (!forceRefresh && cachedYahooCrumb && cachedYahooCookie && now < yahooCrumbExpiresAt) {
    return { crumb: cachedYahooCrumb, cookie: cachedYahooCookie };
  }
  try {
    const fcTimeoutMs = budgetedTimeoutMs(2500, deadlineMs);
    if (fcTimeoutMs <= 0) return null;
    const res1 = await fetch("https://fc.yahoo.com", {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(fcTimeoutMs),
    });
    // Immediately release res1's unconsumed redirect/error body
    await releaseWorkerResponse(res1);
    // Read the single `set-cookie` value once instead of asserting the second
    // `get` non-null: the two reads can disagree, and the assertion hid that.
    const singleSetCookie = res1.headers.get("set-cookie");
    const rawCookies: string[] =
      typeof (res1.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie ===
      "function"
        ? (res1.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
        : singleSetCookie
          ? [singleSetCookie]
          : [];
    const cookie = rawCookies
      .map((c) => c.split(";")[0]?.trim())
      .filter((c): c is string => Boolean(c && c.includes("=")))
      .join("; ");
    let crumbText = "";
    const crumbTimeoutMs = budgetedTimeoutMs(2500, deadlineMs);
    if (crumbTimeoutMs <= 0) return null;
    try {
      const res2 = await fetch("https://query2.finance.yahoo.com/v1/test/getcrumb", {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          ...(cookie ? { Cookie: cookie } : {}),
        },
        signal: AbortSignal.timeout(crumbTimeoutMs),
      });
      if (res2.ok) {
        crumbText = (await res2.text()).trim();
      } else {
        await releaseWorkerResponse(res2);
      }
    } catch {
      // try query1
    }

    if (!crumbText || crumbText.includes("<")) {
      const altCrumbTimeoutMs = budgetedTimeoutMs(2500, deadlineMs);
      if (altCrumbTimeoutMs <= 0) return null;
      try {
        const resAlt = await fetch("https://query1.finance.yahoo.com/v1/test/getcrumb", {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            ...(cookie ? { Cookie: cookie } : {}),
          },
          signal: AbortSignal.timeout(altCrumbTimeoutMs),
        });
        if (resAlt.ok) {
          crumbText = (await resAlt.text()).trim();
        } else {
          await releaseWorkerResponse(resAlt);
        }
      } catch {
        // best effort
      }
    }

    const tokenCandidate = crumbText.split("\n").pop()?.trim() || crumbText;
    if (tokenCandidate && !tokenCandidate.includes("<") && /^[A-Za-z0-9_.~-]{5,50}$/.test(tokenCandidate)) {
      if (generation === yahooCrumbGeneration) {
        cachedYahooCrumb = tokenCandidate;
        cachedYahooCookie = cookie;
        yahooCrumbExpiresAt = Date.now() + 1000 * 60 * 60; // 1 hour
        yahooCrumbNegativeCacheUntil = 0;
      }
      return { crumb: tokenCandidate, cookie };
    }
  } catch {
    // fallback
  }
  if (generation === yahooCrumbGeneration) {
    yahooCrumbNegativeCacheUntil = Date.now() + YAHOO_CRUMB_NEGATIVE_CACHE_MS;
  }
  return null;
}

/**
 * Wait for the shared crumb exchange without ever exceeding the caller's own
 * deadline. The timer is always cleared so a resolved exchange does not leave
 * a pending timer (and its closure) behind.
 */
async function waitForYahooCrumbWithinDeadline(
  pending: Promise<YahooCrumbResult>,
  deadlineMs?: number,
): Promise<YahooCrumbResult> {
  if (deadlineMs === undefined || !Number.isFinite(deadlineMs)) return pending;
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      pending,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), remainingMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function getYahooCrumb(
  forceRefresh = false,
  deadlineMs?: number,
): Promise<YahooCrumbResult> {
  const now = Date.now();
  if (deadlineMs !== undefined && now >= deadlineMs) return null;
  if (!forceRefresh && now < yahooCrumbNegativeCacheUntil) {
    return null;
  }
  if (!forceRefresh && cachedYahooCrumb && cachedYahooCookie && now < yahooCrumbExpiresAt) {
    return { crumb: cachedYahooCrumb, cookie: cachedYahooCookie };
  }
  let pending = inflightYahooCrumb;
  if (!pending) {
    const started: Promise<YahooCrumbResult> = exchangeYahooCrumb(forceRefresh, deadlineMs)
      .catch(() => null)
      .finally(() => {
        if (inflightYahooCrumb === started) inflightYahooCrumb = null;
      });
    inflightYahooCrumb = started;
    pending = started;
  }
  return waitForYahooCrumbWithinDeadline(pending, deadlineMs);
}


export const US_CIK_LOOKUP: Record<string, string> = {
  NVDA: "0001045810",
  AAPL: "0000320193",
  MSFT: "0000789019",
  AMZN: "0001018724",
  GOOGL: "0001652044",
  GOOG: "0001652044",
  META: "0001326801",
  TSLA: "0001318605",
  INTC: "0000050863",
  AMD: "0000002488",
  NFLX: "0001065280",
  AVGO: "0001730168",
  QCOM: "0000804328",
  ORCL: "0001341439",
  CRM: "0001108524",
  ADBE: "0000796343",
  CSCO: "0000858877",
};

/**
 * SEC EDGAR Company Facts API から米国株の確定年次決算 (10-K) 財務諸表を動的取得
 */
export async function fetchSecEdgarFinancials(
  ticker: string,
  deadlineMs?: number,
): Promise<Array<{ fiscalYear: string; revenue: number; operatingIncome: number; netIncome: number; eps: number; dps: number }>> {
  const timeoutMs = budgetedTimeoutMs(5000, deadlineMs);
  if (timeoutMs <= 0) return [];
  const norm = normalizeTicker(ticker);
  // Own-property lookup: an unguarded index also walks Object.prototype, so a
  // key matching a member name would be interpolated into the SEC URL as a
  // function source instead of a CIK.
  const cik = Object.hasOwn(US_CIK_LOOKUP, norm) ? US_CIK_LOOKUP[norm] : "";
  if (!cik) return [];

  try {
    const res = await fetch(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, {
      headers: {
        "User-Agent": "IndexForgePlatform/1.0 (compliance-contact@indexforge.dev)",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await releaseWorkerResponse(res);
      return [];
    }
    const data = (await res.json()) as {
      facts?: {
        "us-gaap"?: Record<
          string,
          { units?: Record<string, Array<{ form?: string; fy?: number; val?: number; fp?: string }>> }
        >;
      };
    };
    const usGaap = data.facts?.["us-gaap"];
    if (!usGaap) return [];

    type UsableFact = {
      form?: string;
      fy: number;
      val: number;
      fp?: string;
      filed?: string;
      end?: string;
    };

    const isUsableFact = (
      r: { form?: string; fy?: number; val?: number; fp?: string; filed?: string; end?: string },
    ): r is UsableFact =>
      (r.form === "10-K" || r.form === "10-K/A") &&
      typeof r.fy === "number" &&
      typeof r.val === "number" &&
      Number.isFinite(r.val) &&
      (!r.fp || r.fp === "FY");

    const pickLatestFact = (
      list: UsableFact[],
      targetFy: number,
    ): UsableFact | undefined => {
      const matches = list.filter((r) => r.fy === targetFy);
      if (matches.length === 0) return undefined;
      if (matches.length === 1) return matches[0];
      // 提出日 (filed) または期末日 (end) の昇順でソートし、最新の確定開示値を採用
      return matches.sort((a, b) => {
        const filedA = a.filed || "";
        const filedB = b.filed || "";
        if (filedA !== filedB) return filedA.localeCompare(filedB);
        const endA = a.end || "";
        const endB = b.end || "";
        return endA.localeCompare(endB);
      }).pop();
    };

    const revList = (
      usGaap.Revenues?.units?.USD ||
      usGaap.RevenueFromContractWithCustomerExcludingAssessedTax?.units?.USD ||
      usGaap.SalesRevenueNet?.units?.USD ||
      []
    ).filter(isUsableFact);

    const netList = (usGaap.NetIncomeLoss?.units?.USD || []).filter(isUsableFact);

    const opList = (usGaap.OperatingIncomeLoss?.units?.USD || []).filter(isUsableFact);

    // SEC's XBRL companyfacts expose per-share concepts under the
    // "USD/shares" unit key (plain "USD" is for absolute amounts), so EPS
    // and DPS facts must be read from there. Keep the "USD" fallback for adapters
    // that normalize the unit key.
    const epsUnits = usGaap.EarningsPerShareDiluted?.units;
    const epsList = (epsUnits?.["USD/shares"] || epsUnits?.USD || []).filter(isUsableFact);

    const dpsUnits =
      usGaap.CommonStockDividendsPerShareDeclared?.units ||
      usGaap.CommonStockDividendsPerShareCashPaid?.units;
    const dpsList = (dpsUnits?.["USD/shares"] || dpsUnits?.USD || []).filter(isUsableFact);

    const years = [...new Set(revList.map((r) => r.fy))].sort((a, b) => a - b).slice(-4);
    if (years.length === 0) return [];

    return years.map((fy) => {
      const revItem = pickLatestFact(revList, fy);
      const netItem = pickLatestFact(netList, fy);
      const opItem = pickLatestFact(opList, fy);
      const epsItem = pickLatestFact(epsList, fy);
      const dpsItem = pickLatestFact(dpsList, fy);

      const rev = revItem && typeof revItem.val === "number" && Number.isFinite(revItem.val)
        ? Math.round(revItem.val / 1_000_000)
        : 0;
      const net = netItem && typeof netItem.val === "number" && Number.isFinite(netItem.val)
        ? Math.round(netItem.val / 1_000_000)
        : 0;
      // 営業利益: 実データが存在しない場合は net * 1.25 の捏造を行わず純利益を代用
      // (2811/2844行付近の Yahoo 経路と同方針)。捏造値を SEC データとして表示しない。
      const op = opItem && typeof opItem.val === "number" && Number.isFinite(opItem.val)
        ? Math.round(opItem.val / 1_000_000)
        : net;
      const safeEps = epsItem && typeof epsItem.val === "number" && Number.isFinite(epsItem.val)
        ? Number(epsItem.val.toFixed(2))
        : 0;
      const safeDps = dpsItem && typeof dpsItem.val === "number" && Number.isFinite(dpsItem.val)
        ? Number(dpsItem.val.toFixed(2))
        : 0;

      return {
        fiscalYear: `${fy} FY`,
        revenue: rev,
        operatingIncome: op,
        netIncome: net,
        eps: safeEps,
        dps: safeDps,
      };
    });
  } catch {
    return [];
  }
}

export interface OverviewAssetDef {
  symbol: string;
  querySymbol: string;
  name: string;
  category: "INDEX" | "FX" | "COMMODITY" | "CRYPTO" | "BOND";
  currency: string;
  defaultPrice: number;
  defaultChange: number;
  defaultChangePercent: number;
}

export const OVERVIEW_ASSET_DEFS: OverviewAssetDef[] = BASELINE_ASSET_QUOTES.map((quote) => ({
  symbol: quote.symbol,
  querySymbol: quote.querySymbol,
  name: quote.name,
  category: quote.category,
  currency: quote.currency,
  defaultPrice: quote.baselinePrice,
  defaultChange: quote.baselineChange,
  defaultChangePercent: quote.baselineChangePercent,
}));

export const SECTOR_SAMPLE_DEFINITIONS: Array<{ name: string; market: "TSE"; tickers: string[] }> =
  [
    { name: "電気機器・半導体", market: "TSE", tickers: ["8035.T", "6857.T", "6758.T", "6861.T"] },
    { name: "精密機器", market: "TSE", tickers: ["7735.T", "6146.T"] },
    { name: "輸送用機器", market: "TSE", tickers: ["7203.T", "7267.T", "6902.T"] },
    { name: "銀行業", market: "TSE", tickers: ["8306.T", "8316.T", "8411.T"] },
    { name: "卸売業 (商社)", market: "TSE", tickers: ["8058.T", "8001.T", "8031.T"] },
    { name: "情報・通信業", market: "TSE", tickers: ["9984.T", "9432.T", "9433.T"] },
    { name: "医薬品", market: "TSE", tickers: ["4502.T", "4503.T", "4519.T"] },
    { name: "化学・素材", market: "TSE", tickers: ["4063.T", "4188.T", "5401.T"] },
    { name: "食料品・小売", market: "TSE", tickers: ["2914.T", "9983.T", "3382.T"] },
    { name: "鉱業・エネルギー", market: "TSE", tickers: ["1605.T", "5020.T"] },
  ];

/**
 * Market overview payload with per-asset provenance.
 *
 * `stale` is additive: it is present (and true) only when the quoted
 * price/change came from a previous snapshot or from the static baseline, or
 * when the sparkline had to be synthesized. `dataSource` is derived from the
 * ratio of live assets instead of "one live asset means the whole dashboard is
 * live", which previously labelled an almost entirely fabricated view as
 * リアルタイム.
 */
export type MarketOverviewAssetQuote = MarketAssetQuote & { stale?: boolean };

export type MarketOverviewPayload = Omit<
  MarketOverviewData,
  "indices" | "forex" | "commodities" | "crypto" | "dataSource"
> & {
  indices: MarketOverviewAssetQuote[];
  forex: MarketOverviewAssetQuote[];
  commodities: MarketOverviewAssetQuote[];
  crypto: MarketOverviewAssetQuote[];
  dataSource: "live" | "mixed" | "fallback";
};

export let lastKnownMarketOverview: MarketOverviewPayload | null = null;
export function resetLastKnownMarketOverview(): void {
  lastKnownMarketOverview = null;
}

export async function fetchLiveMarketOverview(
  prevOverview?: MarketOverviewPayload | null,
): Promise<MarketOverviewPayload> {
  const querySymbols = OVERVIEW_ASSET_DEFS.map((d) => d.querySymbol);
  const sectorTickers = Array.from(new Set(SECTOR_SAMPLE_DEFINITIONS.flatMap((s) => s.tickers)));
  const allSymbolsToFetch = Array.from(new Set([...querySymbols, ...sectorTickers]));

  const quotesMap = new Map<
    string,
    { price: number; change: number; changePercent: number; prevClose?: number }
  >();
  const sparkMap = new Map<string, number[]>();

  // 1. Fetch sparklines for major overview assets
  try {
    const sparkUrl = `https://query1.finance.yahoo.com/v7/finance/spark?symbols=${encodeURIComponent(querySymbols.join(","))}&range=1d&interval=30m`;
    const sparkRes = await fetch(sparkUrl, {
      signal: AbortSignal.timeout(5000),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
    });
    if (sparkRes.ok) {
      const sparkJson = (await sparkRes.json()) as {
        spark?: {
          result?: Array<{
            symbol: string;
            response?: Array<{
              indicators?: {
                quote?: Array<{ close?: (number | null)[] }>;
              };
            }>;
          }>;
        };
      };
      for (const item of sparkJson.spark?.result || []) {
        const rawCloses = item.response?.[0]?.indicators?.quote?.[0]?.close;
        if (Array.isArray(rawCloses)) {
          const valid = rawCloses.filter(
            (c): c is number => typeof c === "number" && Number.isFinite(c) && c > 0,
          );
          if (valid.length > 0) {
            sparkMap.set(item.symbol, valid);
          }
        }
      }
    } else {
      await releaseWorkerResponse(sparkRes);
    }
  } catch {
    // Ignore sparkline fetch error
  }

  // 2. Fetch quotes for all assets & sector tickers using Yahoo crumb
  const auth = await getYahooCrumb();
  if (auth) {
    try {
      const quoteUrl = `https://query2.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(allSymbolsToFetch.join(","))}&crumb=${encodeURIComponent(auth.crumb)}`;
      const quoteRes = await fetch(quoteUrl, {
        signal: AbortSignal.timeout(6000),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          Cookie: auth.cookie,
        },
      });
      if (quoteRes.ok) {
        const qJson = (await quoteRes.json()) as {
          quoteResponse?: {
            result?: Array<{
              symbol: string;
              regularMarketPrice?: number;
              regularMarketChange?: number;
              regularMarketChangePercent?: number;
              regularMarketPreviousClose?: number;
            }>;
          };
        };
        for (const q of qJson.quoteResponse?.result || []) {
          if (typeof q.regularMarketPrice === "number" && Number.isFinite(q.regularMarketPrice)) {
            const price = q.regularMarketPrice;
            const change =
              typeof q.regularMarketChange === "number" && Number.isFinite(q.regularMarketChange)
                ? q.regularMarketChange
                : 0;
            const changePercent =
              typeof q.regularMarketChangePercent === "number" &&
              Number.isFinite(q.regularMarketChangePercent)
                ? q.regularMarketChangePercent
                : 0;
            quotesMap.set(q.symbol, {
              price,
              change,
              changePercent,
              prevClose: q.regularMarketPreviousClose,
            });
          }
        }
      } else {
        await releaseWorkerResponse(quoteRes);
        if (quoteRes.status === 401 || quoteRes.status === 403) {
          resetYahooCrumbCache();
        }
      }
    } catch {
      // Ignore quote batch error
    }
  }

  // If crumb batch failed, fallback for major assets via fetchYahooQuote
  if (quotesMap.size === 0) {
    await Promise.all(
      OVERVIEW_ASSET_DEFS.map(async (def) => {
        try {
          const q = await fetchYahooQuote(def.querySymbol);
          if (q) {
            quotesMap.set(def.querySymbol, {
              price: q.price,
              change: q.change,
              changePercent: q.changePercent,
            });
          }
        } catch {
          // ignore
        }
      }),
    );
  }

  // Helper to build a MarketAssetQuote
  const buildAssetQuote = (def: OverviewAssetDef): MarketOverviewAssetQuote => {
    const live = quotesMap.get(def.querySymbol);
    const hasLivePrice = live !== undefined && Number.isFinite(live.price) && live.price > 0;
    const prevQuote = prevOverview
      ? [
          ...prevOverview.indices,
          ...prevOverview.forex,
          ...prevOverview.commodities,
          ...prevOverview.crypto,
        ].find((a) => a.symbol === def.symbol)
      : undefined;

    const price = hasLivePrice ? live.price : (prevQuote?.price ?? def.defaultPrice);
    const change = hasLivePrice ? live.change : (prevQuote?.change ?? def.defaultChange);
    const changePercent = hasLivePrice
      ? live.changePercent
      : (prevQuote?.changePercent ?? def.defaultChangePercent);
    const priceDecimals = def.category === "FX" && price < 2 ? 4 : 2;
    let spark = sparkMap.get(def.querySymbol) ?? prevQuote?.sparkline;
    let sparkSynthesized = false;
    if (!spark || spark.length === 0) {
      const prevClose = live?.prevClose ?? price - change;
      spark = [
        Number((prevClose * 0.998).toFixed(priceDecimals)),
        Number((prevClose * 1.001).toFixed(priceDecimals)),
        Number(((prevClose + price) / 2).toFixed(priceDecimals)),
        Number(price.toFixed(priceDecimals)),
      ];
      sparkSynthesized = true;
    }

    // A quote is stale when the number did not come from this request's live
    // fetch, or when its sparkline is a synthetic shape rather than a series.
    const stale = !hasLivePrice || sparkSynthesized;

    return {
      symbol: def.symbol,
      name: def.name,
      category: def.category,
      price: Number(price.toFixed(priceDecimals)),
      change: Number(change.toFixed(def.category === "FX" && Math.abs(change) < 0.1 ? 4 : 2)),
      changePercent: Number(changePercent.toFixed(2)),
      currency: def.currency,
      sparkline: spark,
      updatedAt: hasLivePrice ? "リアルタイム" : "参考値 (ベースライン)",
      ...(stale ? { stale: true as const } : {}),
    };
  };

  const indices = OVERVIEW_ASSET_DEFS.filter((d) => d.category === "INDEX").map(buildAssetQuote);
  const forex = OVERVIEW_ASSET_DEFS.filter((d) => d.category === "FX").map(buildAssetQuote);
  const commodities = OVERVIEW_ASSET_DEFS.filter(
    (d) => d.category === "COMMODITY" || d.category === "BOND",
  ).map(buildAssetQuote);
  const crypto = OVERVIEW_ASSET_DEFS.filter((d) => d.category === "CRYPTO").map(buildAssetQuote);

  // 3. Compute Sectors and Breadth from real sampled quotes
  let totalSampleGainers = 0;
  let totalSampleLosers = 0;
  let totalSampleUnchanged = 0;

  const sectors: SectorPerformance[] = SECTOR_SAMPLE_DEFINITIONS.map((secDef) => {
    const changes: number[] = [];
    for (const ticker of secDef.tickers) {
      const q = quotesMap.get(ticker);
      if (q) {
        changes.push(q.changePercent);
        if (q.changePercent > 0.05) totalSampleGainers++;
        else if (q.changePercent < -0.05) totalSampleLosers++;
        else totalSampleUnchanged++;
      }
    }
    const avgChange = changes.length > 0 ? changes.reduce((a, b) => a + b, 0) / changes.length : 0;
    return {
      name: secDef.name,
      changePercent: Number(avgChange.toFixed(2)),
      market: secDef.market,
    };
  });

  const totalSamples = totalSampleGainers + totalSampleLosers + totalSampleUnchanged;
  // Breadth is an extrapolation from the sampled sector constituents. With no
  // samples at all there is nothing to extrapolate from, so report zeroes (and
  // dataSource "fallback") instead of a plausible-looking 62/33 split.
  const gainRatio = totalSamples > 0 ? totalSampleGainers / totalSamples : 0;
  const lossRatio = totalSamples > 0 ? totalSampleLosers / totalSamples : 0;
  const extrapolatedGainers = totalSamples > 0 ? Math.round(1650 * gainRatio) : 0;
  const extrapolatedLosers = totalSamples > 0 ? Math.round(1650 * lossRatio) : 0;
  const extrapolatedUnchanged =
    totalSamples > 0 ? Math.max(0, 1650 - extrapolatedGainers - extrapolatedLosers) : 0;
  const sentimentScore =
    totalSamples > 0 ? Math.max(10, Math.min(90, Math.round(gainRatio * 80 + 15))) : 0;

  // 4. Fetch news from Yahoo Search
  let newsList: MarketOverviewData["news"] = [];
  try {
    const searchUrl = `https://query1.finance.yahoo.com/v1/finance/search?q=market&newsCount=6`;
    const searchRes = await fetch(searchUrl, {
      signal: AbortSignal.timeout(4000),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
    });
    if (searchRes.ok) {
      const sJson = (await searchRes.json()) as {
        news?: Array<{
          uuid: string;
          title: string;
          publisher: string;
          link: string;
          providerPublishTime: number;
          relatedTickers?: string[];
        }>;
      };
      if (Array.isArray(sJson.news) && sJson.news.length > 0) {
        // Yahoo の search 応答は外部入力: 要素単位で検証し、不正な要素は
        // 落とす (1 件の破損で全件フォールバックにしない)。id は決定的に
        // 採番する (Math.random ではキー重複・非再現性が生じる)。
        const validated: MarketOverviewData["news"] = [];
        sJson.news.forEach((rawItem, index) => {
          if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) return;
          const item = rawItem as Record<string, unknown>;
          const title = typeof item.title === "string" && item.title ? item.title : null;
          if (!title) return;
          const uuid = typeof item.uuid === "string" && item.uuid ? item.uuid : null;
          const publisher =
            typeof item.publisher === "string" && item.publisher ? item.publisher : "配信元不明";
          const rawLink = typeof item.link === "string" ? item.link : undefined;
          const url = rawLink && /^https?:\/\//i.test(rawLink) ? rawLink : undefined;
          const tickers = Array.isArray(item.relatedTickers) ? item.relatedTickers : undefined;
          const relatedTicker =
            tickers?.find((t): t is string => typeof t === "string" && t.length > 0);
          // N-1: 配信元が供給した時刻のみを使う。欠損時に「今」を代入すると
          // 偽の鮮度になるため、その場合は時刻なし (publishedAt: "") とする。
          const providerTime =
            typeof item.providerPublishTime === "number" &&
            Number.isFinite(item.providerPublishTime)
              ? item.providerPublishTime * 1000
              : undefined;
          const date = providerTime !== undefined ? new Date(providerTime) : undefined;
          const validDate = date && !Number.isNaN(date.getTime()) ? date : undefined;
          const jstDate = validDate
            ? new Date(validDate.getTime() + 9 * 60 * 60 * 1000)
            : undefined;
          const hh = jstDate ? String(jstDate.getUTCHours()).padStart(2, "0") : "";
          const mm = jstDate ? String(jstDate.getUTCMinutes()).padStart(2, "0") : "";
          validated.push({
            id: uuid ?? `news-live-${index}`,
            title,
            // 実在の配信元が不明でも媒体名を捏造せず「配信元不明」とする。
            source: publisher,
            publishedAt: validDate ? `${hh}:${mm}` : "",
            ...(validDate ? { publishedTimestamp: validDate.toISOString() } : {}),
            ...(url ? { url } : {}),
            ...(relatedTicker ? { relatedTicker } : {}),
          });
        });
        if (validated.length > 0) newsList = validated;
      }
    } else {
      await releaseWorkerResponse(searchRes);
    }
  } catch {
    // fallback
  }

  if (newsList.length === 0) {
    // N-1: 実記事が取得できない場合のフォールバックは実在の記事ではない。
    // 実在媒体名や「5分前」等の配信時刻を捏造せず、isSample でサンプルである
    // ことを明示する (鮮度を偽らない: publishedAt は空、publishedTimestamp なし)。
    newsList = [
      {
        id: "news-sample-1",
        title: "日経平均は高水準推移、主要ハイテク・半導体関連株に実需買い",
        source: "サンプル",
        publishedAt: "",
        isSample: true,
        relatedTicker: "8035",
      },
      {
        id: "news-sample-2",
        title: "米ドル円は158円台で推移、日米金利動向と実需フローを見極め",
        source: "サンプル",
        publishedAt: "",
        isSample: true,
        relatedTicker: "USDJPY=X",
      },
      {
        id: "news-sample-3",
        title: "米ハイテク株と主要指数が堅調推移、インフラ・生成AI需要が下支え",
        source: "サンプル",
        publishedAt: "",
        isSample: true,
        relatedTicker: "NVDA",
      },
      {
        id: "news-sample-4",
        title: "東証プライム騰落レシオは良好、好業績バリュー銘柄に見直し買いが継続",
        source: "サンプル",
        publishedAt: "",
        isSample: true,
      },
    ];
  }

  const allAssetQuotes = [...indices, ...forex, ...commodities, ...crypto];
  const liveAssetCount = allAssetQuotes.filter((asset) => asset.stale !== true).length;
  const dataSource: MarketOverviewPayload["dataSource"] =
    liveAssetCount === 0
      ? "fallback"
      : liveAssetCount === allAssetQuotes.length
        ? "live"
        : "mixed";

  return {
    dataSource,
    dataAsOf: new Date().toISOString(),
    indices,
    forex,
    commodities,
    crypto,
    sectors,
    marketBreadth: {
      gainers: extrapolatedGainers,
      losers: extrapolatedLosers,
      unchanged: extrapolatedUnchanged,
      sentimentScore,
    },
    news: newsList,
  };
}

interface YahooQuoteSummaryResponse {
  quoteSummary?: {
    result?: Array<{
      assetProfile?: {
        sector?: string;
        industry?: string;
        longBusinessSummary?: string;
        website?: string;
        city?: string;
        country?: string;
      };
      price?: {
        shortName?: string;
        longName?: string;
        regularMarketPrice?: { raw?: number };
        regularMarketChange?: { raw?: number };
        regularMarketChangePercent?: { raw?: number };
        regularMarketPreviousClose?: { raw?: number };
        regularMarketVolume?: { raw?: number };
        regularMarketDayHigh?: { raw?: number };
        regularMarketDayLow?: { raw?: number };
        marketCap?: { raw?: number };
        sector?: string;
      };
      financialData?: {
        returnOnEquity?: { raw?: number };
        recommendationKey?: string;
      };
      defaultKeyStatistics?: {
        trailingEps?: { raw?: number };
        forwardEps?: { raw?: number };
        priceToBook?: { raw?: number };
        sharesOutstanding?: { raw?: number };
        trailingPE?: { raw?: number };
        forwardPE?: { raw?: number };
        lastDividendValue?: { raw?: number };
        debtToEquity?: { raw?: number };
      };
      summaryDetail?: {
        trailingPE?: { raw?: number };
        forwardPE?: { raw?: number };
        dividendYield?: { raw?: number };
        dividendRate?: { raw?: number };
        trailingAnnualDividendYield?: { raw?: number };
        trailingAnnualDividendRate?: { raw?: number };
        fiftyTwoWeekHigh?: { raw?: number };
        fiftyTwoWeekLow?: { raw?: number };
        volume?: { raw?: number };
        dayHigh?: { raw?: number };
        dayLow?: { raw?: number };
        marketCap?: { raw?: number };
      };
      earnings?: {
        financialsChart?: {
          yearly?: Array<{
            date?: number;
            revenue?: { raw?: number };
            earnings?: { raw?: number };
          }>;
        };
      };
      incomeStatementHistory?: {
        incomeStatementHistory?: Array<{
          endDate?: { fmt?: string; raw?: number };
          totalRevenue?: { raw?: number };
          operatingIncome?: { raw?: number };
          netIncome?: { raw?: number };
        }>;
      };
    }>;
  };
}

/**
 * Normalise a dividend yield to percent.
 *
 * Yahoo exposes the same metric on two different scales: `quoteSummary`'s
 * `summaryDetail.dividendYield` is a fraction (0.025 = 2.5%), while the v7
 * `quote` endpoint's `dividendYield` is already a percentage (2.5) and its
 * `trailingAnnualDividendYield` is a fraction. Both producers used to convert ad
 * hoc, so the detail page and the screener disagreed by 100x for the same
 * ticker. Every conversion goes through this helper.
 */
export function normalizeDividendYield(
  raw: unknown,
  scale: "fraction" | "percent",
): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  const percent = scale === "fraction" ? raw * 100 : raw;
  if (!Number.isFinite(percent)) return null;
  return Number(percent.toFixed(2));
}

export const STOCK_FUNDAMENTALS_TIMEOUT_BUDGET_MS = 6500;

export async function fetchLiveStockFundamentals(
  ticker: string,
  env?: Env,
  timeoutBudgetMs: number = STOCK_FUNDAMENTALS_TIMEOUT_BUDGET_MS,
): Promise<StockQuoteFundamentals> {
  const deadline = Date.now() + timeoutBudgetMs;
  const input = normalizeTicker(ticker);
  const matchedPreset =
    POPULAR_STOCKS.find((s) => s.ticker.toUpperCase() === input) ??
    (input ? POPULAR_STOCKS.find((s) => s.name === input) : undefined);
  const normTicker = matchedPreset ? matchedPreset.ticker.toUpperCase() : input;
  const baselineAsset = BASELINE_ASSET_QUOTES.find(
    (a) => a.symbol.toUpperCase() === normTicker || a.querySymbol.toUpperCase() === normTicker,
  );
  const isIndex = normTicker.startsWith("^") || (baselineAsset?.category === "INDEX");
  const isFx = normTicker.includes("=X") || (baselineAsset?.category === "FX");
  const isCrypto = normTicker.endsWith("-USD") || (baselineAsset?.category === "CRYPTO");
  const isMacroAsset = Boolean(
    isIndex ||
    isFx ||
    isCrypto ||
    (baselineAsset && (baselineAsset.category === "COMMODITY" || baselineAsset.category === "BOND")),
  );

  const baseline = getStockFundamentals(normTicker);

  let name = baselineAsset
    ? baselineAsset.name
    : matchedPreset
      ? matchedPreset.name
      : baseline.name;
  const theme = isIndex
    ? "株価指数"
    : isFx
      ? "為替"
      : isCrypto
        ? "暗号資産"
        : baselineAsset
          ? "指数・ETF"
          : baseline.theme;
  const isUS = baselineAsset ? baselineAsset.currency === "USD" : !isTseStockIdentifier(normTicker);
  const uStock = getUniverseStockByTicker(normTicker);
  const priceDecimals = isFx
    ? (normTicker.includes("JPY") || baselineAsset?.currency === "JPY" ? 2 : 4)
    : (isUS ? 2 : 1);
  const macroMarket: StockQuoteFundamentals["market"] | undefined =
    baselineAsset?.category === "INDEX" && !baselineAsset.querySymbol.endsWith(".T")
      ? "INDEX"
      : baselineAsset?.category === "FX"
        ? "FX"
        : baselineAsset?.category === "CRYPTO"
          ? "CRYPTO"
          : baselineAsset?.category === "COMMODITY"
            ? "COMMODITY"
            : undefined;
  const market: StockQuoteFundamentals["market"] =
    macroMarket ?? (baselineAsset ? (isUS ? "US" : "PRIME") : (uStock?.market ?? baseline.market));
  const yahooSymbol = baselineAsset ? baselineAsset.querySymbol : toYahooSymbol(normTicker);

  let currentPrice = baselineAsset ? baselineAsset.baselinePrice : baseline.price;
  let change = baselineAsset ? baselineAsset.baselineChange : baseline.change;
  let changePct = baselineAsset ? baselineAsset.baselineChangePercent : baseline.changePercent;
  let prevClose = baseline.previousClose;
  let volume = isFx ? 0 : baseline.volume;
  let dayHigh = baseline.dayHigh;
  let dayLow = baseline.dayLow;
  let yearHigh = baseline.yearHigh;
  let yearLow = baseline.yearLow;
  let marketCap = isMacroAsset ? 0 : baseline.marketCap;
  let per: number | null = isMacroAsset ? null : baseline.per;
  let isEstimatedPer: boolean = baseline.isEstimatedPer ?? false;
  let perNote: string | undefined = baseline.perNote;
  let pbr: number | null = isMacroAsset ? null : baseline.pbr;
  let dividendYield: number | null = isMacroAsset ? null : baseline.dividendYield;
  let dps: number | null = isMacroAsset ? null : baseline.dps;
  let eps: number | null = isMacroAsset ? null : baseline.eps;
  let roe: number | null = isMacroAsset ? null : baseline.roe;
  let equityRatio: number | null = isMacroAsset ? null : baseline.equityRatio;
  let sparkline: number[] = baseline.sparkline && baseline.sparkline.length > 0 ? baseline.sparkline : [];
  let technicalSignal: StockQuoteFundamentals["technicalSignal"] = baseline.technicalSignal;
  let sector = baseline.sector;
  let industry: string | undefined = baseline.industry;
  let historicalFinances: StockQuoteFundamentals["historicalFinances"] = isMacroAsset
    ? []
    : baseline.historicalFinances;
  let hasLivePrice = false;
  let hasLiveChange = false;
  let hasLiveChangePct = false;
  let hasLivePrevClose = false;
  // True once this request obtained valuation metrics from Yahoo. When a live
  // price exists without them, the nullable metrics below are reported as null
  // instead of falling back to the static anchor (DATA-01/DATA-02).
  let liveValuationMetrics = false;

  const currentYear = new Date().getFullYear();

  try {
    const auth = Date.now() < deadline ? await getYahooCrumb(false, deadline) : null;
    const summaryTimeout = budgetedTimeoutMs(6000, deadline);
    const chartTimeout = budgetedTimeoutMs(5000, deadline);
    const [summarySettled, chartSettled] = await Promise.allSettled([
      auth && summaryTimeout > 0
        ? fetch(
            `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(yahooSymbol)}?modules=assetProfile,financialData,defaultKeyStatistics,summaryDetail,earnings,price,incomeStatementHistory,balanceSheetHistory,cashflowStatementHistory,calendarEvents&crumb=${encodeURIComponent(auth.crumb)}`,
            {
              signal: AbortSignal.timeout(summaryTimeout),
              headers: {
                "User-Agent":
                  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                Cookie: auth.cookie,
              },
            },
          )
        : Promise.resolve(null),
      chartTimeout > 0
        ? fetch(
            `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?interval=1d&range=1mo`,
            {
              signal: AbortSignal.timeout(chartTimeout),
              headers: {
                "User-Agent":
                  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
              },
            },
          )
        : Promise.resolve(null),
    ]);
    const summaryRes = summarySettled.status === "fulfilled" ? summarySettled.value : null;
    const chartRes = chartSettled.status === "fulfilled" ? chartSettled.value : null;

    let summaryData: YahooQuoteSummaryResponse | null = null;
    if (summaryRes) {
      if (summaryRes.ok) {
        try {
          summaryData = (await summaryRes.json()) as YahooQuoteSummaryResponse;
        } catch {
          summaryData = null;
        }
      } else {
        await releaseWorkerResponse(summaryRes);
        if (summaryRes.status === 401 || summaryRes.status === 403) {
          resetYahooCrumbCache();
        }
      }
    }

    // Tier 2 Fallback: If Tier 1 (with crumb) failed or was skipped, try query1/query2 quoteSummary without crumb
    if (!summaryData?.quoteSummary?.result?.[0] && !isMacroAsset && Date.now() < deadline) {
      for (const host of ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]) {
        const altTimeout = budgetedTimeoutMs(4500, deadline);
        if (altTimeout <= 0) break;
        try {
          const altRes = await fetch(
            `https://${host}/v10/finance/quoteSummary/${encodeURIComponent(yahooSymbol)}?modules=assetProfile,financialData,defaultKeyStatistics,summaryDetail,earnings,price,incomeStatementHistory,balanceSheetHistory,cashflowStatementHistory,calendarEvents`,
            {
              signal: AbortSignal.timeout(altTimeout),
              headers: {
                "User-Agent":
                  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
              },
            },
          );
          if (altRes.ok) {
            const altJson = (await altRes.json()) as YahooQuoteSummaryResponse;
            if (altJson?.quoteSummary?.result?.[0]) {
              summaryData = altJson;
              break;
            }
          } else {
            await releaseWorkerResponse(altRes);
          }
        } catch {
          // continue to next host
        }
      }
    }
    let chartData: YahooChartResponse | null = null;
    if (chartRes) {
      if (chartRes.ok) {
        try {
          chartData = (await chartRes.json()) as YahooChartResponse;
        } catch {
          chartData = null;
        }
      } else {
        await releaseWorkerResponse(chartRes);
      }
    }

    const chartMeta = chartData?.chart?.result?.[0]?.meta || {};
    const chartCloses =
      chartData?.chart?.result?.[0]?.indicators?.quote?.[0]?.close?.filter(
        (c): c is number => typeof c === "number" && Number.isFinite(c) && c > 0,
      ) || [];

    if (chartCloses.length > 0) {
      sparkline = chartCloses;
    }

    const result = summaryData?.quoteSummary?.result?.[0] || {};
    const priceObj = result.price || {};
    const fin = result.financialData || {};
    const stats = result.defaultKeyStatistics || {};
    const detail = result.summaryDetail || {};
    const earnings = result.earnings || {};

    if (typeof priceObj.regularMarketPrice?.raw === "number" && Number.isFinite(priceObj.regularMarketPrice.raw) && priceObj.regularMarketPrice.raw > 0) {
      currentPrice = priceObj.regularMarketPrice.raw;
      hasLivePrice = true;
    } else if (typeof chartMeta.regularMarketPrice === "number" && Number.isFinite(chartMeta.regularMarketPrice) && chartMeta.regularMarketPrice > 0) {
      currentPrice = chartMeta.regularMarketPrice;
      hasLivePrice = true;
    } else if (chartCloses.length > 0) {
      currentPrice = chartCloses[chartCloses.length - 1];
      hasLivePrice = true;
    }

    if (!matchedPreset && !baselineAsset) {
      const companyName = priceObj.shortName || priceObj.longName;
      if (typeof companyName === "string" && companyName.trim().length > 0) {
        name = companyName.trim();
      }
    }

    if (typeof priceObj.regularMarketPreviousClose?.raw === "number" && Number.isFinite(priceObj.regularMarketPreviousClose.raw) && priceObj.regularMarketPreviousClose.raw > 0) {
      prevClose = priceObj.regularMarketPreviousClose.raw;
      hasLivePrevClose = true;
    } else if (typeof chartMeta.chartPreviousClose === "number" && Number.isFinite(chartMeta.chartPreviousClose) && chartMeta.chartPreviousClose > 0) {
      prevClose = chartMeta.chartPreviousClose;
      hasLivePrevClose = true;
    } else if (hasLivePrice && chartCloses.length >= 2) {
      prevClose = chartCloses[chartCloses.length - 2];
      hasLivePrevClose = true;
    }

    if (typeof priceObj.regularMarketChange?.raw === "number" && Number.isFinite(priceObj.regularMarketChange.raw)) {
      change = priceObj.regularMarketChange.raw;
      hasLiveChange = true;
    } else if (typeof chartMeta.regularMarketChange === "number" && Number.isFinite(chartMeta.regularMarketChange)) {
      change = chartMeta.regularMarketChange;
      hasLiveChange = true;
    } else if (hasLivePrevClose) {
      change = Number((currentPrice - prevClose).toFixed(priceDecimals));
      hasLiveChange = true;
    } else if (hasLivePrice) {
      change = 0;
    }

    if (!hasLivePrevClose && hasLivePrice && hasLiveChange) {
      prevClose = Number((currentPrice - change).toFixed(priceDecimals));
      hasLivePrevClose = true;
    } else if (!hasLivePrevClose && hasLivePrice) {
      prevClose = currentPrice;
    }

    if (typeof priceObj.regularMarketChangePercent?.raw === "number" && Number.isFinite(priceObj.regularMarketChangePercent.raw)) {
      changePct = Number((priceObj.regularMarketChangePercent.raw * 100).toFixed(2));
      hasLiveChangePct = true;
    } else if (typeof chartMeta.regularMarketChangePercent === "number" && Number.isFinite(chartMeta.regularMarketChangePercent)) {
      changePct = Number(chartMeta.regularMarketChangePercent.toFixed(2));
      hasLiveChangePct = true;
    } else if (hasLivePrice) {
      // Never retain demo baseline.changePercent once live price data arrives.
      changePct = prevClose > 0 && Number.isFinite(change) ? Number(((change / prevClose) * 100).toFixed(2)) : 0;
      hasLiveChangePct = true;
    }

    volume =
      priceObj.regularMarketVolume?.raw ||
      detail.volume?.raw ||
      chartMeta.regularMarketVolume ||
      volume;

    dayHigh =
      detail.dayHigh?.raw ||
      priceObj.regularMarketDayHigh?.raw ||
      chartMeta.regularMarketDayHigh ||
      currentPrice;
    dayLow =
      detail.dayLow?.raw ||
      priceObj.regularMarketDayLow?.raw ||
      chartMeta.regularMarketDayLow ||
      currentPrice;
    yearHigh = detail.fiftyTwoWeekHigh?.raw || chartMeta.fiftyTwoWeekHigh || yearHigh;
    yearLow = detail.fiftyTwoWeekLow?.raw || chartMeta.fiftyTwoWeekLow || yearLow;

    if (!isMacroAsset) {
      // The static anchor only describes a *demo* payload. As soon as a live
      // price was obtained, every nullable valuation metric starts from null so
      // that a metric Yahoo does not return is reported as missing instead of
      // silently borrowing the anchor's value.
      if (hasLivePrice) {
        per = null;
        pbr = null;
        dividendYield = null;
        dps = null;
        eps = null;
        roe = null;
        equityRatio = null;
        isEstimatedPer = false;
        perNote = undefined;
        liveValuationMetrics = true;
      }

      const rawCap = detail.marketCap?.raw || priceObj.marketCap?.raw || 0;
      if (rawCap > 0) {
        marketCap = isUS ? Math.round(rawCap / 1_000_000) : Math.round(rawCap / 100_000_000);
      }

      const rawForwardPE = stats.forwardPE?.raw ?? detail.forwardPE?.raw;
      const rawTrailingPE = stats.trailingPE?.raw ?? detail.trailingPE?.raw;
      const liveEps = stats.trailingEps?.raw;

      if (typeof rawForwardPE === "number" && Number.isFinite(rawForwardPE) && rawForwardPE > 0) {
        per = Number(rawForwardPE.toFixed(1));
        isEstimatedPer = false;
        perNote = undefined;
      } else if (typeof rawTrailingPE === "number" && Number.isFinite(rawTrailingPE) && rawTrailingPE > 0) {
        per = Number(rawTrailingPE.toFixed(1));
        isEstimatedPer = true;
        perNote = "会社予想非開示のため直近実績(TTM)より推計";
      } else if (typeof liveEps === "number" && Number.isFinite(liveEps) && liveEps > 0 && currentPrice > 0) {
        per = Number((currentPrice / liveEps).toFixed(1));
        isEstimatedPer = true;
        perNote = "会社予想非開示のため直近実績(TTM)より推計";
      } else {
        // 実データ取得時: 赤字(liveEps <= 0)または非開示で実績も不明なら null
        per = null;
        isEstimatedPer = false;
        perNote = undefined;
      }
      const livePbr = stats.priceToBook?.raw;
      if (typeof livePbr === "number" && Number.isFinite(livePbr) && livePbr > 0) {
        pbr = Number(livePbr.toFixed(2));
      }

      const rawDiv = detail.dividendYield?.raw ?? detail.trailingAnnualDividendYield?.raw;
      const normalizedDividendYield = normalizeDividendYield(rawDiv, "fraction");
      if (normalizedDividendYield !== null) {
        dividendYield = normalizedDividendYield;
      }
      const rawDivRate = detail.dividendRate?.raw ?? detail.trailingAnnualDividendRate?.raw;
      if (typeof rawDivRate === "number" && Number.isFinite(rawDivRate)) {
        dps = Number(rawDivRate.toFixed(isUS ? 2 : 1));
      } else if (
        typeof stats.lastDividendValue?.raw === "number" &&
        Number.isFinite(stats.lastDividendValue.raw) &&
        (!dividendYield || dividendYield > 0)
      ) {
        dps = Number(stats.lastDividendValue.raw.toFixed(isUS ? 2 : 1));
      }

      // 予想配当利回りと1株配当の相互整合性チェック・無配の厳格保証
      if (dividendYield === 0 && (dps === null || dps === undefined || dps === 0)) {
        dps = 0;
      } else if (dps === 0 && (dividendYield === null || dividendYield === undefined || dividendYield === 0)) {
        dividendYield = 0;
        dps = 0;
      } else if (dps !== null && dps !== undefined && dps > 0 && currentPrice > 0) {
        // dps が実データとして存在する場合、dividendYield が未設定または 0 なら復元・算出
        if (dividendYield === null || dividendYield === undefined || dividendYield === 0) {
          dividendYield = Number(((dps / currentPrice) * 100).toFixed(2));
        }
      } else if (dividendYield && dividendYield > 0) {
        if (dps === null || dps === undefined || dps <= 0) {
          dps = Number(((currentPrice * dividendYield) / 100).toFixed(isUS ? 2 : 1));
        }
      }

      if (typeof liveEps === "number" && Number.isFinite(liveEps)) {
        eps = Number(liveEps.toFixed(isUS ? 2 : 1));
      } else if (per && currentPrice) {
        eps = Number((currentPrice / per).toFixed(isUS ? 2 : 1));
      }

      const rawRoe = fin.returnOnEquity?.raw;
      if (typeof rawRoe === "number" && Number.isFinite(rawRoe)) {
        roe = Number((rawRoe * 100).toFixed(1));
      }

      // 自己資本比率: 貸借対照表 (balanceSheetHistory) の純資産/総資産から実数算出
      const bshStatements = (result as { balanceSheetHistory?: { balanceSheetStatements?: Array<Record<string, { raw?: number }>> } })
        ?.balanceSheetHistory?.balanceSheetStatements;
      if (Array.isArray(bshStatements) && bshStatements.length > 0) {
        const latestBs = bshStatements[0];
        const rawEquity = latestBs.totalStockholderEquity?.raw ?? latestBs.totalEquity?.raw;
        const rawAssets = latestBs.totalAssets?.raw;
        if (typeof rawEquity === "number" && typeof rawAssets === "number" && rawAssets > 0) {
          equityRatio = Number(((rawEquity / rawAssets) * 100).toFixed(1));
        }
      }
      // balanceSheetHistory がない場合は debtToEquity からフォールバック
      if (equityRatio === null) {
        const debtEquity = stats.debtToEquity?.raw;
        if (typeof debtEquity === "number" && Number.isFinite(debtEquity)) {
          const denom = 1 + debtEquity / 100;
          if (denom > 0) {
            equityRatio = Number((100 / denom).toFixed(1));
          }
        }
      }
    } else {
      marketCap = 0;
      per = null;
      pbr = null;
      dividendYield = null;
      dps = null;
      eps = null;
      roe = null;
      equityRatio = null;
    }

    if (fin.recommendationKey === "strong_buy") technicalSignal = "STRONG_BUY";
    else if (fin.recommendationKey === "buy") technicalSignal = "BUY";
    else if (fin.recommendationKey === "hold") technicalSignal = "NEUTRAL";
    else if (fin.recommendationKey === "sell") technicalSignal = "SELL";
    else if (fin.recommendationKey === "strong_sell") technicalSignal = "STRONG_SELL";
    else {
      if (changePct > 2.0) technicalSignal = "STRONG_BUY";
      else if (changePct > 0) technicalSignal = "BUY";
      else if (changePct > -1.5) technicalSignal = "NEUTRAL";
      else technicalSignal = "SELL";
    }

    const assetProfile = result.assetProfile || {};
    if (!isMacroAsset) {
      if (assetProfile.sector && assetProfile.sector.trim().length > 0) {
        sector = assetProfile.sector.trim();
      }
      if (assetProfile.industry && assetProfile.industry.trim().length > 0) {
        industry = assetProfile.industry.trim();
      }
    }

    // Financial statement extraction from dynamic external sources
    if (!isMacroAsset) {
      const ish = (result as { incomeStatementHistory?: { incomeStatementHistory?: Array<Record<string, { raw?: number; fmt?: string }>> } })?.incomeStatementHistory?.incomeStatementHistory;
      const validIsh = Array.isArray(ish)
        ? ish.filter((s) => (s.totalRevenue?.raw && s.totalRevenue.raw > 0) || (s.netIncome?.raw && s.netIncome.raw > 0))
        : [];

      const isZeroDiv = dividendYield === 0 || dps === 0;
      const safeDpsVal = isZeroDiv ? 0 : (dps ?? 0);
      const safeEpsVal = eps ?? 0;

      if (validIsh.length > 0) {
        historicalFinances = validIsh.map((stmt, idx) => {
          const rawDate = stmt.endDate?.fmt || String(stmt.endDate?.raw || "");
          const dateYear = rawDate.match(/\d{4}/)?.[0] || String(currentYear);
          const revRaw = stmt.totalRevenue?.raw || 0;
          const opRaw = stmt.operatingIncome?.raw;
          const netRaw = stmt.netIncome?.raw || 0;
          const rev = Math.round(revRaw / (isUS ? 1_000_000 : 100_000_000));
          const net = Math.round(netRaw / (isUS ? 1_000_000 : 100_000_000));
          // 営業利益: 負の値 (営業赤字) も含め、実データが存在する場合はそのまま採用 (net * 1.25 の捏造を撤廃)
          const opInc = typeof opRaw === "number" && Number.isFinite(opRaw)
            ? Math.round(opRaw / (isUS ? 1_000_000 : 100_000_000))
            : net;
          const isLatest = idx === 0; // validIsh は新しい順に並んでおり、後で reverse される
          
          // 過去年度のEPS: stmt の dilutedEPS / basicEPS を実数取得 (0.9倍掛けの推計を撤廃)
          const stmtEps = stmt.dilutedEPS?.raw ?? stmt.basicEPS?.raw;
          const periodEps = typeof stmtEps === "number" && Number.isFinite(stmtEps)
            ? (isUS ? Number(stmtEps.toFixed(2)) : Number(stmtEps.toFixed(1)))
            : (safeEpsVal ? (isUS ? Number(safeEpsVal.toFixed(2)) : Math.round(safeEpsVal)) : 0);

          // 過去年度のDPS: 無配銘柄は確実に0、アンカーに実績があればそれを尊重
          const anchorMatched = baseline?.historicalFinances?.find((bh) =>
            bh.fiscalYear.includes(dateYear),
          );
          let periodDps = isZeroDiv
            ? 0
            : (isUS ? Number(safeDpsVal.toFixed(2)) : Number(safeDpsVal.toFixed(1)));
          if (!isLatest && anchorMatched && typeof anchorMatched.dps === "number") {
            periodDps = anchorMatched.dps;
          }

          return {
            fiscalYear: isUS ? `${dateYear} FY` : `${dateYear}/3`,
            revenue: rev,
            operatingIncome: opInc,
            netIncome: net,
            eps: periodEps,
            dps: periodDps,
          };
        }).reverse();
      } else {
        const yearlyChart = earnings.financialsChart?.yearly;
        if (Array.isArray(yearlyChart) && yearlyChart.length > 0) {
          const baseEarningsRaw = yearlyChart[yearlyChart.length - 1]?.earnings?.raw;
          historicalFinances = yearlyChart.map((y) => {
            const rev = Math.round((y.revenue?.raw || 0) / (isUS ? 1_000_000 : 100_000_000));
            const net = Math.round((y.earnings?.raw || 0) / (isUS ? 1_000_000 : 100_000_000));
            // 営業利益の net * 1.25 捏造を撤廃
            const opInc = net;
            const earningsRatio =
              typeof baseEarningsRaw === "number" &&
              baseEarningsRaw > 0 &&
              typeof y.earnings?.raw === "number"
                ? y.earnings.raw / baseEarningsRaw
                : 1;
            const yEps = eps
              ? (isUS ? Number((eps * earningsRatio).toFixed(2)) : Math.round(eps * earningsRatio))
              : 0;
            const yDate = typeof y.date === "number" ? y.date : currentYear;
            const anchorMatched = baseline?.historicalFinances?.find((bh) =>
              bh.fiscalYear.includes(String(yDate)),
            );
            const rawYDps = isZeroDiv
              ? 0
              : anchorMatched && typeof anchorMatched.dps === "number"
              ? anchorMatched.dps
              : safeDpsVal;
            const yDps = isUS ? Number(rawYDps.toFixed(2)) : Number(rawYDps.toFixed(1));
            return {
              fiscalYear: isUS ? `${yDate} FY` : `${yDate}/3`,
              revenue: rev,
              operatingIncome: opInc,
              netIncome: net,
              eps: yEps,
              dps: isZeroDiv ? 0 : yDps,
            };
          });
        }
      }

      // Tier 3: SEC EDGAR official XBRL facts API for US stocks
      // SEC is the last external tier: only spend the remaining budget on it
      // when enough time is left for a meaningful request (the helper's own
      // call is capped at 5s, but a nearly exhausted caller budget must skip
      // it entirely instead of starting a request that will be aborted).
      const secRemainingMs = deadline - Date.now();
      if (
        isUS &&
        (!historicalFinances || historicalFinances.length === 0) &&
        secRemainingMs >= 1000
      ) {
        try {
          const secFinances = await fetchSecEdgarFinancials(normTicker, deadline);
          if (secFinances.length > 0) {
            historicalFinances = secFinances;
          }
        } catch {
          // best effort
        }
      }
    } else {
      historicalFinances = [];
    }

    // Secondary fallback: if summaryData was missing (or returned an empty result array), attempt quote endpoint for real valuation metrics
    const quoteTimeout =
      !summaryData?.quoteSummary?.result?.[0] && !isMacroAsset
        ? budgetedTimeoutMs(4000, deadline)
        : 0;
    if (quoteTimeout > 0) {
      try {
        const qUrl = `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(yahooSymbol)}`;
        const qRes = await fetch(qUrl, {
          signal: AbortSignal.timeout(quoteTimeout),
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          },
        });
        if (qRes.ok) {
          const qJson = (await qRes.json()) as {
            quoteResponse?: { result?: Array<Record<string, unknown>> };
          };
          const q = qJson.quoteResponse?.result?.[0];
          const hasQuoteValuation = Boolean(
            q &&
              ((typeof q.forwardPE === "number" && Number.isFinite(q.forwardPE) && q.forwardPE > 0) ||
                (typeof q.trailingPE === "number" && Number.isFinite(q.trailingPE) && q.trailingPE > 0) ||
                (typeof q.epsTrailingTwelveMonths === "number" && Number.isFinite(q.epsTrailingTwelveMonths)) ||
                (typeof q.priceToBook === "number" && Number.isFinite(q.priceToBook) && q.priceToBook > 0) ||
                normalizeDividendYield(q.trailingAnnualDividendYield, "fraction") !== null ||
                normalizeDividendYield(q.dividendYield, "percent") !== null ||
                (typeof q.dividendRate === "number" && Number.isFinite(q.dividendRate)) ||
                (typeof q.trailingAnnualDividendRate === "number" &&
                  Number.isFinite(q.trailingAnnualDividendRate))),
          );
          if (q && hasQuoteValuation) {
            if (
              typeof q.regularMarketPrice === "number" &&
              Number.isFinite(q.regularMarketPrice) &&
              q.regularMarketPrice > 0
            ) {
              currentPrice = q.regularMarketPrice;
              hasLivePrice = true;
            }
            if (typeof q.regularMarketPreviousClose === "number" && Number.isFinite(q.regularMarketPreviousClose) && q.regularMarketPreviousClose > 0) {
              prevClose = q.regularMarketPreviousClose;
              hasLivePrevClose = true;
            }
            if (typeof q.regularMarketChange === "number" && Number.isFinite(q.regularMarketChange)) {
              change = q.regularMarketChange;
              hasLiveChange = true;
            } else if (hasLivePrevClose && hasLivePrice) {
              change = Number((currentPrice - prevClose).toFixed(priceDecimals));
              hasLiveChange = true;
            }
            if (!hasLivePrevClose && hasLivePrice && hasLiveChange) {
              prevClose = Number((currentPrice - change).toFixed(priceDecimals));
              hasLivePrevClose = true;
            }
            if (typeof q.regularMarketChangePercent === "number" && Number.isFinite(q.regularMarketChangePercent)) {
              changePct = Number(q.regularMarketChangePercent.toFixed(2));
              hasLiveChangePct = true;
            } else if (!hasLiveChangePct && hasLivePrice) {
              changePct = prevClose > 0 && Number.isFinite(change) ? Number(((change / prevClose) * 100).toFixed(2)) : 0;
              hasLiveChangePct = true;
            }
            if (typeof q.regularMarketVolume === "number" && Number.isFinite(q.regularMarketVolume)) volume = q.regularMarketVolume;
            if (typeof q.regularMarketDayHigh === "number" && Number.isFinite(q.regularMarketDayHigh)) dayHigh = q.regularMarketDayHigh;
            if (typeof q.regularMarketDayLow === "number" && Number.isFinite(q.regularMarketDayLow)) dayLow = q.regularMarketDayLow;
            if (typeof q.fiftyTwoWeekHigh === "number" && Number.isFinite(q.fiftyTwoWeekHigh)) yearHigh = q.fiftyTwoWeekHigh;
            if (typeof q.fiftyTwoWeekLow === "number" && Number.isFinite(q.fiftyTwoWeekLow)) yearLow = q.fiftyTwoWeekLow;
            if (typeof q.marketCap === "number" && Number.isFinite(q.marketCap) && q.marketCap > 0) {
              marketCap = isUS ? Math.round(q.marketCap / 1_000_000) : Math.round(q.marketCap / 100_000_000);
            }
            // Start every nullable valuation metric from null before reading `q`
            // so a live price never mixes with static anchor estimates.
            per = null;
            pbr = null;
            dividendYield = null;
            dps = null;
            eps = null;
            roe = null;
            equityRatio = null;
            isEstimatedPer = false;
            perNote = undefined;
            if (typeof q.forwardPE === "number" && Number.isFinite(q.forwardPE) && q.forwardPE > 0) {
              per = Number(q.forwardPE.toFixed(1));
              isEstimatedPer = false;
              perNote = undefined;
            } else if (typeof q.trailingPE === "number" && Number.isFinite(q.trailingPE) && q.trailingPE > 0) {
              per = Number(q.trailingPE.toFixed(1));
              isEstimatedPer = true;
              perNote = "会社予想非開示のため直近実績(TTM)より推計";
            } else if (typeof q.epsTrailingTwelveMonths === "number" && Number.isFinite(q.epsTrailingTwelveMonths) && q.epsTrailingTwelveMonths > 0 && currentPrice > 0) {
              per = Number((currentPrice / q.epsTrailingTwelveMonths).toFixed(1));
              isEstimatedPer = true;
              perNote = "会社予想非開示のため直近実績(TTM)より推計";
            }
            if (typeof q.priceToBook === "number" && Number.isFinite(q.priceToBook) && q.priceToBook > 0) pbr = Number(q.priceToBook.toFixed(2));
            const trailingYieldPercent = normalizeDividendYield(q.trailingAnnualDividendYield, "fraction");
            if (trailingYieldPercent !== null) {
              dividendYield = trailingYieldPercent;
            } else {
              const quoteYieldPercent = normalizeDividendYield(q.dividendYield, "percent");
              if (quoteYieldPercent !== null) dividendYield = quoteYieldPercent;
            }
            if (typeof q.dividendRate === "number" && Number.isFinite(q.dividendRate)) {
              dps = Number(q.dividendRate.toFixed(isUS ? 2 : 1));
            } else if (typeof q.trailingAnnualDividendRate === "number" && Number.isFinite(q.trailingAnnualDividendRate)) {
              dps = Number(q.trailingAnnualDividendRate.toFixed(isUS ? 2 : 1));
            }

            if (dividendYield === 0 && (dps === null || dps === undefined || dps === 0)) {
              dps = 0;
            } else if (dps === 0 && (dividendYield === null || dividendYield === undefined || dividendYield === 0)) {
              dividendYield = 0;
              dps = 0;
            } else if (dps !== null && dps !== undefined && dps > 0 && currentPrice > 0) {
              if (dividendYield === null || dividendYield === undefined || dividendYield === 0) {
                dividendYield = Number(((dps / currentPrice) * 100).toFixed(2));
              }
            } else if (dividendYield && dividendYield > 0 && (!dps || dps <= 0)) {
              dps = Number(((currentPrice * dividendYield) / 100).toFixed(isUS ? 2 : 1));
            }

            if (typeof q.epsTrailingTwelveMonths === "number" && Number.isFinite(q.epsTrailingTwelveMonths)) {
              eps = Number(q.epsTrailingTwelveMonths.toFixed(isUS ? 2 : 1));
            }
            const companyName = q.shortName || q.longName;
            if (typeof companyName === "string" && companyName.trim().length > 0 && !matchedPreset && !baselineAsset) {
              name = companyName.trim();
            }
            liveValuationMetrics = true;
          }
        } else {
          await releaseWorkerResponse(qRes);
        }
      } catch {
        // Best effort
      }
    }
  } catch {
    // Ignore error and return populated fundamentals
  }

  // D1 database fallback if offline / Yahoo completely blocked
  if (!hasLivePrice && env?.DB) {
    try {
      const dbRow = await env.DB.prepare("SELECT prices FROM stock_series WHERE ticker = ?").bind(normTicker).first<{ prices?: string }>();
      if (dbRow?.prices) {
        // Storage is untrusted (legacy rows can be unsorted or hold an
        // invalid tail): sanitize so the latest valid closes are used in date
        // order and the sparkline never carries NaN/non-positive values.
        const parsedPrices = sanitizePriceSeries(JSON.parse(dbRow.prices));
        if (parsedPrices.length >= 2) {
          const lastPt = parsedPrices[parsedPrices.length - 1];
          const prevPt = parsedPrices[parsedPrices.length - 2];
          if (
            lastPt &&
            Number.isFinite(lastPt.close) &&
            lastPt.close > 0 &&
            prevPt &&
            Number.isFinite(prevPt.close) &&
            prevPt.close > 0
          ) {
            currentPrice = lastPt.close;
            prevClose = prevPt.close;
            change = Number((currentPrice - prevClose).toFixed(priceDecimals));
            changePct = Number((((currentPrice - prevClose) / prevPt.close) * 100).toFixed(2));
            sparkline = parsedPrices.slice(-10).map((p) => p.close);
            hasLivePrice = true;
          } else if (lastPt && Number.isFinite(lastPt.close) && lastPt.close > 0) {
            currentPrice = lastPt.close;
            prevClose = currentPrice;
            change = 0;
            changePct = 0;
            sparkline = parsedPrices.slice(-10).map((p) => p.close);
            hasLivePrice = true;
          }
        } else if (Array.isArray(parsedPrices) && parsedPrices.length === 1) {
          const singlePt = parsedPrices[0];
          if (singlePt && Number.isFinite(singlePt.close) && singlePt.close > 0) {
            currentPrice = singlePt.close;
            prevClose = currentPrice;
            change = 0;
            changePct = 0;
            sparkline = [singlePt.close];
            hasLivePrice = true;
          }
        }
      }
    } catch {
      // DB best effort
    }
  }

  // A live price must never be paired with the static anchor's valuation
  // metrics: when Yahoo supplied no valuation data at all (only a price from
  // the chart endpoint or the D1 series cache), report those metrics as null
  // rather than presenting anchor estimates as current fundamentals.
  if (hasLivePrice && !liveValuationMetrics && !isMacroAsset) {
    per = null;
    pbr = null;
    dividendYield = null;
    roe = null;
    equityRatio = null;
    eps = null;
    dps = null;
    isEstimatedPer = false;
    perNote = undefined;
  }

  return {
    ticker: normTicker,
    name,
    theme,
    sector,
    industry,
    market,
    price: Number(currentPrice.toFixed(priceDecimals)),
    change: Number(change.toFixed(priceDecimals)),
    changePercent: Number(changePct.toFixed(2)),
    volume,
    previousClose: Number(prevClose.toFixed(priceDecimals)),
    dayHigh: Number(dayHigh.toFixed(priceDecimals)),
    dayLow: Number(dayLow.toFixed(priceDecimals)),
    yearHigh: Number(yearHigh.toFixed(priceDecimals)),
    yearLow: Number(yearLow.toFixed(priceDecimals)),
    marketCap,
    per,
    pbr,
    dividendYield,
    roe,
    equityRatio,
    eps,
    dps,
    sparkline: sparkline.length > 0 ? sparkline : [prevClose * 0.99, prevClose, currentPrice],
    technicalSignal,
    isEstimatedPer,
    perNote,
    ...(!hasLivePrice ? { isDemoData: true } : {}),
    historicalFinances,
  };
}

export let lastKnownScreenerUniverse: StockQuoteFundamentals[] | null = null;

export function resetLastKnownScreenerUniverse(): void {
  lastKnownScreenerUniverse = null;
}

export async function fetchLiveScreenerUniverse(
  prevUniverse?: StockQuoteFundamentals[] | null,
): Promise<StockQuoteFundamentals[]> {
  const universe: StockQuoteFundamentals[] = [];
  const querySymbols = POPULAR_STOCKS.map((preset) => toYahooSymbol(preset.ticker));

  const prevMap = new Map<string, StockQuoteFundamentals>();
  if (prevUniverse) {
    for (const item of prevUniverse) {
      prevMap.set(item.ticker, item);
    }
  }

  // 1. Yahoo crumb で全銘柄一括取得 (v7/finance/quote)
  const quotesMap = new Map<string, Record<string, unknown>>();
  const auth = await getYahooCrumb();
  if (auth) {
    try {
      const qUrl = `https://query2.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(querySymbols.join(","))}&crumb=${encodeURIComponent(auth.crumb)}`;
      const qRes = await fetch(qUrl, {
        signal: AbortSignal.timeout(8000),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          Cookie: auth.cookie,
        },
      });
      if (qRes.ok) {
        const qData = (await qRes.json()) as {
          quoteResponse?: { result?: Array<Record<string, unknown>> };
        };
        for (const q of qData.quoteResponse?.result || []) {
          if (typeof q.symbol === "string") {
            quotesMap.set(q.symbol, q);
          }
        }
      } else {
        await releaseWorkerResponse(qRes);
        if (qRes.status === 401 || qRes.status === 403) {
          resetYahooCrumbCache();
        }
      }
    } catch {
      // ignore
    }
  }

  // 2. 各プリセット銘柄をStockQuoteFundamentalsに変換
  for (const preset of POPULAR_STOCKS) {
    const sym = toYahooSymbol(preset.ticker);
    const q = quotesMap.get(sym);
    const isUS = !/^\d/.test(preset.ticker);
    const uStock = getUniverseStockByTicker(preset.ticker);
    const market: StockQuoteFundamentals["market"] = isUS ? "US" : (uStock?.market ?? "PRIME");
    const prev = prevMap.get(preset.ticker);

    let price: number;
    let change: number;
    let changePct: number;
    let prevClose: number;
    let volume: number;
    let dayHigh: number;
    let dayLow: number;
    let yearHigh: number;
    let yearLow: number;
    let marketCap: number;
    let per: number | null = null;
    let isEstimatedPer = false;
    let perNote: string | undefined = undefined;
    let pbr: number | null = null;
    let dividendYield: number | null = null;
    let dps: number | null = null;
    let eps: number | null = null;
    let roe: number | null = null;
    let equityRatio: number | null = null;
    let sector = preset.theme;

    let isDemo = false;

    if (
      q &&
      typeof q.regularMarketPrice === "number" &&
      Number.isFinite(q.regularMarketPrice) &&
      q.regularMarketPrice > 0
    ) {
      // Live quotes are the only source of truth in this branch. A missing
      // numeric field is reported with the contract's explicit "unknown" value
      // (0), NEVER derived from the live price or a previous snapshot:
      // price * 1.25 / 0.75, a 1,000,000 share placeholder and fixed market caps
      // used to be served as if they were live data.
      price = q.regularMarketPrice;
      change =
        typeof q.regularMarketChange === "number" && Number.isFinite(q.regularMarketChange)
          ? q.regularMarketChange
          : 0;
      changePct =
        typeof q.regularMarketChangePercent === "number" &&
        Number.isFinite(q.regularMarketChangePercent)
          ? Number(q.regularMarketChangePercent.toFixed(2))
          : 0;
      prevClose =
        typeof q.regularMarketPreviousClose === "number" &&
        Number.isFinite(q.regularMarketPreviousClose)
          ? q.regularMarketPreviousClose
          : 0;
      volume =
        typeof q.regularMarketVolume === "number" && Number.isFinite(q.regularMarketVolume)
          ? q.regularMarketVolume
          : 0;
      dayHigh =
        typeof q.regularMarketDayHigh === "number" && Number.isFinite(q.regularMarketDayHigh)
          ? q.regularMarketDayHigh
          : 0;
      dayLow =
        typeof q.regularMarketDayLow === "number" && Number.isFinite(q.regularMarketDayLow)
          ? q.regularMarketDayLow
          : 0;
      yearHigh =
        typeof q.fiftyTwoWeekHigh === "number" && Number.isFinite(q.fiftyTwoWeekHigh)
          ? q.fiftyTwoWeekHigh
          : 0;
      yearLow =
        typeof q.fiftyTwoWeekLow === "number" && Number.isFinite(q.fiftyTwoWeekLow)
          ? q.fiftyTwoWeekLow
          : 0;

      const rawCap =
        typeof q.marketCap === "number" && Number.isFinite(q.marketCap) && q.marketCap > 0
          ? q.marketCap
          : 0;
      marketCap = rawCap > 0 ? (isUS ? Math.round(rawCap / 1_000_000) : Math.round(rawCap / 100_000_000)) : 0;

      if (typeof q.forwardPE === "number" && Number.isFinite(q.forwardPE) && q.forwardPE > 0) {
        per = Number(q.forwardPE.toFixed(1));
        isEstimatedPer = false;
        perNote = undefined;
      } else if (typeof q.trailingPE === "number" && Number.isFinite(q.trailingPE) && q.trailingPE > 0) {
        per = Number(q.trailingPE.toFixed(1));
        isEstimatedPer = true;
        perNote = "会社予想非開示のため直近実績(TTM)より推計";
      } else if (
        typeof q.epsTrailingTwelveMonths === "number" &&
        Number.isFinite(q.epsTrailingTwelveMonths) &&
        q.epsTrailingTwelveMonths > 0 &&
        price > 0
      ) {
        per = Number((price / q.epsTrailingTwelveMonths).toFixed(1));
        isEstimatedPer = true;
        perNote = "会社予想非開示のため直近実績(TTM)より推計";
      } else {
        per = null;
        isEstimatedPer = false;
        perNote = undefined;
      }

      // Provenance fence: every valuation metric in a live row must come from
      // THIS live quote (or be derived from this live price), never from the
      // previous snapshot. Missing values stay null so a stale anchor cannot
      // masquerade as fresh data. This mirrors fetchLiveStockFundamentals'
      // v7-quote path.
      pbr =
        typeof q.priceToBook === "number" && Number.isFinite(q.priceToBook) && q.priceToBook > 0
          ? Number(q.priceToBook.toFixed(2))
          : null;

      const screenerQuoteYield = normalizeDividendYield(q.dividendYield, "percent");
      const screenerTrailingYield = normalizeDividendYield(
        q.trailingAnnualDividendYield,
        "fraction",
      );
      dividendYield = screenerQuoteYield ?? screenerTrailingYield;

      if (typeof q.dividendRate === "number" && Number.isFinite(q.dividendRate)) {
        dps = Number(q.dividendRate.toFixed(isUS ? 2 : 1));
      } else if (
        typeof q.trailingAnnualDividendRate === "number" &&
        Number.isFinite(q.trailingAnnualDividendRate)
      ) {
        dps = Number(q.trailingAnnualDividendRate.toFixed(isUS ? 2 : 1));
      } else if (dividendYield !== null && dividendYield > 0) {
        dps = Number(((price * dividendYield) / 100).toFixed(isUS ? 2 : 1));
      } else {
        dps = null;
      }

      // 利回り0（無配）の確実な反映
      if (dividendYield === 0) {
        dps = 0;
      } else if (dps === 0 && dividendYield === null) {
        dividendYield = 0;
      }

      if (
        typeof q.epsTrailingTwelveMonths === "number" &&
        Number.isFinite(q.epsTrailingTwelveMonths)
      ) {
        eps = Number(q.epsTrailingTwelveMonths.toFixed(isUS ? 2 : 1));
      } else if (per !== null && per > 0 && price > 0) {
        eps = Number((price / per).toFixed(isUS ? 2 : 1));
      } else {
        eps = null;
      }

      // ROE and equity ratio are not exposed by the quote endpoint. Deriving
      // them from a previous snapshot's ROE (or equityRatio) would relabel old
      // data as live, so they stay null unless both inputs are in this quote.
      roe =
        typeof q.bookValue === "number" &&
        Number.isFinite(q.bookValue) &&
        q.bookValue > 0 &&
        typeof q.epsTrailingTwelveMonths === "number" &&
        Number.isFinite(q.epsTrailingTwelveMonths)
          ? Number(((q.epsTrailingTwelveMonths / q.bookValue) * 100).toFixed(1))
          : null;

      equityRatio = null;
    } else if (prev) {
      price = prev.price;
      change = prev.change;
      changePct = prev.changePercent;
      prevClose = prev.previousClose;
      volume = prev.volume;
      dayHigh = prev.dayHigh;
      dayLow = prev.dayLow;
      yearHigh = prev.yearHigh;
      yearLow = prev.yearLow;
      marketCap = prev.marketCap;
      per = prev.per;
      isEstimatedPer = Boolean(prev.isEstimatedPer);
      perNote = prev.perNote;
      pbr = prev.pbr;
      dividendYield = prev.dividendYield;
      dps = prev.dps;
      eps = prev.eps;
      roe = prev.roe;
      equityRatio = prev.equityRatio;
      sector = prev.sector;
      // No quote was obtained in this run: a reused snapshot is stale by
      // definition, even if it was live when it was produced.
      isDemo = true;
    } else {
      // Fallback via getStockFundamentals
      const fallback = getStockFundamentals(preset.ticker);
      price = fallback.price;
      change = fallback.change;
      changePct = fallback.changePercent;
      prevClose = fallback.previousClose;
      volume = fallback.volume;
      dayHigh = fallback.dayHigh;
      dayLow = fallback.dayLow;
      yearHigh = fallback.yearHigh;
      yearLow = fallback.yearLow;
      marketCap = fallback.marketCap;
      per = fallback.per;
      isEstimatedPer = Boolean(fallback.isEstimatedPer);
      perNote = fallback.perNote;
      pbr = fallback.pbr;
      dividendYield = fallback.dividendYield;
      dps = fallback.dps;
      eps = fallback.eps;
      roe = fallback.roe;
      equityRatio = fallback.equityRatio;
      sector = fallback.sector;
      isDemo = fallback.isDemoData ?? true;
    }

    let technicalSignal: StockQuoteFundamentals["technicalSignal"] = "BUY";
    if (changePct > 2.0) technicalSignal = "STRONG_BUY";
    else if (changePct > 0) technicalSignal = "BUY";
    else if (changePct > -1.5) technicalSignal = "NEUTRAL";
    else technicalSignal = "SELL";

    // 財務ハイライト推移: モック合成 (marketCap * 0.72 等) を完全排除し、実キャッシュまたは実アンカーデータのみを採用
    const fallbackFund = getStockFundamentals(preset.ticker);
    const historicalFinances = (prev?.historicalFinances && prev.historicalFinances.length > 0)
      ? prev.historicalFinances
      : (fallbackFund?.historicalFinances && fallbackFund.historicalFinances.length > 0 && !fallbackFund.isDemoData)
        ? fallbackFund.historicalFinances
        : [];

    const sparkline = (prev?.sparkline && prev.sparkline.length > 0)
      ? prev.sparkline
      : (fallbackFund?.sparkline && fallbackFund.sparkline.length > 0)
        ? fallbackFund.sparkline
        : [prevClose, price];

    universe.push({
      ticker: preset.ticker,
      name: preset.name,
      theme: preset.theme,
      sector,
      market,
      price: Number(price.toFixed(isUS ? 2 : 1)),
      change: Number(change.toFixed(isUS ? 2 : 1)),
      changePercent: Number(changePct.toFixed(2)),
      volume,
      previousClose: Number(prevClose.toFixed(isUS ? 2 : 1)),
      dayHigh: Number(dayHigh.toFixed(isUS ? 2 : 1)),
      dayLow: Number(dayLow.toFixed(isUS ? 2 : 1)),
      yearHigh: Number(yearHigh.toFixed(isUS ? 2 : 1)),
      yearLow: Number(yearLow.toFixed(isUS ? 2 : 1)),
      marketCap,
      per,
      pbr,
      dividendYield,
      roe,
      equityRatio,
      eps,
      dps,
      sparkline,
      technicalSignal,
      isEstimatedPer,
      perNote,
      ...(isDemo ? { isDemoData: true } : {}),
      historicalFinances,
    });
  }

  return universe;
}

/**
 * Parse the `isActive` flag accepted by PUT /api/admin/passwords. Only the
 * documented enum is accepted; anything else (objects, arrays, arbitrary
 * strings) is rejected instead of being coerced through `Boolean(...)`, which
 * silently activated accounts for payloads such as `{}`.
 */
export function parseActiveFlag(raw: unknown): boolean | null {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") {
    if (raw === 0) return false;
    if (raw === 1) return true;
    return null;
  }
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "1" || normalized === "true") return true;
    if (normalized === "0" || normalized === "false") return false;
    return null;
  }
  return null;
}

function parseOptionalPositiveIntLimit(
  raw: unknown,
  max: number,
  errorMessage: string,
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "" || raw === 0 || raw === "0") {
    return { ok: true, value: null };
  }
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 1 || raw > max) {
      return { ok: false, error: errorMessage };
    }
    return { ok: true, value: raw };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "0") {
      return { ok: true, value: null };
    }
    if (!/^\d+$/.test(trimmed)) {
      return { ok: false, error: errorMessage };
    }
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num) || num < 1 || num > max) {
      return { ok: false, error: errorMessage };
    }
    return { ok: true, value: num };
  }
  return { ok: false, error: errorMessage };
}

function jstCalendarParts(d: Date): {
  year: number;
  month: number;
  day: number;
  dayOfWeek: number;
} {
  const jst = new Date(d.getTime() + JST_OFFSET_MS);
  return {
    year: jst.getUTCFullYear(),
    month: jst.getUTCMonth(),
    day: jst.getUTCDate(),
    dayOfWeek: jst.getUTCDay(),
  };
}

function makeJstCalendarDate(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month, day) - JST_OFFSET_MS);
}

function formatJstCalendarMonthDay(d: Date): string {
  const { month, day } = jstCalendarParts(d);
  return `${String(month + 1).padStart(2, "0")}/${String(day).padStart(2, "0")}`;
}

function formatJstCalendarFullDate(d: Date): string {
  const { year, month, day } = jstCalendarParts(d);
  return `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function adjustToWeekday(d: Date): Date {
  const { year, month, day, dayOfWeek } = jstCalendarParts(d);
  if (dayOfWeek === 0) return makeJstCalendarDate(year, month, day + 1); // 日曜 -> 月曜
  if (dayOfWeek === 6) return makeJstCalendarDate(year, month, day + 2); // 土曜 -> 月曜
  return makeJstCalendarDate(year, month, day);
}

// 日銀金融政策決定会合 (BOJ) / 米FOMC の公定日程とマクロ指標の前回値・予想値は
// src/data/macroSchedule を単一の情報源とする。Worker 側に重複定義していた頃は、
// 片方だけが更新されて 2027年12月以降のイベントが黙って消えていた。
function generateUpcomingMacroEvents(refDate = new Date()): CalendarEvent[] {
  const mStr = (m: number) => String(m).padStart(2, "0");
  const fmt = formatJstCalendarMonthDay;
  const fmtFull = formatJstCalendarFullDate;

  const events: CalendarEvent[] = [];
  const { year: refYear, month: refMonth, day: refDay } = jstCalendarParts(refDate);
  const refTime = makeJstCalendarDate(refYear, refMonth, refDay).getTime();

  // N-3: イベント単位の source (日程の出所) とは別に、指標値 (previous /
  // forecast) は MACRO_METRICS_DEFAULTS の静的デフォルトであることをフィールド
  // 単位の来歴で明示する。イベントが "official" に昇格しても、この来歴は値と
  // 共に保持され、静的値が実データに「洗浄」されることはない。
  const fallbackMacro = (): Pick<CalendarEvent, "source" | "fieldProvenance"> => ({
    source: "fallback",
    fieldProvenance: { previous: "reference", forecast: "reference" },
  });

  // 1. 日銀会合 (直近2回)
  for (const d of getNextScheduledMeetings(BOJ_MEETING_SCHEDULE, refDate, 2)) {
    const meetingDate = makeJstCalendarDate(d.getFullYear(), d.getMonth(), d.getDate());
    events.push({
      id: `macro-boj-${d.getFullYear()}-${mStr(d.getMonth() + 1)}`,
      date: fmt(meetingDate),
      fullDate: fmtFull(meetingDate),
      type: "MACRO",
      title: "日銀金融政策決定会合・総裁記者会見",
      importance: "HIGH",
      time: "15:30 JST",
      market: "TSE",
      previous: MACRO_METRICS_DEFAULTS.boj.previous,
      forecast: MACRO_METRICS_DEFAULTS.boj.forecast,
      description: MACRO_METRICS_DEFAULTS.boj.description,
      ...fallbackMacro(),
    });
  }

  // 2. 米FOMC (直近2回)
  for (const d of getNextScheduledMeetings(FOMC_MEETING_SCHEDULE, refDate, 2)) {
    const meetingDate = makeJstCalendarDate(d.getFullYear(), d.getMonth(), d.getDate());
    events.push({
      id: `macro-fomc-${d.getFullYear()}-${mStr(d.getMonth() + 1)}`,
      date: fmt(meetingDate),
      fullDate: fmtFull(meetingDate),
      type: "MACRO",
      title: "米FOMC 政策金利発表 & パウエル議長記者会見",
      importance: "HIGH",
      time: "03:00 JST",
      market: "US",
      previous: MACRO_METRICS_DEFAULTS.fomc.previous,
      forecast: MACRO_METRICS_DEFAULTS.fomc.forecast,
      description: MACRO_METRICS_DEFAULTS.fomc.description,
      ...fallbackMacro(),
    });
  }

  // 3. 米雇用統計 (当月または翌月の第1金曜日、直近2回)
  for (let offset = 0; offset <= 3; offset++) {
    const firstDay = makeJstCalendarDate(refYear, refMonth + offset, 1);
    const { year: y, month: m, dayOfWeek } = jstCalendarParts(firstDay);
    const diff = (5 - dayOfWeek + 7) % 7;
    const friday = makeJstCalendarDate(y, m, 1 + diff);
    if (
      friday.getTime() >= refTime &&
      events.filter((e) => e.id.startsWith("macro-jobs")).length < 2
    ) {
      events.push({
        id: `macro-jobs-${y}-${mStr(m + 1)}`,
        date: fmt(friday),
        fullDate: fmtFull(friday),
        type: "MACRO",
        title: "米雇用統計 (非農業部門雇用者数・失業率)",
        importance: "HIGH",
        time: "21:30 JST",
        market: "US",
        previous: MACRO_METRICS_DEFAULTS.jobs.previous,
        forecast: MACRO_METRICS_DEFAULTS.jobs.forecast,
        description: MACRO_METRICS_DEFAULTS.jobs.description,
        ...fallbackMacro(),
      });
    }
  }

  // 4. 米CPI (毎月中旬12日前後の平日、直近2回)
  for (let offset = 0; offset <= 3; offset++) {
    const baseDate = makeJstCalendarDate(refYear, refMonth + offset, 12);
    const { year: y, month: m } = jstCalendarParts(baseDate);
    const cpiDate = adjustToWeekday(baseDate);
    if (
      cpiDate.getTime() >= refTime &&
      events.filter((e) => e.id.startsWith("macro-cpi")).length < 2
    ) {
      events.push({
        id: `macro-cpi-${y}-${mStr(m + 1)}`,
        date: fmt(cpiDate),
        fullDate: fmtFull(cpiDate),
        type: "MACRO",
        title: "米消費者物価指数 (CPI) 発表",
        importance: "HIGH",
        time: "21:30 JST",
        market: "US",
        previous: MACRO_METRICS_DEFAULTS.cpi.previous,
        forecast: MACRO_METRICS_DEFAULTS.cpi.forecast,
        description: MACRO_METRICS_DEFAULTS.cpi.description,
        ...fallbackMacro(),
      });
    }
  }

  // 5. 日本全国CPI (毎月第3または第4金曜日、直近2回)
  for (let offset = 0; offset <= 3; offset++) {
    const baseDate = makeJstCalendarDate(refYear, refMonth + offset, 19);
    const { year: y, month: m } = jstCalendarParts(baseDate);
    const cpiJpDate = adjustToWeekday(baseDate);
    if (
      cpiJpDate.getTime() >= refTime &&
      events.filter((e) => e.id.startsWith("macro-jp-cpi")).length < 2
    ) {
      events.push({
        id: `macro-jp-cpi-${y}-${mStr(m + 1)}`,
        date: fmt(cpiJpDate),
        fullDate: fmtFull(cpiJpDate),
        type: "MACRO",
        title: "日本 全国消費者物価指数 (全国CPI)",
        importance: "HIGH",
        time: "08:30 JST",
        market: "TSE",
        previous: MACRO_METRICS_DEFAULTS.jpCpi.previous,
        forecast: MACRO_METRICS_DEFAULTS.jpCpi.forecast,
        description: MACRO_METRICS_DEFAULTS.jpCpi.description,
        ...fallbackMacro(),
      });
    }
  }

  return events;
}

function generateFallbackEarningsEvents(
  universe?: StockQuoteFundamentals[],
  refDate = new Date(),
): CalendarEvent[] {
  const capMap = new Map<string, number>();
  if (universe) {
    for (const u of universe) {
      if (u.marketCap > 0) capMap.set(u.ticker, u.marketCap);
    }
  }

  const fmt = formatJstCalendarMonthDay;
  const fmtFull = formatJstCalendarFullDate;

  // 基準日以降の平日に自然に分散配置
  const addBusinessDays = (start: Date, days: number): Date => {
    const startParts = jstCalendarParts(start);
    let offset = 0;
    let cur = makeJstCalendarDate(startParts.year, startParts.month, startParts.day);
    let added = 0;
    while (added < days) {
      offset++;
      cur = makeJstCalendarDate(startParts.year, startParts.month, startParts.day + offset);
      const { dayOfWeek } = jstCalendarParts(cur);
      if (dayOfWeek !== 0 && dayOfWeek !== 6) {
        added++;
      }
    }
    return cur;
  };

  const corporateList = [
    {
      id: "earn-toyota",
      ticker: "7203",
      companyName: "トヨタ自動車",
      title: "トヨタ自動車 (7203) 決算発表",
      defaultCap: 345000,
      importance: "HIGH" as const,
      days: 2,
    },
    {
      id: "earn-shinetsu",
      ticker: "4063",
      companyName: "信越化学工業",
      title: "信越化学工業 (4063) 決算発表",
      defaultCap: 115000,
      importance: "HIGH" as const,
      days: 5,
    },
    {
      id: "earn-fanuc",
      ticker: "6954",
      companyName: "ファナック",
      title: "ファナック (6954) 決算発表",
      defaultCap: 41000,
      importance: "MEDIUM" as const,
      days: 7,
    },
    {
      id: "earn-advantest",
      ticker: "6857",
      companyName: "アドバンテスト",
      title: "アドバンテスト (6857) 決算発表",
      defaultCap: 300000,
      importance: "HIGH" as const,
      days: 10,
    },
    {
      id: "earn-aapl",
      ticker: "AAPL",
      companyName: "Apple Inc.",
      title: "Apple (AAPL) 決算発表",
      defaultCap: 4900000,
      importance: "HIGH" as const,
      days: 13,
    },
    {
      id: "earn-sbg",
      ticker: "9984",
      companyName: "ソフトバンクグループ",
      title: "ソフトバンクグループ (9984) 決算発表",
      defaultCap: 135000,
      importance: "HIGH" as const,
      days: 16,
    },
    {
      id: "earn-tel",
      ticker: "8035",
      companyName: "東京エレクトロン",
      title: "東京エレクトロン (8035) 決算発表",
      defaultCap: 290000,
      importance: "HIGH" as const,
      days: 19,
    },
    {
      id: "earn-nvda",
      ticker: "NVDA",
      companyName: "NVIDIA Corporation",
      title: "NVIDIA (NVDA) 決算発表",
      defaultCap: 5500000,
      importance: "HIGH" as const,
      days: 23,
    },
  ];

  return corporateList.map((corp) => {
    const targetDate = addBusinessDays(refDate, corp.days);
    const isUS = corp.ticker === "AAPL" || corp.ticker === "NVDA";
    return {
      id: corp.id,
      date: fmt(targetDate),
      fullDate: fmtFull(targetDate),
      type: "EARNINGS" as const,
      title: corp.title,
      ticker: corp.ticker,
      companyName: corp.companyName,
      importance: corp.importance,
      marketCap: capMap.get(corp.ticker) ?? corp.defaultCap,
      market: isUS ? "US" : "TSE",
      time: isUS ? "06:30 JST (米引け後)" : "15:00 JST (東証引け後)",
      description: `${corp.companyName} (${corp.ticker}) の四半期業績および通期見通し発表。`,
      source: "fallback",
    };
  });
}

function sortCalendarEvents(events: CalendarEvent[], refDate = new Date()): CalendarEvent[] {
  const { year: currentYear, month: currentMonth0 } = jstCalendarParts(refDate);
  const currentMonth = currentMonth0 + 1;

  const parseTime = (e: CalendarEvent): number => {
    if (e.fullDate) {
      const parts = e.fullDate.split("-");
      if (parts.length === 3) {
        const y = parseInt(parts[0], 10);
        const m = parseInt(parts[1], 10);
        const d = parseInt(parts[2], 10);
        if (!isNaN(y) && !isNaN(m) && !isNaN(d)) {
          return Date.UTC(y, m - 1, d);
        }
      }
    }
    const parts = e.date.split("/");
    const m = parseInt(parts[0], 10);
    const d = parseInt(parts[1], 10);
    if (isNaN(m) || isNaN(d)) return 0;
    let y = currentYear;
    if (m < currentMonth && currentMonth - m >= 6) {
      y = currentYear + 1;
    } else if (m > currentMonth && m - currentMonth >= 6) {
      y = currentYear - 1;
    }
    return Date.UTC(y, m - 1, d);
  };

  return [...events].sort((a, b) => parseTime(a) - parseTime(b));
}

export let lastKnownCalendarEvents: CalendarEvent[] | null = null;
export function getLastKnownCalendarEvents(): CalendarEvent[] | null {
  return lastKnownCalendarEvents;
}
export function resetLastKnownCalendarEvents(): void {
  lastKnownCalendarEvents = null;
}

/**
 * 同期フォールバックカレンダー生成ヘルパー。
 * 外部通信を行わず、現在日時に適応した確定マクロ日程と平日配置の決算日程を生成する。
 * 各イベントに source: "fallback" を付与。
 */
export function fetchLiveMarketCalendar(
  universe?: StockQuoteFundamentals[],
  refDate = new Date(),
): CalendarEvent[] {
  // generateUpcomingMacroEvents() already labels every template macro as
  // fallback; re-labelling here would hide the fact that the label belongs to
  // the event itself.
  const macros = generateUpcomingMacroEvents(refDate);
  const earnings = generateFallbackEarningsEvents(universe, refDate);
  const combined = sortCalendarEvents([...macros, ...earnings], refDate);
  if (!lastKnownCalendarEvents) {
    lastKnownCalendarEvents = combined;
  }
  return combined;
}

/**
 * 外部API (biquote.io / MQL5) から主要国 (日米) の実マクロ経済カレンダーを取得。
 * 毎月12日/19日等の固定推計日程ではなく、外部機関公表の正確な公表予定日時・前回値・予想値を返す。
 */
export async function fetchLiveMacroEventsFromApiAsync(
  refDate = new Date(),
  deadlineMs?: number,
): Promise<CalendarEvent[]> {
  try {
    const macroTimeoutMs = budgetedTimeoutMs(3000, deadlineMs);
    if (macroTimeoutMs <= 0) return [];
    const mStr = (m: number) => String(m).padStart(2, "0");
    const dStr = (d: number) => String(d).padStart(2, "0");
    const fromDate = new Date(refDate.getTime() - 14 * 24 * 60 * 60 * 1000);
    const toDate = new Date(refDate.getTime() + 90 * 24 * 60 * 60 * 1000);
    const fromStr = jstDateString(fromDate);
    const toStr = jstDateString(toDate);
    const url = `https://biquote.io/api/calendar?importance=high&countries=US,JP&from=${fromStr}&to=${toStr}`;

    const res = await fetch(url, {
      signal: AbortSignal.timeout(macroTimeoutMs),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      await releaseWorkerResponse(res);
      return [];
    }
    const body: unknown = await res.json();
    if (!Array.isArray(body) || body.length === 0) return [];
    const items = body
      .map(parseMacroCalendarApiItem)
      .filter((item): item is MacroCalendarApiItem => item !== null);
    if (items.length === 0) return [];

    const events: CalendarEvent[] = [];
    const counts = new Map<string, number>();
    const seenEventIds = new Set<string>();
    const uniqueEventId = (baseId: string): string => {
      if (!seenEventIds.has(baseId)) {
        seenEventIds.add(baseId);
        return baseId;
      }
      let seq = 2;
      while (seenEventIds.has(`${baseId}-${seq}`)) {
        seq += 1;
      }
      const nextId = `${baseId}-${seq}`;
      seenEventIds.add(nextId);
      return nextId;
    };
    const inc = (k: string) => {
      const c = (counts.get(k) || 0) + 1;
      counts.set(k, c);
      return c;
    };
    const buildFieldProvenance = (hasPrev: boolean, hasForecast: boolean): CalendarEvent["fieldProvenance"] => {
      const prov: NonNullable<CalendarEvent["fieldProvenance"]> = {};
      if (!hasPrev) prov.previous = "reference";
      if (!hasForecast) prov.forecast = "reference";
      return Object.keys(prov).length > 0 ? prov : undefined;
    };

    for (const item of items) {
      if (!item.time || !item.name || !item.countryCode) continue;
      const evDate = new Date(item.time);
      if (isNaN(evDate.getTime())) continue;
      const jstDate = new Date(evDate.getTime() + 9 * 60 * 60 * 1000);
      const dateStr = `${mStr(jstDate.getUTCMonth() + 1)}/${dStr(jstDate.getUTCDate())}`;
      const fullDateStr = `${jstDate.getUTCFullYear()}-${mStr(jstDate.getUTCMonth() + 1)}-${dStr(jstDate.getUTCDate())}`;
      const timeJst = `${mStr(jstDate.getUTCHours())}:${mStr(jstDate.getUTCMinutes())} JST`;

      const n = item.name.toLowerCase();
      // The provider emits a separate press-conference row with the same FOMC
      // date but no values. Treating it as a second decision event created a
      // duplicate "policy rate" entry with placeholder values.
      if (n.includes("press conference")) continue;

      const hasPrevious = item.previous !== null;
      const hasForecast = item.forecast !== null;
      const formatValue = (value: number | null, fallback: string): string =>
        value === null ? fallback : formatMacroCalendarValue(value, item);
      const previousValue = (fallback: string) => formatValue(item.previous, fallback);
      const forecastValue = (fallback: string) => formatValue(item.forecast, fallback);
      const actualValue = item.actual === null ? undefined : formatMacroCalendarValue(item.actual, item);
      // N-10: keep `previous` as the provider's original value. A revised
      // previous reading is additional information, so consumers that only
      // know `previous` keep their existing output.
      const revisedPreviousValue =
        item.previous !== null && item.revisedPrevious !== null
          ? formatMacroCalendarValue(item.revisedPrevious, item)
          : undefined;
      const revisionValue = item.revision === null ? undefined : item.revision;
      // G-6: a revision count only describes the revised previous value. Do
      // not emit a count without the value it belongs to.
      const revisionFields: Pick<CalendarEvent, "revisedPrevious" | "revision"> =
        revisedPreviousValue !== undefined
          ? {
              revisedPrevious: revisedPreviousValue,
              ...(revisionValue !== undefined ? { revision: revisionValue } : {}),
            }
          : {};

      // 米国CPI
      if (item.countryCode === "US" && (n === "cpi y/y" || n.includes("consumer price index") || n === "core cpi y/y")) {
        const isCoreCpi = n === "core cpi y/y" || (n.includes("core") && n.includes("cpi"));
        const cpiKey = isCoreCpi ? "core-cpi" : "cpi";
        if (inc(cpiKey) <= 2) {
          events.push({
            id: uniqueEventId(isCoreCpi ? `macro-api-cpi-core-${fullDateStr}` : `macro-api-cpi-${fullDateStr}`),
            date: dateStr,
            fullDate: fullDateStr,
            type: "MACRO",
            title: isCoreCpi ? "米コア消費者物価指数 (Core CPI) 発表" : "米消費者物価指数 (CPI) 発表",
            importance: "HIGH",
            market: "US",
            time: timeJst,
            previous: previousValue(MACRO_METRICS_DEFAULTS.cpi.previous),
            ...revisionFields,
            forecast: forecastValue(MACRO_METRICS_DEFAULTS.cpi.forecast),
            actual: actualValue,
            description: MACRO_METRICS_DEFAULTS.cpi.description,
            source: "official",
            fieldProvenance: buildFieldProvenance(hasPrevious, hasForecast),
          });
        }
      } else if (item.countryCode === "US" && n.includes("nonfarm payrolls")) {
        // 米雇用統計
        if (inc("jobs") <= 2) {
          events.push({
            id: uniqueEventId(`macro-api-jobs-${fullDateStr}`),
            date: dateStr,
            fullDate: fullDateStr,
            type: "MACRO",
            title: "米雇用統計 (非農業部門雇用者数・失業率)",
            importance: "HIGH",
            market: "US",
            time: timeJst,
            previous: previousValue(MACRO_METRICS_DEFAULTS.jobs.previous),
            ...revisionFields,
            forecast: forecastValue(MACRO_METRICS_DEFAULTS.jobs.forecast),
            actual: actualValue,
            description: MACRO_METRICS_DEFAULTS.jobs.description,
            source: "official",
            fieldProvenance: buildFieldProvenance(hasPrevious, hasForecast),
          });
        }
      } else if (item.countryCode === "US" && (n.includes("fed interest rate") || n.includes("fomc"))) {
        // 米FOMC
        if (inc("fomc") <= 2) {
          events.push({
            id: uniqueEventId(`macro-api-fomc-${fullDateStr}`),
            date: dateStr,
            fullDate: fullDateStr,
            type: "MACRO",
            title: "米FOMC 政策金利発表 & パウエル議長記者会見",
            importance: "HIGH",
            market: "US",
            time: timeJst,
            previous: previousValue(MACRO_METRICS_DEFAULTS.fomc.previous),
            ...revisionFields,
            forecast: forecastValue(MACRO_METRICS_DEFAULTS.fomc.forecast),
            actual: actualValue,
            description: MACRO_METRICS_DEFAULTS.fomc.description,
            source: "official",
            fieldProvenance: buildFieldProvenance(hasPrevious, hasForecast),
          });
        }
      } else if (item.countryCode === "JP" && (n.includes("boj interest rate") || n.includes("bank of japan"))) {
        // 日銀会合
        if (inc("boj") <= 2) {
          events.push({
            id: uniqueEventId(`macro-api-boj-${fullDateStr}`),
            date: dateStr,
            fullDate: fullDateStr,
            type: "MACRO",
            title: "日銀金融政策決定会合・総裁記者会見",
            importance: "HIGH",
            market: "TSE",
            time: timeJst || "15:30 JST",
            previous: previousValue(MACRO_METRICS_DEFAULTS.boj.previous),
            ...revisionFields,
            forecast: forecastValue(MACRO_METRICS_DEFAULTS.boj.forecast),
            actual: actualValue,
            description: MACRO_METRICS_DEFAULTS.boj.description,
            source: "official",
            fieldProvenance: buildFieldProvenance(hasPrevious, hasForecast),
          });
        }
      } else if (item.countryCode === "JP" && n.includes("cpi")) {
        // 日本CPI
        const isTokyoCpi = item.name.includes("Tokyo");
        if (inc(isTokyoCpi ? "jpcpi-tokyo" : "jpcpi") <= 2) {
          events.push({
            id: uniqueEventId(isTokyoCpi ? `macro-api-jpcpi-tokyo-${fullDateStr}` : `macro-api-jpcpi-${fullDateStr}`),
            date: dateStr,
            fullDate: fullDateStr,
            type: "MACRO",
            title: isTokyoCpi ? "東京都区部消費者物価指数 (東京CPI)" : "日本 全国消費者物価指数 (全国CPI)",
            importance: "HIGH",
            market: "TSE",
            time: timeJst || "08:30 JST",
            previous: previousValue(MACRO_METRICS_DEFAULTS.jpCpi.previous),
            ...revisionFields,
            forecast: forecastValue(MACRO_METRICS_DEFAULTS.jpCpi.forecast),
            actual: actualValue,
            description: MACRO_METRICS_DEFAULTS.jpCpi.description,
            source: "official",
            fieldProvenance: buildFieldProvenance(hasPrevious, hasForecast),
          });
        }
      }
    }

    return events;
  } catch {
    return [];
  }
}

/** Total wall-clock budget for the live calendar's external calls. */
export const MARKET_CALENDAR_TIMEOUT_BUDGET_MS = 8000;

/**
 * リアルタイムカレンダー取得（非同期）。
 * Yahoo Finance から主要企業の最新決算予定日時をライブ取得し、
 * 外部APIおよび公定スケジュールと統合する。通信失敗時は動的フォールバックを返却。
 *
 * All external work shares one deadline: the crumb exchange, the v7 quote
 * batch and every quoteSummary completion. Fallback calendar data is always
 * returned, even when the deadline is already exhausted on entry.
 */
export async function fetchLiveMarketCalendarAsync(
  universe?: StockQuoteFundamentals[],
  refDate = new Date(),
  timeoutBudgetMs: number = MARKET_CALENDAR_TIMEOUT_BUDGET_MS,
): Promise<CalendarEvent[]> {
  const deadline = Date.now() + timeoutBudgetMs;
  const fallbackMacros = generateUpcomingMacroEvents(refDate);
  const liveMacroEvents =
    Date.now() < deadline ? await fetchLiveMacroEventsFromApiAsync(refDate, deadline) : [];

  let macroEvents: CalendarEvent[] = [];
  if (liveMacroEvents.length > 0) {
    const apiTypes = new Set<string>();
    for (const me of liveMacroEvents) {
      if (me.id.includes("-cpi-")) apiTypes.add("cpi");
      if (me.id.includes("-jobs-")) apiTypes.add("jobs");
      if (me.id.includes("-fomc-")) apiTypes.add("fomc");
      if (me.id.includes("-boj-")) apiTypes.add("boj");
      if (me.id.includes("-jpcpi-")) apiTypes.add("jpcpi");
    }
    macroEvents = [
      ...liveMacroEvents,
      ...fallbackMacros.filter((fe) => {
        if (fe.id.startsWith("macro-cpi") && apiTypes.has("cpi")) return false;
        if (fe.id.startsWith("macro-jobs") && apiTypes.has("jobs")) return false;
        if (fe.id.startsWith("macro-fomc") && apiTypes.has("fomc")) return false;
        if (fe.id.startsWith("macro-boj") && apiTypes.has("boj")) return false;
        if (fe.id.startsWith("macro-jp-cpi") && apiTypes.has("jpcpi")) return false;
        return true;
      }),
    ];
  } else {
    macroEvents = fallbackMacros;
  }

  const liveEarnings: CalendarEvent[] = [];
  const fallbackCorporateTickers = [
    "7203",
    "4063",
    "6954",
    "6857",
    "AAPL",
    "9984",
    "8035",
    "NVDA",
  ];
  const tickersToQuery = Array.from(
    new Set([
      ...POPULAR_STOCKS.map((s) => s.ticker),
      ...fallbackCorporateTickers,
      "AAPL",
      "NVDA",
      "MSFT",
      "AMZN",
      "GOOGL",
      "META",
      "TSLA",
    ]),
  );

  let liveFomcRate: number | null = null;
  const mStr = (m: number) => String(m).padStart(2, "0");
  const dStr = (d: number) => String(d).padStart(2, "0");
  const refTime = refDate.getTime() - 45 * 24 * 60 * 60 * 1000; // 直近45日以内〜未来
  const maxTime = refDate.getTime() + 90 * 24 * 60 * 60 * 1000; // 向こう90日以内

  try {
    const auth = Date.now() < deadline ? await getYahooCrumb(false, deadline) : null;
    const quoteTimeoutMs = auth ? budgetedTimeoutMs(5000, deadline) : 0;
    if (auth && quoteTimeoutMs > 0) {
      const symbols = Array.from(new Set([...tickersToQuery.map(toYahooSymbol), "^IRX", "^TNX"]));
      const qUrl = `https://query2.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(symbols.join(","))}&crumb=${encodeURIComponent(auth.crumb)}`;
      const qRes = await fetch(qUrl, {
        signal: AbortSignal.timeout(quoteTimeoutMs),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          Cookie: auth.cookie,
        },
      });
      if (qRes.ok) {
        const qData = (await qRes.json()) as {
          quoteResponse?: {
            result?: Array<{
              symbol?: string;
              shortName?: string;
              longName?: string;
              displayName?: string;
              marketCap?: number;
              regularMarketPrice?: number;
              earningsTimestamp?: number;
              earningsTimestampStart?: number;
              earningsTimestampEnd?: number;
            }>;
          };
        };

        const results = qData.quoteResponse?.result || [];

        let liveUs10yYield: number | null = null;
        for (const q of results) {
          if (q.symbol === "^IRX" && typeof q.regularMarketPrice === "number" && Number.isFinite(q.regularMarketPrice) && q.regularMarketPrice > 0) {
            liveFomcRate = q.regularMarketPrice;
          }
          if (q.symbol === "^TNX" && typeof q.regularMarketPrice === "number" && Number.isFinite(q.regularMarketPrice) && q.regularMarketPrice > 0) {
            liveUs10yYield = q.regularMarketPrice;
          }
        }

        // N-2: 3ヶ月 T-Bill 利回り (^IRX) からレンジ下限を推計した参考値であり、公式の FF 誘導目標レンジではない。
        if (typeof liveFomcRate === "number") {
          const lower = (Math.floor(liveFomcRate * 4) / 4).toFixed(2);
          const upper = (Number(lower) + 0.25).toFixed(2);
          for (const me of macroEvents) {
            if (!me.id.startsWith("macro-fomc") && !me.id.startsWith("macro-api-fomc")) {
              continue;
            }
            // A completed meeting has an official result. Replacing its
            // provider values with a 3-month-bill proxy destroyed the actual
            // rate and relabelled it as a forecast.
            if (typeof me.actual === "string" && me.actual.trim() !== "") continue;

            const hasProviderPrevious =
              typeof me.previous === "string" &&
              me.previous.trim() !== "" &&
              me.fieldProvenance?.previous === undefined;
            const hasProviderForecast =
              typeof me.forecast === "string" &&
              me.forecast.trim() !== "" &&
              me.fieldProvenance?.forecast === undefined;

            if (!hasProviderPrevious) {
              me.previous = `${lower}% - ${upper}% (参考推計: 3ヶ月物利回りベース)`;
              me.fieldProvenance = { ...me.fieldProvenance, previous: "estimated" };
            }
            if (!hasProviderForecast) {
              me.forecast = "市場予想集計中";
              me.fieldProvenance = { ...me.fieldProvenance, forecast: "reference" };
            }
          }
        }

        if (typeof liveUs10yYield === "number") {
          for (const me of macroEvents) {
            if ((me.id.startsWith("macro-cpi") || me.id.startsWith("macro-api-cpi")) && !me.description?.includes("米10年債")) {
              me.description = `${me.description || ""} (参考指標: 米10年債利回り ${liveUs10yYield.toFixed(2)}%)`;
            }
          }
        }

        for (const q of results) {
          const rawSymbol = q.symbol || "";
          const normTicker = rawSymbol.replace(/\.T$/i, "");
          const rawTimestamp = q.earningsTimestamp || q.earningsTimestampStart;
          if (typeof rawTimestamp === "number" && rawTimestamp > 0) {
            const earnTime = rawTimestamp * 1000;
            if (earnTime >= refTime && earnTime <= maxTime) {
              const jstDate = new Date(earnTime + 9 * 60 * 60 * 1000);
              const matchedPreset = POPULAR_STOCKS.find((s) => s.ticker === normTicker);
              const companyName = matchedPreset?.name || q.displayName || q.shortName || normTicker;
              const title = `${companyName} (${normTicker}) 決算発表`;
              const isUS = !isTseStockIdentifier(normTicker, rawSymbol);
              const marketCap = q.marketCap
                ? isUS
                  ? Math.round(q.marketCap / 1_000_000)
                  : Math.round(q.marketCap / 100_000_000)
                : undefined;
              const isHighImportance = isUS
                ? marketCap !== undefined && marketCap >= 500000
                : marketCap !== undefined && marketCap >= 50000;
              const dateStr = `${mStr(jstDate.getUTCMonth() + 1)}/${dStr(jstDate.getUTCDate())}`;
              const fullDateStr = `${jstDate.getUTCFullYear()}-${mStr(jstDate.getUTCMonth() + 1)}-${dStr(jstDate.getUTCDate())}`;

              liveEarnings.push({
                id: `earn-live-${normTicker.toLowerCase()}`,
                date: dateStr,
                fullDate: fullDateStr,
                type: "EARNINGS",
                title,
                ticker: normTicker,
                companyName,
                marketCap,
                importance: isHighImportance ? "HIGH" : "MEDIUM",
                market: isUS ? "US" : "TSE",
                time: isUS ? "06:30 JST (米引け後)" : "15:00 JST (東証引け後)",
                description: `${companyName} (${normTicker}) 決算発表`,
                // 実データのため source は付与しない (undefined)
              });
            }
          }
        }

        // 主要企業（ファナック等）で quote API から決算日時が取れなかった場合の quoteSummary 補完
        const missingCorporate = fallbackCorporateTickers.filter(
          (t) => !liveEarnings.some((le) => le.ticker === t),
        );
        for (const t of missingCorporate) {
          // The whole calendar shares one deadline. Check it before every
          // ticker: a slow quote batch must not turn into eight more serial 3s
          // calls after the budget has already been spent.
          const summaryTimeoutMs = budgetedTimeoutMs(3000, deadline);
          if (summaryTimeoutMs <= 0) break;
          try {
            const sym = toYahooSymbol(t);
            const sumUrl = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(sym)}?modules=calendarEvents,price&crumb=${encodeURIComponent(auth.crumb)}`;
            const sumRes = await fetch(sumUrl, {
              signal: AbortSignal.timeout(summaryTimeoutMs),
              headers: {
                "User-Agent":
                  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                Cookie: auth.cookie,
              },
            });
            if (sumRes.ok) {
              const sumData = (await sumRes.json()) as {
                quoteSummary?: {
                  result?: Array<{
                    calendarEvents?: {
                      earnings?: {
                        earningsDate?: Array<{ raw?: number }>;
                      };
                    };
                    price?: {
                      shortName?: string;
                    };
                  }>;
                };
              };
              const cal = sumData?.quoteSummary?.result?.[0]?.calendarEvents;
              const earnDates = cal?.earnings?.earningsDate;
              const rawTs = Array.isArray(earnDates) && earnDates.length > 0 ? earnDates[0]?.raw : undefined;
              if (typeof rawTs === "number" && rawTs > 0) {
                const earnTime = rawTs * 1000;
                if (earnTime >= refTime && earnTime <= maxTime) {
                  const jstDate = new Date(earnTime + 9 * 60 * 60 * 1000);
                  const matchedPreset = POPULAR_STOCKS.find((s) => s.ticker === t);
                  const shortName = sumData?.quoteSummary?.result?.[0]?.price?.shortName;
                  const companyName = matchedPreset?.name || shortName || t;
                  const isUS = !isTseStockIdentifier(t, sym);
                  liveEarnings.push({
                    id: `earn-live-${t.toLowerCase()}`,
                    date: `${mStr(jstDate.getUTCMonth() + 1)}/${dStr(jstDate.getUTCDate())}`,
                    fullDate: `${jstDate.getUTCFullYear()}-${mStr(jstDate.getUTCMonth() + 1)}-${dStr(jstDate.getUTCDate())}`,
                    type: "EARNINGS",
                    title: `${companyName} (${t}) 決算発表`,
                    ticker: t,
                    companyName,
                    importance: "HIGH",
                    market: isUS ? "US" : "TSE",
                    time: isUS ? "06:30 JST (米引け後)" : "15:00 JST (東証引け後)",
                    description: `${companyName} (${t}) 決算発表`,
                  });
                }
              }
            } else {
              await releaseWorkerResponse(sumRes);
            }
          } catch {
            // quoteSummary 補完のエラーは無視
          }
        }
      } else {
        await releaseWorkerResponse(qRes);
        if (qRes.status === 401 || qRes.status === 403) {
          resetYahooCrumbCache();
        }
      }
    }
  } catch (err) {
    logWarn("fetchLiveMarketCalendarAsync: Live quote fetch failed, using fallback:", err);
  }

  // 実データ決算イベントをフォールバック決算リストと統合
  const fallbackEarnings = generateFallbackEarningsEvents(universe, refDate);
  let finalEarnings: CalendarEvent[] = [];
  const finalMacros = macroEvents;

  if (liveEarnings.length > 0 || liveFomcRate !== null || liveMacroEvents.length > 0) {
    // 日程 (公定表) の official 昇格は正当な仕様。ここで触れるのはイベント
    // 単位の source だけで、指標値の来歴 (fieldProvenance) は変更しない (N-3)。
    for (const me of finalMacros) {
      if (me.source === "fallback") {
        me.source = "official";
      }
    }
    // 取得できた実データがあれば該当銘柄を実データに置換し、新規実データ銘柄を追加 (日本企業イベントの脱落を防止)
    const liveMap = new Map<string, CalendarEvent>();
    for (const le of liveEarnings) {
      if (le.ticker) liveMap.set(le.ticker, le);
    }

    finalEarnings = fallbackEarnings.map((fe) => {
      if (fe.ticker) {
        const live = liveMap.get(fe.ticker);
        if (live) return live;
      }
      return fe;
    });

    for (const le of liveEarnings) {
      if (le.ticker && !fallbackEarnings.some((fe) => fe.ticker === le.ticker)) {
        finalEarnings.push(le);
      }
    }
  } else {
    finalEarnings = fallbackEarnings;
  }

  const combined = sortCalendarEvents([...finalMacros, ...finalEarnings], refDate);

  const hasLive = liveEarnings.length > 0 || liveMacroEvents.length > 0 || finalMacros.some((m) => m.source !== "fallback");
  if (hasLive || !lastKnownCalendarEvents) {
    lastKnownCalendarEvents = combined;
  }

  return combined;
}

export function isAllowedOrigin(origin: string, env?: Env): boolean {
  try {
    const url = new URL(origin);
    if (isLocalHostname(url.hostname)) {
      return true;
    }
    if (env?.ALLOWED_ORIGINS) {
      // Normalisation/validation of the comma-separated list lives in
      // src/lib/envConfig (dedupe, canonical origins, invalid entries reported)
      // so the allow-list has one parser and cannot disagree with its warnings.
      const { origins } = parseAllowedOrigins(env.ALLOWED_ORIGINS);
      if (origins.includes(url.origin)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export const requestEnvScope = new WeakMap<Request, Env>();

export function json(
  data: unknown,
  status = 200,
  request?: Request,
  customHeaders?: Record<string, string>,
  env?: Env,
) {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "strict-transport-security": "max-age=31536000; includeSubDomains; preload",
    ...customHeaders,
  };

  // Cloudflare Assets 経由で同じドメインから呼ばれる場合は CORS 不要。
  // 開発時のローカルホストからのクロスドメインリクエストのみ許可。
  if (request) {
    const effectiveEnv = env ?? requestEnvScope.get(request);
    const origin = request.headers.get("origin");
    if (origin && isAllowedOrigin(origin, effectiveEnv)) {
      headers["access-control-allow-origin"] = origin;
      headers["access-control-allow-methods"] = "GET,POST,PUT,DELETE,OPTIONS";
      headers["access-control-allow-headers"] =
        "content-type,x-owner-token,x-admin-key,x-auth-password,x-auth-mode,authorization,cache-control,pragma,if-none-match,x-admin-session";
      headers["access-control-expose-headers"] = "etag, x-data-stale, x-cache";
    }
    // The CORS headers above are selected by the request Origin, so the
    // response must always declare Vary: Origin (RFC 9110 §12.5.5). Emitting
    // it only for allowed origins let a shared cache store a response without
    // CORS headers (or with headers for a different origin) and reuse it for a
    // later cross-origin request.
    headers["vary"] = "Origin";

    const pathname = new URL(request.url).pathname;
    const isMutation =
      request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS";
    if (
      status >= 400 ||
      pathname.startsWith("/api/auth/") ||
      pathname.startsWith("/api/admin/") ||
      isMutation
    ) {
      if (!headers["cache-control"]) {
        headers["cache-control"] = "no-store";
      }
    }
  }

  return new Response(JSON.stringify(data), {
    status,
    headers,
  });
}

export function notModified(
  request?: Request,
  customHeaders?: Record<string, string>,
  env?: Env,
) {
  const headers: Record<string, string> = {
    "x-content-type-options": "nosniff",
    "strict-transport-security": "max-age=31536000; includeSubDomains; preload",
    ...customHeaders,
  };
  if (request) {
    const effectiveEnv = env ?? requestEnvScope.get(request);
    const origin = request.headers.get("origin");
    if (origin && isAllowedOrigin(origin, effectiveEnv)) {
      headers["access-control-allow-origin"] = origin;
      headers["access-control-allow-methods"] = "GET,POST,PUT,DELETE,OPTIONS";
      headers["access-control-allow-headers"] =
        "content-type,x-owner-token,x-admin-key,x-auth-password,x-auth-mode,authorization,cache-control,pragma,if-none-match,x-admin-session";
      headers["access-control-expose-headers"] = "etag, x-data-stale, x-cache";
    }
    // See json(): Vary must be declared whenever CORS headers are selected by
    // the Origin header, even when this particular request is not allowed.
    headers["vary"] = "Origin";
  }
  return new Response(null, {
    status: 304,
    headers,
  });
}

/**
 * RFC 7232 / RFC 9110 conditional request validator for If-None-Match header.
 * Supports wildcard (*), comma-separated ETag lists, whitespace normalization,
 * and weak/strong comparison (W/"..." vs "...").
 */
export function matchesIfNoneMatch(
  ifNoneMatchHeader: string | null | undefined,
  etag: string,
): boolean {
  if (!ifNoneMatchHeader || !etag) return false;
  const trimmedHeader = ifNoneMatchHeader.trim();
  if (!trimmedHeader) return false;
  if (trimmedHeader === "*") return true;

  const normalizeTag = (tag: string) => {
    let t = tag.trim();
    if (t.startsWith("W/") || t.startsWith("w/")) t = t.slice(2).trim();
    if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
      t = t.slice(1, -1);
    }
    return t;
  };

  const target = normalizeTag(etag);
  const candidates = trimmedHeader.split(",").map(normalizeTag);
  return candidates.some((candidate) => candidate === target);
}

/**
 * Extracts the client IP address for rate limiting.
 *
 * Trust order:
 * 1. `CF-Connecting-IP` — set by Cloudflare's edge from the actual TCP peer and
 *    therefore the only authoritative source inside a Cloudflare Worker.
 * 2. `X-Real-IP` — only honored when CF-Connecting-IP is absent (non-CF
 *    environments such as local dev behind a single trusted proxy).
 * 3. `X-Forwarded-For` — spoofable by the client, so it is used last and
 *    interpreted as a trusted proxy chain: the right-most entry is the address
 *    appended by the closest trusted proxy, not the client-supplied left-most
 *    entry.
 *
 * This ordering prevents direct clients from bypassing rate limits by sending
 * forged `X-Real-IP` / `X-Forwarded-For` headers.
 */
export function getClientIp(request: Request): string {
  const cf = request.headers.get("cf-connecting-ip")?.trim();
  if (cf) return cf;
  // `x-real-ip` / `x-forwarded-for` are client-controlled: honoring them for a
  // request aimed at a public hostname would let a direct client choose its
  // own rate-limit / lockout / quota identity and bypass all three (C-1).
  // They are only honored for loopback targets (local dev behind a proxy).
  // The check is deliberately hostname-only rather than `isLocalOrTestHost`:
  // `isTestRuntime()` is true for the whole suite, so routing through it
  // would make the production behavior untestable. With the hostname check,
  // localhost requests keep exercising the fallbacks while a public-hostname
  // request proves the fail-closed path. In production Cloudflare always sets
  // CF-Connecting-IP, so nothing legitimate is lost by failing closed here.
  let hostname = "";
  try {
    hostname = new URL(request.url).hostname;
  } catch {
    hostname = "";
  }
  if (!isLocalHostname(hostname)) return "unknown";
  const real = request.headers.get("x-real-ip")?.trim();
  if (real) return real;
  const forwardedHeader = request.headers.get("x-forwarded-for")?.trim();
  if (forwardedHeader) {
    // Trusted-proxy-chain interpretation: the right-most hop is the one added
    // by the infrastructure we control; the left-most is client-controlled.
    const hops = forwardedHeader
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1];
  }
  return "unknown";
}

// Maximum request body size (1 MB) to prevent DoS attacks
export const MAX_REQUEST_BODY_SIZE = 1024 * 1024;

export async function parseJsonBody(
  request: Request,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  try {
    // Reject non-JSON content types before reading the body. Without this, a
    // cross-site "simple request" (no preflight) can drive state-changing
    // POSTs such as the unauthenticated /api/sync-prices: the attacker cannot
    // read the response, but the Yahoo fetches and D1 writes still happen.
    // A missing Content-Type also fails closed; every legitimate client sends
    // application/json (with an optional charset parameter).
    const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
    const mediaType = contentType.split(";")[0]?.trim() ?? "";
    if (mediaType !== "application/json") {
      return {
        ok: false,
        response: json({ error: UNSUPPORTED_CONTENT_TYPE_MESSAGE }, 415, request),
      };
    }
    // Check Content-Length header to reject oversized payloads early
    const contentLength = request.headers.get("content-length");
    if (
      contentLength &&
      (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_REQUEST_BODY_SIZE)
    ) {
      return { ok: false, response: json({ error: REQUEST_BODY_TOO_LARGE_MESSAGE }, 413, request) };
    }

    // Content-Length is optional for streamed/chunked requests. Read the
    // stream with a hard cap as well so those requests cannot bypass the
    // limit by omitting the header.
    const reader = request.body?.getReader();
    if (!reader) {
      return { ok: false, response: json({ error: INVALID_JSON_BODY_MESSAGE }, 400, request) };
    }
    const chunks: Uint8Array[] = [];
    let totalSize = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalSize += value.byteLength;
      if (totalSize > MAX_REQUEST_BODY_SIZE) {
        await reader.cancel();
        return { ok: false, response: json({ error: REQUEST_BODY_TOO_LARGE_MESSAGE }, 413, request) };
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(totalSize);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const body = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return {
        ok: false,
        response: json({ error: INVALID_JSON_OBJECT_MESSAGE }, 400, request),
      };
    }
    return { ok: true, body: body as Record<string, unknown> };
  } catch {
    return { ok: false, response: json({ error: INVALID_JSON_BODY_MESSAGE }, 400, request) };
  }
}

// Rate limiting: check and update per-IP request count in D1
export const RATE_LIMIT_WINDOW = 60; // seconds
export const RATE_LIMIT_MAX = 60; // max requests per window per endpoint

// Single Japanese message for every 429 response: the UI is Japanese, and a
// mixed-language error surface made it impossible to distinguish a rate limit
// from a validation failure in the browser console.
export const RATE_LIMIT_ERROR_MESSAGE =
  "リクエストが多すぎます。しばらく時間をおいてから再試行してください。";

/**
 * User-facing error message catalog (U-8 M-7 follow-up).
 *
 * The Japanese UI surfaces `error` verbatim through `readResponseErrorMessage`,
 * so every literal below is part of the user-visible contract. They live here —
 * next to `RATE_LIMIT_ERROR_MESSAGE` — instead of inline at each `json()` call
 * site, so a wording change lands in exactly one place and cannot drift back
 * into a mixed-language surface. The values are pinned literally by
 * `src/lib/workerErrorMessages.test.ts`; behavior lives in `workerHttpContract`.
 */
export const INTERNAL_SERVER_ERROR_MESSAGE =
  "サーバーでエラーが発生しました。しばらくしてから再試行してください。";
export const REQUEST_BODY_TOO_LARGE_MESSAGE =
  "リクエストが大きすぎます。銘柄数や説明文を減らして再試行してください。";
export const INVALID_JSON_BODY_MESSAGE = "リクエストの形式が正しくありません。";
export const UNSUPPORTED_CONTENT_TYPE_MESSAGE =
  "リクエストは application/json 形式で送信してください。";
export const INVALID_JSON_OBJECT_MESSAGE = "リクエストはオブジェクト形式で送信してください。";
export const METHOD_NOT_ALLOWED_GET_MESSAGE =
  "このエンドポイントではGETメソッドのみ利用できます。";
export const METHOD_NOT_ALLOWED_POST_MESSAGE =
  "このエンドポイントではPOSTメソッドのみ利用できます。";
export const METHOD_NOT_ALLOWED_PUT_MESSAGE =
  "このエンドポイントではPUTメソッドのみ利用できます。";
export const METHOD_NOT_ALLOWED_INDICES_MESSAGE =
  "このエンドポイントではGET, POST, DELETEメソッドのみ利用できます。";
export const METHOD_NOT_ALLOWED_INDICES_STOCK_MESSAGE =
  "このエンドポイントではPOST, DELETEメソッドのみ利用できます。";
export const METHOD_NOT_ALLOWED_PASSWORDS_MESSAGE =
  "このエンドポイントではGET, POST, PUT, DELETEメソッドのみ利用できます。";
export const METHOD_NOT_ALLOWED_SECRET_CODE_MESSAGE =
  "このエンドポイントではPUT, POSTメソッドのみ利用できます。";
export const INDEX_NOT_FOUND_MESSAGE = "指数が見つかりません。";
export const ENDPOINT_NOT_FOUND_MESSAGE = "エンドポイントが見つかりません。";
export const STATIC_ASSET_HANDLER_UNAVAILABLE_MESSAGE =
  "静的アセットのハンドラが利用できません。";
export const STATIC_ASSET_LOAD_FAILED_MESSAGE = "静的アセットの読み込みに失敗しました。";
export const INVALID_INDEX_ID_MESSAGE = "指数IDの形式が正しくありません。";
export const INDEX_ID_REQUIRED_MESSAGE = "指数IDを指定してください。";
export const INDEX_ID_FORMAT_MESSAGE =
  "指数IDを指定してください（1〜100文字の英数字・ドット・ハイフン・アンダースコア）。";
export const INDEX_ID_TICKER_REQUIRED_MESSAGE = "指数IDとティッカーを指定してください。";
export const TICKER_REQUIRED_MESSAGE = "ティッカーを指定してください。";
export const INVALID_TICKER_VALUE_MESSAGE = "ティッカーの値が正しくありません。";
export const INVALID_TICKER_FORMAT_MESSAGE = "ティッカーの形式が正しくありません。";
export const INVALID_SYMBOL_MESSAGE = "シンボルの指定が正しくありません。";
export const UNSUPPORTED_SYMBOL_MESSAGE = "対応していないシンボルです。";
export const INVALID_INDEX_NAME_MESSAGE = "名前は1〜100文字で入力してください。";
export const INVALID_DESCRIPTION_MESSAGE = "説明文は500文字以内で入力してください。";
export const INVALID_BASE_VALUE_MESSAGE = "基準値は0より大きく1000000以下で入力してください。";
export const BASKET_MIN_ITEMS_MESSAGE = "銘柄を1件以上指定してください。";
export const BASKET_TOTAL_WEIGHT_MESSAGE = "合計ウェイトは0より大きく10000以下にしてください。";
export const TICKERS_ARRAY_REQUIRED_MESSAGE = "ティッカーの配列を指定してください。";
export const TICKERS_ARRAY_EMPTY_MESSAGE = "ティッカーを1件以上指定してください。";
export const INVALID_SORT_ORDER_MESSAGE = "表示順は0〜9999の数値で指定してください。";
export const INVALID_PASSWORD_ID_MESSAGE = "パスワードIDの形式が正しくありません。";
export const MISSING_PASSWORD_ID_MESSAGE = "パスワードIDを指定してください。";
export const CANNOT_DELETE_SYSTEM_INDEX_MESSAGE = "組み込みの指数は削除できません。";
export const CREATOR_STOCK_LIMIT_UNKNOWN_MESSAGE =
  "作成者の銘柄数上限を確認できないため、後で再試行してください";
export const ADMIN_SESSION_INVALID_MESSAGE = "管理者セッションが無効または期限切れです";
export const ADMIN_REQUIRED_MESSAGE = "管理者権限が必要です";
export const MAX_STOCKS_RANGE_MESSAGE = "銘柄数上限は1〜500の数値を指定してください";
export const INDEX_LIMIT_MIGRATION_MESSAGE =
  "指数上限を保存するにはデータベースのマイグレーションが必要です";
export const MAX_INDICES_RANGE_MESSAGE = "指数上限は1〜100の数値を指定してください";
export const ACCOUNT_NOT_FOUND_MESSAGE = "指定されたIDのアカウントが見つかりません";
export const INVALID_USER_LABEL_MESSAGE = "ユーザー名/ラベルは1〜100文字で入力してください";
export const INVALID_PASSWORD_LENGTH_MESSAGE = "パスワードは8〜100文字で入力してください";
export const INCORRECT_PASSWORD_MESSAGE = "パスワードが正しくありません";
export const INDEX_UPDATE_TOKEN_REQUIRED_MESSAGE =
  "この指数を更新する権限がありません（作成者トークンが必要です）";
export const INDEX_UPDATE_TOKEN_MISMATCH_MESSAGE =
  "この指数を更新する権限がありません（作成者トークンが一致しません）";
export const PROTECTED_INDEX_UPDATE_MESSAGE =
  "この指数は保護されているため更新できません（管理者権限が必要です）";
/** Admin-login lockout message shared by the password and secret-code paths. */
export function adminLoginLockoutMessage(minutes: number): string {
  return `試行回数の上限（${ADMIN_LOGIN_MAX_ATTEMPTS}回）に達したためロックされました。約${minutes}分後に再試行してください。`;
}
/** Owner-token length message (short form without の文字列) shared by admin writes. */
export function ownerTokenLengthMessage(): string {
  return `作成者トークンは${MAX_OWNER_TOKEN_LENGTH}文字以内で指定してください`;
}
/** Yahoo Finance returned no usable data for `symbol` (snapshot/quote paths). */
export function yahooNoDataMessage(symbol: string): string {
  return `Yahoo Financeから${symbol}のデータを取得できませんでした。`;
}
/** Basket cap message shared by the calculate and indices write paths. */
export function basketMaxItemsMessage(): string {
  return `銘柄は最大${MAX_BASKET_ITEMS}件まで指定できます。`;
}
/** Owner-token shape message shared by the indices write paths. */
export function invalidOwnerTokenMessage(): string {
  return `作成者トークンは${MAX_OWNER_TOKEN_LENGTH}文字以内の文字列で指定してください。`;
}

// Endpoints that receive high read/compute traffic use in-memory rate limiting
// to prevent exhausting Cloudflare D1's 100,000 rows/month write quota (approx 3,333 writes/day).
export const HIGH_FREQUENCY_RATE_LIMIT_ENDPOINTS = new Set([
  "snapshot",
  "ticker-prices",
  "calculate",
  "market-overview",
  "stock-fundamentals",
  "stocks-screener",
  "market-calendar",
  // Administrator session checks run on every privileged call. They must not
  // spend a D1 write each time (the free tier allows ~3,300 writes/day), and
  // the per-isolate limiter is sufficient for this low-volume traffic.
  "admin-session",
  // The index list is the only read endpoint the UI refetches after every
  // mutation; an unauthenticated client could otherwise loop it without any
  // per-IP limit (each request costs JSON.stringify + SHA-256 for the ETag).
  "indices-list",
]);

export interface MemoryRateLimitRecord {
  count: number;
  windowStart: number;
}
export const memoryRateLimits = new Map<string, MemoryRateLimitRecord>();
export const MAX_MEMORY_RATE_LIMIT_ENTRIES = 1000;

export function clearMemoryRateLimits(): void {
  memoryRateLimits.clear();
}

/**
 * Free capacity in the in-memory limiter: drop expired windows first, then fall
 * back to FIFO eviction of the oldest key.
 *
 * The previous size-based eviction removed `keys().next()` unconditionally, so
 * a still-active window could be evicted while hundreds of expired entries (one
 * per past client) stayed behind — resetting that client's budget.
 */
export function pruneMemoryRateLimits(now: number, windowSeconds: number): void {
  for (const [existingKey, existing] of memoryRateLimits) {
    if (now - existing.windowStart >= windowSeconds) {
      memoryRateLimits.delete(existingKey);
    }
  }
  if (memoryRateLimits.size >= MAX_MEMORY_RATE_LIMIT_ENTRIES) {
    const oldestKey = memoryRateLimits.keys().next().value;
    if (oldestKey) memoryRateLimits.delete(oldestKey);
  }
}

export function checkMemoryRateLimit(
  ip: string,
  endpoint: string,
  maxRequests: number,
  windowSeconds = RATE_LIMIT_WINDOW,
): boolean {
  const now = Math.floor(Date.now() / 1000);
  const key = `${ip}::${endpoint}`;
  const record = memoryRateLimits.get(key);

  if (!record || now - record.windowStart >= windowSeconds) {
    if (!record && memoryRateLimits.size >= MAX_MEMORY_RATE_LIMIT_ENTRIES) {
      pruneMemoryRateLimits(now, windowSeconds);
    }
    memoryRateLimits.set(key, { count: 1, windowStart: now });
    return true;
  }

  if (record.count >= maxRequests) {
    return false;
  }

  record.count += 1;
  return true;
}

export function requestsFreshCalculation(request: Request): boolean {
  const pragma = (request.headers.get("pragma") || "").toLowerCase().trim();
  if (pragma.split(",").some((directive) => directive.trim() === "no-cache")) {
    return true;
  }
  return (request.headers.get("cache-control") || "")
    .split(",")
    .some((directive) => {
      const d = directive.trim().toLowerCase();
      return d === "no-cache" || d === "no-store" || d === "max-age=0";
    });
}

export async function checkRateLimit(
  env: Env,
  ip: string,
  endpoint: string,
  maxRequests = RATE_LIMIT_MAX,
  failClosed = false,
  ctx?: WorkerExecutionContext,
): Promise<boolean> {
  // High-frequency read & compute endpoints use in-memory rate limiting to
  // protect Cloudflare D1's strict 100,000 writes/month free-tier quota.
  if (HIGH_FREQUENCY_RATE_LIMIT_ENDPOINTS.has(endpoint)) {
    return checkMemoryRateLimit(ip, endpoint, maxRequests);
  }

  const now = Math.floor(Date.now() / 1000);
  try {
    // Probabilistic cleanup of dead rate_limit / admin session / login attempt
    // rows (approx every 100 requests). All three are written by unauthenticated
    // traffic and would otherwise grow without bound.
    // In test runtimes, avoid non-deterministic background purges unless tests
    // explicitly mock Math.random to verify purge behaviour.
    const isMockedRandom = typeof (Math.random as unknown as { mock?: unknown }).mock !== "undefined";
    if (!isTestRuntime() || isMockedRandom) {
      if (Math.random() < 0.01) {
        const purgePromise = purgeExpiredSecurityRows(env, now).catch((err) => {
          logError("checkRateLimit purgeExpiredSecurityRows failed:", err);
        });
        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(purgePromise);
        } else {
          void purgePromise;
        }
      }
    }

    // Reserve a request slot atomically. The former SELECT-then-UPDATE flow
    // allowed concurrent calls that all observed the same count just below the
    // limit, so each was admitted. The WHERE clause makes a saturated active
    // window a no-op (meta.changes = 0); an expired window is reset to one.
    const result = await env.DB.prepare(
      "INSERT INTO rate_limits (ip, endpoint, request_count, window_start) VALUES (?, ?, 1, ?) ON CONFLICT(ip, endpoint) DO UPDATE SET request_count = CASE WHEN rate_limits.window_start <= ? THEN 1 ELSE rate_limits.request_count + 1 END, window_start = CASE WHEN rate_limits.window_start <= ? THEN excluded.window_start ELSE rate_limits.window_start END WHERE rate_limits.window_start <= ? OR rate_limits.request_count < ?",
    )
      .bind(
        ip,
        endpoint,
        now,
        now - RATE_LIMIT_WINDOW,
        now - RATE_LIMIT_WINDOW,
        now - RATE_LIMIT_WINDOW,
        maxRequests,
      )
      .run();
    const changes = (result as { meta?: { changes?: number } }).meta?.changes;
    // D1 always reports meta.changes. Retain compatibility with the project's
    // lightweight D1 adapters, which model a successful write without this
    // optional metadata field.
    return changes === undefined || changes === 1;
  } catch (err) {
    if (failClosed) {
      logError(`Rate limit check failed for ${endpoint}:`, err);
      return false;
    }
    // Non-authenticated public endpoints remain available if the optional
    // abuse-prevention table is temporarily unavailable.
    return true;
  }
}

export default {
  async fetch(request: Request, env: Env, ctx?: WorkerExecutionContext): Promise<Response> {
    try {
      requestEnvScope.set(request, env);
      registerEnvLogSecrets(env);
      logEnvConfigWarningsOnce(env);
      if (request.method === "OPTIONS")
        return json({ ok: true }, 200, request, { "access-control-max-age": "86400" }, env);

      const url = new URL(request.url);

      if (url.pathname === "/api/health") {
        if (request.method !== "GET") {
          return json({ error: METHOD_NOT_ALLOWED_GET_MESSAGE }, 405, request, { allow: "GET" });
        }
        return json({ ok: true, service: "indexforge-worker" }, 200, request);
      }

      // Cloudflare Turnstile設定および管理者ロックアウト状態取得
      if (url.pathname === "/api/auth/turnstile-config") {
        if (request.method !== "GET") {
          return json({ error: METHOD_NOT_ALLOWED_GET_MESSAGE }, 405, request, { allow: "GET" });
        }
        try {
          const ip = getClientIp(request);
          // This endpoint reads the admin lockout table on every call, so it
          // must not be reachable without a bound. In-memory only: it is a
          // cheap abuse damper for a public probe, not a security control.
          if (!checkMemoryRateLimit(ip, "auth-turnstile-config", 30)) {
            return json({ error: RATE_LIMIT_ERROR_MESSAGE }, 429, request);
          }
          const lockout = await checkAdminLoginLockout(env, ip);
          const configuredSiteKey = env.TURNSTILE_SITE_KEY?.trim();
          // The public test key is only usable with the test secret. Advertising
          // it on a production host produces a solvable widget whose token the
          // login route rejects, so report the missing configuration instead.
          const isTestSiteKey =
            !configuredSiteKey || configuredSiteKey === TURNSTILE_DEFAULT_SITE_KEY;
          const siteKey =
            isTestSiteKey && !isLocalHostname(url.hostname)
              ? ""
              : (configuredSiteKey || TURNSTILE_DEFAULT_SITE_KEY);
          return json(
            {
              ok: true,
              siteKey,
              ...(siteKey ? {} : { unavailable: true }),
              lockout: {
                locked: lockout.locked,
                remainingSeconds: lockout.remainingSeconds,
                remainingAttempts: lockout.remainingAttempts,
              },
            },
            200,
            request,
          );
        } catch (err) {
          logError("Turnstile config endpoint error:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // 管理者ログイン専用認証 (Turnstile検証 + 試行回数制限 + 秘密の暗号検証)
      if (url.pathname === "/api/auth/admin-login") {
        if (request.method !== "POST") {
          return json({ error: METHOD_NOT_ALLOWED_POST_MESSAGE }, 405, request, { allow: "POST" });
        }
        try {
          const ip = getClientIp(request);
          const lockout = await checkAdminLoginLockout(env, ip);
          if (lockout.locked) {
            const minutes = Math.ceil(lockout.remainingSeconds / 60);
            return json(
              {
                ok: false,
                locked: true,
                remainingSeconds: lockout.remainingSeconds,
                remainingAttempts: 0,
                error: `管理者ログインの試行回数上限（${ADMIN_LOGIN_MAX_ATTEMPTS}回）に達したためロックされています。あと約${minutes}分後に再試行してください。`,
              },
              429,
              request,
            );
          }

          const parsed = await parseJsonBody(request);
          if (!parsed.ok) return parsed.response;
          const password =
            typeof parsed.body.password === "string" ? parsed.body.password.trim() : "";
          const secretCode =
            typeof parsed.body.secretCode === "string" ? parsed.body.secretCode.normalize("NFC").trim() : "";
          const turnstileToken =
            typeof parsed.body.turnstileToken === "string" ? parsed.body.turnstileToken.trim() : "";

          if (!password) {
            return json({ ok: false, error: "管理者パスワードを入力してください" }, 400, request);
          }
          if (!secretCode) {
            return json({ ok: false, error: "秘密の暗号を入力してください" }, 400, request);
          }
          if (!turnstileToken) {
            return json(
              { ok: false, error: "Turnstile認証（ロボット確認）を完了してください" },
              400,
              request,
            );
          }

          // 1. Turnstile トークン検証
          const tsRes = await verifyTurnstileToken(
            env.TURNSTILE_SECRET_KEY,
            turnstileToken,
            ip,
            isLocalOrTestHost(url.hostname),
          );
          if (tsRes.unavailable) {
            // Siteverify outage: like the other authentication backends, it
            // must not be reported as a bad token (400) or spend lockout budget.
            return json(
              { ok: false, error: AUTH_SERVICE_UNAVAILABLE_MESSAGE },
              503,
              request,
            );
          }
          if (!tsRes.success) {
            return json(
              {
                ok: false,
                error: tsRes.error || "Turnstile認証に失敗しました。再試行してください。",
              },
              400,
              request,
            );
          }

          // Reserve one credential-evaluation slot before any secret is
          // compared. Failures are only counted after verification, so without
          // this an atomic burst of parallel requests all passed the lockout
          // pre-check and had every guess evaluated; the slot budget bounds the
          // evaluations themselves (see reserveAdminLoginAttemptSlot).
          const slot = await reserveAdminLoginAttemptSlot(env, ip);
          if (!slot.allowed) {
            if (slot.unavailable) {
              return json({ ok: false, error: AUTH_SERVICE_UNAVAILABLE_MESSAGE }, 503, request);
            }
            const minutes = Math.ceil(ADMIN_LOGIN_LOCKOUT_SECONDS / 60);
            return json(
              {
                ok: false,
                locked: true,
                remainingSeconds: ADMIN_LOGIN_LOCKOUT_SECONDS,
                remainingAttempts: 0,
                error: adminLoginLockoutMessage(minutes),
              },
              429,
              request,
            );
          }

          // 2. 秘密の暗号検証
          const secretCodeCheck = await verifyAdminSecretCodeDetailed(
            env,
            secretCode,
            isLocalOrTestHost(url.hostname),
          );
          if (secretCodeCheck.unavailable) {
            // Infrastructure failure, not a guess: it must not spend lockout
            // budget and must not be reported as a wrong secret code (W-01).
            await releaseAdminLoginAttemptSlot(env, ip);
            return json(
              {
                ok: false,
                error: secretCodeCheck.error || AUTH_SERVICE_UNAVAILABLE_MESSAGE,
              },
              503,
              request,
            );
          }
          if (!secretCodeCheck.valid) {
            const fail = await recordAdminLoginFailure(env, ip);
            if (fail.unavailable) {
              return json(
                {
                  ok: false,
                  error:
                    "試行回数を記録できないため、安全のためログインを中止しました。しばらくしてから再試行してください。",
                },
                503,
                request,
              );
            }
            if (fail.locked) {
              const minutes = Math.ceil(fail.remainingSeconds / 60);
              return json(
                {
                  ok: false,
                  locked: true,
                  remainingSeconds: fail.remainingSeconds,
                  remainingAttempts: 0,
                  error: adminLoginLockoutMessage(minutes),
                },
                429,
                request,
              );
            }
            return json(
              {
                ok: false,
                remainingAttempts: fail.remainingAttempts,
                error: `秘密の暗号が正しくありません（残り試行可能回数: ${fail.remainingAttempts}回）`,
              },
              401,
              request,
            );
          }

          // 3. 管理者パスワード検証
          const auth = await authenticatePassword(request, env, password, "auth-login", ctx);
          if (auth.rateLimited) {
            // A refused attempt is not a credential guess: do not count it
            // towards the lockout counter or the evaluation budget, and tell
            // the caller to wait.
            await releaseAdminLoginAttemptSlot(env, ip);
            return json(
              { ok: false, error: auth.error || RATE_LIMIT_ERROR_MESSAGE },
              429,
              request,
            );
          }
          if (auth.unavailable) {
            // W-01: an outage must not spend lockout budget.
            await releaseAdminLoginAttemptSlot(env, ip);
            return json(
              { ok: false, error: auth.error || AUTH_SERVICE_UNAVAILABLE_MESSAGE },
              503,
              request,
            );
          }
          if (!auth.authenticated || auth.role !== "admin") {
            const fail = await recordAdminLoginFailure(env, ip);
            if (fail.unavailable) {
              return json(
                {
                  ok: false,
                  error:
                    "試行回数を記録できないため、安全のためログインを中止しました。しばらくしてから再試行してください。",
                },
                503,
                request,
              );
            }
            if (fail.locked) {
              const minutes = Math.ceil(fail.remainingSeconds / 60);
              return json(
                {
                  ok: false,
                  locked: true,
                  remainingSeconds: fail.remainingSeconds,
                  remainingAttempts: 0,
                  error: adminLoginLockoutMessage(minutes),
                },
                429,
                request,
              );
            }
            return json(
              {
                ok: false,
                remainingAttempts: fail.remainingAttempts,
                error: `管理者パスワードが正しくありません（残り試行可能回数: ${fail.remainingAttempts}回）`,
              },
              401,
              request,
            );
          }

          // 4. 成功時: 失敗カウントをリセットし、管理者セッションを発行する。
          // 以降の管理APIは x-admin-session を要求するため、この応答で発行しないと
          // 「2要素認証は通ったのに管理操作が全て403」という状態になる。
          await resetAdminLoginAttempts(env, ip);
          await clearAdminLoginAttemptSlots(env, ip);
          let adminToken: string;
          try {
            adminToken = await createAdminSession(env, auth.id || "admin-master", ip);
          } catch {
            // Never answer 200 without a usable session: the client would keep
            // the admin surface open while every privileged call returns 403.
            return json(
              {
                ok: false,
                error:
                  "管理者セッションを発行できませんでした。しばらくしてから再試行してください。",
              },
              503,
              request,
            );
          }

          return json(
            {
              ok: true,
              role: auth.role,
              name: auth.name,
              maxStocks: auth.maxStocks,
              maxIndices: auth.maxIndices ?? null,
              id: auth.id,
              adminToken,
            },
            200,
            request,
          );
        } catch (err) {
          logError("Admin login endpoint error:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // パスワード認証確認
      if (url.pathname === "/api/auth/verify") {
        if (request.method !== "POST") {
          return json({ error: METHOD_NOT_ALLOWED_POST_MESSAGE }, 405, request, { allow: "POST" });
        }
        try {
          const parsed = await parseJsonBody(request);
          if (!parsed.ok) return parsed.response;
          const password = typeof parsed.body.password === "string" ? parsed.body.password : "";
          // `userOnly` / `role` / `x-auth-mode` are still accepted for backward
          // compatibility with older clients but deliberately ignored: this
          // endpoint can only ever return a non-admin account.
          //
          // Evaluating admin rows here made the public endpoint a password
          // oracle for the master credential (no lockout, no Turnstile, and the
          // 403 branch confirmed which passwords were administrative).
          const auth = await authenticatePassword(request, env, password, "auth-login", ctx, false);
          if (auth.rateLimited) {
            // The limiter refused the attempt (or failed closed). That is an
            // infrastructure condition, not a wrong credential: reporting it
            // as "wrong password" hid a D1 outage from the user and operator.
            return json(
              { ok: false, error: auth.error || RATE_LIMIT_ERROR_MESSAGE },
              429,
              request,
            );
          }
          if (auth.unavailable) {
            // W-01: 503, never "wrong password".
            return json(
              { ok: false, error: auth.error || AUTH_SERVICE_UNAVAILABLE_MESSAGE },
              503,
              request,
            );
          }
          if (!auth.authenticated || auth.role === "admin") {
            return json(
              { ok: false, error: INCORRECT_PASSWORD_MESSAGE },
              401,
              request,
            );
          }
          return json(
            {
              ok: true,
              role: "user",
              name: auth.name,
              maxStocks: auth.maxStocks,
              maxIndices: auth.maxIndices ?? null,
              id: auth.id,
            },
            200,
            request,
          );
        } catch (err) {
          logError("Authentication endpoint error:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // ログアウト (冪等): 提示された管理者セッションを失効させる
      if (url.pathname === "/api/auth/logout") {
        if (request.method !== "POST") {
          return json({ error: METHOD_NOT_ALLOWED_POST_MESSAGE }, 405, request, { allow: "POST" });
        }
        try {
          // Idempotent from the caller's perspective: a refused write still
          // answers { ok: true }, but the D1 DELETE is skipped after the
          // per-IP budget is exhausted.
          if (!checkMemoryRateLimit(getClientIp(request), "auth-logout", LOGOUT_RATE_LIMIT_MAX)) {
            return json({ ok: true }, 200, request);
          }
          const token = getAdminSessionToken(request);
          if (token) {
            await revokeAdminSession(env, token);
          }
          return json({ ok: true }, 200, request);
        } catch (err) {
          // Logging out must always look successful to the client: a stale
          // session row is harmless (it expires) and leaking the difference
          // would tell a caller whether a guessed token existed.
          logError("Logout endpoint error:", err);
          return json({ ok: true }, 200, request);
        }
      }

      // 管理者向け: ユーザーパスワード管理 (GET / POST / PUT / DELETE)
      if (url.pathname === "/api/admin/passwords") {
        if (
          request.method !== "GET" &&
          request.method !== "POST" &&
          request.method !== "PUT" &&
          request.method !== "DELETE"
        ) {
          return json(
            { error: METHOD_NOT_ALLOWED_PASSWORDS_MESSAGE },
            405,
            request,
            { allow: "GET, POST, PUT, DELETE" },
          );
        }

        if (request.method === "GET") {
        try {
          const auth = await authenticateAdmin(request, env, ctx);
          if (!auth.authenticated) {
            return adminAuthFailureResponse(auth, request);
          }
          await ensurePasswordTable(env);
          let results: D1Row[] | undefined;
          try {
            const dbRes = await env.DB.prepare(
              "SELECT id, name, role, max_stocks, max_indices, is_active, created_at, updated_at FROM access_passwords WHERE id != 'admin-master' ORDER BY created_at DESC",
            ).all();
            results = dbRes.results;
          } catch (lookupErr: unknown) {
            if (!isMissingColumnError(lookupErr, "max_indices")) throw lookupErr;
            const dbRes = await env.DB.prepare(
              "SELECT id, name, role, max_stocks, is_active, created_at, updated_at FROM access_passwords WHERE id != 'admin-master' ORDER BY created_at DESC",
            ).all();
            results = dbRes.results;
          }
          return json(results || [], 200, request);
        } catch (err) {
          logError("Failed to fetch passwords:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // 管理者向け: ユーザーパスワード新規作成（銘柄数制限設定 & 指数上限設定）
      if (request.method === "POST") {
        try {
          const auth = await authenticateAdmin(request, env, ctx);
          if (!auth.authenticated) {
            return adminAuthFailureResponse(auth, request);
          }
          const parsed = await parseJsonBody(request);
          if (!parsed.ok) return parsed.response;
          const { name, password, maxStocks, maxIndices, role } = parsed.body;
          if (
            !name ||
            typeof name !== "string" ||
            name.trim().length === 0 ||
            name.trim().length > 100
          ) {
            return json({ error: INVALID_USER_LABEL_MESSAGE }, 400, request);
          }
          if (
            !password ||
            typeof password !== "string" ||
            password.trim().length < 8 ||
            password.trim().length > 100
          ) {
            return json({ error: INVALID_PASSWORD_LENGTH_MESSAGE }, 400, request);
          }
          const parsedMaxStocks = parseOptionalPositiveIntLimit(maxStocks, 500, MAX_STOCKS_RANGE_MESSAGE);
          if (!parsedMaxStocks.ok) {
            return json({ error: parsedMaxStocks.error }, 400, request);
          }
          const maxStockLimit = parsedMaxStocks.value;

          const parsedMaxIndices = parseOptionalPositiveIntLimit(maxIndices, 100, MAX_INDICES_RANGE_MESSAGE);
          if (!parsedMaxIndices.ok) {
            return json({ error: parsedMaxIndices.error }, 400, request);
          }
          const maxIndexLimit = parsedMaxIndices.value;
          const assignedRole = role === "admin" ? "admin" : "user";
          const id = `pwd-${Date.now()}-${safeRandomId(4)}`;
          const initialPassword = password.trim();
          await ensurePasswordTable(env);
          const collision = await findPasswordCollision(env, initialPassword);
          if (collision.unavailable) {
            return json({ error: AUTH_SERVICE_UNAVAILABLE_MESSAGE }, 503, request);
          }
          const isTargetAdmin = assignedRole === "admin";
          if (collision.isAdminCollision || (isTargetAdmin && collision.hasCollision)) {
            const errorMsg = isTargetAdmin
              ? "既存のユーザーアカウントで使用されているパスワードは管理者に設定できません"
              : "管理者アカウントと同一のパスワードは設定できません";
            return json({ error: errorMsg }, 400, request);
          }
          const hash = await hashPassword(initialPassword);
          const now = Math.floor(Date.now() / 1000);

          try {
            await env.DB.prepare(
              "INSERT INTO access_passwords (id, name, password_hash, role, max_stocks, max_indices, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)",
            )
              .bind(id, name.trim(), hash, assignedRole, maxStockLimit, maxIndexLimit, now, now)
              .run();
          } catch (insertErr: unknown) {
            // Never silently discard a requested index quota on an unmigrated
            // database. An administrator must apply the migration first.
            if (maxIndexLimit !== null) {
              if (isMissingColumnError(insertErr, "max_indices")) {
                return json(
                  { error: INDEX_LIMIT_MIGRATION_MESSAGE },
                  503,
                  request,
                );
              }
              throw insertErr;
            }
            // Unlimited accounts remain compatible with the pre-max_indices
            // schema, but unrelated insert failures must still surface.
            if (!isMissingColumnError(insertErr, "max_indices")) {
              throw insertErr;
            }
            await env.DB.prepare(
              "INSERT INTO access_passwords (id, name, password_hash, role, max_stocks, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
            )
              .bind(id, name.trim(), hash, assignedRole, maxStockLimit, now, now)
              .run();
          }
          clearAuthCache();

          return json(
            {
              ok: true,
              password: {
                id,
                name: name.trim(),
                // SECURITY: Do NOT include the plaintext password in the
                // response. The client already holds the value it generated
                // (or received from the operator) before sending it here.
                // Returning it would expose the secret in server access logs,
                // CDN/proxy caches, and browser devtools Network panels.
                role: assignedRole,
                max_stocks: maxStockLimit,
                max_indices: maxIndexLimit,
                is_active: 1,
                created_at: now,
              },
            },
            201,
            request,
          );
        } catch (err) {
          logError("Failed to create password:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // 管理者向け: ユーザーパスワード更新
      if (request.method === "PUT") {
        try {
          const auth = await authenticateAdmin(request, env, ctx);
          if (!auth.authenticated) {
            return adminAuthFailureResponse(auth, request);
          }
          const parsed = await parseJsonBody(request);
          if (!parsed.ok) return parsed.response;
          const { id, name, password, maxStocks, maxIndices, isActive, role } = parsed.body;
          const activeInput =
            isActive !== undefined ? isActive : (parsed.body as Record<string, unknown>).is_active;
          if (!id || typeof id !== "string") {
            return json({ error: INVALID_PASSWORD_ID_MESSAGE }, 400, request);
          }
          if (id === "admin-master") {
            const isAttemptingDeactivation =
              activeInput === false ||
              activeInput === 0 ||
              activeInput === "0" ||
              activeInput === "false";
            if (role === "user" || isAttemptingDeactivation) {
              return json(
                { error: "マスター管理者アカウントのロール変更および無効化はできません" },
                403,
                request,
              );
            }
            return json(
              {
                error:
                  "マスター管理者アカウントの変更は専用エンドポイント (/api/admin/admin-password) を使用してください",
              },
              403,
              request,
            );
          }

          await ensurePasswordTable(env);
          interface UpdateClause {
            sql: string;
            params: unknown[];
            column?: string;
          }
          const clauses: UpdateClause[] = [];
          let includesMaxIndicesUpdate = false;
          let maxIndicesRequiresMigration = false;

          if (name !== undefined) {
            // Reject blank/overlong names symmetrically with the create endpoint
            // (which 400s above 100 chars) instead of silently ignoring/truncating.
            if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
              return json(
                { error: INVALID_USER_LABEL_MESSAGE },
                400,
                request,
              );
            }
            clauses.push({ sql: "name = ?", params: [name.trim()], column: "name" });
          }
          // Collision prevention when promoting to admin without a new password.
          // Stored hashes are salted PBKDF2, so two accounts sharing a password
          // never have equal hash strings; the previous hash-string comparisons
          // could not detect a collision for any account created through this
          // API (or upgraded on login). Since uniqueness cannot be verified
          // without the plaintext, a promotion must supply a new password so
          // findPasswordCollision() can enforce the invariant.
          if (
            role === "admin" &&
            (!password || typeof password !== "string" || password.trim().length === 0)
          ) {
            let existingRow: { role?: string; password_hash?: string } | undefined;
            try {
              const { results: existingRows } = await env.DB.prepare(
                "SELECT role, password_hash FROM access_passwords WHERE id = ?",
              )
                .bind(id)
                .all();
              existingRow = existingRows?.[0] as
                { role?: string; password_hash?: string } | undefined;
            } catch {
              // Fail closed: without the current role we cannot tell a promotion
              // (which must be guarded) from a rename of an existing admin.
              return json(
                { error: "アカウント情報を確認できないため、しばらくしてから再試行してください" },
                503,
                request,
              );
            }
            if (existingRow && existingRow.role !== "admin") {
              return json(
                {
                  error: "一般ユーザーから管理者へ昇格する場合は新しいパスワードを指定してください",
                },
                400,
                request,
              );
            }
          }

          if (password !== undefined) {
            if (typeof password !== "string" || (password.length > 0 && password.trim().length === 0)) {
              return json({ error: INVALID_PASSWORD_LENGTH_MESSAGE }, 400, request);
            }
          }
          if (typeof password === "string" && password.trim().length > 0) {
            if (password.trim().length < 8 || password.trim().length > 100) {
              return json({ error: INVALID_PASSWORD_LENGTH_MESSAGE }, 400, request);
            }
            const collision = await findPasswordCollision(env, password.trim(), id);
            if (collision.unavailable) {
              return json({ error: AUTH_SERVICE_UNAVAILABLE_MESSAGE }, 503, request);
            }
            let isTargetAdmin = role === "admin";
            if (role !== "admin" && role !== "user") {
              try {
                const { results: existingRows } = await env.DB.prepare(
                  "SELECT role FROM access_passwords WHERE id = ?",
                )
                  .bind(id)
                  .all();
                const existingRow = existingRows?.[0] as { role?: string } | undefined;
                if (existingRow?.role === "admin") {
                  isTargetAdmin = true;
                }
              } catch {
                // Fail closed: without the existing role we cannot tell whether
                // this password belongs to an administrator, so the collision
                // check below would silently pass an admin colliding password.
                return json({ error: AUTH_SERVICE_UNAVAILABLE_MESSAGE }, 503, request);
              }
            }
            if (collision.isAdminCollision || (isTargetAdmin && collision.hasCollision)) {
              const errorMsg = isTargetAdmin
                ? "既存のユーザーアカウントで使用されているパスワードは管理者に設定できません"
                : "管理者アカウントと同一のパスワードは設定できません";
              return json({ error: errorMsg }, 400, request);
            }
            const hash = await hashPassword(password.trim());
            clauses.push({ sql: "password_hash = ?", params: [hash], column: "password_hash" });
          }
          if (maxStocks !== undefined) {
            const parsedMaxStocks = parseOptionalPositiveIntLimit(maxStocks, 500, MAX_STOCKS_RANGE_MESSAGE);
            if (!parsedMaxStocks.ok) {
              return json({ error: parsedMaxStocks.error }, 400, request);
            }
            if (parsedMaxStocks.value === null) {
              clauses.push({ sql: "max_stocks = NULL", params: [], column: "max_stocks" });
            } else {
              clauses.push({ sql: "max_stocks = ?", params: [parsedMaxStocks.value], column: "max_stocks" });
            }
          }
          if (maxIndices !== undefined) {
            const parsedMaxIndices = parseOptionalPositiveIntLimit(maxIndices, 100, MAX_INDICES_RANGE_MESSAGE);
            if (!parsedMaxIndices.ok) {
              return json({ error: parsedMaxIndices.error }, 400, request);
            }
            if (parsedMaxIndices.value === null) {
              clauses.push({ sql: "max_indices = NULL", params: [], column: "max_indices" });
            } else {
              clauses.push({ sql: "max_indices = ?", params: [parsedMaxIndices.value], column: "max_indices" });
              maxIndicesRequiresMigration = true;
            }
            includesMaxIndicesUpdate = true;
          }
          if (role !== undefined) {
            if (role !== "admin" && role !== "user") {
              return json(
                { error: "ロールは 'admin' または 'user' を指定してください" },
                400,
                request,
              );
            }
            clauses.push({ sql: "role = ?", params: [role], column: "role" });
          }
          if (activeInput !== undefined) {
            const active = parseActiveFlag(activeInput);
            if (active === null) {
              return json(
                { error: "有効フラグは true/false のいずれかで指定してください" },
                400,
                request,
              );
            }
            clauses.push({ sql: "is_active = ?", params: [active ? 1 : 0], column: "is_active" });
          }

          if (clauses.length === 0) {
            return json({ error: "更新する項目が指定されていません" }, 400, request);
          }

          const now = Math.floor(Date.now() / 1000);
          const allClauses = [
            ...clauses,
            { sql: "updated_at = ?", params: [now], column: "updated_at" },
          ];
          const updateQuery = `UPDATE access_passwords SET ${allClauses.map((c) => c.sql).join(", ")} WHERE id = ?`;
          const allParams = [...allClauses.flatMap((c) => c.params), id];

          let updatedChanges: number | undefined;
          try {
            const updateResult = await env.DB.prepare(updateQuery)
              .bind(...allParams)
              .run();
            updatedChanges = (updateResult as { meta?: { changes?: number } }).meta?.changes;
          } catch (updateErr: unknown) {
            if (!includesMaxIndicesUpdate || !isMissingColumnError(updateErr, "max_indices")) {
              throw updateErr;
            }
            // A legacy database can still update all pre-migration fields. A
            // finite index quota cannot be represented safely without the
            // column, so fail explicitly rather than acknowledging a partial
            // update. Clearing an unlimited quota is already the legacy
            // default and can be treated as a no-op for that field.
            if (maxIndicesRequiresMigration) {
              return json(
                { error: INDEX_LIMIT_MIGRATION_MESSAGE },
                503,
                request,
              );
            }
            const legacyClauses = allClauses.filter((c) => c.column !== "max_indices");
            const legacyQuery = `UPDATE access_passwords SET ${legacyClauses.map((c) => c.sql).join(", ")} WHERE id = ?`;
            const legacyParams = [...legacyClauses.flatMap((c) => c.params), id];
            const legacyResult = await env.DB.prepare(legacyQuery)
              .bind(...legacyParams)
              .run();
            updatedChanges = (legacyResult as { meta?: { changes?: number } }).meta?.changes;
          }
          if (updatedChanges === 0) {
            // The UPDATE matched no row: report the missing account instead of
            // returning success for a no-op (the admin UI closed the modal and
            // toasted success even though nothing changed).
            return json({ error: ACCOUNT_NOT_FOUND_MESSAGE }, 404, request);
          }
          clearAuthCache();
          // A role change, deactivation, or password change must not leave a live administrator
          // session behind: the session check already joins is_active/role, but
          // revoking is immediate and also covers a later reactivation or password change.
          // Use `activeInput` (not `isActive`): the `is_active` alias is a
          // documented input form and must revoke sessions just the same.
          if (
            role === "admin" ||
            role === "user" ||
            activeInput !== undefined ||
            (typeof password === "string" && password.trim().length > 0)
          ) {
            try {
              await revokeAdminSessionsForAccount(env, id);
            } catch (revokeErr) {
              logError("Failed to revoke sessions after password update:", revokeErr);
              return json({ error: AUTH_SERVICE_UNAVAILABLE_MESSAGE }, 503, request);
            }
          }

          return json({ ok: true }, 200, request);
        } catch (err) {
          logError("Failed to update password:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // 管理者向け: ユーザーパスワード削除
      if (request.method === "DELETE") {
        try {
          const auth = await authenticateAdmin(request, env, ctx);
          if (!auth.authenticated) {
            return adminAuthFailureResponse(auth, request);
          }
          const id = url.searchParams.get("id");
          if (!id) {
            return json({ error: MISSING_PASSWORD_ID_MESSAGE }, 400, request);
          }
          if (id === "admin-master") {
            return json({ error: "マスター管理者パスワードは削除できません" }, 403, request);
          }
          await ensurePasswordTable(env);
          // Deleting the account must also destroy everything that could still
          // authenticate it: its administrator sessions and the owner tokens of
          // the indices it created. Leaving those behind kept a deleted user's
          // credentials usable (SEC-05).
          const cleanup: AccountCleanupStep[] = ["owner_both", "creator", "sessions"];
          let deleteChanges: number | undefined;
          for (;;) {
            const statements = cleanup.map((step) =>
              env.DB.prepare(ACCOUNT_CLEANUP_SQL[step]).bind(id),
            );
            statements.push(env.DB.prepare("DELETE FROM access_passwords WHERE id = ?").bind(id));
            try {
              const batchResults = await env.DB.batch(statements);
              const results = batchResults as
                | Array<{ meta?: { changes?: number } }>
                | undefined;
              // D1 returns one result per statement. Lightweight D1 adapters
              // may return a shorter array, so fall back to the last available
              // result instead of reading a missing entry as a successful
              // no-op (which reported 200 for a non-existent account).
              deleteChanges =
                results?.[statements.length - 1]?.meta?.changes ??
                results?.[(results?.length ?? 0) - 1]?.meta?.changes;
              break;
            } catch (deleteBatchErr: unknown) {
              if (!dropUnsupportedAccountCleanupStep(cleanup, deleteBatchErr)) {
                throw deleteBatchErr;
              }
            }
          }
          if (deleteChanges === 0) {
            return json({ error: ACCOUNT_NOT_FOUND_MESSAGE }, 404, request);
          }
          clearAuthCache();
          return json({ ok: true }, 200, request);
        } catch (err) {
          logError("Failed to delete password:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }
    }

      // 管理者向け: 管理者マスターパスワード変更 (平文保存は行わない)
      if (url.pathname === "/api/admin/admin-password") {
        if (request.method !== "PUT") {
          return json({ error: METHOD_NOT_ALLOWED_PUT_MESSAGE }, 405, request, { allow: "PUT" });
        }
        try {
          const auth = await authenticateAdmin(request, env, ctx);
          if (!auth.authenticated) {
            return adminAuthFailureResponse(auth, request);
          }
          if (auth.id !== "admin-master") {
            return json({ error: ADMIN_REQUIRED_MESSAGE }, 403, request);
          }
          const parsed = await parseJsonBody(request);
          if (!parsed.ok) return parsed.response;
          const newPassword =
            typeof parsed.body.newPassword === "string" ? parsed.body.newPassword.trim() : "";
          if (newPassword.length < 8 || newPassword.length > 100) {
            return json({ error: "管理者パスワードは8〜100文字で入力してください" }, 400, request);
          }
          const currentPassword =
            typeof parsed.body.currentPassword === "string" ? parsed.body.currentPassword.trim() : "";
          // Step-up verification is mandatory, mirroring the secret-code
          // rotation endpoint: possession of an admin session alone must not
          // suffice to replace the master password.
          if (!currentPassword) {
            return json({ error: "現在の管理者パスワードを入力してください" }, 400, request);
          }
          const currentAuth = await authenticatePassword(request, env, currentPassword, "auth-api", ctx);
          const authFailure = passwordAuthFailureResponse(
            currentAuth,
            request,
            "現在の管理者パスワードが正しくありません",
            currentAuth.authenticated && currentAuth.id === "admin-master",
          );
          if (authFailure) return authFailure;

          await ensurePasswordTable(env);
          const collision = await findPasswordCollision(env, newPassword, "admin-master");
          if (collision.unavailable) {
            return json({ error: AUTH_SERVICE_UNAVAILABLE_MESSAGE }, 503, request);
          }
          if (collision.hasCollision) {
            return json(
              {
                error: "既存のユーザーアカウントで使用されているパスワードは管理者に設定できません",
              },
              400,
              request,
            );
          }
          const hash = await hashPassword(newPassword);
          const now = Math.floor(Date.now() / 1000);
          await env.DB.prepare(
            "INSERT INTO access_passwords (id, name, password_hash, role, max_stocks, is_active, created_at, updated_at) VALUES ('admin-master', 'マスター管理者', ?, 'admin', NULL, 1, ?, ?) ON CONFLICT(id) DO UPDATE SET password_hash = excluded.password_hash, role = 'admin', max_stocks = NULL, is_active = 1, updated_at = excluded.updated_at",
          )
            .bind(hash, now, now)
            .run();
          clearAuthCache();
          // Every issued session is bound to the old credential. Revoke them
          // all so a stolen/leaked session cannot survive a master password
          // change.
          const rotation = await rotateAdminSessionsAfterCredentialChange(
            env,
            auth.id || "admin-master",
            getClientIp(request),
          );
          if (!rotation.ok) {
            if (rotation.reason === "revoke") {
              return json({ error: AUTH_SERVICE_UNAVAILABLE_MESSAGE }, 503, request);
            }
            return json(
              {
                error:
                  "管理者パスワードは変更されましたが、新しい管理者セッションを発行できませんでした。もう一度ログインしてください",
              },
              503,
              request,
            );
          }
          const newAdminToken = rotation.token;
          const newExpiresAtMs = Date.now() + ADMIN_SESSION_TTL_SECONDS * 1000;

          return json(
            {
              ok: true,
              adminToken: newAdminToken,
              adminTokenExpiresAt: newExpiresAtMs,
              message: "管理者パスワードを更新しました",
            },
            200,
            request,
          );
        } catch (err) {
          logError("Failed to update admin password:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // 管理者向け: 秘密の暗号変更 (平文保存は行わずハッシュ保存)
      if (url.pathname === "/api/admin/admin-secret-code") {
        if (request.method !== "PUT" && request.method !== "POST") {
          return json(
            { error: METHOD_NOT_ALLOWED_SECRET_CODE_MESSAGE },
            405,
            request,
            { allow: "PUT, POST" },
          );
        }
        try {
          const auth = await authenticateAdmin(request, env, ctx);
          if (!auth.authenticated) {
            return adminAuthFailureResponse(auth, request);
          }
          if (auth.id !== "admin-master") {
            return json({ error: ADMIN_REQUIRED_MESSAGE }, 403, request);
          }
          const parsed = await parseJsonBody(request);
          if (!parsed.ok) return parsed.response;
          const newSecretCode =
            typeof parsed.body.newSecretCode === "string" ? parsed.body.newSecretCode.normalize("NFC").trim() : "";
          if (newSecretCode.length < 6 || newSecretCode.length > 100) {
            return json({ error: "秘密の暗号は6〜100文字で入力してください" }, 400, request);
          }
          const currentSecretCode =
            typeof parsed.body.currentSecretCode === "string" ? parsed.body.currentSecretCode.normalize("NFC").trim() : "";
          if (!currentSecretCode) {
            return json({ error: "現在の秘密の暗号を入力してください" }, 400, request);
          }
          const currentSecretCheck = await verifyAdminSecretCodeDetailed(
            env,
            currentSecretCode,
            isLocalOrTestHost(url.hostname),
          );
          if (currentSecretCheck.unavailable) {
            return json({ error: AUTH_SERVICE_UNAVAILABLE_MESSAGE }, 503, request);
          }
          if (!currentSecretCheck.valid) {
            return json({ error: "現在の秘密の暗号が正しくありません" }, 401, request);
          }
          await ensurePasswordTable(env);
          const hash = await hashPassword(newSecretCode);
          const now = Math.floor(Date.now() / 1000);

          const { results: existingRows } = await env.DB.prepare(
            "SELECT id FROM access_passwords WHERE id = 'admin-master'",
          ).all();
          if (!existingRows || existingRows.length === 0) {
            // Bootstrap only: the caller already proved a valid administrator
            // session above. The header fallback covers the migration window
            // where the D1 row does not exist yet; `x-admin-key` stays
            // accepted here for the same deprecated-alias reason as in
            // `authenticatePassword`.
            const masterPwd =
              env.ADMIN_PASSWORD?.trim() ||
              request.headers.get("x-auth-password")?.trim() ||
              request.headers.get("x-admin-key")?.trim() ||
              "";
            if (!masterPwd) {
              return json({ error: "管理者マスターパスワードが設定されていません" }, 500, request);
            }
            const masterPwdHash = await hashPassword(masterPwd);
            await env.DB.prepare(
              "INSERT INTO access_passwords (id, name, password_hash, secret_code_hash, role, max_stocks, is_active, created_at, updated_at) VALUES ('admin-master', 'マスター管理者', ?, ?, 'admin', NULL, 1, ?, ?)",
            )
              .bind(masterPwdHash, hash, now, now)
              .run();
          } else {
            await env.DB.prepare(
              "UPDATE access_passwords SET secret_code_hash = ?, updated_at = ? WHERE id = 'admin-master'",
            )
              .bind(hash, now)
              .run();
          }
          // The second factor changed: previously issued sessions proved the
          // old one, so they must not keep authorizing administrative calls.
          const rotation = await rotateAdminSessionsAfterCredentialChange(
            env,
            auth.id || "admin-master",
            getClientIp(request),
          );
          if (!rotation.ok) {
            if (rotation.reason === "revoke") {
              return json({ error: AUTH_SERVICE_UNAVAILABLE_MESSAGE }, 503, request);
            }
            return json(
              {
                error:
                  "秘密の暗号は変更されましたが、新しい管理者セッションを発行できませんでした。もう一度ログインしてください",
              },
              503,
              request,
            );
          }
          const newAdminToken = rotation.token;
          const newExpiresAtMs = Date.now() + ADMIN_SESSION_TTL_SECONDS * 1000;

          return json(
            {
              ok: true,
              adminToken: newAdminToken,
              adminTokenExpiresAt: newExpiresAtMs,
              message: "秘密の暗号を更新しました",
            },
            200,
            request,
          );
        } catch (err) {
          logError("Failed to update admin secret code:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // 管理者向け: システム運用・健全性メトリクス取得
      if (url.pathname === "/api/admin/system-stats") {
        if (request.method !== "GET") {
          return json({ error: METHOD_NOT_ALLOWED_GET_MESSAGE }, 405, request, { allow: "GET" });
        }
        try {
          const auth = await authenticateAdmin(request, env, ctx);
          if (!auth.authenticated) {
            return adminAuthFailureResponse(auth, request);
          }
          await ensurePasswordTable(env);

          let totalUsers = 0;
          let activeUsers = 0;
          let activeAdminUsers = 0;
          let activeGeneralUsers = 0;
          let adminUsers = 0;
          // Each probe reports whether it actually succeeded: claiming
          // CONNECTED while every count query failed hid D1 outages from the
          // operator dashboard.
          let passwordsProbeOk = false;
          let indicesProbeOk = false;
          let rateLimitsProbeOk = false;
          try {
            const pwdRows = await env.DB.prepare(
              // admin-master is the built-in master account, not a managed
              // user: counting it made the "users" metric permanently off by
              // one and its admin role inflate adminUsersCount.
              "SELECT role, is_active, COUNT(*) as count FROM access_passwords WHERE id != 'admin-master' GROUP BY role, is_active",
            ).all();
            for (const r of pwdRows.results || []) {
              const row = r as { role?: string; is_active?: number; count?: number };
              const c = Number(row.count) || 0;
              totalUsers += c;
              if (row.is_active === 1) {
                activeUsers += c;
                if (row.role === "admin") {
                  activeAdminUsers += c;
                } else {
                  activeGeneralUsers += c;
                }
              }
              if (row.role === "admin") adminUsers += c;
            }
            passwordsProbeOk = true;
          } catch (err) {
            logError("system-stats: access_passwords aggregate failed:", err);
          }

          let indicesCount = 0;
          let totalConstituents = 0;
          try {
            const idxRes = await env.DB.prepare("SELECT COUNT(*) as count FROM indices").first<{ count: number }>();
            indicesCount = idxRes?.count ?? 0;
            const bktRes = await env.DB.prepare("SELECT COUNT(*) as count FROM basket_items").first<{ count: number }>();
            totalConstituents = bktRes?.count ?? 0;
            indicesProbeOk = true;
          } catch (err) {
            logError("system-stats: index counts failed:", err);
          }

          let rateLimitEntries = 0;
          try {
            const rlRes = await env.DB.prepare("SELECT COUNT(*) as count FROM rate_limits").first<{ count: number }>();
            rateLimitEntries = rlRes?.count ?? 0;
            rateLimitsProbeOk = true;
          } catch (err) {
            logError("system-stats: rate_limits count failed:", err);
          }

          const allProbesOk = passwordsProbeOk && indicesProbeOk && rateLimitsProbeOk;
          const dbStatus = allProbesOk
            ? "CONNECTED"
            : passwordsProbeOk || indicesProbeOk || rateLimitsProbeOk
              ? "DEGRADED"
              : "DISCONNECTED";

          const avgConstituentsPerIndex =
            indicesCount > 0 ? Number((totalConstituents / indicesCount).toFixed(1)) : 0;
          const totalCacheRequests = cacheHits + cacheMisses;
          const hitRatio =
            totalCacheRequests > 0
              ? `${((cacheHits / totalCacheRequests) * 100).toFixed(1)}%`
              : "N/A";

          const stats = {
            dbStatus,
            indicesCount,
            totalConstituents,
            avgConstituentsPerIndex,
            userPasswordsCount: totalUsers,
            activeUsersCount: activeUsers,
            activeAdminUsersCount: activeAdminUsers,
            activeGeneralUsersCount: activeGeneralUsers,
            adminUsersCount: adminUsers,
            cacheStats: {
              hits: cacheHits,
              misses: cacheMisses,
              hitRatio,
              memoryCacheSize: memoryCache.size + calcMemoryCache.size,
              memoryRateLimitsSize: memoryRateLimits.size,
              persistentRateLimitEntries: rateLimitEntries,
            },
            serverTime: new Date().toISOString(),
            version: "2.4.0-enterprise",
          };

          return json({ ok: true, stats, ...stats }, 200, request, {
            "cache-control": "no-store, private",
          });
        } catch (err) {
          logError("Failed to fetch system stats:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // 構成銘柄の個別管理 (POST / DELETE)
      if (url.pathname === "/api/indices/stock") {
        if (request.method !== "POST" && request.method !== "DELETE") {
          return json(
            { error: METHOD_NOT_ALLOWED_INDICES_STOCK_MESSAGE },
            405,
            request,
            { allow: "POST, DELETE" },
          );
        }

        if (request.method === "POST") {
        try {
          await ensurePasswordTable(env);
          const ip = getClientIp(request);
          const allowed = await checkRateLimit(
            env,
            ip,
            "indices-stock",
            RATE_LIMIT_MAX,
            true,
            ctx,
          );
          if (!allowed) {
            return json({ error: RATE_LIMIT_ERROR_MESSAGE }, 429, request);
          }

          const parsed = await parseJsonBody(request);
          if (!parsed.ok) return parsed.response;
          const { indexId, stock, password } = parsed.body;
          if (
            !indexId ||
            typeof indexId !== "string" ||
            !isValidIndexId(indexId.trim())
          ) {
            return json(
              { error: INDEX_ID_FORMAT_MESSAGE },
              400,
              request,
            );
          }
          const cleanIndexId = indexId.trim();

          // Administrator capabilities require the admin session, not just the
          // master password: a password-only admin must not be able to mutate a
          // system index. Evaluate admin session first so session-only admin
          // requests succeed without also supplying `x-auth-password`.
          const adminAuth = await authenticateAdmin(request, env, ctx);
          if (adminAuth.rateLimited || adminAuth.unavailable) {
            return adminAuthFailureResponse(adminAuth, request);
          }
          const isAdmin = adminAuth.authenticated;

          // 認証チェック（非管理者はパスワード認証必須）
          const auth: AuthResult = isAdmin
            ? {
                authenticated: true,
                role: "admin",
                id: adminAuth.id ?? "admin-master",
                name: adminAuth.name ?? "管理者",
              }
            : await authenticatePassword(
                request,
                env,
                typeof password === "string" ? password : null,
                "auth-api",
                ctx,
              );
          if (!isAdmin) {
            const authFailure = passwordAuthFailureResponse(
              auth,
              request,
              "この操作にはパスワード認証が必要です",
            );
            if (authFailure) return authFailure;
          }

          if (SYSTEM_INDICES.has(cleanIndexId) && !isAdmin) {
            return json({ error: "システム指数の銘柄変更には管理者権限が必要です" }, 403, request);
          }

          if (!stock || typeof stock !== "object") {
            return json({ error: "銘柄情報 (stock) は必須です" }, 400, request);
          }
          const rawStock = stock as Record<string, unknown>;
          const ownerTokenCandidates = [
            request.headers.get("x-owner-token"),
            typeof rawStock.ownerToken === "string" ? rawStock.ownerToken : null,
            typeof parsed.body.ownerToken === "string" ? parsed.body.ownerToken : null,
          ];
          if (
            ownerTokenCandidates.some(
              (token) => token !== null && token.trim().length > MAX_OWNER_TOKEN_LENGTH,
            )
          ) {
            return json(
              { error: ownerTokenLengthMessage() },
              400,
              request,
            );
          }
          // Single-item validation is single-sourced in `src/lib/apiContract`
          // (`validateSingleStockItem`): the bulk endpoints share
          // `validateBasketItems` and this endpoint shares the single-item
          // spelling, so the two can no longer drift into two boundaries.
          // The intentional differences from the bulk contract (missing theme
          // defaults to "カスタム", missing weight defaults to 10) live in
          // that function, not here.
          const singleValidation = validateSingleStockItem(stock);
          if (!singleValidation.ok) {
            return json({ error: singleValidation.error }, 400, request);
          }
          const { ticker, name, theme, weight } = singleValidation.item;

          // 現在の銘柄数チェック
          const { results: existingStocks } = await env.DB.prepare(
            "SELECT ticker FROM basket_items WHERE index_id = ?",
          )
            .bind(cleanIndexId)
            .all();

          // 所有権チェック（非管理者の場合）
          const ownership = await lookupIndexOwnership(env, cleanIndexId);
          const existingHash = ownership.ownerTokenHash;
          const existingCreatorId = ownership.creatorId;
          const hasCheckedIndex = ownership.exists;

          if (!hasCheckedIndex) {
            return json({ error: INDEX_NOT_FOUND_MESSAGE }, 404, request);
          }

          if (!isAdmin) {
            if (existingHash) {
              const providedToken =
                request.headers.get("x-owner-token")?.trim() ||
                (typeof rawStock.ownerToken === "string" ? rawStock.ownerToken.trim() : "") ||
                (typeof parsed.body.ownerToken === "string" ? parsed.body.ownerToken.trim() : "");

              if (!providedToken) {
                return json(
                  { error: INDEX_UPDATE_TOKEN_REQUIRED_MESSAGE },
                  403,
                  request,
                );
              }
              const providedHash = await hashToken(providedToken);
              if (!timingSafeEqual(providedHash, existingHash)) {
                return json(
                  { error: INDEX_UPDATE_TOKEN_MISMATCH_MESSAGE },
                  403,
                  request,
                );
              }
              if (
                isOwnerTokenExpired(ownership.ownerTokenIssuedAt, Math.floor(Date.now() / 1000))
              ) {
                return json({ error: OWNER_TOKEN_EXPIRED_MESSAGE }, 403, request);
              }
            } else {
              return json(
                { error: PROTECTED_INDEX_UPDATE_MESSAGE },
                403,
                request,
              );
            }
          }

          const existingTicker = ((existingStocks as { ticker?: unknown }[]) || []).find(
            (s) => typeof s.ticker === "string" && normalizeTicker(s.ticker) === ticker,
          )?.ticker;
          const isAlreadyPresent = typeof existingTicker === "string";
          const currentCount = existingStocks?.length ?? 0;
          let insertionLimit = MAX_BASKET_ITEMS;

          if (!isAlreadyPresent) {
            if (currentCount >= MAX_BASKET_ITEMS) {
              return json(
                { error: `この指数には最大${MAX_BASKET_ITEMS}銘柄までしか追加できません` },
                400,
                request,
              );
            }
            // Owner tokens authorize a particular index, not a larger
            // account quota. Preserve the quota attached to the index's
            // original creator even when the caller authenticates through a
            // different non-admin account.
            if (
              !isAdmin &&
              existingCreatorId &&
              existingCreatorId !== "admin-master"
            ) {
              try {
                const creatorRow =
                  auth.id === existingCreatorId
                    ? { max_stocks: auth.maxStocks }
                    : ((
                        await env.DB.prepare("SELECT max_stocks FROM access_passwords WHERE id = ?")
                          .bind(existingCreatorId)
                          .all()
                      ).results?.[0] as { max_stocks?: unknown } | undefined);
                if (!creatorRow) {
                  return json(
                    { error: CREATOR_STOCK_LIMIT_UNKNOWN_MESSAGE },
                    503,
                    request,
                  );
                }
                const rawCreatorMaxStocks = creatorRow.max_stocks;
                if (rawCreatorMaxStocks !== null && rawCreatorMaxStocks !== undefined) {
                  const creatorMaxStocks = Number(rawCreatorMaxStocks);
                  if (
                    !Number.isSafeInteger(creatorMaxStocks) ||
                    creatorMaxStocks < 1 ||
                    creatorMaxStocks > MAX_BASKET_ITEMS
                  ) {
                    return json(
                      { error: CREATOR_STOCK_LIMIT_UNKNOWN_MESSAGE },
                      503,
                      request,
                    );
                  }
                  if (currentCount >= creatorMaxStocks) {
                    return json(
                      {
                        error: `この指数は作成者の設定により最大${creatorMaxStocks}銘柄までに制限されています（現在${currentCount}銘柄）`,
                      },
                      403,
                      request,
                    );
                  }
                  insertionLimit = Math.min(insertionLimit, creatorMaxStocks);
                }
              } catch (quotaLookupErr) {
                logError("Failed to check index creator stock quota:", quotaLookupErr);
                return json(
                  { error: CREATOR_STOCK_LIMIT_UNKNOWN_MESSAGE },
                  503,
                  request,
                );
              }
            }
            // 新規追加の場合、ユーザー権限なら上限銘柄数をチェック
            if (auth.role === "user" && auth.maxStocks && auth.maxStocks > 0) {
              if (currentCount >= auth.maxStocks) {
                return json(
                  {
                    error: `このユーザー用パスワードでは銘柄数を最大${auth.maxStocks}銘柄までに制限されています（現在${currentCount}銘柄）`,
                  },
                  403,
                  request,
                );
              }
              insertionLimit = Math.min(insertionLimit, auth.maxStocks);
            }
          }

          // Row-preserving upsert on UNIQUE(index_id, ticker): INSERT OR REPLACE
          // would delete and re-insert the row (new AUTOINCREMENT id) even when
          // the constituent is simply being renamed or reweighted.
          const saveStockStmt = env.DB.prepare(
            "INSERT INTO basket_items (index_id, ticker, name, weight, theme) VALUES (?, ?, ?, ?, ?) ON CONFLICT(index_id, ticker) DO UPDATE SET name = excluded.name, weight = excluded.weight, theme = excluded.theme",
          ).bind(cleanIndexId, ticker, name, weight, theme);
          if (typeof existingTicker === "string" && existingTicker !== ticker) {
            // The matched constituent is stored under a legacy spelling
            // (lower-case or full-width). Delete every case-variant and the
            // exact matched row (SQLite UPPER() does not fold full-width
            // characters) before inserting the canonical ticker, or the
            // batch would leave a duplicate logical constituent behind.
            await env.DB.batch([
              env.DB.prepare(
                "DELETE FROM basket_items WHERE index_id = ? AND (UPPER(ticker) = ? OR ticker = ?)",
              ).bind(cleanIndexId, ticker, existingTicker),
              saveStockStmt,
            ]);
          } else if (!isAlreadyPresent) {
            // The earlier count checks produce clear validation errors for a
            // normal request, but are not sufficient under concurrent writes:
            // two requests can both observe the final free slot. Reserve the
            // slot in the INSERT itself so D1 serializes the quota decision.
            // An exact ticker match remains writable at the limit, making two
            // concurrent edits of the same constituent idempotent.
            const insertResult = await env.DB.prepare(
              `INSERT INTO basket_items (index_id, ticker, name, weight, theme)
               SELECT ?, ?, ?, ?, ?
               WHERE EXISTS (SELECT 1 FROM basket_items WHERE index_id = ? AND ticker = ?)
                  OR (
                    NOT EXISTS (SELECT 1 FROM basket_items WHERE index_id = ? AND UPPER(ticker) = ?)
                    AND (SELECT COUNT(*) FROM basket_items WHERE index_id = ?) < ?
                  )
               ON CONFLICT(index_id, ticker) DO UPDATE SET name = excluded.name, weight = excluded.weight, theme = excluded.theme`,
            )
              .bind(
                cleanIndexId,
                ticker,
                name,
                weight,
                theme,
                cleanIndexId,
                ticker,
                cleanIndexId,
                ticker,
                cleanIndexId,
                insertionLimit,
              )
              .run();
            const changes = (insertResult as { meta?: { changes?: number } }).meta?.changes;
            if (changes === 0) {
              return json(
                {
                  error:
                    "同時更新により銘柄数上限に達しました。最新の構成を確認してから再試行してください",
                },
                409,
                request,
              );
            }
          } else {
            await saveStockStmt.run();
          }

          clearMemoryCache("api:indices");
          clearMemoryCache("calc:");
          return json({ ok: true, message: "銘柄を追加・更新しました", ticker }, 200, request);
        } catch (err) {
          logError("Failed to add stock:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // 構成銘柄の個別削除 (パスワード認証)
      if (request.method === "DELETE") {
        try {
          await ensurePasswordTable(env);
          const ip = getClientIp(request);
          const allowed = await checkRateLimit(
            env,
            ip,
            "indices-stock",
            RATE_LIMIT_MAX,
            true,
            ctx,
          );
          if (!allowed) {
            return json({ error: RATE_LIMIT_ERROR_MESSAGE }, 429, request);
          }

          const rawIndexId = url.searchParams.get("indexId");
          const rawTicker = url.searchParams.get("ticker");
          const normalizedTicker = typeof rawTicker === "string" ? normalizeTicker(rawTicker) : "";
          if (
            !rawIndexId ||
            !isValidIndexId(rawIndexId.trim()) ||
            !isValidTicker(normalizedTicker)
          ) {
            return json(
              { error: INDEX_ID_TICKER_REQUIRED_MESSAGE },
              400,
              request,
            );
          }
          const indexId = rawIndexId.trim();
          const ticker = normalizedTicker;
          // Header only: a `?ownerToken=` query value leaked the secret into
          // access and proxy logs (SEC-03).
          const providedToken = request.headers.get("x-owner-token")?.trim() || "";
          if (providedToken.length > MAX_OWNER_TOKEN_LENGTH) {
            return json(
              { error: ownerTokenLengthMessage() },
              400,
              request,
            );
          }

          const adminAuth = await authenticateAdmin(request, env, ctx);
          if (adminAuth.rateLimited || adminAuth.unavailable) {
            return adminAuthFailureResponse(adminAuth, request);
          }
          const isAdmin = adminAuth.authenticated;

          if (!isAdmin) {
            const auth = await authenticatePassword(request, env, null, "auth-api", ctx);
            const authFailure = passwordAuthFailureResponse(
              auth,
              request,
              "この操作にはパスワード認証が必要です",
            );
            if (authFailure) return authFailure;
          }

          if (SYSTEM_INDICES.has(indexId) && !isAdmin) {
            return json({ error: "システム指数の銘柄削除には管理者権限が必要です" }, 403, request);
          }

          // 所有権チェック（非管理者の場合）
          const ownership = await lookupIndexOwnership(env, indexId);
          const existingHash = ownership.ownerTokenHash;
          const hasCheckedIndex = ownership.exists;

          if (!hasCheckedIndex) {
            return json({ error: INDEX_NOT_FOUND_MESSAGE }, 404, request);
          }

          if (!isAdmin) {
            if (existingHash) {
              if (!providedToken) {
                return json(
                  {
                    error: "この指数から銘柄を削除する権限がありません（作成者トークンが必要です）",
                  },
                  403,
                  request,
                );
              }
              const providedHash = await hashToken(providedToken);
              if (!timingSafeEqual(providedHash, existingHash)) {
                return json(
                  {
                    error:
                      "この指数から銘柄を削除する権限がありません（作成者トークンが一致しません）",
                  },
                  403,
                  request,
                );
              }
              if (
                isOwnerTokenExpired(ownership.ownerTokenIssuedAt, Math.floor(Date.now() / 1000))
              ) {
                return json({ error: OWNER_TOKEN_EXPIRED_MESSAGE }, 403, request);
              }
            } else {
              return json(
                {
                  error: "この指数は保護されているため銘柄を削除できません（管理者権限が必要です）",
                },
                403,
                request,
              );
            }
          }

          // Keep the minimum-one-constituent invariant in the DELETE itself.
          // A separate COUNT followed by DELETE allows two concurrent requests
          // to both observe two constituents and remove both rows. The scalar
          // subquery is evaluated as part of the same SQLite statement, so D1
          // serializes the check and the deletion. Select one physical row so
          // legacy case-variant duplicates cannot all be removed at once.
          const deleteResult = await env.DB.prepare(
            `DELETE FROM basket_items
             WHERE rowid = (
               SELECT rowid FROM basket_items
               WHERE index_id = ? AND UPPER(ticker) = ?
               ORDER BY rowid
               LIMIT 1
             )
             AND (SELECT COUNT(*) FROM basket_items WHERE index_id = ?) > 1`,
          )
            .bind(indexId, ticker, indexId)
            .run();
          const deletedChanges = (deleteResult as { meta?: { changes?: number } }).meta?.changes;
          if (deletedChanges === 0) {
            // Distinguish a missing ticker from the minimum-one-constituent
            // invariant. Checking the invariant first misreported "the index
            // must keep one constituent" when the ticker was simply absent on
            // a single-constituent index.
            const { results: targetRes } = await env.DB.prepare(
              "SELECT COUNT(*) as cnt FROM basket_items WHERE index_id = ? AND UPPER(ticker) = ?",
            )
              .bind(indexId, ticker)
              .all();
            const targetCount = Number((targetRes?.[0] as { cnt?: unknown } | undefined)?.cnt);
            if (!Number.isFinite(targetCount) || targetCount <= 0) {
              return json({ error: "指定された銘柄が見つかりません" }, 404, request);
            }
            // The ticker exists and the guarded DELETE still matched nothing:
            // the atomic guard blocked removing the final constituent.
            return json(
              { error: "構成銘柄が1件のみのため削除できません(指数には最低1銘柄必要です)" },
              400,
              request,
            );
          }

          clearMemoryCache("api:indices");
          clearMemoryCache("calc:");
          return json({ ok: true, message: "銘柄を削除しました", ticker }, 200, request);
        } catch (err) {
          logError("Failed to delete stock:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }
    }

      // ベンチマーク・スナップショットの取得（D1キャッシュ付き・複数ベンチマーク対応・インメモリ&エッジキャッシュ）
      if (url.pathname === "/api/snapshot") {
        if (request.method !== "GET") {
          return json({ error: METHOD_NOT_ALLOWED_GET_MESSAGE }, 405, request, { allow: "GET" });
        }
        try {
          const ip = getClientIp(request);
          const allowed = await checkRateLimit(env, ip, "snapshot", RATE_LIMIT_MAX, false, ctx);
          if (!allowed) {
            return json({ error: RATE_LIMIT_ERROR_MESSAGE }, 429, request);
          }

          const now = Math.floor(Date.now() / 1000);
          const SNAPSHOT_CACHE_TTL = 5 * 60; // 5 minutes
          const rawSymbol = url.searchParams.get("symbol") || "^N225";
          const symbol = normalizeTicker(rawSymbol);

          if (!isValidTicker(symbol)) {
            return json({ error: INVALID_SYMBOL_MESSAGE }, 400, request);
          }
          if (!Object.prototype.hasOwnProperty.call(BENCHMARK_MAP, symbol)) {
            return json({ error: UNSUPPORTED_SYMBOL_MESSAGE }, 400, request);
          }

          // A forced request must not be answered from either cache layer
          // (memory or D1): the other cached GET endpoints handle the same
          // `?refresh=1` / `Cache-Control: no-cache` contract this way.
          const forceRefresh =
            url.searchParams.get("refresh") !== null ||
            requestsFreshCalculation(request);

          const memKey = `snapshot:${symbol}`;
          const memCachedEntry = forceRefresh ? null : getMemoryCacheEntry<unknown>(memKey);
          if (memCachedEntry) {
            const memCached = memCachedEntry.data;
            const remainingTtl = Math.max(10, memCachedEntry.remainingSeconds);
            const cacheControl = `public, max-age=${Math.min(60, remainingTtl)}, s-maxage=${Math.min(remainingTtl, 1800)}, stale-while-revalidate=600, stale-if-error=86400`;
            const etag = await generateETag(JSON.stringify(memCached));
            if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
              return notModified(request, {
                etag: etag,
                "cache-control": cacheControl,
              });
            }
            return json(memCached, 200, request, {
              etag: etag,
              "cache-control": cacheControl,
            });
          }

          const benchInfo = BENCHMARK_MAP[symbol];

          // For ^N225, check snapshot_cache (id = 1) for backward compatibility
          let cacheRow: { data: string; cached_at: number } | undefined;
          if (symbol === "^N225") {
            try {
              const { results: cached } = await env.DB.prepare(
                "SELECT data, cached_at FROM snapshot_cache WHERE id = 1",
              ).all();
              cacheRow = (cached as { data: string; cached_at: number }[])[0];
            } catch (cacheErr: unknown) {
              if (!isMissingTableError(cacheErr, "snapshot_cache")) throw cacheErr;
              // snapshot_cache table might not exist yet on an unmigrated
              // database; proceed to a fresh fetch instead of failing the
              // default benchmark request.
            }
          } else {
            try {
              const { results: cached } = await env.DB.prepare(
                "SELECT data, cached_at FROM benchmark_cache WHERE symbol = ?",
              )
                .bind(symbol)
                .all();
              cacheRow = (cached as { data: string; cached_at: number }[])[0];
            } catch (cacheErr: unknown) {
              if (!isMissingTableError(cacheErr, "benchmark_cache")) throw cacheErr;
              // benchmark_cache table might not exist yet
            }
          }

          const snapshotTtl =
            symbol === "^N225" && cacheRow
              ? getMarketAwareCacheDuration(new Date(cacheRow.cached_at * 1000))
              : SNAPSHOT_CACHE_TTL;

          // A corrupted/far-future cached_at made now - cached_at negative and
          // served the row as fresh until the clock caught up. Only tolerate a
          // small clock skew, the same bound the client price cache uses.
          const snapshotAgeSeconds = cacheRow ? now - cacheRow.cached_at : Number.NaN;
          const snapshotCacheFresh =
            cacheRow !== undefined &&
            !forceRefresh &&
            Number.isFinite(snapshotAgeSeconds) &&
            snapshotAgeSeconds >= -MAX_CACHE_CLOCK_SKEW_SECONDS &&
            snapshotAgeSeconds < snapshotTtl;

          if (snapshotCacheFresh && cacheRow) {
            try {
              const parsedData = parseSnapshotResponseData(
                JSON.parse(cacheRow.data),
                symbol,
                benchInfo,
              );
              if (!parsedData) throw new Error("Invalid snapshot cache payload");
              const remainingTtl = Math.max(10, snapshotTtl - (now - cacheRow.cached_at));
              const memTtl = Math.max(10, Math.min(remainingTtl, 300));
              setMemoryCache(memKey, parsedData, memTtl);
              const etag = await generateETag(JSON.stringify(parsedData));
              if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
                return notModified(request, {
                  etag: etag,
                  "cache-control": `public, max-age=${Math.min(60, remainingTtl)}, s-maxage=${Math.min(remainingTtl, 1800)}, stale-while-revalidate=600, stale-if-error=86400`,
                });
              }
              return json(parsedData, 200, request, {
                etag: etag,
                "cache-control": `public, max-age=${Math.min(60, remainingTtl)}, s-maxage=${Math.min(remainingTtl, 1800)}, stale-while-revalidate=600, stale-if-error=86400`,
              });
            } catch {
              // Malformed cache, proceed to fresh fetch
            }
          }

          // Cache miss or stale — fetch from Yahoo Finance
          const querySym =
            BASELINE_ASSET_QUOTES.find((a) => a.symbol === symbol)?.querySymbol ?? symbol;
          const series = await fetchYahooFinance(querySym, "1y");
          const latest = series[series.length - 1];
          const prev = series[series.length - 2];

          if (!latest) {
            // If fresh fetch fails but stale cache exists, fallback to stale cache
            if (cacheRow) {
              try {
                logWarn(
                  `Using stale snapshot cache for ${symbol} due to Yahoo Finance failure`,
                );
                const staleData = parseSnapshotResponseData(
                  JSON.parse(cacheRow.data),
                  symbol,
                  benchInfo,
                );
                if (!staleData) throw new Error("Invalid snapshot cache payload");
                return json({ ...staleData, stale: true }, 200, request, {
                  "x-data-stale": "true",
                  "cache-control":
                    "public, max-age=30, s-maxage=60, stale-while-revalidate=300, stale-if-error=86400",
                });
              } catch {
                // Corrupted cache, must return 502 error to protect against exposing malformed state
                return json(
                  { error: yahooNoDataMessage(symbol) },
                  502,
                  request,
                );
              }
            }
            // Graceful degradation when both fresh fetch and D1 cache are unavailable
            const baselineAsset = BASELINE_ASSET_QUOTES.find((a) => a.symbol === symbol);
            if (baselineAsset || benchInfo) {
              const currentPrice = baselineAsset ? baselineAsset.baselinePrice : 1000;
              const changeVal = baselineAsset ? baselineAsset.baselineChange : 0;
              const changePctVal = baselineAsset ? baselineAsset.baselineChangePercent : 0;
              const todayStr = jstDateString(); // JST trading date, not the UTC day
              const baselineData: SnapshotResponseData = {
                snapshot: {
                  symbol,
                  label: benchInfo?.label || baselineAsset?.name || symbol,
                  current: currentPrice,
                  change: changeVal,
                  changePct: changePctVal,
                  updatedAt: new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }),
                  description: benchInfo?.desc || baselineAsset?.name || "基準参考値",
                },
                series: [{ date: todayStr, close: currentPrice }],
              };
              return json({ ...baselineData, stale: true }, 200, request, {
                "x-data-stale": "true",
                "cache-control":
                  "public, max-age=30, s-maxage=60, stale-while-revalidate=300, stale-if-error=86400",
              });
            }
            return json(
              { error: yahooNoDataMessage(symbol) },
              502,
              request,
            );
          }

          const snapshotChangeDecimals = isSubTenFxSymbol(symbol) || latest.close < 1 ? 4 : 2;
          const snapshot = {
            symbol,
            label: benchInfo.label,
            current: latest.close,
            change: prev ? Number((latest.close - prev.close).toFixed(snapshotChangeDecimals)) : 0,
            changePct: prev ? Number(((latest.close / prev.close - 1) * 100).toFixed(2)) : 0,
            updatedAt: new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }),
            description: benchInfo.desc,
          };

          const responseData = { snapshot, series };

          // Save to cache
          if (symbol === "^N225") {
            try {
              await env.DB.prepare(
                "INSERT OR REPLACE INTO snapshot_cache (id, data, cached_at) VALUES (1, ?, ?)",
              )
                .bind(JSON.stringify(responseData), now)
                .run();
            } catch (cacheErr: unknown) {
              if (isMissingTableError(cacheErr, "snapshot_cache")) {
                try {
                  await ensureRequiredTable(env, "snapshot_cache");
                  await env.DB.prepare(
                    "INSERT OR REPLACE INTO snapshot_cache (id, data, cached_at) VALUES (1, ?, ?)",
                  )
                    .bind(JSON.stringify(responseData), now)
                    .run();
                } catch (createErr) {
                  logError("Failed to auto-create snapshot_cache table:", createErr);
                }
              } else {
                // Fresh Yahoo data remains useful even if the optional cache
                // write is unavailable (for example during a D1 incident).
                logError("Failed to persist snapshot cache:", cacheErr);
              }
            }
          } else {
            try {
              await env.DB.prepare(
                "INSERT OR REPLACE INTO benchmark_cache (symbol, data, cached_at) VALUES (?, ?, ?)",
              )
                .bind(symbol, JSON.stringify(responseData), now)
                .run();
            } catch (cacheErr: unknown) {
              if (isMissingTableError(cacheErr, "benchmark_cache")) {
                try {
                  await ensureRequiredTable(env, "benchmark_cache");
                  await env.DB.prepare(
                    "INSERT OR REPLACE INTO benchmark_cache (symbol, data, cached_at) VALUES (?, ?, ?)",
                  )
                    .bind(symbol, JSON.stringify(responseData), now)
                    .run();
                } catch (createErr) {
                  logError("Failed to auto-create benchmark_cache table:", createErr);
                }
              } else {
                logError("Failed to persist benchmark cache:", cacheErr);
              }
            }
          }

          const freshMemTtl =
            symbol === "^N225" ? Math.max(60, Math.min(getMarketAwareCacheDuration(), 300)) : 60;
          const freshSMaxAge =
            symbol === "^N225" ? Math.max(300, Math.min(getMarketAwareCacheDuration(), 1800)) : 300;
          setMemoryCache(memKey, responseData, freshMemTtl);
          const freshEtag = await generateETag(JSON.stringify(responseData));
          if (!forceRefresh && matchesIfNoneMatch(request.headers.get("if-none-match"), freshEtag)) {
            return notModified(request, {
              etag: freshEtag,
              "cache-control": `public, max-age=60, s-maxage=${freshSMaxAge}, stale-while-revalidate=300, stale-if-error=86400`,
            });
          }
          return json(responseData, 200, request, {
            etag: freshEtag,
            "cache-control": `public, max-age=60, s-maxage=${freshSMaxAge}, stale-while-revalidate=300, stale-if-error=86400`,
          });
        } catch (err) {
          logError("API Error [snapshot]:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // ティッカーバー用リアルタイム実データ取得エンドポイント
      if (url.pathname === "/api/ticker-prices") {
        if (request.method !== "GET") {
          return json({ error: METHOD_NOT_ALLOWED_GET_MESSAGE }, 405, request, { allow: "GET" });
        }
        try {
          const ip = getClientIp(request);
          const allowed = await checkRateLimit(
            env,
            ip,
            "ticker-prices",
            RATE_LIMIT_MAX,
            false,
            ctx,
          );
          if (!allowed) {
            return json({ error: RATE_LIMIT_ERROR_MESSAGE }, 429, request);
          }

          const forceRefresh =
            url.searchParams.get("refresh") !== null ||
            requestsFreshCalculation(request);

          const memKey = "ticker:quotes";
          if (!forceRefresh) {
            const memCachedEntry = getMemoryCacheEntry<{
              updatedAt: string;
              quotes: TickerPriceQuote[];
              allStale?: boolean;
            }>(memKey);
            if (memCachedEntry) {
              const memCached = memCachedEntry.data;
              const remainingTtl = memCachedEntry.remainingSeconds;
              const isStale = Boolean(memCached.allStale);
              const edgeTtl = isStale ? Math.min(10, remainingTtl) : Math.min(60, remainingTtl);
              const browserTtl = isStale ? Math.min(5, remainingTtl) : Math.min(30, remainingTtl);
              const cacheControl = `public, max-age=${browserTtl}, s-maxage=${edgeTtl}, stale-while-revalidate=120, stale-if-error=86400`;
              const etag = await generateETag(JSON.stringify(memCached));
              if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
                return notModified(request, {
                  etag,
                  "cache-control": cacheControl,
                });
              }
              return json(memCached, 200, request, {
                etag,
                "cache-control": cacheControl,
              });
            }
          }

          const quotes = await fetchAllTickerQuotes(lastKnownTickerQuotes);
          for (const q of quotes) {
            if (!q.stale) {
              lastKnownTickerQuotes.set(q.proName, q);
            }
          }
          // A payload where every quote is a static/previous fallback must
          // never be cached as fresh market data: shorten its TTL and flag it
          // so the client keeps the 参考値 disclosure instead of badging LIVE.
          const allStale = quotes.length > 0 && quotes.every((q) => q.stale === true);
          const responseData = {
            updatedAt: new Date().toISOString(),
            quotes,
            ...(allStale ? { allStale: true as const } : {}),
          };

          setMemoryCache(memKey, responseData, allStale ? 10 : 45);
          const edgeTtl = allStale ? 10 : 60;
          const browserTtl = allStale ? 5 : 30;
          const cacheControl = `public, max-age=${browserTtl}, s-maxage=${edgeTtl}, stale-while-revalidate=120, stale-if-error=86400`;
          const etag = await generateETag(JSON.stringify(responseData));
          if (!forceRefresh && matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
            return notModified(request, {
              etag,
              "cache-control": cacheControl,
            });
          }

          return json(responseData, 200, request, {
            etag,
            "cache-control": cacheControl,
          });
        } catch (err) {
          logError("API Error [ticker-prices]:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // グローバル市場概況リアルタイムデータ取得エンドポイント
      if (url.pathname === "/api/market/overview") {
        if (request.method !== "GET") {
          return json({ error: METHOD_NOT_ALLOWED_GET_MESSAGE }, 405, request, { allow: "GET" });
        }
        try {
          const ip = getClientIp(request);
          const allowed = await checkRateLimit(
            env,
            ip,
            "market-overview",
            RATE_LIMIT_MAX,
            false,
            ctx,
          );
          if (!allowed) {
            return json({ error: RATE_LIMIT_ERROR_MESSAGE }, 429, request);
          }

          const forceRefresh =
            url.searchParams.get("refresh") !== null ||
            requestsFreshCalculation(request);

          const memKey = "overview:market";
          if (!forceRefresh) {
            const memCachedEntry = getMemoryCacheEntry<MarketOverviewData>(memKey);
            if (memCachedEntry) {
              const memCached = memCachedEntry.data;
              const remainingTtl = memCachedEntry.remainingSeconds;
              const edgeTtl = Math.min(60, remainingTtl);
              const browserTtl = Math.min(30, remainingTtl);
              const cacheControl = `public, max-age=${browserTtl}, s-maxage=${edgeTtl}, stale-while-revalidate=300, stale-if-error=86400`;
              const etag = await generateETag(JSON.stringify(memCached));
              if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
                return notModified(request, {
                  etag,
                  "cache-control": cacheControl,
                });
              }
              return json(memCached, 200, request, {
                etag,
                "cache-control": cacheControl,
              });
            }
          }

          const liveData = await fetchLiveMarketOverview(lastKnownMarketOverview);
          lastKnownMarketOverview = liveData;

          setMemoryCache(memKey, liveData, 45);
          const cacheControl = `public, max-age=30, s-maxage=60, stale-while-revalidate=300, stale-if-error=86400`;
          const etag = await generateETag(JSON.stringify(liveData));
          if (!forceRefresh && matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
            return notModified(request, {
              etag,
              "cache-control": cacheControl,
            });
          }

          return json(liveData, 200, request, {
            etag,
            "cache-control": cacheControl,
          });
        } catch (err) {
          logError("API Error [market-overview]:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // 個別銘柄のファンダメンタルズ・リアルタイムデータ取得エンドポイント
      if (url.pathname === "/api/stock/fundamentals" || url.pathname === "/api/stock/quote") {
        if (request.method !== "GET") {
          return json({ error: METHOD_NOT_ALLOWED_GET_MESSAGE }, 405, request, { allow: "GET" });
        }
        try {
          const rawTicker = url.searchParams.get("ticker");
          if (!rawTicker || !rawTicker.trim()) {
            return json({ error: TICKER_REQUIRED_MESSAGE }, 400, request);
          }

          const norm = normalizeTicker(rawTicker);
          if (!isValidTicker(norm)) {
            return json({ error: INVALID_TICKER_FORMAT_MESSAGE }, 400, request);
          }

          const ip = getClientIp(request);
          const allowed = await checkRateLimit(
            env,
            ip,
            "stock-fundamentals",
            RATE_LIMIT_MAX,
            false,
            ctx,
          );
          if (!allowed) {
            return json({ error: RATE_LIMIT_ERROR_MESSAGE }, 429, request);
          }

          const forceRefresh =
            url.searchParams.get("refresh") !== null ||
            requestsFreshCalculation(request);

          const memKey = `stock:${norm}`;
          if (!forceRefresh) {
            const memCachedEntry = getMemoryCacheEntry<StockQuoteFundamentals>(memKey);
            if (memCachedEntry) {
              const memCached = memCachedEntry.data;
              const remainingTtl = memCachedEntry.remainingSeconds;
              const isDemo = memCached.isDemoData === true;
              const edgeTtl = Math.min(isDemo ? 15 : 180, remainingTtl);
              const browserTtl = Math.min(isDemo ? 10 : 60, remainingTtl);
              const cacheControl = `public, max-age=${browserTtl}, s-maxage=${edgeTtl}, stale-while-revalidate=600, stale-if-error=86400`;
              const etag = await generateETag(JSON.stringify(memCached));
              if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
                return notModified(request, {
                  etag,
                  "cache-control": cacheControl,
                });
              }
              return json(memCached, 200, request, {
                etag,
                "cache-control": cacheControl,
              });
            }
          }

          const stockData = await fetchLiveStockFundamentals(norm, env);
          const isDemoStock = stockData.isDemoData === true;
          setMemoryCache(memKey, stockData, isDemoStock ? 15 : 300);
          const cacheControl = isDemoStock
            ? `public, max-age=10, s-maxage=15, stale-while-revalidate=600, stale-if-error=86400`
            : `public, max-age=60, s-maxage=180, stale-while-revalidate=600, stale-if-error=86400`;
          const etag = await generateETag(JSON.stringify(stockData));
          if (!forceRefresh && matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
            return notModified(request, {
              etag,
              "cache-control": cacheControl,
            });
          }

          return json(stockData, 200, request, {
            etag,
            "cache-control": cacheControl,
          });
        } catch (err) {
          logError("API Error [stock-fundamentals]:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // スクリーナー用リアルタイム実データ取得エンドポイント
      if (url.pathname === "/api/stocks/screener" || url.pathname === "/api/screener") {
        if (request.method !== "GET") {
          return json({ error: METHOD_NOT_ALLOWED_GET_MESSAGE }, 405, request, { allow: "GET" });
        }
        try {
          const ip = getClientIp(request);
          const allowed = await checkRateLimit(
            env,
            ip,
            "stocks-screener",
            RATE_LIMIT_MAX,
            false,
            ctx,
          );
          if (!allowed) {
            return json({ error: RATE_LIMIT_ERROR_MESSAGE }, 429, request);
          }

          const forceRefresh =
            url.searchParams.get("refresh") !== null ||
            requestsFreshCalculation(request);

          const memKey = "screener:universe";
          if (!forceRefresh) {
            const memCachedEntry = getMemoryCacheEntry<StockQuoteFundamentals[]>(memKey);
            if (memCachedEntry) {
              const memCached = memCachedEntry.data;
              const remainingTtl = memCachedEntry.remainingSeconds;
              const isAllDemo =
                memCached.length === 0 || memCached.every((row) => row.isDemoData === true);
              const edgeTtl = Math.min(isAllDemo ? 15 : 120, remainingTtl);
              const browserTtl = Math.min(isAllDemo ? 10 : 60, remainingTtl);
              const cacheControl = `public, max-age=${browserTtl}, s-maxage=${edgeTtl}, stale-while-revalidate=600, stale-if-error=86400`;
              const etag = await generateETag(JSON.stringify(memCached));
              if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
                return notModified(request, {
                  etag,
                  "cache-control": cacheControl,
                });
              }
              return json(memCached, 200, request, {
                etag,
                "cache-control": cacheControl,
              });
            }
          }

          const universeData = await fetchLiveScreenerUniverse(lastKnownScreenerUniverse);
          lastKnownScreenerUniverse = universeData;
          const isAllDemoUniverse =
            universeData.length === 0 || universeData.every((row) => row.isDemoData === true);
          setMemoryCache(memKey, universeData, isAllDemoUniverse ? 15 : 180);

          const cacheControl = isAllDemoUniverse
            ? `public, max-age=10, s-maxage=15, stale-while-revalidate=600, stale-if-error=86400`
            : `public, max-age=60, s-maxage=120, stale-while-revalidate=600, stale-if-error=86400`;
          const etag = await generateETag(JSON.stringify(universeData));
          if (!forceRefresh && matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
            return notModified(request, {
              etag,
              "cache-control": cacheControl,
            });
          }

          return json(universeData, 200, request, {
            etag,
            "cache-control": cacheControl,
          });
        } catch (err) {
          logError("API Error [stocks-screener]:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // 経済指標・決算発表カレンダーリアルタイム取得エンドポイント
      if (url.pathname === "/api/market/calendar") {
        if (request.method !== "GET") {
          return json({ error: METHOD_NOT_ALLOWED_GET_MESSAGE }, 405, request, { allow: "GET" });
        }
        try {
          const ip = getClientIp(request);
          const allowed = await checkRateLimit(
            env,
            ip,
            "market-calendar",
            RATE_LIMIT_MAX,
            false,
            ctx,
          );
          if (!allowed) {
            return json({ error: RATE_LIMIT_ERROR_MESSAGE }, 429, request);
          }

          const forceRefresh =
            url.searchParams.get("refresh") !== null ||
            requestsFreshCalculation(request);

          const memKey = "market:calendar";
          if (!forceRefresh) {
            const memCachedEntry = getMemoryCacheEntry<CalendarEvent[]>(memKey);
            if (memCachedEntry) {
              const memCached = memCachedEntry.data;
              const remainingTtl = memCachedEntry.remainingSeconds;
              const isAllFallback = memCached.every((e) => e.source === "fallback");
              const edgeTtl = Math.min(isAllFallback ? 30 : 300, remainingTtl);
              const browserTtl = Math.min(isAllFallback ? 15 : 120, remainingTtl);
              const cacheControl = `public, max-age=${browserTtl}, s-maxage=${edgeTtl}, stale-while-revalidate=3600, stale-if-error=86400`;
              const etag = await generateETag(JSON.stringify(memCached));
              if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
                return notModified(request, {
                  etag,
                  "cache-control": cacheControl,
                });
              }
              return json(memCached, 200, request, {
                etag,
                "cache-control": cacheControl,
              });
            }
          }

          let events: CalendarEvent[];
          try {
            events = await fetchLiveMarketCalendarAsync(lastKnownScreenerUniverse ?? undefined);
          } catch (liveErr) {
            logWarn("fetchLiveMarketCalendarAsync failed, falling back:", liveErr);
            events =
              (!forceRefresh && lastKnownCalendarEvents) ||
              fetchLiveMarketCalendar(lastKnownScreenerUniverse ?? undefined);
          }

          const isAllFallback = events.every((e) => e.source === "fallback");
          const memTtl = isAllFallback ? 30 : 600;
          setMemoryCache(memKey, events, memTtl);

          const cacheControl = isAllFallback
            ? `public, max-age=15, s-maxage=30, stale-while-revalidate=3600, stale-if-error=86400`
            : `public, max-age=120, s-maxage=300, stale-while-revalidate=3600, stale-if-error=86400`;
          const etag = await generateETag(JSON.stringify(events));
          if (!forceRefresh && matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
            return notModified(request, {
              etag,
              "cache-control": cacheControl,
            });
          }

          return json(events, 200, request, {
            etag,
            "cache-control": cacheControl,
          });
        } catch (err) {
          logError("API Error [market-calendar]:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // 登録されている指数管理 (GET / POST / DELETE)
      if (url.pathname === "/api/indices") {
        if (
          request.method !== "GET" &&
          request.method !== "POST" &&
          request.method !== "DELETE"
        ) {
          return json(
            { error: METHOD_NOT_ALLOWED_INDICES_MESSAGE },
            405,
            request,
            { allow: "GET, POST, DELETE" },
          );
        }

        if (request.method === "GET") {
        try {
          const ip = getClientIp(request);
          if (!(await checkRateLimit(env, ip, "indices-list", RATE_LIMIT_MAX, false, ctx))) {
            return json({ error: RATE_LIMIT_ERROR_MESSAGE }, 429, request);
          }

          // Same freshness contract as the other cached GET endpoints: an
          // explicit refresh must bypass the 15s in-memory list cache.
          const forceRefresh =
            url.searchParams.get("refresh") !== null ||
            requestsFreshCalculation(request);

          const cachedIndices = forceRefresh ? null : getMemoryCache<unknown>("api:indices");
          if (cachedIndices) {
            const etag = await generateETag(JSON.stringify(cachedIndices));
            if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
              return notModified(request, {
                etag: etag,
                // ETag/304 revalidation only; the CDN must not cache this list
                // (mutations cannot purge the edge cache, so public caching
                // would serve stale index lists after saves/deletes).
                "cache-control": "no-cache",
              });
            }
            return json(cachedIndices, 200, request, {
              etag: etag,
              "cache-control": "no-cache",
            });
          }

          let results: D1Row[] = [];
          try {
            const dbRes = await env.DB.prepare(
              `
            SELECT
              i.id, i.name, i.description, i.base_value, COALESCE(i.sort_order, 99) AS sort_order,
              b.ticker, b.name as stock_name, COALESCE(b.weight, 0) AS weight, b.theme
            FROM indices i
            LEFT JOIN basket_items b ON i.id = b.index_id
            ORDER BY
              COALESCE(i.sort_order, 99),
              i.name,
              i.id,
              b.ticker
          `,
            ).all();
            results = (dbRes.results || []) as D1Row[];
            // Single query returns the whole set: D1 has no 1,000-row result
            // cap (checked against the official limits docs and a 2,500-row
            // probe), so no LIMIT/OFFSET paging is needed — and OFFSET paging
            // could drop/duplicate rows under concurrent writes.
          } catch (lookupErr: unknown) {
            if (!isMissingColumnError(lookupErr, "sort_order")) throw lookupErr;
            const dbRes = await env.DB.prepare(
              `
            SELECT
              i.id, i.name, i.description, i.base_value, 99 AS sort_order,
              b.ticker, b.name as stock_name, COALESCE(b.weight, 0) AS weight, b.theme
            FROM indices i
            LEFT JOIN basket_items b ON i.id = b.index_id
            ORDER BY
              i.name,
              i.id,
              b.ticker
          `,
            ).all();
            results = (dbRes.results || []) as D1Row[];
            // Single-query read (no 1,000-row cap exists; see above).
          }

          const indicesMap = new Map<
            string,
            {
              id: string;
              name: string;
              description: string;
              baseValue: number;
              basket: BasketItem[];
              sortOrder?: number;
            }
          >();
          for (const row of results as D1Row[]) {
            const id = String(row.id);
            if (!indicesMap.has(id)) {
              const rawBase = Number(row.base_value);
              const baseValue = Number.isFinite(rawBase) && rawBase > 0 ? rawBase : 1000;
              const rawSort = Number(row.sort_order);
              const sortOrder = Number.isFinite(rawSort) ? rawSort : 99;
              indicesMap.set(id, {
                id,
                name: row.name != null && String(row.name).trim() ? String(row.name).trim() : id,
                description: row.description ? String(row.description) : "",
                baseValue,
                sortOrder,
                basket: [],
              });
            }
            if (row.ticker) {
              // Normalize with the shared ticker rule (trim, full-width to
              // half-width, upper-case), not a private toUpperCase copy, so a
              // legacy full-width/lower-case row reads back in the same form
              // the write contract accepts.
              const ticker = normalizeTicker(
                typeof row.ticker === "string" ? row.ticker : String(row.ticker),
              );
              if (!ticker) continue;
              // Legacy rows may carry NULL, zero or negative weights. The write
              // endpoints reject a non-positive weight, so a basket read from
              // this API must always be saveable again: every non-positive
              // weight is replaced by the single-sourced repair value (DATA-09).
              const rawWeight = Number(row.weight);
              const weight =
                Number.isFinite(rawWeight) && rawWeight > 0 ? rawWeight : LEGACY_REPAIRED_WEIGHT;
              const targetIndex = indicesMap.get(id);
              if (!targetIndex) continue;
              // A database that has not applied the case-insensitive unique
              // index yet can still hold legacy case-variant duplicates. The
              // save/calculate contract rejects duplicate tickers, so collapse
              // them here (the SQL orders canonical upper-case spellings
              // first) instead of handing the client an unsaveable index.
              if (targetIndex.basket.some((item) => item.ticker === ticker)) continue;
              targetIndex.basket.push({
                ticker,
                name:
                  row.stock_name != null && String(row.stock_name).trim()
                    ? String(row.stock_name).trim()
                    : ticker,
                weight,
                theme: row.theme ? String(row.theme) : "",
              });
            }
          }

          const indicesList = Array.from(indicesMap.values());
          setMemoryCache("api:indices", indicesList, 15);

          const etag = await generateETag(JSON.stringify(indicesList));
          if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
            return notModified(request, {
              etag: etag,
              "cache-control": "no-cache",
            });
          }

          return json(indicesList, 200, request, {
            etag: etag,
            "cache-control": "no-cache",
          });
        } catch (err) {
          logError("API Error [indices]:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // 指数の新規登録・更新 (D1への永続化 + 作成者権限チェック)
      if (url.pathname === "/api/indices" && request.method === "POST") {
        try {
          // Bootstrap before the fail-closed limiter: on a fresh database the
          // rate_limits INSERT would throw and lock every mutation out with a
          // misleading 429 (the authenticatePassword pattern).
          await ensurePasswordTable(env);
          const ip = getClientIp(request);
          const allowed = await checkRateLimit(env, ip, "indices", RATE_LIMIT_MAX, true, ctx);
          if (!allowed) {
            return json({ error: RATE_LIMIT_ERROR_MESSAGE }, 429, request);
          }

          const parsed = await parseJsonBody(request);
          if (!parsed.ok) return parsed.response;
          const body = parsed.body;
          const headerOwnerToken = request.headers.get("x-owner-token")?.trim() || "";

          if (
            body.ownerToken !== undefined &&
            (typeof body.ownerToken !== "string" ||
              body.ownerToken.length > MAX_OWNER_TOKEN_LENGTH)
          ) {
            return json({ error: invalidOwnerTokenMessage(),
              },
              400,
              request,
            );
          }
          if (headerOwnerToken.length > MAX_OWNER_TOKEN_LENGTH) {
            return json({ error: invalidOwnerTokenMessage(),
              },
              400,
              request,
            );
          }

          if (
            body.name !== undefined &&
            (typeof body.name !== "string" ||
              body.name.trim().length === 0 ||
              body.name.trim().length > MAX_STOCK_NAME_LENGTH)
          ) {
            return json({ error: INVALID_INDEX_NAME_MESSAGE }, 400, request);
          }
          const name =
            typeof body.name === "string" && body.name.trim().length > 0
              ? body.name.trim()
              : "マイカスタム指数";

          if (
            body.id !== undefined &&
            (typeof body.id !== "string" || !isValidIndexId(body.id.trim()))
          ) {
            return json({ error: INVALID_INDEX_ID_MESSAGE }, 400, request);
          }
          const id =
            typeof body.id === "string" && body.id.trim().length > 0
              ? body.id.trim()
              : `custom-${safeRandomId()}`;

          // Password authentication and the administrator decision.
          //
          // The master password alone is no longer an authorization: an
          // administrator must also present the short-lived `x-admin-session`
          // issued by /api/auth/admin-login. `authenticateAdmin` is the single
          // gate (it owns the test-only password fallback, which production
          // never enables), so a password-only admin cannot edit system
          // indices or take any other admin bypass here.
          const explicitPwd = typeof body.password === "string" ? body.password : null;
          const auth = await authenticatePassword(request, env, explicitPwd, "auth-api", ctx);
          const adminAuth = await authenticateAdmin(request, env, ctx);
          if (adminAuth.rateLimited || adminAuth.unavailable) {
            return adminAuthFailureResponse(adminAuth, request);
          }
          const isAdmin = adminAuth.authenticated;

          if (SYSTEM_INDICES.has(id) && !isAdmin) {
            return json({ error: "システム指数の編集には管理者権限が必要です" }, 403, request);
          }

          if (
            body.description !== undefined &&
            (typeof body.description !== "string" ||
              // Judge the stored value: the description is trimmed before it is
              // persisted, and the client checks the trimmed length too, so
              // validating the untrimmed text rejected a 500-character
              // description that merely carried trailing whitespace.
              body.description.trim().length > MAX_DESCRIPTION_LENGTH)
          ) {
            return json({ error: INVALID_DESCRIPTION_MESSAGE }, 400, request);
          }
          const description = typeof body.description === "string" ? body.description.trim() : "";

          if (body.baseValue !== undefined && !isValidBaseValue(body.baseValue)) {
            return json({ error: INVALID_BASE_VALUE_MESSAGE }, 400, request);
          }
          const baseValue = typeof body.baseValue === "number" ? body.baseValue : 1000;

          let sortOrder: number | null = null;
          if (body.sortOrder !== undefined && body.sortOrder !== null) {
            if (!isValidSortOrder(body.sortOrder)) {
              return json(
                { error: INVALID_SORT_ORDER_MESSAGE },
                400,
                request,
              );
            }
            sortOrder = Math.floor(body.sortOrder);
          }

          const basket: unknown[] = Array.isArray(body.basket) ? body.basket : [];
          if (basket.length === 0) {
            return json({ error: BASKET_MIN_ITEMS_MESSAGE }, 400, request);
          }
          if (basket.length > MAX_BASKET_ITEMS) {
            return json(
              { error: basketMaxItemsMessage() },
              400,
              request,
            );
          }

          const basketValidation = validateBasketItems(basket);
          if (!basketValidation.ok) {
            return json({ error: basketValidation.error }, 400, request);
          }
          const validatedBasket: BasketItemInput[] = basketValidation.basket;

          const totalWeight = validatedBasket.reduce((sum, item) => sum + item.weight, 0);
          if (!Number.isFinite(totalWeight) || totalWeight <= 0 || totalWeight > 10000) {
            return json(
              { error: BASKET_TOTAL_WEIGHT_MESSAGE },
              400,
              request,
            );
          }

          // Stock limit check for non-admin users
          if (auth.authenticated && auth.role === "user" && auth.maxStocks && auth.maxStocks > 0) {
            if (basket.length > auth.maxStocks) {
              return json(
                {
                  error: `このユーザー用パスワードでは銘柄数を最大${auth.maxStocks}銘柄までに制限されています（指定: ${basket.length}銘柄）`,
                },
                403,
                request,
              );
            }
          }

          // Owner token verification
          let providedToken =
            (typeof body.ownerToken === "string" && body.ownerToken.trim().length > 0
              ? body.ownerToken.trim()
              : null) ||
            headerOwnerToken ||
            "";

          // Check if index already exists in D1. The hash and its issuance
          // timestamp are read together so the expiry policy below always sees
          // the age of the token it is authorizing.
          const ownership = await lookupIndexOwnership(env, id);
          const existingHash = ownership.ownerTokenHash;
          const existingCreatorId = ownership.creatorId;
          const existingIssuedAt = ownership.ownerTokenIssuedAt;
          const isExisting = ownership.exists;
          const hasOwnerTokenHashColumn = ownership.hasOwnerTokenHashColumn;
          const hasOwnerTokenIssuedAtColumn = ownership.hasOwnerTokenIssuedAtColumn;
          const nowSeconds = Math.floor(Date.now() / 1000);

          // The client UI requires a password before saving. Enforce that
          // boundary on the API as well: otherwise callers can create new
          // indices directly and bypass per-user stock/index quotas. Existing
          // owner-token protected indices remain editable for compatibility.
          if (!isExisting && !isAdmin) {
            const authFailure = passwordAuthFailureResponse(
              auth,
              request,
              "指数の新規作成にはパスワード認証が必要です",
            );
            if (authFailure) return authFailure;
          }

          // Prevent quota bypass on modifying existing indices:
          // If caller is not admin and the index was created by a user, enforce that user's max_stocks limit.
          if (isExisting && !isAdmin && existingCreatorId && existingCreatorId !== "admin-master") {
            try {
              const creatorRow =
                auth.id === existingCreatorId
                  ? { max_stocks: auth.maxStocks }
                  : ((
                      await env.DB.prepare("SELECT max_stocks FROM access_passwords WHERE id = ?")
                        .bind(existingCreatorId)
                        .all()
                    ).results?.[0] as { max_stocks?: unknown } | undefined);
              if (!creatorRow) {
                return json(
                  { error: CREATOR_STOCK_LIMIT_UNKNOWN_MESSAGE },
                  503,
                  request,
                );
              }
              if (creatorRow.max_stocks !== null && creatorRow.max_stocks !== undefined) {
                const creatorMaxStocks = Number(creatorRow.max_stocks);
                if (
                  !Number.isSafeInteger(creatorMaxStocks) ||
                  creatorMaxStocks < 1 ||
                  creatorMaxStocks > MAX_BASKET_ITEMS
                ) {
                  return json(
                    { error: CREATOR_STOCK_LIMIT_UNKNOWN_MESSAGE },
                    503,
                    request,
                  );
                }
                if (basket.length > creatorMaxStocks) {
                  return json(
                    {
                      error: `このユーザー用パスワードでは銘柄数を最大${creatorMaxStocks}銘柄までに制限されています（指定: ${basket.length}銘柄）`,
                    },
                    403,
                    request,
                  );
                }
              }
            } catch (quotaLookupErr) {
              logError("Failed to check index creator stock quota:", quotaLookupErr);
              return json(
                { error: CREATOR_STOCK_LIMIT_UNKNOWN_MESSAGE },
                503,
                request,
              );
            }
          }

          const isUserCreatingIndex = !isExisting && auth.authenticated && auth.role === "user";
          const userIndexLimit =
            isUserCreatingIndex &&
            typeof auth.maxIndices === "number" &&
            Number.isSafeInteger(auth.maxIndices) &&
            auth.maxIndices > 0
              ? auth.maxIndices
              : null;

          // A newly-created user index must retain its ownership metadata. The
          // legacy fallback is still available to administrators, but allowing
          // a regular user to create an unowned index would either lock them out
          // on the next edit or weaken the ownership boundary.
          if (isUserCreatingIndex && !hasOwnerTokenHashColumn) {
            return json(
              { error: "指数を安全に作成するにはデータベースのマイグレーションが必要です" },
              503,
              request,
            );
          }

          // Index limit check for user role when creating a new index. A
          // missing creator_id column must fail closed: ignoring the query
          // error would turn a schema migration gap into a quota bypass.
          if (userIndexLimit !== null) {
            if (!auth.id) {
              return json(
                { error: "指数作成数制限を適用するにはユーザー情報のマイグレーションが必要です" },
                503,
                request,
              );
            }
            try {
              const countRes = await env.DB.prepare(
                "SELECT COUNT(*) as count FROM indices WHERE creator_id = ?",
              )
                .bind(auth.id)
                .all();
              const rawCount = (countRes.results?.[0] as { count?: unknown } | undefined)?.count;
              const currentIndicesCount = Number(rawCount);
              if (!Number.isSafeInteger(currentIndicesCount) || currentIndicesCount < 0) {
                return json(
                  {
                    error:
                      "指数作成数制限を確認できないため、データベースのマイグレーションが必要です",
                  },
                  503,
                  request,
                );
              }
              if (currentIndicesCount >= userIndexLimit) {
                return json(
                  {
                    error: `このユーザー用パスワードでは指数作成数を最大${userIndexLimit}件までに制限されています（現在${currentIndicesCount}件登録済み）`,
                  },
                  403,
                  request,
                );
              }
            } catch {
              return json(
                { error: "指数作成数制限を確認するにはデータベースのマイグレーションが必要です" },
                503,
                request,
              );
            }
          }

          let targetHash: string | null = null;
          // Issuance timestamp that belongs to `targetHash`. Kept next to the
          // hash so a preserved token keeps its original age (and therefore its
          // expiry) while a newly minted/replaced token starts a fresh window.
          let targetIssuedAt: number | null = null;

          if (isExisting) {
            // If index already exists and has an owner token hash, require authorization (admin bypasses)
            if (!isAdmin) {
              if (existingHash) {
                if (!providedToken) {
                  return json(
                    { error: INDEX_UPDATE_TOKEN_REQUIRED_MESSAGE },
                    403,
                    request,
                  );
                }
                const providedHash = await hashToken(providedToken);
                if (!timingSafeEqual(providedHash, existingHash)) {
                  return json(
                    { error: INDEX_UPDATE_TOKEN_MISMATCH_MESSAGE },
                    403,
                    request,
                  );
                }
                if (isOwnerTokenExpired(existingIssuedAt, nowSeconds)) {
                  return json({ error: OWNER_TOKEN_EXPIRED_MESSAGE }, 403, request);
                }
                // Preserved, so the original issuance time (or its absence on a
                // pre-issuance-tracking row) is what the expiry policy must see.
                targetHash = existingHash;
                targetIssuedAt = existingIssuedAt ?? null;
              } else {
                return json(
                  { error: PROTECTED_INDEX_UPDATE_MESSAGE },
                  403,
                  request,
                );
              }
            } else {
              // Admin edit:
              // 1. Built-in system indices must never have an owner_token_hash.
              if (SYSTEM_INDICES.has(id)) {
                targetHash = null;
              } else if (existingHash) {
                // 2. Preserve existing owner's hash so admin edits don't hijack ownership or lock out users.
                targetHash = existingHash;
                targetIssuedAt = existingIssuedAt ?? null;
              } else if (providedToken) {
                // 3. Unowned custom index being edited by admin. This sets a
                // brand-new secret, so it must satisfy the token strength rules
                // instead of inheriting the old "any string up to 256" contract.
                if (!isValidOwnerTokenFormat(providedToken)) {
                  return json({ error: OWNER_TOKEN_FORMAT_MESSAGE }, 400, request);
                }
                targetHash = await hashToken(providedToken);
                targetIssuedAt = nowSeconds;
              }
            }
          } else {
            // Brand new index
            if (SYSTEM_INDICES.has(id)) {
              targetHash = null;
            } else {
              if (!providedToken) {
                // Mint a strong token rather than a UUID: owner tokens are the
                // only secret protecting the index, and callers that predate
                // the strength rule still get a usable, unguessable value.
                providedToken = generateOwnerToken();
              } else if (!isValidOwnerTokenFormat(providedToken)) {
                return json({ error: OWNER_TOKEN_FORMAT_MESSAGE }, 400, request);
              }
              targetHash = await hashToken(providedToken);
              targetIssuedAt = nowSeconds;
            }
          }

          const creatorId = isExisting
            ? existingCreatorId
            : auth.authenticated && auth.id
              ? auth.id
              : adminAuth.authenticated && adminAuth.id
                ? adminAuth.id
                : null;

          const buildIndexStatements = (columns: IndexWriteColumns): D1PreparedStatement[] => {
            const quotaGuarded = userIndexLimit !== null && columns.creatorId;
            const basketWriteGuard = quotaGuarded
              ? " AND EXISTS (SELECT 1 FROM indices WHERE id = ? AND creator_id = ?)"
              : "";
            const basketWriteGuardParams = quotaGuarded ? [id, auth.id as string] : [];
            const indexUpsert = prepareIndexUpsert(
              env,
              {
                id,
                name,
                description,
                baseValue,
                ownerTokenHash: targetHash,
                ownerTokenIssuedAt: targetIssuedAt,
                creatorId,
                createdAt: nowSeconds,
                sortOrder,
                useReplace: isExisting || !hasOwnerTokenHashColumn,
                creationLimit: quotaGuarded ? userIndexLimit : undefined,
              },
              columns,
            );
            const deleteBasket = env.DB.prepare(
              `DELETE FROM basket_items WHERE index_id = ?${basketWriteGuard}`,
            ).bind(id, ...basketWriteGuardParams);
            const saveBasketItems = prepareBasketItemWrites(
              env,
              validatedBasket,
              id,
              quotaGuarded,
              quotaGuarded ? (auth.id as string) : null,
            );
            return [indexUpsert, deleteBasket, ...saveBasketItems];
          };

          // Start with the current schema. If D1 reports a missing migration
          // column, retry only after removing the named column. When the owner
          // column itself is absent, omit all optional metadata rather than
          // pretending that ownership/quota metadata was persisted.
          let indexWriteColumns: IndexWriteColumns = {
            ownerTokenHash: hasOwnerTokenHashColumn,
            // Only write the issuance timestamp when the ownership columns and
            // the timestamp column are both known to exist. Omitting it on a
            // legacy schema keeps the INSERT valid instead of failing closed.
            ownerTokenIssuedAt: hasOwnerTokenHashColumn && hasOwnerTokenIssuedAtColumn,
            creatorId: hasOwnerTokenHashColumn,
            createdAt: hasOwnerTokenHashColumn,
            sortOrder: true,
          };
          for (;;) {
            if (userIndexLimit !== null && !indexWriteColumns.creatorId) {
              return json(
                { error: "指数作成数制限を適用するにはデータベースのマイグレーションが必要です" },
                503,
                request,
              );
            }
            try {
              const batchResults = await env.DB.batch(buildIndexStatements(indexWriteColumns));
              if (userIndexLimit !== null) {
                const firstResult = (
                  batchResults as Array<{ meta?: { changes?: number } }> | undefined
                )?.[0];
                // D1 reports zero changes when another request consumed the
                // final quota slot after the preliminary count check. The
                // guarded basket statements then become no-ops as well.
                if (firstResult?.meta?.changes === 0) {
                  return json(
                    {
                      error: `このユーザー用パスワードでは指数作成数を最大${userIndexLimit}件までに制限されています`,
                    },
                    403,
                    request,
                  );
                }
              }
              break;
            } catch (batchErr: unknown) {
              const mentionsMissingColumn =
                isMissingColumnError(batchErr, "owner_token_hash") ||
                isMissingColumnError(batchErr, "owner_token_issued_at") ||
                isMissingColumnError(batchErr, "created_at") ||
                isMissingColumnError(batchErr, "creator_id") ||
                isMissingColumnError(batchErr, "sort_order");
              // Retry whenever the failure names one of the optional columns we
              // can drop. Gating this on hasOwnerTokenHashColumn made the
              // sort_order retry unreachable on a legacy schema that lacks
              // owner_token_hash: the "no such column: sort_order" error was
              // rethrown as a 500 instead of retrying without sort_order.
              if (!mentionsMissingColumn) {
                if (!isExisting && isUniqueConstraintError(batchErr, "indices")) {
                  return json(
                    { error: "同じ指数IDがすでに使用されています。再読み込みして再試行してください" },
                    409,
                    request,
                  );
                }
                throw batchErr;
              }

              if (
                isUserCreatingIndex &&
                (isMissingColumnError(batchErr, "owner_token_hash") ||
                  isMissingColumnError(batchErr, "creator_id"))
              ) {
                return json(
                  { error: "指数を安全に保存するにはデータベースのマイグレーションが必要です" },
                  503,
                  request,
                );
              }

              const nextColumns: IndexWriteColumns = {
                ownerTokenHash:
                  indexWriteColumns.ownerTokenHash &&
                  !isMissingColumnError(batchErr, "owner_token_hash"),
                ownerTokenIssuedAt:
                  (indexWriteColumns.ownerTokenIssuedAt ?? true) &&
                  !isMissingColumnError(batchErr, "owner_token_issued_at"),
                creatorId:
                  indexWriteColumns.creatorId && !isMissingColumnError(batchErr, "creator_id"),
                createdAt:
                  indexWriteColumns.createdAt && !isMissingColumnError(batchErr, "created_at"),
                sortOrder:
                  (indexWriteColumns.sortOrder ?? true) &&
                  !isMissingColumnError(batchErr, "sort_order"),
              };
              if (
                nextColumns.ownerTokenHash !== indexWriteColumns.ownerTokenHash &&
                !nextColumns.ownerTokenHash
              ) {
                nextColumns.ownerTokenIssuedAt = false;
                nextColumns.creatorId = false;
                nextColumns.createdAt = false;
              }
              if (
                nextColumns.ownerTokenHash === indexWriteColumns.ownerTokenHash &&
                nextColumns.ownerTokenIssuedAt === indexWriteColumns.ownerTokenIssuedAt &&
                nextColumns.creatorId === indexWriteColumns.creatorId &&
                nextColumns.createdAt === indexWriteColumns.createdAt &&
                nextColumns.sortOrder === indexWriteColumns.sortOrder
              ) {
                throw batchErr;
              }
              indexWriteColumns = nextColumns;
            }
          }
          clearMemoryCache("api:indices");
          clearMemoryCache("calc:");

          // Only return an owner token when the final write actually persisted
          // its hash. On an unmigrated legacy schema the token cannot authorize
          // a later owner operation, so returning it would create a misleading
          // "owned" index in the browser. An admin edit that preserves another
          // owner's token never echoes that token back.
          const responseOwnerToken =
            indexWriteColumns.ownerTokenHash && !SYSTEM_INDICES.has(id)
              ? isAdmin && isExisting && existingHash
                ? undefined
                : providedToken
              : undefined;

          return json(
            {
              ok: true,
              id,
              ownerToken: responseOwnerToken,
              // The issuance the client must persist alongside the token. Only
              // sent when the write persisted the timestamp column, so a legacy
              // database cannot advertise an age it never stored.
              ownerTokenIssuedAt:
                responseOwnerToken && indexWriteColumns.ownerTokenIssuedAt !== false
                  ? (targetIssuedAt ?? undefined)
                  : undefined,
              message: "Index saved successfully",
            },
            200,
            request,
          );
        } catch (err) {
          logError("API Error [POST indices]:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // 指数の削除 (作成者認証付き)
      if (url.pathname === "/api/indices" && request.method === "DELETE") {
        try {
          await ensurePasswordTable(env);
          const ip = getClientIp(request);
          const allowed = await checkRateLimit(env, ip, "indices", RATE_LIMIT_MAX, true, ctx);
          if (!allowed) {
            return json({ error: RATE_LIMIT_ERROR_MESSAGE }, 429, request);
          }

          const rawId = url.searchParams.get("id");
          if (!rawId || typeof rawId !== "string" || !isValidIndexId(rawId.trim())) {
            return json({ error: INDEX_ID_REQUIRED_MESSAGE }, 400, request);
          }
          const id = rawId.trim();
          // Owner tokens are credentials, so they are accepted only from the
          // request header. A `?ownerToken=` value used to work here and wrote
          // the secret into every access/proxy log for the URL.
          const providedToken = request.headers.get("x-owner-token")?.trim() || "";
          if (providedToken.length > MAX_OWNER_TOKEN_LENGTH) {
            return json({ error: invalidOwnerTokenMessage(),
              },
              400,
              request,
            );
          }

          if (SYSTEM_INDICES.has(id)) {
            return json({ error: CANNOT_DELETE_SYSTEM_INDEX_MESSAGE }, 403, request);
          }

          const ownership = await lookupIndexOwnership(env, id);
          const existingHash = ownership.ownerTokenHash;
          const isExisting = ownership.exists;

          if (!isExisting) {
            return json({ error: INDEX_NOT_FOUND_MESSAGE }, 404, request);
          }

          // Administrators must present a valid `x-admin-session`; the master
          // password alone is not an authorization.
          const auth = await authenticateAdmin(request, env, ctx);
          if (auth.rateLimited || auth.unavailable) {
            return adminAuthFailureResponse(auth, request);
          }
          const isAdmin = auth.authenticated;

          if (!isAdmin) {
            if (existingHash) {
              if (!providedToken) {
                return json(
                  { error: "この指数を削除する権限がありません（作成者トークンが必要です）" },
                  403,
                  request,
                );
              }
              const providedHash = await hashToken(providedToken);
              if (!timingSafeEqual(providedHash, existingHash)) {
                return json(
                  { error: "この指数を削除する権限がありません（作成者トークンが一致しません）" },
                  403,
                  request,
                );
              }
              if (isOwnerTokenExpired(ownership.ownerTokenIssuedAt, Math.floor(Date.now() / 1000))) {
                return json({ error: OWNER_TOKEN_EXPIRED_MESSAGE }, 403, request);
              }
            } else {
              // Protected / legacy index without hash can only be deleted by admin
              return json(
                { error: "この指数は保護されているため削除できません（管理者権限が必要です）" },
                403,
                request,
              );
            }
          }

          const statements = [
            env.DB.prepare("DELETE FROM basket_items WHERE index_id = ?").bind(id),
            env.DB.prepare("DELETE FROM indices WHERE id = ?").bind(id),
          ];
          await env.DB.batch(statements);
          clearMemoryCache("api:indices");
          clearMemoryCache("calc:");

          return json({ ok: true, id, message: "Index deleted successfully" }, 200, request);
        } catch (err) {
          logError("API Error [DELETE indices]:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }
    }

      // 銘柄データの同期 (履歴をD1に保存、並列バッチ処理)
      if (url.pathname === "/api/sync-prices") {
        if (request.method !== "POST") {
          return json({ error: METHOD_NOT_ALLOWED_POST_MESSAGE }, 405, request, { allow: "POST" });
        }
        try {
          const ip = getClientIp(request);
          const allowed = await checkRateLimit(env, ip, "sync-prices", RATE_LIMIT_MAX, false, ctx);
          if (!allowed) {
            return json({ error: RATE_LIMIT_ERROR_MESSAGE }, 429, request);
          }

          const parsed = await parseJsonBody(request);
          if (!parsed.ok) return parsed.response;
          const body = parsed.body;
          if (!Array.isArray(body.tickers)) {
            return json({ error: TICKERS_ARRAY_REQUIRED_MESSAGE }, 400, request);
          }
          // Reject oversized requests before normalizing a single element:
          // normalization is pure CPU work and an unauthenticated caller must
          // not be able to force it for an already-invalid payload.
          if (body.tickers.length > MAX_SYNC_TICKERS_PER_REQUEST) {
            return json(
              {
                error: `1リクエストで同期できる銘柄は最大${MAX_SYNC_TICKERS_PER_REQUEST}件です`,
              },
              400,
              request,
            );
          }
          if (body.tickers.length === 0) {
            return json(
              { error: TICKERS_ARRAY_EMPTY_MESSAGE },
              400,
              request,
            );
          }
          const rawTickers = body.tickers as unknown[];
          const tickers: string[] = [];
          for (const t of rawTickers) {
            if (typeof t !== "string") {
              return json({ error: INVALID_TICKER_VALUE_MESSAGE }, 400, request);
            }
            const normalized = normalizeTicker(t);
            if (!isValidTicker(normalized)) {
              return json({ error: INVALID_TICKER_VALUE_MESSAGE }, 400, request);
            }
            tickers.push(normalized);
          }
          const uniqueTickers = Array.from(new Set(tickers));
          const force = body.force === true;
          if (force) {
            const adminAuth = await authenticateAdmin(request, env, ctx);
            if (adminAuth.rateLimited || adminAuth.unavailable) {
              return adminAuthFailureResponse(adminAuth, request);
            }
            if (!adminAuth.authenticated) {
              const bodyPassword = typeof body.password === "string" ? body.password : null;
              const auth = await authenticatePassword(request, env, bodyPassword, "auth-api", ctx);
              const authFailure = passwordAuthFailureResponse(
                auth,
                request,
                "強制同期にはパスワード認証が必要です",
              );
              if (authFailure) return authFailure;
            }
          }
          await ensurePasswordTable(env);

          const results: { ticker: string; status: string; count?: number; lastSynced?: number }[] =
            [];
          const now = Math.floor(Date.now() / 1000);

          // すでに同期済みの銘柄を確認
          let syncLogs: unknown[] = [];
          try {
            const res = await env.DB.prepare(
              `SELECT ticker, last_synced_at FROM sync_logs WHERE ticker IN (${uniqueTickers.map(() => "?").join(",")})`,
            )
              .bind(...uniqueTickers)
              .all();
            syncLogs = res.results;
          } catch (syncErr: unknown) {
            if (!isMissingTableError(syncErr, "sync_logs")) throw syncErr;
          }

          const lastSyncedMap = new Map(
            (syncLogs as { ticker: string; last_synced_at: unknown }[])
              .map((l) => [l.ticker, Number(l.last_synced_at)] as const)
              .filter(
                ([ticker, lastSynced]) => typeof ticker === "string" && Number.isFinite(lastSynced),
              ),
          );

          // Collect tickers that need fetching
          const toFetch: string[] = [];
          for (const ticker of uniqueTickers) {
            const lastSynced = lastSyncedMap.get(ticker);
            if (!force) {
              if (lastSynced !== undefined) {
                if (lastSynced < 0) {
                  const failedAt = -lastSynced;
                  if (now - failedAt < SYNC_FAILURE_RETRY_SECONDS) {
                    // Do not report a failed fetch as "cached": the client would
                    // persist that status and suppress later retries despite
                    // having no fresh prices.
                    results.push({ ticker, status: "failed" });
                    continue;
                  }
                } else if (lastSynced > 0 && isPriceCacheFresh(now, lastSynced)) {
                  results.push({ ticker, status: "cached", lastSynced });
                  continue;
                }
              }
              // Back-off for the failures this isolate recorded: the negative
              // sync_logs marker is no longer written, so the retry window
              // lives in memory until the isolate is recycled.
              if (isSyncFailureBackedOff(ticker, now)) {
                results.push({ ticker, status: "failed" });
                continue;
              }
            }
            toFetch.push(ticker);
          }

          // Per-IP daily budget. The request rate limiter only caps the number
          // of requests, so a caller could repeat the same request until the
          // Yahoo/D1 budget is exhausted. The budget is charged atomically in
          // D1 for the tickers that are actually fetched: a request whose
          // tickers are all cached performs no external call and must not
          // consume the budget. The UPDATE only applies while the daily total
          // stays within the budget, so a rejected request leaves the counter
          // untouched.
          if (toFetch.length > 0) {
            const quotaDay = jstDateString(new Date());
            try {
              const quotaResult = await env.DB.prepare(
                `INSERT INTO sync_quota (ip, day, tickers) VALUES (?, ?, ?)
                 ON CONFLICT(ip, day) DO UPDATE SET
                   tickers = sync_quota.tickers + excluded.tickers
                 WHERE sync_quota.tickers + excluded.tickers <= ?`,
              )
                .bind(ip, quotaDay, toFetch.length, SYNC_DAILY_TICKER_BUDGET)
                .run();
              const quotaChanges = (quotaResult as { meta?: { changes?: number } })?.meta?.changes;
              if (quotaChanges !== undefined && quotaChanges !== 1) {
                return json(
                  { error: "本日の価格同期上限に達しました。しばらくしてから再試行してください。" },
                  429,
                  request,
                );
              }
            } catch (quotaErr: unknown) {
              // A database that predates the quota table must not lose the
              // endpoint: the per-request rate limit still applies, so the
              // request continues with the quota unenforced. Any other D1
              // failure must not bypass the budget: fail closed.
              if (!isMissingTableError(quotaErr, "sync_quota")) {
                logError("sync-prices: the daily quota check failed:", quotaErr);
                return json(
                  { error: "価格同期の上限を確認できないため、後で再試行してください" },
                  503,
                  request,
                );
              }
              logWarn("sync-prices: the daily quota could not be enforced:", quotaErr);
            }
          }

          // Read the stored series of every candidate ticker in one query:
          // the identical-data check below must not cost one SELECT per
          // ticker (DATA-07). A forced sync always rewrites the series, so it
          // does not need the stored rows at all.
          const storedSeriesByTicker = force
            ? new Map<string, string>()
            : await loadStockSeriesByTicker(env, toFetch);

          // Fetch in parallel batches (concurrency = 5) and collect statements
          type SyncFetchItem =
            | {
                ticker: string;
                status: "cached" | "synced";
                count: number;
                lastSynced: number;
                statements: D1PreparedStatement[];
                isWrite: boolean;
                series: PricePoint[];
              }
            | {
                ticker: string;
                status: "failed";
              };

          const CONCURRENCY = 5;
          const fetchedItems: SyncFetchItem[] = [];

          for (let i = 0; i < toFetch.length; i += CONCURRENCY) {
            const batch = toFetch.slice(i, i + CONCURRENCY);
            const batchResults = await Promise.allSettled(
              batch.map(async (ticker): Promise<SyncFetchItem> => {
                const symbol = toYahooSymbol(ticker);
                const series = await fetchYahooFinance(symbol);
                if (series.length > 0) {
                  clearSyncFailure(ticker);
                  // Check if existing stock_series has identical latest data to skip expensive D1 writes
                  let shouldSkipWrite = false;
                  if (!force) {
                    const existingPricesValue = storedSeriesByTicker.get(ticker);
                    if (typeof existingPricesValue === "string") {
                      try {
                        const existingPrices: unknown = JSON.parse(existingPricesValue);
                        const normalizedExistingPrices = sanitizePriceSeries(existingPrices);
                        if (Array.isArray(existingPrices) && existingPrices.length > 0) {
                          if (
                            normalizedExistingPrices.length === series.length &&
                            normalizedExistingPrices.every(
                              (existingPoint, index) =>
                                existingPoint.date === series[index]?.date &&
                                existingPoint.close === series[index]?.close,
                            )
                          ) {
                            shouldSkipWrite = true;
                          }
                        }
                      } catch {
                        // A malformed stored series must not abort the sync:
                        // the freshly fetched series is written instead.
                      }
                    }
                  }

                  if (shouldSkipWrite) {
                    // Identical data: save expensive D1 table writes by updating only sync_logs
                    try {
                      await env.DB.prepare(
                        "INSERT OR REPLACE INTO sync_logs (ticker, last_synced_at) VALUES (?, ?)",
                      )
                        .bind(ticker, now)
                        .run();
                    } catch (logErr: unknown) {
                      if (!isMissingTableError(logErr, "sync_logs")) throw logErr;
                    }
                    return {
                      ticker,
                      status: "cached",
                      count: series.length,
                      lastSynced: now,
                      statements: [],
                      isWrite: false,
                      series,
                    };
                  }

                  // High-efficiency single-row storage in stock_series:
                  const seriesJson = JSON.stringify(series);
                  const seriesWrite = env.DB.prepare(
                    "INSERT OR REPLACE INTO stock_series (ticker, prices, updated_at) VALUES (?, ?, ?)",
                  ).bind(ticker, seriesJson, now);
                  const cleanupPrices = env.DB.prepare(
                    "DELETE FROM stock_prices WHERE ticker = ?",
                  ).bind(ticker);
                  const updateLog = env.DB.prepare(
                    "INSERT OR REPLACE INTO sync_logs (ticker, last_synced_at) VALUES (?, ?)",
                  ).bind(ticker, now);

                  return {
                    ticker,
                    status: "synced",
                    count: series.length,
                    lastSynced: now,
                    statements: [seriesWrite, cleanupPrices, updateLog],
                    isWrite: true,
                    series,
                  };
                }
                // Record a short-lived back-off.
                recordSyncFailure(ticker, now);
                return { ticker, status: "failed" };
              }),
            );

            for (const [idx, r] of batchResults.entries()) {
              if (r.status === "fulfilled") {
                fetchedItems.push(r.value);
              } else {
                recordSyncFailure(batch[idx], now);
                fetchedItems.push({ ticker: batch[idx], status: "failed" });
              }
            }
          }

          // Atomic execution: consolidate all collected D1 write statements into a single batch
          // to eliminate SQLite/D1 concurrent write contention.
          const writeStatements: D1PreparedStatement[] = [];
          for (const item of fetchedItems) {
            if (item.status === "synced") {
              writeStatements.push(...item.statements);
            }
          }

          if (writeStatements.length > 0) {
            let batchSucceeded = false;
            if (typeof env.DB.batch === "function") {
              try {
                await env.DB.batch(writeStatements);
                batchSucceeded = true;
                clearMemoryCache("calc:");
              } catch (batchErr: unknown) {
                const missingOptionalTable =
                  isMissingTableError(batchErr, "stock_series") ||
                  isMissingTableError(batchErr, "stock_prices") ||
                  isMissingTableError(batchErr, "sync_logs");
                if (!missingOptionalTable) throw batchErr;
              }
            }

            if (!batchSucceeded) {
              // Fallback for unmigrated or mock environments without batch
              for (const item of fetchedItems) {
                if (item.status !== "synced") continue;

                const seriesJson = JSON.stringify(item.series);
                let wroteSeries = false;
                try {
                  await env.DB.prepare(
                    "INSERT OR REPLACE INTO stock_series (ticker, prices, updated_at) VALUES (?, ?, ?)",
                  )
                    .bind(item.ticker, seriesJson, now)
                    .run();
                  wroteSeries = true;
                } catch (seriesErr: unknown) {
                  if (!isMissingTableError(seriesErr, "stock_series")) throw seriesErr;
                }

                if (wroteSeries) {
                  // Legacy cleanup + log write: prefer one batch so the pair
                  // is atomic. Environments without a working batch (mock or
                  // partially migrated doubles) fall back to sequential runs
                  // with the same missing-table tolerance as before; a batch
                  // that rejects for a missing optional table is retried with
                  // only the supported statements.
                  const cleanupStatements: D1PreparedStatement[] = [
                    env.DB.prepare("DELETE FROM stock_prices WHERE ticker = ?").bind(item.ticker),
                    env.DB.prepare(
                      "INSERT OR REPLACE INTO sync_logs (ticker, last_synced_at) VALUES (?, ?)",
                    ).bind(item.ticker, now),
                  ];
                  const cleanupTables = ["stock_prices", "sync_logs"] as const;
                  let cleaned = false;
                  if (typeof env.DB.batch === "function") {
                    try {
                      await env.DB.batch(cleanupStatements);
                      cleaned = true;
                    } catch (batchCleanupErr: unknown) {
                      const missingStockPrices = isMissingTableError(batchCleanupErr, "stock_prices");
                      const missingSyncLogs = isMissingTableError(batchCleanupErr, "sync_logs");
                      const missingSeries = isMissingTableError(batchCleanupErr, "stock_series");
                      if (!missingStockPrices && !missingSyncLogs && !missingSeries) {
                        throw batchCleanupErr;
                      }
                      const supported = cleanupStatements.filter((_, index) => {
                        const table = cleanupTables[index];
                        if (table === "stock_prices") return !missingStockPrices;
                        return !missingSyncLogs;
                      });
                      if (supported.length > 0) {
                        try {
                          await env.DB.batch(supported);
                          cleaned = true;
                        } catch (retryErr: unknown) {
                          if (!isMissingTableError(retryErr, "stock_prices") && !isMissingTableError(retryErr, "sync_logs") && !isMissingTableError(retryErr, "stock_series")) {
                            throw retryErr;
                          }
                        }
                      }
                    }
                  }
                  if (!cleaned) {
                    for (let i = 0; i < cleanupStatements.length; i++) {
                      try {
                        await cleanupStatements[i].run();
                      } catch (cleanupErr: unknown) {
                        if (!isMissingTableError(cleanupErr, cleanupTables[i])) throw cleanupErr;
                      }
                    }
                  }
                } else {
                  // Fallback for an unmigrated database: use legacy chunked stock_prices.
                  const CHUNK_SIZE = 25;
                  const insertStatements: D1PreparedStatement[] = [];
                  for (let c = 0; c < item.series.length; c += CHUNK_SIZE) {
                    const slice = item.series.slice(c, c + CHUNK_SIZE);
                    const placeholders = slice.map(() => "(?, ?, ?)").join(", ");
                    const params: (string | number)[] = [];
                    for (const p of slice) {
                      params.push(item.ticker, p.date, p.close);
                    }
                    insertStatements.push(
                      env.DB.prepare(
                        `INSERT OR REPLACE INTO stock_prices (ticker, date, price) VALUES ${placeholders}`,
                      ).bind(...params),
                    );
                  }
                  const legacyStatements: D1PreparedStatement[] = [
                    env.DB.prepare("DELETE FROM stock_prices WHERE ticker = ?").bind(item.ticker),
                    ...insertStatements,
                    env.DB.prepare(
                      "INSERT OR REPLACE INTO sync_logs (ticker, last_synced_at) VALUES (?, ?)",
                    ).bind(item.ticker, now),
                  ];
                  try {
                    if (typeof env.DB.batch !== "function") throw new Error("DB.batch unavailable");
                    await env.DB.batch(legacyStatements);
                  } catch (fallbackErr: unknown) {
                    const batchUnavailable = fallbackErr instanceof Error && fallbackErr.message === "DB.batch unavailable";
                    if (batchUnavailable) {
                      // Sequential fallback (unmigrated/mock doubles): run in
                      // order, tolerating missing optional tables. The DELETE
                      // must precede the INSERTs so a retried sync converges.
                      for (const stmt of legacyStatements) {
                        try {
                          await stmt.run();
                        } catch (runErr: unknown) {
                          if (!isMissingTableError(runErr, "stock_prices") && !isMissingTableError(runErr, "sync_logs") && !isMissingTableError(runErr, "stock_series")) {
                            throw runErr;
                          }
                        }
                      }
                    } else if (isMissingTableError(fallbackErr, "sync_logs")) {
                      const withoutLog = legacyStatements.slice(0, -1);
                      try {
                        await env.DB.batch(withoutLog);
                      } catch (retryErr: unknown) {
                        if (!isMissingTableError(retryErr, "stock_prices") && !isMissingTableError(retryErr, "stock_series")) {
                          throw retryErr;
                        }
                        for (const stmt of withoutLog) {
                          try {
                            await stmt.run();
                          } catch (runErr: unknown) {
                            if (!isMissingTableError(runErr, "stock_prices") && !isMissingTableError(runErr, "stock_series")) {
                              throw runErr;
                            }
                          }
                        }
                      }
                    } else {
                      throw fallbackErr;
                    }
                  }
                }
              }
              clearMemoryCache("calc:");
            }
          }

          for (const item of fetchedItems) {
            if (item.status === "failed") {
              results.push({ ticker: item.ticker, status: "failed" });
            } else {
              results.push({
                ticker: item.ticker,
                status: item.status,
                count: item.count,
                lastSynced: item.lastSynced,
              });
            }
          }

          return json({ ok: true, results }, 200, request);
        } catch (err) {
          logError("API Error [sync-prices]:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // 独自指数の計算（D1キャッシュ優先）
      if (url.pathname === "/api/calculate") {
        if (request.method !== "POST") {
          return json({ error: METHOD_NOT_ALLOWED_POST_MESSAGE }, 405, request, { allow: "POST" });
        }
        try {
          const ip = getClientIp(request);
          const allowed = await checkRateLimit(env, ip, "calculate", RATE_LIMIT_MAX, false, ctx);
          if (!allowed) {
            return json({ error: RATE_LIMIT_ERROR_MESSAGE }, 429, request);
          }

          const parsedCalc = await parseJsonBody(request);
          if (!parsedCalc.ok) return parsedCalc.response;
          const body = parsedCalc.body;
          const basket = Array.isArray(body.basket) ? body.basket : [];
          const rawBaseValue = body.baseValue;
          if (rawBaseValue !== undefined && !isValidBaseValue(rawBaseValue)) {
            return json({ error: INVALID_BASE_VALUE_MESSAGE }, 400, request);
          }
          const baseValue = typeof rawBaseValue === "number" ? rawBaseValue : 1000;
          if (!Array.isArray(basket) || basket.length === 0) {
            return json({ error: BASKET_MIN_ITEMS_MESSAGE }, 400, request);
          }
          if (basket.length > MAX_BASKET_ITEMS) {
            return json(
              { error: basketMaxItemsMessage() },
              400,
              request,
            );
          }

          // Strict basket validation: fail on any invalid entry. Every
          // field is mandatory: the frontend always sends a theme
          // (defaulting to "カスタム"), so a missing theme is a malformed
          // request, not an implicit default. The stock endpoints differ
          // deliberately: their single-item form predates the contract and
          // defaults an absent theme for compatibility.
          const calcBasketValidation = validateBasketItems(basket, { requireTheme: true });
          if (!calcBasketValidation.ok) {
            return json({ error: calcBasketValidation.error }, 400, request);
          }
          const validatedBasket: BasketItemInput[] = calcBasketValidation.basket;

          // In-memory cache check: identical basket and baseValue returns immediately,
          // saving both expensive D1 reads and calculation CPU time.
          // The response contains the full basket and stock metadata, not only
          // numerical values. Include every response-affecting basket field in
          // the cache fingerprint so a renamed ticker/theme never receives a
          // stale payload from a previous calculation. The fingerprint uses
          // the full SHA-256 digest, not the truncated HTTP ETag form.
          const calcCacheFingerprint = await generateCacheFingerprint(
            JSON.stringify({
              baseValue,
              basket: validatedBasket,
            }),
          );
          const calcCacheKey = `calc:${calcCacheFingerprint}`;
          const bypassCalcCache = requestsFreshCalculation(request);

          const cachedCalc = bypassCalcCache ? null : getMemoryCache<unknown>(calcCacheKey);
          if (cachedCalc) {
            return json(cachedCalc, 200, request, {
              "x-cache": "HIT",
            });
          }

          // 1. D1から全銘柄の履歴をチャンクに分けて取得 (SQL変数制限回避)
          // Note: 最新価格はD1キャッシュの最新エントリを使用。
          // Yahoo Finance v7 quote APIは認証必須のため利用不可。
          const fullStockUniverse: StockSeries[] = [];
          const tickers = validatedBasket.map((b) => b.ticker);
          const pricesByTicker = new Map<string, PricePoint[]>();

          const SQL_CHUNK_SIZE = 50;
          for (let i = 0; i < tickers.length; i += SQL_CHUNK_SIZE) {
            const chunk = tickers.slice(i, i + SQL_CHUNK_SIZE);
            try {
              const { results: seriesRows } = await env.DB.prepare(
                `SELECT ticker, prices FROM stock_series WHERE ticker IN (${chunk.map(() => "?").join(",")})`,
              )
                .bind(...chunk)
                .all();

              for (const row of seriesRows as { ticker: string; prices: string }[]) {
                if (row.ticker && row.prices) {
                  try {
                    const parsedSeries = sanitizePriceSeries(JSON.parse(row.prices));
                    if (parsedSeries.length > 0) {
                      const storedTicker = normalizeTicker(row.ticker);
                      if (storedTicker) pricesByTicker.set(storedTicker, parsedSeries);
                    }
                  } catch {
                    // malformed json
                  }
                }
              }
            } catch (seriesErr: unknown) {
              if (!isMissingTableError(seriesErr, "stock_series")) throw seriesErr;
              // stock_series table might not exist yet
            }

            // Fallback to legacy stock_prices for any tickers not found in stock_series
            const missingTickers = chunk.filter((t) => !pricesByTicker.has(normalizeTicker(t)));
            if (missingTickers.length > 0) {
              try {
                const { results: dbPrices } = await env.DB.prepare(
                  `
                SELECT ticker, date, price FROM stock_prices
                WHERE ticker IN (${missingTickers.map(() => "?").join(",")})
                ORDER BY date ASC
              `,
                )
                  .bind(...missingTickers)
                  .all();

                (dbPrices as { ticker: string; date: string; price: number }[]).forEach((row) => {
                  const ticker = normalizeTicker(row.ticker);
                  if (!ticker) return;
                  let bucket = pricesByTicker.get(ticker);
                  if (!bucket) {
                    bucket = [];
                    pricesByTicker.set(ticker, bucket);
                  }
                  bucket.push({ date: row.date, close: row.price });
                });
              } catch (legacyErr: unknown) {
                if (!isMissingTableError(legacyErr, "stock_prices")) throw legacyErr;
                // legacy table might not exist yet
              }
            }
          }

          for (const [ticker, rawSeries] of pricesByTicker) {
            const series = sanitizePriceSeries(rawSeries);
            if (series.length > 0) {
              pricesByTicker.set(ticker, series);
            } else {
              pricesByTicker.delete(ticker);
            }
          }

          // 3. データを整形
          for (const item of validatedBasket) {
            const series = pricesByTicker.get(item.ticker) || [];
            fullStockUniverse.push({
              ticker: item.ticker,
              name: item.name,
              theme: item.theme,
              sector: "Unknown",
              latestPrice: series.length > 0 ? series[series.length - 1].close : 0,
              series,
            });
          }

          const series = calculateCustomIndex(validatedBasket, fullStockUniverse, baseValue);

          const responseData = {
            ok: true,
            baseValue,
            basket: validatedBasket,
            series,
            stockUniverse: fullStockUniverse,
            latest: series[series.length - 1] ?? null,
            syncStatus: {
              total: validatedBasket.length,
              found: Array.from(pricesByTicker.keys()).length,
            },
          };

          if (series.length > 0) {
            setMemoryCache(calcCacheKey, responseData, 300); // 5 minutes cache
          }

          return json(responseData, 200, request);
        } catch (err) {
          logError("API Error [calculate]:", err);
          return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
        }
      }

      // 未知のAPIエンドポイントは404 JSONを返却（静的アセットへのフォールスルーを防止）
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        return json({ error: ENDPOINT_NOT_FOUND_MESSAGE }, 404, request);
      }

      // 静的アセットの配信（Cloudflare Assets）
      if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
        try {
          const assetRes = await env.ASSETS.fetch(request);
          const pathname = url.pathname;
          const headers = new Headers(assetRes.headers);
          const contentType = headers.get("content-type") || "";

          // HTML は常に最新を取得させ、ハッシュ付きアセットは長期キャッシュ。
          // 判定はパスではなくレスポンスの Content-Type で行う。SPA フォールバック
          // (not_found_handling: single-page-application) は /admin のような任意の
          // ディープリンクでも index.html を返すため、パス一致では取りこぼす。
          if (assetRes.status >= 400 || contentType.includes("text/html")) {
            headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
          } else if (pathname.startsWith("/assets/")) {
            headers.set("Cache-Control", "public, max-age=31536000, immutable");
          } else {
            headers.set("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800");
          }

          headers.set("X-Content-Type-Options", "nosniff");
          headers.set("X-Frame-Options", "SAMEORIGIN");
          headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
          headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
          headers.set(
            "Content-Security-Policy",
            "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'self'; form-action 'self'; script-src 'self' https://s3.tradingview.com https://*.tradingview.com https://challenges.cloudflare.com; worker-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://*.tradingview.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https://s3.tradingview.com https://*.tradingview.com https://*.tradingview-widget.com; frame-src 'self' https://www.tradingview-widget.com https://s.tradingview.com https://*.tradingview.com https://challenges.cloudflare.com https://*.tradingview-widget.com; connect-src 'self' https://*.tradingview.com https://*.tradingview-widget.com wss://*.tradingview.com https://challenges.cloudflare.com",
          );
          headers.set("Permissions-Policy", "camera=(), geolocation=(), microphone=()");

          const isNullBodyStatus =
            assetRes.status === 204 || assetRes.status === 205 || assetRes.status === 304;
          return new Response(isNullBodyStatus ? null : assetRes.body, {
            status: assetRes.status,
            statusText: assetRes.statusText,
            headers,
          });
        } catch (assetErr) {
          logError("Failed to fetch static asset from env.ASSETS:", assetErr);
          return json(
            { error: STATIC_ASSET_LOAD_FAILED_MESSAGE },
            502,
            request,
          );
        }
      }

      return json({ error: STATIC_ASSET_HANDLER_UNAVAILABLE_MESSAGE }, 404, request);
    } catch (unhandledErr) {
      logError("Unhandled Worker error:", unhandledErr);
      return json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, 500, request);
    }
  },

  async scheduled(
    controller: WorkerScheduledController,
    env: Env,
    ctx?: WorkerExecutionContext,
  ): Promise<void> {
    registerEnvLogSecrets(env);
    logEnvConfigWarningsOnce(env);
    const now = Math.floor((controller?.scheduledTime || Date.now()) / 1000);
    const purgeTask = purgeExpiredSecurityRows(env, now).catch((err) => {
      logError("Scheduled purgeExpiredSecurityRows failed:", err);
      // Rethrow so the platform records the invocation as failed instead of
      // reporting a swallowed success; the daily cadence retries tomorrow.
      throw err;
    });

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(purgeTask);
    } else {
      await purgeTask;
    }
  },
};
