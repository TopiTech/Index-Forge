// @vitest-environment node
/**
 * Data-layer contract tests executed against a real SQLite engine (node:sqlite).
 *
 * The schema, migration runner, provisioning steps and Worker SQL are exercised
 * through the same statements production runs, so these tests fail on real
 * SQLite semantics (UNIQUE/UPSERT/DDL transactionality) instead of mocked
 * string matches:
 *
 *   - the case-insensitive constituent unique index, its legacy-data repairs,
 *     re-runnable convergence after a partial failure, and rollback;
 *   - the Worker provisioning path (ensurePasswordTable) driven through a D1
 *     adapter over SQLite, including an injected DDL failure and recovery;
 *   - quota-guarded index creation at the exact boundary and row-preserving
 *     basket upserts (including the multi-row quota-guarded CTE form);
 *   - legacy ticker normalization/deduplication on the read paths;
 *   - the migration CLI's bounded Wrangler invocation.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, {
  clearMemoryCache,
  clearMemoryRateLimits,
  ensurePasswordTable,
  getPasswordTableProvisionFailedAt,
  lookupIndexOwnership,
  prepareBasketItemWrites,
  prepareIndexUpsert,
  resetPasswordTableEnsured,
  setAllowMemoryCacheInTest,
  type Env,
  type IndexWriteColumns,
  type IndexWriteValues,
} from "../../worker/internal-impl";
import {
  computePendingMigrations,
  getWranglerRunner,
  MIGRATION_COMMAND_TIMEOUT_MS,
  REQUIRED_MIGRATION_STEPS,
  runMigration,
  type MigrationStep,
} from "../../scripts/apply-migrations.mjs";

const repoRoot = resolve(__dirname, "../..");
const schemaSql = readFileSync(resolve(repoRoot, "schema.sql"), "utf8");
const NEW_INDEX = "idx_basket_items_index_ticker_upper";

type Row = Record<string, SQLOutputValue>;

function rows(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): Row[] {
  return db.prepare(sql).all(...params) as Row[];
}

function exec(db: DatabaseSync, sql: string): void {
  db.exec(sql);
}

function objectNames(db: DatabaseSync, type: "table" | "index"): string[] {
  return rows(db, "SELECT name FROM sqlite_master WHERE type = ?", type)
    .map((row) => String(row.name))
    .sort();
}

function indexExists(db: DatabaseSync, name: string): boolean {
  return rows(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?", name).length > 0;
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return rows(db, `PRAGMA table_info(${table})`).map((row) => String(row.name)).sort();
}

/** Mirrors probeDatabase() in scripts/apply-migrations.mjs over a live SQLite handle. */
function probeSqlite(db: DatabaseSync) {
  const tables = new Set<string>();
  const indexes = new Set<string>();
  for (const row of rows(db, "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index')")) {
    if (row.type === "table") tables.add(String(row.name));
    else if (row.type === "index") indexes.add(String(row.name));
  }
  const columns = new Map<string, Set<string>>();
  for (const table of ["indices", "access_passwords"]) {
    if (!tables.has(table)) continue;
    columns.set(table, new Set(tableColumns(db, table)));
  }
  return { tables, indexes, columns };
}

/**
 * Minimal D1 adapter over a real SQLite database. `hooks.failOn` injects a
 * one-shot-equivalent failure for a statement so the callers' rollback / retry
 * paths can be exercised against genuine transactional SQLite behaviour.
 */
function createSqliteD1(db: DatabaseSync, hooks: { failOn?: (sql: string) => boolean } = {}) {
  interface Statement {
    _sql: string;
    _params: SQLInputValue[];
    bind: (...params: unknown[]) => Statement;
    all: () => Promise<{ results: Row[] }>;
    run: () => Promise<{ success: true; meta: { changes: number } }>;
    first: <T = Row>(column?: string) => Promise<T | null>;
  }
  const prepare = (sql: string, params: SQLInputValue[] = []): Statement => ({
    _sql: sql,
    _params: params,
    bind: (...next: unknown[]) => prepare(sql, next as SQLInputValue[]),
    all: async () => ({ results: rows(db, sql, ...params) }),
    run: async () => {
      if (hooks.failOn?.(sql)) throw new Error(`injected failure: ${sql.slice(0, 40)}`);
      const result = db.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(result.changes) } };
    },
    first: async <T = Row>(column?: string) => {
      const row = db.prepare(sql).get(...params) as Row | undefined;
      if (!row) return null;
      return (column ? row[column] : row) as T;
    },
  });
  return {
    prepare: (sql: string) => prepare(sql),
    batch: async (statements: Statement[]) => {
      db.exec("BEGIN");
      try {
        const results = statements.map((statement) => {
          if (hooks.failOn?.(statement._sql)) {
            throw new Error(`injected failure: ${statement._sql.slice(0, 40)}`);
          }
          const result = db.prepare(statement._sql).run(...statement._params);
          return { success: true, meta: { changes: Number(result.changes) } };
        });
        db.exec("COMMIT");
        return results;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

function createWorkerEnv(db: DatabaseSync, hooks: { failOn?: (sql: string) => boolean } = {}): Env {
  return {
    DB: createSqliteD1(db, hooks) as unknown as Env["DB"],
    ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
  } as Env;
}

/** Applies every pending migration step in probe-computed order until none remain. */
function applyPendingMigrations(db: DatabaseSync, maxRounds = 6): MigrationStep[] {
  const applied: MigrationStep[] = [];
  for (let round = 0; round < maxRounds; round++) {
    const pending = computePendingMigrations(probeSqlite(db));
    if (pending.length === 0) return applied;
    for (const step of pending) {
      db.exec(step.sql);
      applied.push(step);
    }
  }
  throw new Error("migration did not converge");
}

/** A legacy database: pre-migration tables plus case-variant duplicate tickers. */
function createLegacyDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE indices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      base_value REAL DEFAULT 1000,
      owner_token_hash TEXT
    );
    CREATE TABLE basket_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      index_id TEXT NOT NULL,
      ticker TEXT NOT NULL,
      name TEXT NOT NULL,
      weight REAL NOT NULL,
      theme TEXT,
      UNIQUE(index_id, ticker)
    );
    CREATE TABLE access_passwords (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      max_stocks INTEGER DEFAULT 10,
      is_active INTEGER DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER
    );
    CREATE INDEX idx_basket_items_index_id ON basket_items(index_id);
    CREATE INDEX idx_access_passwords_hash ON access_passwords(password_hash);
    INSERT INTO indices (id, name, owner_token_hash) VALUES ('legacy-index', 'Legacy', 'legacy-hash');
    INSERT INTO basket_items (index_id, ticker, name, weight, theme) VALUES
      ('legacy-index', 'aapl', 'Apple old lower', 10, 'tech'),
      ('legacy-index', 'AAPL', 'Apple canonical', 20, 'tech'),
      ('legacy-index', 'Aapl', 'Apple mixed newer', 30, 'tech'),
      ('legacy-index', 'aApL', 'Apple scrambled', 40, 'tech'),
      ('legacy-index', 'msft', 'Microsoft lower', 50, 'soft'),
      ('legacy-index', 'NVDA', 'Nvidia', 60, 'semi');
  `);
  return db;
}

function basketSnapshot(db: DatabaseSync): { ticker: string; name: string; weight: number }[] {
  return rows(db, "SELECT ticker, name, weight FROM basket_items ORDER BY ticker").map((row) => ({
    ticker: String(row.ticker),
    name: String(row.name),
    weight: Number(row.weight),
  }));
}

beforeEach(() => {
  resetPasswordTableEnsured();
  clearMemoryCache();
  clearMemoryRateLimits();
  setAllowMemoryCacheInTest(true);
});

afterEach(() => {
  resetPasswordTableEnsured();
  clearMemoryCache();
  setAllowMemoryCacheInTest(false);
  vi.restoreAllMocks();
});

describe("schema case-insensitive constituent uniqueness", () => {
  it("rejects a case-variant duplicate ticker in the same index", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(schemaSql);
      db.exec("INSERT INTO indices (id, name) VALUES ('i1', 'Index')");
      db.exec("INSERT INTO basket_items (index_id, ticker, name, weight) VALUES ('i1', '7203.T', 'Toyota', 50)");
      expect(() =>
        db.exec("INSERT INTO basket_items (index_id, ticker, name, weight) VALUES ('i1', '7203.t', 'Toyota dup', 50)"),
      ).toThrow(/UNIQUE constraint failed/i);
      // Different indexes may still use the same ticker, and different
      // tickers in the same index are unaffected.
      db.exec("INSERT INTO indices (id, name) VALUES ('i2', 'Other')");
      db.exec("INSERT INTO basket_items (index_id, ticker, name, weight) VALUES ('i2', '7203.T', 'Toyota', 50)");
      db.exec("INSERT INTO basket_items (index_id, ticker, name, weight) VALUES ('i1', '6758.T', 'Sony', 50)");
      expect(rows(db, "SELECT COUNT(*) AS n FROM basket_items")[0]?.n).toBe(3);
    } finally {
      db.close();
    }
  });

  it("covers the UPPER(ticker) lookup used by single-stock normalisation with the index", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(schemaSql);
      db.exec("INSERT INTO indices (id, name) VALUES ('i1', 'Index')");
      db.exec("INSERT INTO basket_items (index_id, ticker, name, weight) VALUES ('i1', 'aapl', 'Apple', 50)");
      const plan = rows(
        db,
        "EXPLAIN QUERY PLAN DELETE FROM basket_items WHERE index_id = ? AND UPPER(ticker) = ?",
        "i1",
        "AAPL",
      )
        .map((row) => String(row.detail))
        .join("\n");
      expect(plan).toContain(NEW_INDEX);
    } finally {
      db.close();
    }
  });
});

describe("legacy data repairs and re-runnable migration", () => {
  it("collapses case-variant duplicates keeping the canonical upper-case row, then normalises tickers", () => {
    const db = createLegacyDb();
    try {
      applyPendingMigrations(db);
      expect(basketSnapshot(db)).toEqual([
        { ticker: "AAPL", name: "Apple canonical", weight: 20 },
        { ticker: "MSFT", name: "Microsoft lower", weight: 50 },
        { ticker: "NVDA", name: "Nvidia", weight: 60 },
      ]);
      expect(indexExists(db, NEW_INDEX)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("converges to the same columns and indexes as a fresh schema and is idempotent on re-run", () => {
    const fresh = new DatabaseSync(":memory:");
    const legacy = createLegacyDb();
    try {
      fresh.exec(schemaSql);
      applyPendingMigrations(legacy);
      for (const table of objectNames(fresh, "table")) {
        expect(tableColumns(legacy, table), `column set of ${table}`).toEqual(tableColumns(fresh, table));
      }
      expect(objectNames(legacy, "index")).toEqual(objectNames(fresh, "index"));
      // Second run: nothing pending, repairs re-applied manually are no-ops.
      expect(computePendingMigrations(probeSqlite(legacy))).toEqual([]);
      const before = basketSnapshot(legacy);
      for (const step of REQUIRED_MIGRATION_STEPS) {
        if (step.type === "repair") exec(legacy, step.sql);
      }
      expect(basketSnapshot(legacy)).toEqual(before);
    } finally {
      fresh.close();
      legacy.close();
    }
  });

  it("recovers from a partial failure: re-probing skips applied steps and applies the rest", () => {
    const db = createLegacyDb();
    try {
      const firstPending = computePendingMigrations(probeSqlite(db));
      const indexStep = firstPending.find(
        (step) => step.type === "index" && step.name === NEW_INDEX,
      );
      expect(indexStep).toBeDefined();
      const stopAt = firstPending.indexOf(indexStep as MigrationStep);
      expect(stopAt).toBeGreaterThan(0);
      // Simulate a crash right before the unique index is created: DDL
      // executed up to that point is committed, the index is not.
      for (const step of firstPending.slice(0, stopAt)) db.exec(step.sql);
      expect(indexExists(db, NEW_INDEX)).toBe(false);

      const afterFailure = computePendingMigrations(probeSqlite(db));
      expect(afterFailure.some((step) => step.type === "repair")).toBe(true);
      const types = afterFailure
        .filter(
          (step) =>
            step.type === "repair" ||
            (step.type === "index" && step.name === NEW_INDEX),
        )
        .map((step) => step.type);
      expect(types).toEqual(["repair", "repair", "index"]);

      applyPendingMigrations(db);
      expect(indexExists(db, NEW_INDEX)).toBe(true);
      expect(computePendingMigrations(probeSqlite(db))).toEqual([]);
      expect(basketSnapshot(db)).toEqual([
        { ticker: "AAPL", name: "Apple canonical", weight: 20 },
        { ticker: "MSFT", name: "Microsoft lower", weight: 50 },
        { ticker: "NVDA", name: "Nvidia", weight: 60 },
      ]);
    } finally {
      db.close();
    }
  });

  it("rolls back atomically and can be re-applied after the rollback", () => {
    const db = createLegacyDb();
    try {
      db.exec("BEGIN");
      for (const step of computePendingMigrations(probeSqlite(db))) db.exec(step.sql);
      expect(indexExists(db, NEW_INDEX)).toBe(true);
      db.exec("ROLLBACK");

      // Rollback restored the legacy shape: no new index, duplicates intact.
      expect(indexExists(db, NEW_INDEX)).toBe(false);
      expect(rows(db, "SELECT COUNT(*) AS n FROM basket_items")[0]?.n).toBe(6);
      const pendingAfterRollback = computePendingMigrations(probeSqlite(db));
      expect(pendingAfterRollback.length).toBeGreaterThan(0);

      applyPendingMigrations(db);
      expect(indexExists(db, NEW_INDEX)).toBe(true);
      expect(rows(db, "SELECT COUNT(*) AS n FROM basket_items")[0]?.n).toBe(3);
    } finally {
      db.close();
    }
  });
});

describe("runMigration against a real database (injected Wrangler runner)", () => {
  function sqliteExec(db: DatabaseSync, failOn?: (sql: string) => boolean) {
    return (_targetFlag: string, _configPath: string, _dbName: string, sql: string): string => {
      if (failOn?.(sql)) throw new Error(`injected failure: ${sql.slice(0, 40)}`);
      if (/^\s*(SELECT|PRAGMA)/i.test(sql)) {
        return JSON.stringify([{ results: rows(db, sql) }]);
      }
      db.prepare(sql).run();
      return JSON.stringify([{ results: [] }]);
    };
  }

  it("brings a legacy database to the current schema, backfills owner tokens, and is idempotent", () => {
    const db = createLegacyDb();
    const warn = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const first = runMigration("--local", "wrangler.jsonc", "legacy-db", sqliteExec(db));
      expect(first.appliedCount).toBeGreaterThan(0);
      expect(indexExists(db, NEW_INDEX)).toBe(true);
      const issuedAt = rows(db, "SELECT owner_token_issued_at FROM indices WHERE id = 'legacy-index'")[0];
      expect(Number(issuedAt?.owner_token_issued_at)).toBeGreaterThan(0);
      expect(basketSnapshot(db)).toHaveLength(3);

      const second = runMigration("--local", "wrangler.jsonc", "legacy-db", sqliteExec(db));
      expect(second.appliedCount).toBe(0);
      expect(second.steps).toEqual([]);
    } finally {
      warn.mockRestore();
      db.close();
    }
  });

  it("throws on a mid-migration failure and completes on retry", () => {
    const db = createLegacyDb();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      let failOnce = true;
      const execWithFailure = sqliteExec(db, (sql) => {
        if (failOnce && sql.includes(`CREATE UNIQUE INDEX IF NOT EXISTS ${NEW_INDEX}`)) {
          failOnce = false;
          return true;
        }
        return false;
      });
      expect(() => runMigration("--local", "wrangler.jsonc", "legacy-db", execWithFailure)).toThrow(
        /injected failure/,
      );
      // Repairs ran before the failed index creation and are idempotent.
      expect(indexExists(db, NEW_INDEX)).toBe(false);
      expect(basketSnapshot(db)).toHaveLength(3);

      const retry = runMigration("--local", "wrangler.jsonc", "legacy-db", execWithFailure);
      expect(retry.appliedCount).toBeGreaterThan(0);
      expect(indexExists(db, NEW_INDEX)).toBe(true);
      expect(computePendingMigrations(probeSqlite(db))).toEqual([]);
    } finally {
      log.mockRestore();
      db.close();
    }
  });

  it("bounds every Wrangler invocation with a timeout", () => {
    const runner = getWranglerRunner();
    expect(MIGRATION_COMMAND_TIMEOUT_MS).toBeGreaterThan(0);
    expect(runner.options.timeout).toBe(MIGRATION_COMMAND_TIMEOUT_MS);
    expect(runner.options.maxBuffer).toBeGreaterThan(1024 * 1024);
  });
});

describe("Worker provisioning (ensurePasswordTable) over real SQLite", () => {
  it("repairs legacy duplicates while provisioning and then skips the repairs", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(schemaSql);
      db.exec(`DROP INDEX ${NEW_INDEX}`);
      db.exec("INSERT INTO indices (id, name) VALUES ('i1', 'Index')");
      db.exec(`INSERT INTO basket_items (index_id, ticker, name, weight, theme) VALUES
        ('i1', 'aapl', 'lower', 10, 't'),
        ('i1', 'AAPL', 'upper', 20, 't')`);

      const env = createWorkerEnv(db);
      await ensurePasswordTable(env);
      expect(indexExists(db, NEW_INDEX)).toBe(true);
      expect(basketSnapshot(db)).toEqual([{ ticker: "AAPL", name: "upper", weight: 20 }]);
      expect(getPasswordTableProvisionFailedAt()).toBe(0);
    } finally {
      db.close();
    }
  });

  it("recovers from an injected unique-index failure via the retry path", async () => {
    const db = new DatabaseSync(":memory:");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      db.exec(schemaSql);
      db.exec(`DROP INDEX ${NEW_INDEX}`);
      db.exec("INSERT INTO indices (id, name) VALUES ('i1', 'Index')");
      db.exec(`INSERT INTO basket_items (index_id, ticker, name, weight, theme) VALUES
        ('i1', 'msft', 'lower', 10, 't'),
        ('i1', 'MSFT', 'upper', 20, 't')`);

      const failingEnv = createWorkerEnv(db, {
        failOn: (sql) => sql.includes(`CREATE UNIQUE INDEX IF NOT EXISTS ${NEW_INDEX}`),
      });
      await ensurePasswordTable(failingEnv);
      expect(indexExists(db, NEW_INDEX)).toBe(false);
      expect(getPasswordTableProvisionFailedAt()).toBeGreaterThan(0);
      // Repairs already applied even though the index creation failed.
      expect(basketSnapshot(db)).toEqual([{ ticker: "MSFT", name: "upper", weight: 20 }]);

      resetPasswordTableEnsured();
      await ensurePasswordTable(createWorkerEnv(db));
      expect(indexExists(db, NEW_INDEX)).toBe(true);
      expect(getPasswordTableProvisionFailedAt()).toBe(0);
    } finally {
      error.mockRestore();
      db.close();
    }
  });
});

describe("quota-guarded index upsert boundary", () => {
  const columns: IndexWriteColumns = {
    ownerTokenHash: true,
    creatorId: true,
    createdAt: true,
    sortOrder: true,
    ownerTokenIssuedAt: true,
  };

  function indexValues(id: string, creationLimit?: number): IndexWriteValues {
    return {
      id,
      name: `Index ${id}`,
      description: "desc",
      baseValue: 1000,
      ownerTokenHash: null,
      ownerTokenIssuedAt: null,
      creatorId: "user-1",
      createdAt: 100,
      sortOrder: null,
      useReplace: false,
      creationLimit,
    };
  }

  it("admits exactly the quota and rejects the next concurrent creation atomically", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(schemaSql);
      const env = createWorkerEnv(db);
      const insert = (id: string) =>
        prepareIndexUpsert(env, indexValues(id, 2), columns).run();

      expect((await insert("a"))?.meta?.changes).toBe(1);
      expect((await insert("b"))?.meta?.changes).toBe(1);
      // Third creation at the limit inserts no row (the WHERE guard fails).
      expect((await insert("c"))?.meta?.changes).toBe(0);
      expect(Number(rows(db, "SELECT COUNT(*) AS n FROM indices")[0]?.n)).toBe(2);
      // Default sort order is persisted via the COALESCE fallback.
      expect(rows(db, "SELECT DISTINCT sort_order FROM indices")[0]?.sort_order).toBe(99);
    } finally {
      db.close();
    }
  });
});

describe("row-preserving basket upserts", () => {
  function seedIndex(db: DatabaseSync, creatorId = "user-1"): void {
    db.exec(schemaSql);
    db.exec(`INSERT INTO indices (id, name, creator_id) VALUES ('i1', 'Index', '${creatorId}')`);
  }

  function items(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      ticker: `T${String(index).padStart(3, "0")}`,
      name: `Name ${index}`,
      theme: "theme",
      weight: 1,
    }));
  }

  it("keeps row identity and AUTOINCREMENT ids across repeated saves (single-statement form)", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      seedIndex(db);
      const env = createWorkerEnv(db);
      const first = prepareBasketItemWrites(env, items(3), "i1", false, null);
      expect(first).toHaveLength(3);
      await (env.DB as unknown as ReturnType<typeof createSqliteD1>).batch(first as never);
      const idsBefore = rows(db, "SELECT id, ticker FROM basket_items ORDER BY ticker");

      const updated = items(4).map((item) =>
        item.ticker === "T000" ? { ...item, name: "Renamed", weight: 5 } : item,
      );
      const second = prepareBasketItemWrites(env, updated, "i1", false, null);
      await (env.DB as unknown as ReturnType<typeof createSqliteD1>).batch(second as never);

      const after = rows(db, "SELECT id, ticker, name, weight FROM basket_items ORDER BY ticker");
      expect(after).toHaveLength(4);
      // Existing rows kept their AUTOINCREMENT ids (INSERT OR REPLACE would
      // have deleted and re-inserted them with new ids).
      for (const beforeRow of idsBefore) {
        const match = after.find((row) => row.ticker === beforeRow.ticker);
        expect(match?.id).toBe(beforeRow.id);
      }
      const renamed = after.find((row) => row.ticker === "T000");
      expect(renamed?.name).toBe("Renamed");
      expect(renamed?.weight).toBe(5);
    } finally {
      db.close();
    }
  });

  it("executes the multi-row quota-guarded CTE form within D1's 100-parameter limit", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      seedIndex(db);
      const env = createWorkerEnv(db);
      const statements = prepareBasketItemWrites(env, items(45), "i1", true, "user-1");
      // 45 items at 5 bindings each with 2 guard params -> chunks of 19.
      expect(statements).toHaveLength(3);
      for (const statement of statements) {
        const bound = statement as unknown as { _params?: unknown[] };
        expect((bound._params ?? []).length).toBeLessThanOrEqual(100);
      }
      const result = await (env.DB as unknown as ReturnType<typeof createSqliteD1>).batch(statements as never);
      // Each multi-row upsert reports the number of rows it wrote (19+19+7).
      expect(result.reduce((sum, entry) => sum + entry.meta.changes, 0)).toBe(45);
      expect(Number(rows(db, "SELECT COUNT(*) AS n FROM basket_items")[0]?.n)).toBe(45);
    } finally {
      db.close();
    }
  });

  it("makes quota-guarded writes a no-op when the index belongs to another creator", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      seedIndex(db, "someone-else");
      const env = createWorkerEnv(db);
      const statements = prepareBasketItemWrites(env, items(45), "i1", true, "user-1");
      const result = await (env.DB as unknown as ReturnType<typeof createSqliteD1>).batch(statements as never);
      expect(result.every((entry) => entry.meta.changes === 0)).toBe(true);
      expect(Number(rows(db, "SELECT COUNT(*) AS n FROM basket_items")[0]?.n)).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe("lookupIndexOwnership across schema revisions", () => {
  it("falls back when ownership columns are missing and fails closed on corrupt issuance times", async () => {
    const legacy = new DatabaseSync(":memory:");
    const partial = new DatabaseSync(":memory:");
    const modern = new DatabaseSync(":memory:");
    try {
      legacy.exec("CREATE TABLE indices (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, base_value REAL DEFAULT 1000)");
      legacy.exec("INSERT INTO indices (id, name) VALUES ('idx', 'Legacy')");

      partial.exec("CREATE TABLE indices (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_token_hash TEXT)");
      partial.exec("INSERT INTO indices (id, name, owner_token_hash) VALUES ('idx', 'Partial', 'hash-1')");

      modern.exec(schemaSql);
      modern.exec(`INSERT INTO indices (id, name, owner_token_hash, owner_token_issued_at) VALUES
        ('null-issued', 'Null issued', 'hash-n', NULL),
        ('valid-issued', 'Valid issued', 'hash-v', 1700000000),
        ('garbage-issued', 'Garbage issued', 'hash-g', 'not-a-number')`);

      const legacyLookup = await lookupIndexOwnership(createWorkerEnv(legacy), "idx");
      expect(legacyLookup.exists).toBe(true);
      expect(legacyLookup.hasOwnerTokenHashColumn).toBe(false);
      expect(legacyLookup.ownerTokenIssuedAt).toBeUndefined();

      const partialLookup = await lookupIndexOwnership(createWorkerEnv(partial), "idx");
      expect(partialLookup.hasOwnerTokenHashColumn).toBe(true);
      expect(partialLookup.hasOwnerTokenIssuedAtColumn).toBe(false);
      expect(partialLookup.ownerTokenHash).toBe("hash-1");
      expect(partialLookup.ownerTokenIssuedAt).toBeUndefined();

      const modernEnv = createWorkerEnv(modern);
      expect((await lookupIndexOwnership(modernEnv, "null-issued")).ownerTokenIssuedAt).toBeNull();
      expect((await lookupIndexOwnership(modernEnv, "valid-issued")).ownerTokenIssuedAt).toBe(1700000000);
      expect((await lookupIndexOwnership(modernEnv, "garbage-issued")).ownerTokenIssuedAt).toBe(0);
      expect((await lookupIndexOwnership(modernEnv, "missing")).exists).toBe(false);
    } finally {
      legacy.close();
      partial.close();
      modern.close();
    }
  });
});

describe("declared indexes back the production purge and lookup queries", () => {
  it("uses an index for every security purge, session lookup, quota count and const-level ticker lookup", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(schemaSql);
      const planFor = (sql: string, params: string[]) =>
        rows(db, `EXPLAIN QUERY PLAN ${sql}`, ...params)
          .map((row) => String(row.detail))
          .join("\n");
      const expectations: { sql: string; params: string[]; index: string }[] = [
        {
          sql: "DELETE FROM rate_limits WHERE window_start < ?",
          params: ["1"],
          index: "idx_rate_limits_window_start",
        },
        {
          sql: "DELETE FROM admin_sessions WHERE expires_at <= ?",
          params: ["1"],
          index: "idx_admin_sessions_expires_at",
        },
        {
          sql: "DELETE FROM admin_login_attempts WHERE last_failed_at < ? AND locked_until <= ?",
          params: ["1", "2"],
          index: "idx_admin_login_attempts_purge",
        },
        {
          sql: "DELETE FROM sync_quota WHERE day < ?",
          params: ["2026-01-01"],
          index: "idx_sync_quota_day",
        },
        {
          sql: "SELECT token_hash FROM admin_sessions WHERE account_id = ?",
          params: ["acct"],
          index: "idx_admin_sessions_account_id",
        },
        {
          sql: "SELECT COUNT(*) AS count FROM indices WHERE creator_id = ?",
          params: ["user-1"],
          index: "idx_indices_creator_id",
        },
        {
          sql: "DELETE FROM basket_items WHERE index_id = ? AND UPPER(ticker) = ?",
          params: ["i1", "AAPL"],
          index: NEW_INDEX,
        },
      ];
      for (const { sql, params, index } of expectations) {
        const plan = planFor(sql, params);
        expect(plan, `${sql} must use ${index}`).toContain(index);
        expect(plan, `${sql} must not scan the whole table`).not.toMatch(/^SCAN /m);
      }
    } finally {
      db.close();
    }
  });
});

describe("read paths normalise legacy rows and collapse duplicates", () => {
  it("GET /api/indices returns one normalised constituent per logical ticker", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(schemaSql);
      db.exec(`DROP INDEX ${NEW_INDEX}`);
      db.exec("INSERT INTO indices (id, name) VALUES ('legacy', 'Legacy')");
      db.exec(`INSERT INTO basket_items (index_id, ticker, name, weight, theme) VALUES
        ('legacy', 'aapl', 'lower', 10, 'tech'),
        ('legacy', 'AAPL', 'upper', 20, 'tech'),
        ('legacy', 'Aapl', 'mixed', 30, 'tech'),
        ('legacy', '７２０３', 'full width', 40, 'auto')`);

      const env = createWorkerEnv(db);
      const res = await worker.fetch(new Request("http://localhost/api/indices?refresh=1"), env);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { id: string; basket: { ticker: string; name: string; weight: number }[] }[];
      const legacy = body.find((index) => index.id === "legacy");
      expect(legacy?.basket.map((item) => item.ticker)).toEqual(["AAPL", "7203"]);
      expect(legacy?.basket.find((item) => item.ticker === "AAPL")?.name).toBe("upper");
    } finally {
      db.close();
    }
  });

  it("POST /api/calculate normalises a full-width request ticker into the stored stock_series key", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(schemaSql);
      const prices = JSON.stringify([
        { date: "2026-01-05", close: 100 },
        { date: "2026-01-06", close: 110 },
      ]);
      db.exec(`INSERT INTO stock_series (ticker, prices, updated_at) VALUES ('7203', '${prices}', 1700000000)`);
      const env = createWorkerEnv(db);
      const res = await worker.fetch(
        new Request("http://localhost/api/calculate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            baseValue: 1000,
            basket: [{ ticker: "７２０３", name: "Toyota", theme: "auto", weight: 100 }],
          }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        syncStatus: { found: number; total: number };
        latest: { close: number } | null;
      };
      expect(body.syncStatus).toEqual({ total: 1, found: 1 });
      expect(body.latest?.close).toBe(1100);
    } finally {
      db.close();
    }
  });
});
