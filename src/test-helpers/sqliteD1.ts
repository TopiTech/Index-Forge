/**
 * Integration-test harness for the Worker: the canonical `schema.sql` applied
 * to an in-memory SQLite database (`node:sqlite`) and exposed through a
 * D1-compatible adapter, so every route runs end-to-end against real SQL:
 * real constraints, real `ON CONFLICT` clauses, real transactions (`batch`).
 *
 * No network, no Wrangler, no D1 account. Requires Node >= 22.13
 * (`node:sqlite` is available without a flag since 22.13.0 / 23.4.0).
 */
import { readFileSync } from "node:fs";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Env } from "../../worker/internal";
import { createAdminSession } from "../../worker/internal-impl";
import { asWorkerEnv, type WorkerEnvDouble } from "./env";

type Row = Record<string, unknown>;
type SqliteModule = typeof import("node:sqlite");

const SCHEMA_SQL = readFileSync(new URL("../../schema.sql", import.meta.url), "utf8");

export const ADMIN_PASSWORD = "integration-admin-password-2026";
export const ADMIN_SECRET_CODE = "integration-admin-secret-2026";
export const TURNSTILE_MOCK_TOKEN = "dummy-turnstile-token";
export const LOCAL_ORIGIN = "http://localhost";
export const PUBLIC_ORIGIN = "https://indexforge.example";

/** Statement-level result shape D1 returns (only the fields the Worker reads). */
export interface D1Result {
  success: true;
  results: Row[];
  meta: { changes: number; last_row_id: number };
}

/** What the Worker calls on a prepared statement. */
export interface PreparedStatementLike {
  bind: (...params: unknown[]) => PreparedStatementLike;
  all: () => Promise<D1Result>;
  run: () => Promise<D1Result>;
  first: (column?: string) => Promise<unknown>;
}

/** What the Worker calls on `env.DB`. */
export interface D1Like {
  prepare: (sql: string) => PreparedStatementLike;
  batch: (statements: PreparedStatementLike[]) => Promise<D1Result[]>;
}

function toSqliteValue(value: unknown): SQLInputValue {
  if (value === undefined) {
    throw new TypeError("D1 bind() does not accept undefined (use null)");
  }
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
    return value;
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Uint8Array) return value;
  throw new TypeError("Unsupported D1 bind() value type: " + typeof value);
}

/** Statements that yield rows; everything else is executed as a write. */
const READ_STATEMENT_RE = /^\s*(select|pragma|with|explain)\b/i;

class SqlitePreparedStatement implements PreparedStatementLike {
  constructor(
    private readonly sqlite: DatabaseSync,
    private readonly sql: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...params: unknown[]): SqlitePreparedStatement {
    return new SqlitePreparedStatement(this.sqlite, this.sql, params);
  }

  /** Executes with the mode D1 infers for the statement. */
  execute(): D1Result {
    const bound = this.params.map(toSqliteValue);
    const statement = this.sqlite.prepare(this.sql);
    if (READ_STATEMENT_RE.test(this.sql)) {
      const rows = statement.all(...bound);
      return { success: true, results: rows.map((row) => ({ ...row })), meta: { changes: 0, last_row_id: 0 } };
    }
    const info = statement.run(...bound);
    return {
      success: true,
      results: [],
      meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
    };
  }

  async all(): Promise<D1Result> {
    return this.execute();
  }

  async run(): Promise<D1Result> {
    return this.execute();
  }

  async first(column?: string): Promise<unknown> {
    const result = this.execute();
    const row = result.results[0];
    if (row === undefined) return null;
    return column === undefined ? row : (row[column] ?? null);
  }
}

export interface SqliteHarness {
  /** D1 adapter handed to the Worker through `env.DB`. */
  d1: D1Like;
  /** Direct handle for fixture setup and persistence assertions. */
  sqlite: DatabaseSync;
  all: <T = Row>(sql: string, ...params: SQLInputValue[]) => T[];
  get: <T = Row>(sql: string, ...params: SQLInputValue[]) => T | undefined;
  /** Runs a write and returns the number of changed rows. */
  run: (sql: string, ...params: SQLInputValue[]) => number;
  close: () => void;
}

function silenceSqliteExperimentalWarning(): () => void {
  const original = process.emitWarning;
  const patched = (warning: string | Error, ...rest: unknown[]): void => {
    const message = typeof warning === "string" ? warning : warning.message;
    if (message.includes("SQLite is an experimental feature")) return;
    (original as unknown as (...args: unknown[]) => void).call(process, warning, ...rest);
  };
  process.emitWarning = patched as typeof process.emitWarning;
  return () => {
    process.emitWarning = original;
  };
}

let sqliteModule: SqliteModule | null = null;
let restoreWarning: (() => void) | null = null;

/**
 * Fresh in-memory database with the canonical schema applied.
 * `PRAGMA foreign_keys = ON` mirrors D1 so cascade and FK constraints are real.
 */
export async function createSqliteHarness(options: { schema?: string } = {}): Promise<SqliteHarness> {
  if (sqliteModule === null) {
    restoreWarning = silenceSqliteExperimentalWarning();
    sqliteModule = await import("node:sqlite");
  }
  const sqlite = new sqliteModule.DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec(options.schema ?? SCHEMA_SQL);

  const d1: D1Like = {
    prepare: (sql: string) => new SqlitePreparedStatement(sqlite, sql),
    batch: async (statements: PreparedStatementLike[]) => {
      // D1 runs a batch as one transaction: a mid-batch failure rolls the
      // whole batch back, which is exactly what partial-failure tests need.
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((statement) => {
          if (!(statement instanceof SqlitePreparedStatement)) {
            throw new TypeError("batch() accepts statements created by this adapter only");
          }
          return statement.execute();
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };

  return {
    d1,
    sqlite,
    all: <T = Row>(sql: string, ...params: SQLInputValue[]) =>
      sqlite.prepare(sql).all(...params).map((row) => ({ ...row })) as T[],
    get: <T = Row>(sql: string, ...params: SQLInputValue[]) => {
      const row = sqlite.prepare(sql).get(...params);
      return row === undefined ? undefined : ({ ...row } as T);
    },
    run: (sql: string, ...params: SQLInputValue[]) =>
      Number(sqlite.prepare(sql).run(...params).changes),
    close: () => sqlite.close(),
  };
}

/** Closes the handle and restores the warning hook once for the whole file. */
export function shutdownSqlite(): void {
  restoreWarning?.();
  restoreWarning = null;
  sqliteModule = null;
}

/** Worker Env backed by the harness database and deterministic secrets. */
export function createIntegrationEnv(
  harness: SqliteHarness,
  overrides: Partial<WorkerEnvDouble> = {},
): Env {
  return asWorkerEnv({
    DB: harness.d1,
    ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
    ADMIN_PASSWORD,
    ADMIN_SECRET_CODE,
    ...overrides,
  });
}

/**
 * Issues a real administrator session row through the Worker's own session
 * store. Used by tests whose subject is the protected endpoint, not the login.
 */
export async function adminSessionToken(env: Env, accountId = "admin-master"): Promise<string> {
  return createAdminSession(env, accountId, "127.0.0.1");
}

export interface SeedUserInput {
  id: string;
  passwordHash: string;
  role?: "user" | "admin";
  name?: string;
  maxStocks?: number | null;
  maxIndices?: number | null;
  isActive?: boolean;
  createdAt?: number;
}

/** Inserts an access_passwords row (the Worker's only account store). */
export function seedUser(harness: SqliteHarness, input: SeedUserInput): void {
  harness.run(
    "INSERT INTO access_passwords (id, name, password_hash, role, max_stocks, max_indices, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    input.id,
    input.name ?? input.id,
    input.passwordHash,
    input.role ?? "user",
    input.maxStocks === undefined ? null : input.maxStocks,
    input.maxIndices === undefined ? null : input.maxIndices,
    input.isActive === false ? 0 : 1,
    input.createdAt ?? 1_700_000_000,
    input.createdAt ?? 1_700_000_000,
  );
}

export interface SeedIndexInput {
  id: string;
  name?: string;
  description?: string;
  baseValue?: number;
  sortOrder?: number;
  ownerTokenHash?: string | null;
  ownerTokenIssuedAt?: number | null;
  creatorId?: string | null;
  createdAt?: number;
}

/** Inserts an index row directly (for scenarios that start from persistence). */
export function seedIndex(harness: SqliteHarness, input: SeedIndexInput): void {
  harness.run(
    "INSERT INTO indices (id, name, description, base_value, sort_order, owner_token_hash, owner_token_issued_at, creator_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    input.id,
    input.name ?? input.id,
    input.description ?? "",
    input.baseValue ?? 1000,
    input.sortOrder ?? 99,
    input.ownerTokenHash ?? null,
    input.ownerTokenIssuedAt ?? null,
    input.creatorId ?? null,
    input.createdAt ?? 1_700_000_000,
  );
}

export interface SeedBasketItemInput {
  ticker: string;
  name?: string;
  weight?: number;
  theme?: string;
}

/** Inserts basket_items rows for an already-seeded index. */
export function seedBasketItems(harness: SqliteHarness, indexId: string, items: SeedBasketItemInput[]): void {
  for (const item of items) {
    harness.run(
      "INSERT INTO basket_items (index_id, ticker, name, weight, theme) VALUES (?, ?, ?, ?, ?)",
      indexId,
      item.ticker,
      item.name ?? item.ticker,
      item.weight ?? 10,
      item.theme ?? "カスタム",
    );
  }
}

export interface SeedSeriesPoint {
  date: string;
  close: number;
}

/** Stores a price series in the `stock_series` table used by /api/calculate. */
export function seedStockSeries(
  harness: SqliteHarness,
  ticker: string,
  points: SeedSeriesPoint[],
  updatedAt = 1_700_000_000,
): void {
  harness.run(
    "INSERT OR REPLACE INTO stock_series (ticker, prices, updated_at) VALUES (?, ?, ?)",
    ticker,
    JSON.stringify(points),
    updatedAt,
  );
}

export interface RequestOptions {
  method?: string;
  /** Sent as JSON (omit for a body-less request). */
  body?: unknown;
  /** Raw body text sent verbatim (wins over `body`). */
  rawBody?: string;
  /** Content-Type override; defaults to application/json when a body is set. */
  contentType?: string | null;
  headers?: Record<string, string>;
  /** Origin used to build the URL (default http://localhost). */
  origin?: string;
  /** Client address used for rate-limit / lockout buckets (CF-Connecting-IP). */
  ip?: string;
}

/** Builds a request against the Worker with a deterministic client IP. */
export function workerRequest(path: string, options: RequestOptions = {}): Request {
  const origin = options.origin ?? LOCAL_ORIGIN;
  const headers = new Headers(options.headers);
  if (options.ip !== undefined) headers.set("cf-connecting-ip", options.ip);
  const method = options.method ?? "GET";
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
  }
  if (body !== undefined && options.contentType !== null) {
    if (!headers.has("content-type")) {
      headers.set("content-type", options.contentType ?? "application/json");
    }
  } else if (options.contentType) {
    headers.set("content-type", options.contentType);
  }
  return new Request(origin + path, { method, headers, body });
}

/** Reads a JSON response body as a plain record. */
export async function readJson(response: Response): Promise<Row> {
  const text = await response.text();
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object body, got: " + text.slice(0, 200));
  }
  return parsed as Row;
}

/** Reads a JSON response whose top level is an array. */
export async function readJsonArray(response: Response): Promise<unknown[]> {
  const text = await response.text();
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) {
    throw new Error("Expected a JSON array body, got: " + text.slice(0, 200));
  }
  return parsed;
}
