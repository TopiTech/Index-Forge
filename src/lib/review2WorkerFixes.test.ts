import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../worker/index";
import {
  clearAuthCache,
  clearMemoryCache,
  clearMemoryRateLimits,
  getMemoryCache,
  setAllowMemoryCacheInTest,
  setMemoryCache,
  resetPasswordTableEnsured,
  MAX_MEMORY_CACHE_ENTRY_BYTES,
  fetchYahooQuote,
  rotateAdminSessionsAfterCredentialChange,
  AUTH_SERVICE_UNAVAILABLE_MESSAGE,
  ENDPOINT_NOT_FOUND_MESSAGE,
} from "../../worker/internal";
import { createStubWorkerEnv } from "../test-helpers/env";

/**
 * Regression tests for the second comprehensive review pass (worker layer).
 * Each case drives the real Worker endpoint or exported helper at a
 * consumer-visible boundary.
 */

interface RecordedSql {
  sql: string;
  params: unknown[];
}

interface RecordingDb {
  calls: RecordedSql[];
  prepare: (sql: string) => unknown;
}

function createRecordingDb(options?: {
  all?: (sql: string, params: unknown[]) => { results: unknown[] } | Promise<{ results: unknown[] }>;
  run?: (
    sql: string,
    params: unknown[],
  ) =>
    | { success: true; meta: { changes: number } }
    | Promise<{ success: true; meta: { changes: number } }>;
}): RecordingDb {
  const calls: RecordedSql[] = [];
  return {
    calls,
    prepare: (sql: string) => {
      let params: unknown[] = [];
      const statement = {
        bind: (...args: unknown[]) => {
          params = args;
          return statement;
        },
        all: async () => (options?.all ? await options.all(sql, params) : { results: [] }),
        run: async () => {
          calls.push({ sql, params });
          return options?.run
            ? await options.run(sql, params)
            : { success: true as const, meta: { changes: 1 } };
        },
        first: async () => null,
      };
      return statement;
    },
  };
}

const ADMIN_PASSWORD = "admin-password-123";

beforeEach(() => {
  resetPasswordTableEnsured();
  clearAuthCache();
  clearMemoryCache();
  clearMemoryRateLimits();
  setAllowMemoryCacheInTest(true);
});

afterEach(() => {
  resetPasswordTableEnsured();
  clearAuthCache();
  clearMemoryCache();
  clearMemoryRateLimits();
  setAllowMemoryCacheInTest(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("W1: PUT /api/admin/passwords revokes sessions when is_active alias is used", () => {
  it("revokes admin sessions for is_active: false", async () => {
    const db = createRecordingDb();
    const env = createStubWorkerEnv({ DB: db, ADMIN_PASSWORD });

    const res = await worker.fetch(
      new Request("http://localhost/api/admin/passwords", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-auth-password": ADMIN_PASSWORD,
        },
        body: JSON.stringify({ id: "user-1", is_active: false }),
      }),
      env,
    );

    expect(res.status).toBe(200);
    expect(
      db.calls.some((call) => call.sql.includes("DELETE FROM admin_sessions WHERE account_id = ?")),
    ).toBe(true);
  });

  it("returns 503 instead of 200 when session revocation fails", async () => {
    const db = createRecordingDb({
      run: (sql) => {
        if (sql.includes("DELETE FROM admin_sessions WHERE account_id = ?")) {
          throw new Error("D1 unavailable");
        }
        return { success: true, meta: { changes: 1 } };
      },
    });
    const env = createStubWorkerEnv({ DB: db, ADMIN_PASSWORD });

    const res = await worker.fetch(
      new Request("http://localhost/api/admin/passwords", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-auth-password": ADMIN_PASSWORD,
        },
        body: JSON.stringify({ id: "user-1", is_active: false }),
      }),
      env,
    );

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: AUTH_SERVICE_UNAVAILABLE_MESSAGE });
  });
});

describe("W2: setMemoryCache drops a stale entry when the replacement is not cacheable", () => {
  it("evicts the previous value when the update exceeds the entry byte budget", () => {
    setMemoryCache("cache-key", { version: 1 }, 60);
    expect(getMemoryCache("cache-key")).toEqual({ version: 1 });

    setMemoryCache(
      "cache-key",
      { blob: "x".repeat(MAX_MEMORY_CACHE_ENTRY_BYTES + 1) },
      60,
    );

    expect(getMemoryCache("cache-key")).toBeNull();
  });

  it("evicts the previous value when the update cannot be serialized", () => {
    setMemoryCache("cache-key", { version: 1 }, 60);
    setMemoryCache("cache-key", () => {}, 60);
    expect(getMemoryCache("cache-key")).toBeNull();
  });
});

describe("W3: FX quote precision detection is shared", () => {
  it("uses 4 decimals for FX: and FX_ non-JPY pairs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            chart: {
              result: [
                {
                  meta: { regularMarketPrice: 1.23456, chartPreviousClose: 1.23006 },
                  timestamp: [],
                  indicators: { quote: [{ close: [] }] },
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    const fxColon = await fetchYahooQuote("FX:EURUSD");
    expect(fxColon?.price).toBe(1.2346);
    expect(fxColon?.change).toBe(0.0045);

    const fxUnderscore = await fetchYahooQuote("FX_EURUSD");
    expect(fxUnderscore?.price).toBe(1.2346);
    expect(fxUnderscore?.change).toBe(0.0045);
  });
});

describe("W4: GET /api/indices honors explicit refresh", () => {
  it("bypasses the in-memory list cache for Cache-Control: no-cache and ?refresh=1", async () => {
    setMemoryCache(
      "api:indices",
      [{ id: "cached", name: "Cached", description: "", baseValue: 1000, basket: [] }],
      60,
    );
    const db = createRecordingDb({
      all: (sql) => {
        if (sql.includes("FROM indices i")) {
          return {
            results: [
              {
                id: "fresh",
                name: "Fresh",
                description: "",
                base_value: 1000,
                sort_order: 1,
                ticker: null,
                stock_name: null,
                weight: 0,
                theme: null,
              },
            ],
          };
        }
        return { results: [] };
      },
    });
    const env = createStubWorkerEnv({ DB: db });

    const normal = await worker.fetch(new Request("http://localhost/api/indices"), env);
    expect(normal.status).toBe(200);
    expect(((await normal.json()) as { id: string }[]).map((row) => row.id)).toEqual(["cached"]);

    const noCache = await worker.fetch(
      new Request("http://localhost/api/indices", {
        headers: { "cache-control": "no-cache" },
      }),
      env,
    );
    expect(noCache.status).toBe(200);
    expect(((await noCache.json()) as { id: string }[]).map((row) => row.id)).toEqual(["fresh"]);

    // Seed the cache again and prove the query-string variant also bypasses it.
    setMemoryCache(
      "api:indices",
      [{ id: "cached-again", name: "Cached", description: "", baseValue: 1000, basket: [] }],
      60,
    );
    const refreshQuery = await worker.fetch(
      new Request("http://localhost/api/indices?refresh=1"),
      env,
    );
    expect(refreshQuery.status).toBe(200);
    expect(((await refreshQuery.json()) as { id: string }[]).map((row) => row.id)).toEqual([
      "fresh",
    ]);
  });
});

describe("W5: admin credential rotation reports session failures", () => {
  it("stops with reason=revoke when deleting sessions fails", async () => {
    const db = createRecordingDb({
      run: (sql) => {
        if (sql.includes("DELETE FROM admin_sessions")) throw new Error("D1 unavailable");
        return { success: true, meta: { changes: 1 } };
      },
    });
    const env = createStubWorkerEnv({ DB: db });

    await expect(
      rotateAdminSessionsAfterCredentialChange(env, "admin-master", "127.0.0.1"),
    ).resolves.toEqual({ ok: false, reason: "revoke" });
  });

  it("returns 503 with an explicit message when the new admin session cannot be issued", async () => {
    const db = createRecordingDb({
      run: (sql) => {
        if (sql.includes("INSERT OR REPLACE INTO admin_sessions")) {
          throw new Error("session write failed");
        }
        return { success: true, meta: { changes: 1 } };
      },
    });
    const env = createStubWorkerEnv({ DB: db, ADMIN_PASSWORD });

    const res = await worker.fetch(
      new Request("http://localhost/api/admin/admin-password", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-auth-password": ADMIN_PASSWORD,
        },
        body: JSON.stringify({
          currentPassword: ADMIN_PASSWORD,
          newPassword: "brand-new-admin-password-123",
        }),
      }),
      env,
    );

    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("新しい管理者セッションを発行できませんでした");
  });

  it("returns 503 instead of 200 when revoking all sessions fails during password rotation", async () => {
    const db = createRecordingDb({
      run: (sql) => {
        if (sql.includes("DELETE FROM admin_sessions")) throw new Error("D1 unavailable");
        return { success: true, meta: { changes: 1 } };
      },
    });
    const env = createStubWorkerEnv({ DB: db, ADMIN_PASSWORD });

    const res = await worker.fetch(
      new Request("http://localhost/api/admin/admin-password", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-auth-password": ADMIN_PASSWORD,
        },
        body: JSON.stringify({
          currentPassword: ADMIN_PASSWORD,
          newPassword: "brand-new-admin-password-123",
        }),
      }),
      env,
    );

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: AUTH_SERVICE_UNAVAILABLE_MESSAGE });
  });
});

describe("W6: /api without a trailing slash returns the JSON 404 envelope", () => {
  it("does not fall through to the SPA asset handler", async () => {
    const assetsFetch = vi.fn(
      async () =>
        new Response("<!doctype html><html></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    const env = createStubWorkerEnv({ ASSETS: { fetch: assetsFetch } });

    const res = await worker.fetch(new Request("http://localhost/api"), env);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: ENDPOINT_NOT_FOUND_MESSAGE });
    expect(assetsFetch).not.toHaveBeenCalled();
  });
});

describe("W7: system-stats separates active general users from admins", () => {
  it("reports activeGeneralUsersCount excluding active admins", async () => {
    const db = createRecordingDb({
      all: (sql) => {
        if (sql.includes("SELECT role, is_active, COUNT(*) as count FROM access_passwords")) {
          return {
            results: [
              { role: "admin", is_active: 1, count: 1 },
              { role: "admin", is_active: 0, count: 1 },
              { role: "user", is_active: 1, count: 2 },
              { role: "user", is_active: 0, count: 1 },
            ],
          };
        }
        return { results: [] };
      },
    });
    const env = createStubWorkerEnv({ DB: db, ADMIN_PASSWORD });

    const res = await worker.fetch(
      new Request("http://localhost/api/admin/system-stats", {
        headers: { "x-auth-password": ADMIN_PASSWORD },
      }),
      env,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      stats: {
        userPasswordsCount: number;
        activeUsersCount: number;
        activeAdminUsersCount: number;
        activeGeneralUsersCount: number;
        adminUsersCount: number;
      };
    };
    expect(body.stats.userPasswordsCount).toBe(5);
    expect(body.stats.activeUsersCount).toBe(3);
    expect(body.stats.activeAdminUsersCount).toBe(1);
    expect(body.stats.activeGeneralUsersCount).toBe(2);
    expect(body.stats.adminUsersCount).toBe(2);
  });
});
