/**
 * /api/calculate against real SQL: weighted-index arithmetic and 2-decimal
 * rounding, weight re-normalisation, legacy stock_prices fallback, malformed
 * and non-positive series entries, date ordering across month/year boundaries
 * (calendar-date strings preserved verbatim), payload-size boundary, and the
 * in-memory cache contract (hit, bypass, cross-key isolation, invalidation).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import worker from "../index";
import {
  MAX_REQUEST_BODY_SIZE,
  clearAuthCache,
  clearMemoryCache,
  clearMemoryRateLimits,
  hashPassword,
  resetPasswordTableEnsured,
  setAllowMemoryCacheInTest,
  setAllowPasswordAdminFallbackForTests,
} from "../internal-impl";
import { MAX_BASKET_ITEMS } from "../../src/lib/apiContract";
import {
  createIntegrationEnv,
  createSqliteHarness,
  readJson,
  seedStockSeries,
  seedUser,
  shutdownSqlite,
  workerRequest,
  type SqliteHarness,
} from "../../src/test-helpers/sqliteD1";
import type { Env } from "../internal";

const USER_PASSWORD = "calc-user-password-2026";

let harness: SqliteHarness;
let env: Env;
let userPasswordHash: string;
let ipCounter = 0;

function nextIp(): string {
  ipCounter += 1;
  return "198.18.0." + ipCounter;
}

beforeEach(async () => {
  clearAuthCache();
  clearMemoryCache();
  clearMemoryRateLimits();
  resetPasswordTableEnsured();
  setAllowPasswordAdminFallbackForTests(null);
  setAllowMemoryCacheInTest(false);
  harness = await createSqliteHarness();
  env = createIntegrationEnv(harness);
});

afterEach(() => {
  harness.close();
});

afterAll(() => {
  shutdownSqlite();
});

interface CalcPoint {
  date: string;
  value: number;
  close: number;
}

interface CalcResponse {
  ok: boolean;
  baseValue: number;
  basket: Array<{ ticker: string; name: string; theme: string; weight: number }>;
  series: CalcPoint[];
  stockUniverse: Array<{
    ticker: string;
    name: string;
    theme: string;
    sector: string;
    latestPrice: number;
    series: Array<{ date: string; close: number }>;
  }>;
  latest: CalcPoint | null;
  syncStatus: { total: number; found: number };
}

async function calculate(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  ip = nextIp(),
): Promise<{ response: Response; payload: CalcResponse }> {
  const response = await worker.fetch(
    workerRequest("/api/calculate", { method: "POST", body, headers, ip }),
    env,
  );
  const payload = (await readJson(response)) as unknown as CalcResponse;
  return { response, payload };
}

function calcItem(ticker: string, weight: number, name = "Stock " + ticker, theme = "sector") {
  return { ticker, name, theme, weight };
}

/** Independent re-implementation of the documented weighted formula. */
function expectedClose(
  base: number,
  rows: Array<{ weight: number; basePrice: number; price: number }>,
): number {
  const totalWeight = rows.reduce((sum, row) => sum + row.weight, 0);
  const relative = rows.reduce(
    (sum, row) => sum + (row.price / row.basePrice) * (row.weight / totalWeight),
    0,
  );
  return Number((base * relative).toFixed(2));
}

describe("weighted index arithmetic and money rounding", () => {
  it("computes the weighted value for each date and rounds to 2 decimals", async () => {
    seedStockSeries(harness, "7203", [
      { date: "2026-01-05", close: 2850 },
      { date: "2026-01-06", close: 2900 },
    ]);
    seedStockSeries(harness, "6758", [
      { date: "2026-01-05", close: 3000 },
      { date: "2026-01-06", close: 3100 },
    ]);

    const { response, payload } = await calculate({
      baseValue: 1000,
      basket: [calcItem("7203", 60), calcItem("6758", 40)],
    });
    expect(response.status).toBe(200);
    expect(Object.keys(payload).sort()).toEqual([
      "baseValue",
      "basket",
      "latest",
      "ok",
      "series",
      "stockUniverse",
      "syncStatus",
    ]);

    const day2 = expectedClose(1000, [
      { weight: 60, basePrice: 2850, price: 2900 },
      { weight: 40, basePrice: 3000, price: 3100 },
    ]);
    expect(day2).toBe(1023.86);
    expect(payload.series).toEqual([
      { date: "2026-01-05", value: 1000, close: 1000 },
      { date: "2026-01-06", value: 1023.86, close: 1023.86 },
    ]);
    expect(payload.latest).toEqual({ date: "2026-01-06", value: 1023.86, close: 1023.86 });
    expect(payload.baseValue).toBe(1000);
    expect(payload.basket).toEqual([
      { ticker: "7203", name: "Stock 7203", theme: "sector", weight: 60 },
      { ticker: "6758", name: "Stock 6758", theme: "sector", weight: 40 },
    ]);
    expect(payload.syncStatus).toEqual({ total: 2, found: 2 });
    expect(payload.stockUniverse).toEqual([
      {
        ticker: "7203",
        name: "Stock 7203",
        theme: "sector",
        sector: "Unknown",
        latestPrice: 2900,
        series: [
          { date: "2026-01-05", close: 2850 },
          { date: "2026-01-06", close: 2900 },
        ],
      },
      {
        ticker: "6758",
        name: "Stock 6758",
        theme: "sector",
        sector: "Unknown",
        latestPrice: 3100,
        series: [
          { date: "2026-01-05", close: 3000 },
          { date: "2026-01-06", close: 3100 },
        ],
      },
    ]);
    for (const point of payload.series) {
      expect(Number.isFinite(point.value)).toBe(true);
      expect(Number(point.value.toFixed(2))).toBe(point.value);
      expect(point.close).toBe(point.value);
    }
  });

  it("normalises weights that do not sum to 100, including repeating decimals", async () => {
    seedStockSeries(harness, "A1", [
      { date: "2026-02-02", close: 200 },
      { date: "2026-02-03", close: 250 },
    ]);
    seedStockSeries(harness, "B2", [
      { date: "2026-02-02", close: 400 },
      { date: "2026-02-03", close: 500 },
    ]);
    seedStockSeries(harness, "C3", [
      { date: "2026-02-02", close: 100 },
      { date: "2026-02-03", close: 130 },
    ]);

    // 1 : 2 sums to 3 (not 100): equal ratios must still give exactly base.
    const simple = await calculate({
      baseValue: 1000,
      basket: [calcItem("A1", 1), calcItem("B2", 2)],
    });
    expect(simple.response.status).toBe(200);
    expect(simple.payload.series).toEqual([
      { date: "2026-02-02", value: 1000, close: 1000 },
      { date: "2026-02-03", value: 1250, close: 1250 },
    ]);

    // 33.33 / 33.33 / 33.34 with repeating relative changes.
    const { payload } = await calculate({
      baseValue: 100,
      basket: [calcItem("A1", 33.33), calcItem("B2", 33.33), calcItem("C3", 33.34)],
    });
    const expectedDay2 = expectedClose(100, [
      { weight: 33.33, basePrice: 200, price: 250 },
      { weight: 33.33, basePrice: 400, price: 500 },
      { weight: 33.34, basePrice: 100, price: 130 },
    ]);
    expect(payload.series[1]).toEqual({
      date: "2026-02-03",
      value: expectedDay2,
      close: expectedDay2,
    });
    // 0.3333*1.25 + 0.3333*1.25 + 0.3334*1.3 ≈ 1.26667 → 126.67
    expect(expectedDay2).toBe(126.67);
    expect(payload.series[0].value).toBe(100);
  });

  it("accepts the exact base-value boundaries and rejects values outside them", async () => {
    seedStockSeries(harness, "7203", [{ date: "2026-03-02", close: 1000 }]);

    const atMax = await calculate({ baseValue: 1_000_000, basket: [calcItem("7203", 100)] });
    expect(atMax.response.status).toBe(200);
    expect(atMax.payload.series[0].value).toBe(1_000_000);

    const minimum = await calculate({ baseValue: 0.01, basket: [calcItem("7203", 100)] });
    expect(minimum.response.status).toBe(200);
    expect(minimum.payload.series[0].value).toBe(0.01);

    for (const baseValue of [0, -1, 1_000_000.01, 1e308, "1000", null, true]) {
      const { response, payload } = await calculate({ baseValue, basket: [calcItem("7203", 100)] });
      expect(response.status, JSON.stringify(baseValue)).toBe(400);
      expect(Object.keys(payload)).toEqual(["error"]);
      expect(typeof (payload as unknown as { error: unknown }).error).toBe("string");
    }
  });

  it("keeps the unrounded source price series out of the index values and handles a single constituent", async () => {
    seedStockSeries(harness, "SINGLE", [{ date: "2026-04-01", close: 0.1 }]);
    const { payload } = await calculate({ baseValue: 3, basket: [calcItem("SINGLE", 1)] });
    // 3 * (0.1 / 0.1) = 3 exactly: no floating-point drift leaks into storage.
    expect(payload.series).toEqual([{ date: "2026-04-01", value: 3, close: 3 }]);
  });
});

describe("data source fallbacks and dirty rows", () => {
  it("falls back to the legacy stock_prices table and merges both sources", async () => {
    seedStockSeries(harness, "7203", [
      { date: "2026-05-01", close: 1000 },
      { date: "2026-05-02", close: 1100 },
    ]);
    harness.run("INSERT INTO stock_prices (ticker, date, price) VALUES (?, ?, ?)", "9984", "2026-05-01", 500);
    harness.run("INSERT INTO stock_prices (ticker, date, price) VALUES (?, ?, ?)", "9984", "2026-05-02", 600);

    const { response, payload } = await calculate({
      baseValue: 100,
      basket: [calcItem("7203", 50), calcItem("9984", 50)],
    });
    expect(response.status).toBe(200);
    expect(payload.syncStatus).toEqual({ total: 2, found: 2 });
    // 7203 +10% and 9984 +20% at equal weights → +15%.
    expect(payload.series).toEqual([
      { date: "2026-05-01", value: 100, close: 100 },
      { date: "2026-05-02", value: 115, close: 115 },
    ]);
    const legacy = payload.stockUniverse.find((stock) => stock.ticker === "9984");
    expect(legacy?.latestPrice).toBe(600);
  });

  it("drops malformed and non-positive stored points, and returns an empty series when nothing is usable", async () => {
    harness.run(
      "INSERT INTO stock_series (ticker, prices, updated_at) VALUES (?, ?, ?)",
      "DIRTY",
      JSON.stringify([
        { date: "2026-06-01", close: 100 },
        { date: "2026-06-01", close: 120 },
        { date: "2026-06-02", close: 0 },
        { date: "2026-06-02", close: -5 },
        { date: "2026-06-03", close: null },
        { date: "2026-02-30", close: 99 },
        { date: "not-a-date", close: 99 },
        "garbage",
      ]),
      1_700_000_000,
    );
    harness.run(
      "INSERT INTO stock_series (ticker, prices, updated_at) VALUES (?, ?, ?)",
      "BROKEN",
      "{not valid json",
      1_700_000_000,
    );

    const dirty = await calculate({ baseValue: 100, basket: [calcItem("DIRTY", 100)] });
    expect(dirty.response.status).toBe(200);
    // Duplicate date keeps the last valid entry; invalid dates/closes are dropped.
    expect(dirty.payload.series).toEqual([{ date: "2026-06-01", value: 100, close: 100 }]);
    expect(dirty.payload.stockUniverse[0].series).toEqual([{ date: "2026-06-01", close: 120 }]);

    const broken = await calculate({ baseValue: 100, basket: [calcItem("BROKEN", 100)] });
    expect(broken.response.status).toBe(200);
    expect(broken.payload.series).toEqual([]);
    expect(broken.payload.latest).toBeNull();
    expect(broken.payload.syncStatus).toEqual({ total: 1, found: 0 });
  });

  it("orders dates as calendar strings across month and year boundaries without shifting them", async () => {
    seedStockSeries(harness, "TZ1", [
      { date: "2026-01-01", close: 110 },
      { date: "2025-12-31", close: 100 },
      { date: "2026-02-28", close: 120 },
      { date: "2024-02-29", close: 90 },
    ]);
    const { payload } = await calculate({ baseValue: 100, basket: [calcItem("TZ1", 100)] });
    expect(payload.series.map((point) => point.date)).toEqual([
      "2024-02-29",
      "2025-12-31",
      "2026-01-01",
      "2026-02-28",
    ]);
    // 2024-02-29 is the earliest print and anchors the base ratio to 100.
    expect(payload.series[0]).toEqual({ date: "2024-02-29", value: 100, close: 100 });
    expect(payload.series[3]).toEqual({
      date: "2026-02-28",
      value: expectedClose(100, [{ weight: 100, basePrice: 90, price: 120 }]),
      close: expectedClose(100, [{ weight: 100, basePrice: 90, price: 120 }]),
    });
  });
});

describe("basket contract at calculate time", () => {
  it("requires theme for calculate, rejects duplicates, and enforces the basket-size boundary", async () => {
    const missingTheme = await calculate({
      baseValue: 1000,
      basket: [{ ticker: "7203", name: "Toyota", weight: 100 }],
    });
    expect(missingTheme.response.status).toBe(400);
    expect(Object.keys(missingTheme.payload as unknown as Record<string, unknown>)).toEqual(["error"]);

    const duplicate = await calculate({
      baseValue: 1000,
      basket: [calcItem("7203", 50), calcItem("7203", 50)],
    });
    expect(duplicate.response.status).toBe(400);
    expect((duplicate.payload as unknown as { error: string }).error).toContain("Duplicate");

    const tickers = Array.from({ length: MAX_BASKET_ITEMS + 1 }, (_, i) => "C" + String(i).padStart(3, "0"));
    const tooMany = await calculate({ baseValue: 1000, basket: tickers.map((t) => calcItem(t, 1)) });
    expect(tooMany.response.status).toBe(400);
    expect((tooMany.payload as unknown as { error: string }).error).toContain(String(MAX_BASKET_ITEMS));

    const atMax = await calculate({ baseValue: 1000, basket: tickers.slice(0, MAX_BASKET_ITEMS).map((t) => calcItem(t, 1)) });
    expect(atMax.response.status).toBe(200);
    expect(atMax.payload.syncStatus.total).toBe(MAX_BASKET_ITEMS);
    expect(atMax.payload.syncStatus.found).toBe(0);
    expect(atMax.payload.series).toEqual([]);
  });

  it("normalizes a full-width ticker in the basket exactly like the UI path", async () => {
    seedStockSeries(harness, "7203", [{ date: "2026-07-01", close: 2000 }]);
    const { response, payload } = await calculate({
      baseValue: 1000,
      basket: [calcItem("７２０３", 100)],
    });
    expect(response.status).toBe(200);
    expect(payload.basket[0].ticker).toBe("7203");
    expect(payload.syncStatus).toEqual({ total: 1, found: 1 });
    expect(payload.series).toEqual([{ date: "2026-07-01", value: 1000, close: 1000 }]);
  });
});

describe("calculation cache behaviour", () => {
  it("serves an identical request from cache, bypasses it on no-cache, and never caches an empty series", async () => {
    seedStockSeries(harness, "7203", [{ date: "2026-08-03", close: 1000 }]);
    const body = { baseValue: 1000, basket: [calcItem("7203", 100)] };

    // Caching is off by default in the test runtime: no HIT header.
    const uncachedFirst = await calculate(body);
    expect(uncachedFirst.response.headers.get("x-cache")).toBeNull();

    setAllowMemoryCacheInTest(true);
    // A fresh key: the first computation is a miss, the identical repeat is a HIT.
    const cachedBody = { ...body, baseValue: 321 };
    const first = await calculate(cachedBody);
    expect(first.response.status).toBe(200);
    expect(first.response.headers.get("x-cache")).toBeNull();

    const second = await calculate(cachedBody);
    expect(second.response.headers.get("x-cache")).toBe("HIT");
    expect(second.payload).toEqual(first.payload);

    const bypassCacheControl = await calculate(cachedBody, { "cache-control": "no-cache" });
    expect(bypassCacheControl.response.headers.get("x-cache")).toBeNull();
    const bypassPragma = await calculate(cachedBody, { pragma: "no-cache" });
    expect(bypassPragma.response.headers.get("x-cache")).toBeNull();

    // A different baseValue is a different cache key.
    const otherBase = await calculate({ ...body, baseValue: 500 });
    expect(otherBase.response.headers.get("x-cache")).toBeNull();
    expect(otherBase.payload.series[0].value).toBe(500);

    // Saving an index clears the calc cache so stale prices are not served.
    userPasswordHash = await hashPassword(USER_PASSWORD);
    seedUser(harness, { id: "calc-user", passwordHash: userPasswordHash, role: "user" });
    const saved = await worker.fetch(
      workerRequest("/api/indices", {
        method: "POST",
        body: {
          id: "cache-bust",
          name: "Cache Bust",
          password: USER_PASSWORD,
          basket: [calcItem("7203", 100)],
        },
        ip: nextIp(),
      }),
      env,
    );
    expect(saved.status).toBe(200);
    const afterSave = await calculate(cachedBody);
    expect(afterSave.response.headers.get("x-cache")).toBeNull();
    // ...and the recomputed value is cached again for the following identical call.
    expect((await calculate(cachedBody)).response.headers.get("x-cache")).toBe("HIT");

    // An empty series is never cached: data appearing later is observed.
    const emptyBody = { baseValue: 1000, basket: [calcItem("LATE", 100)] };
    const emptyFirst = await calculate(emptyBody);
    expect(emptyFirst.payload.series).toEqual([]);
    const emptySecond = await calculate(emptyBody);
    expect(emptySecond.response.headers.get("x-cache")).toBeNull();
    seedStockSeries(harness, "LATE", [{ date: "2026-08-04", close: 500 }]);
    const afterData = await calculate(emptyBody);
    expect(afterData.payload.series).toEqual([{ date: "2026-08-04", value: 1000, close: 1000 }]);
  });

  it("a request body exactly at 1MB is accepted for parsing while one byte over is 413", async () => {
    const body = JSON.stringify({ baseValue: 1000, basket: [calcItem("7203", 100)] });
    const padded = body + " ".repeat(MAX_REQUEST_BODY_SIZE - body.length);
    expect(padded.length).toBe(MAX_REQUEST_BODY_SIZE);

    const atLimit = await worker.fetch(
      workerRequest("/api/calculate", { method: "POST", rawBody: padded, ip: nextIp() }),
      env,
    );
    expect(atLimit.status).toBe(200);

    const overLimit = await worker.fetch(
      workerRequest("/api/calculate", { method: "POST", rawBody: padded + " ", ip: nextIp() }),
      env,
    );
    expect(overLimit.status).toBe(413);
  });
});
