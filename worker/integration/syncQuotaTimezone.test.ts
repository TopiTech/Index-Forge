/**
 * /api/sync-prices end-to-end against real SQL and a stubbed Yahoo endpoint:
 * the per-IP daily budget keyed by the JST calendar day (exact midnight
 * boundary), the exact budget boundary, cache hits not spending budget,
 * concurrent reservations never exceeding the budget, forced-sync auth,
 * payload validation and the in-isolate failure back-off.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../index";
import {
  INVALID_TICKER_VALUE_MESSAGE,
  MAX_SYNC_TICKERS_PER_REQUEST,
  SYNC_DAILY_TICKER_BUDGET,
  TICKERS_ARRAY_EMPTY_MESSAGE,
  TICKERS_ARRAY_REQUIRED_MESSAGE,
  clearAuthCache,
  clearMemoryCache,
  clearMemoryRateLimits,
  hashPassword,
  resetPasswordTableEnsured,
  resetSyncFailureState,
  setAllowMemoryCacheInTest,
  setAllowPasswordAdminFallbackForTests,
} from "../internal-impl";
import {
  createIntegrationEnv,
  createSqliteHarness,
  readJson,
  seedUser,
  shutdownSqlite,
  workerRequest,
  type SqliteHarness,
} from "../../src/test-helpers/sqliteD1";
import type { Env } from "../internal";

const USER_PASSWORD = "sync-user-password-2026";

/** Monday 2026-12-28 03:00:00 UTC = 12:00 JST (inside the trading session). */
const TRADING_TIME = new Date("2026-12-28T03:00:00.000Z");
/** JST boundaries around Sunday 2026-12-27 23:59:59 → Monday 00:00:00. */
const JST_BEFORE_MIDNIGHT = new Date("2026-12-27T14:59:59.000Z");
const JST_AFTER_MIDNIGHT = new Date("2026-12-27T15:00:00.000Z");

let harness: SqliteHarness;
let env: Env;
let userPasswordHash: string;
let fetchSpy: ReturnType<typeof vi.fn>;
let ipCounter = 0;

function nextIp(): string {
  ipCounter += 1;
  return "198.19.0." + ipCounter;
}

function chartResponse(): Response {
  return new Response(
    JSON.stringify({
      chart: {
        result: [
          {
            timestamp: [1798076400, 1798162800], // 2026-12-24, 2026-12-25 UTC
            indicators: { quote: [{ close: [100, 110], volume: [1000, 1200] }] },
          },
        ],
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

beforeAll(async () => {
  userPasswordHash = await hashPassword(USER_PASSWORD);
});

beforeEach(async () => {
  clearAuthCache();
  clearMemoryCache();
  clearMemoryRateLimits();
  resetPasswordTableEnsured();
  resetSyncFailureState();
  setAllowPasswordAdminFallbackForTests(null);
  setAllowMemoryCacheInTest(false);
  fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("query1.finance.yahoo.com")) return chartResponse();
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchSpy);
  harness = await createSqliteHarness();
  env = createIntegrationEnv(harness);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  harness.close();
});

afterAll(() => {
  shutdownSqlite();
});

interface SyncResult {
  ticker: string;
  status: "synced" | "cached" | "failed";
  count?: number;
  lastSynced?: number;
}

interface SyncPayload {
  ok?: boolean;
  results?: SyncResult[];
  error?: string;
}

async function sync(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  ip = nextIp(),
): Promise<{ response: Response; payload: SyncPayload }> {
  const response = await worker.fetch(
    workerRequest("/api/sync-prices", { method: "POST", body, headers, ip }),
    env,
  );
  const payload = (await readJson(response)) as SyncPayload;
  return { response, payload };
}

function quotaRows(ip: string): { day: string; tickers: number }[] {
  return harness.all("SELECT day, tickers FROM sync_quota WHERE ip = ? ORDER BY day", ip);
}

describe("JST calendar-day quota", () => {
  it("keys the daily budget on the JST day, rolling over at 15:00 UTC (00:00 JST)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(JST_BEFORE_MIDNIGHT);
    const ip = "198.19.0.200";
    // Budget exhausted for JST 2026-12-27 (which is also the UTC date right now).
    harness.run("INSERT INTO sync_quota (ip, day, tickers) VALUES (?, ?, ?)", ip, "2026-12-27", SYNC_DAILY_TICKER_BUDGET);

    const blocked = await sync({ tickers: ["7203"] }, {}, ip);
    expect(blocked.response.status).toBe(429);
    expect(Object.keys(blocked.payload)).toEqual(["error"]);
    expect(blocked.payload.error).toContain("上限");
    expect(quotaRows(ip)).toEqual([{ day: "2026-12-27", tickers: SYNC_DAILY_TICKER_BUDGET }]);
    expect(harness.get("SELECT ticker FROM sync_logs WHERE ticker = ?", "7203")).toBeUndefined();

    // 15:00 UTC on 2026-12-27 is 00:00 JST on 2026-12-28: a new budget day even
    // though the UTC date is unchanged.
    vi.setSystemTime(JST_AFTER_MIDNIGHT);
    const allowed = await sync({ tickers: ["7203"] }, {}, ip);
    expect(allowed.response.status).toBe(200);
    expect(allowed.payload).toEqual({
      ok: true,
      results: [{ ticker: "7203", status: "synced", count: 2, lastSynced: Math.floor(JST_AFTER_MIDNIGHT.getTime() / 1000) }],
    });
    expect(quotaRows(ip)).toEqual([
      { day: "2026-12-27", tickers: SYNC_DAILY_TICKER_BUDGET },
      { day: "2026-12-28", tickers: 1 },
    ]);
    const series = harness.get<{ prices: string }>("SELECT prices FROM stock_series WHERE ticker = ?", "7203");
    expect(JSON.parse(series?.prices ?? "[]")).toEqual([
      { date: "2026-12-24", close: 100, volume: 1000 },
      { date: "2026-12-25", close: 110, volume: 1200 },
    ]);
  });
});

describe("budget boundary and idempotency", () => {
  it("admits a request that lands exactly on the budget and rejects the next one without charging it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(TRADING_TIME);
    const ip = "198.19.0.201";
    harness.run(
      "INSERT INTO sync_quota (ip, day, tickers) VALUES (?, ?, ?)",
      ip,
      "2026-12-28",
      SYNC_DAILY_TICKER_BUDGET - 2,
    );

    const atLimit = await sync({ tickers: ["7203", "6758"] }, {}, ip);
    expect(atLimit.response.status).toBe(200);
    expect(atLimit.payload.results?.map((r) => r.status)).toEqual(["synced", "synced"]);
    expect(quotaRows(ip)).toEqual([{ day: "2026-12-28", tickers: SYNC_DAILY_TICKER_BUDGET }]);

    const overLimit = await sync({ tickers: ["9984"] }, {}, ip);
    expect(overLimit.response.status).toBe(429);
    expect(Object.keys(overLimit.payload)).toEqual(["error"]);
    expect(quotaRows(ip)).toEqual([{ day: "2026-12-28", tickers: SYNC_DAILY_TICKER_BUDGET }]);
    expect(harness.get("SELECT ticker FROM sync_logs WHERE ticker = ?", "9984")).toBeUndefined();
  });

  it("charges each distinct ticker once, serves fresh tickers from cache without charging, and charges forced syncs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(TRADING_TIME);
    const ip = "198.19.0.202";

    const first = await sync({ tickers: ["7203", "6758", "7203"] }, {}, ip);
    expect(first.response.status).toBe(200);
    expect(first.payload.results?.map((r) => r.ticker)).toEqual(["7203", "6758"]);
    expect(first.payload.results?.every((r) => r.status === "synced")).toBe(true);
    expect(quotaRows(ip)).toEqual([{ day: "2026-12-28", tickers: 2 }]);
    const fetchCallsAfterFirst = fetchSpy.mock.calls.length;

    const repeat = await sync({ tickers: ["7203", "6758"] }, {}, ip);
    expect(repeat.response.status).toBe(200);
    expect(repeat.payload.results?.map((r) => r.status)).toEqual(["cached", "cached"]);
    expect(repeat.payload.results?.every((r) => r.lastSynced === Math.floor(TRADING_TIME.getTime() / 1000))).toBe(true);
    expect(fetchSpy.mock.calls.length).toBe(fetchCallsAfterFirst);
    expect(quotaRows(ip)).toEqual([{ day: "2026-12-28", tickers: 2 }]);

    const forcedAnonymous = await sync({ tickers: ["7203"], force: true }, {}, ip);
    expect(forcedAnonymous.response.status).toBe(401);
    expect(quotaRows(ip)).toEqual([{ day: "2026-12-28", tickers: 2 }]);

    seedUser(harness, { id: "sync-user", passwordHash: userPasswordHash, role: "user" });
    const forced = await sync(
      { tickers: ["7203"], force: true },
      { "x-auth-password": USER_PASSWORD },
      ip,
    );
    expect(forced.response.status).toBe(200);
    expect(forced.payload.results?.map((r) => r.status)).toEqual(["synced"]);
    expect(quotaRows(ip)).toEqual([{ day: "2026-12-28", tickers: 3 }]);
  });

  it("concurrent reservations never exceed the daily budget", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(TRADING_TIME);
    const ip = "198.19.0.203";
    harness.run(
      "INSERT INTO sync_quota (ip, day, tickers) VALUES (?, ?, ?)",
      ip,
      "2026-12-28",
      SYNC_DAILY_TICKER_BUDGET - 3,
    );

    const [a, b] = await Promise.all([
      sync({ tickers: ["7203", "6758"] }, {}, ip),
      sync({ tickers: ["9984", "8035"] }, {}, ip),
    ]);
    const statuses = [a.response.status, b.response.status].sort((x, y) => x - y);
    expect(statuses).toEqual([200, 429]);
    const rejected = a.response.status === 429 ? a : b;
    expect(Object.keys(rejected.payload)).toEqual(["error"]);
    const rows = quotaRows(ip);
    expect(rows).toHaveLength(1);
    expect(rows[0].tickers).toBe(SYNC_DAILY_TICKER_BUDGET - 1);
    expect(rows[0].tickers).toBeLessThanOrEqual(SYNC_DAILY_TICKER_BUDGET);
  });
});

describe("payload validation and failure handling", () => {
  it("rejects invalid ticker payloads with the {error} envelope before touching quota", async () => {
    const ip = "198.19.0.204";
    const cases: Array<{ body: Record<string, unknown>; message?: string }> = [
      { body: {}, message: TICKERS_ARRAY_REQUIRED_MESSAGE },
      { body: { tickers: "7203" }, message: TICKERS_ARRAY_REQUIRED_MESSAGE },
      { body: { tickers: [] }, message: TICKERS_ARRAY_EMPTY_MESSAGE },
      { body: { tickers: [7203] }, message: INVALID_TICKER_VALUE_MESSAGE },
      { body: { tickers: ["BAD TICKER!"] }, message: INVALID_TICKER_VALUE_MESSAGE },
      { body: { tickers: ["..."] }, message: INVALID_TICKER_VALUE_MESSAGE },
      {
        body: { tickers: Array.from({ length: MAX_SYNC_TICKERS_PER_REQUEST + 1 }, (_, i) => "T" + i) },
      },
    ];
    for (const c of cases) {
      const { response, payload } = await sync(c.body, {}, ip);
      expect(response.status, JSON.stringify(c.body)).toBe(400);
      expect(Object.keys(payload)).toEqual(["error"]);
      expect(typeof payload.error).toBe("string");
      if (c.message !== undefined) expect(payload.error).toBe(c.message);
    }
    expect(quotaRows(ip)).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("reports a failed fetch without caching it, backs off in memory, and does not re-charge quota", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(TRADING_TIME);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("upstream down", { status: 503 })),
    );
    const ip = "198.19.0.205";

    const first = await sync({ tickers: ["7203"] }, {}, ip);
    expect(first.response.status).toBe(200);
    expect(first.payload).toEqual({ ok: true, results: [{ ticker: "7203", status: "failed" }] });
    expect(quotaRows(ip)).toEqual([{ day: "2026-12-28", tickers: 1 }]);
    expect(harness.get("SELECT ticker FROM stock_series WHERE ticker = ?", "7203")).toBeUndefined();
    expect(harness.get("SELECT ticker FROM sync_logs WHERE ticker = ?", "7203")).toBeUndefined();

    // Retry inside the back-off window: still "failed", no fetch, no extra charge.
    const retry = await sync({ tickers: ["7203"] }, {}, ip);
    expect(retry.payload).toEqual({ ok: true, results: [{ ticker: "7203", status: "failed" }] });
    expect(quotaRows(ip)).toEqual([{ day: "2026-12-28", tickers: 1 }]);
  });
});
