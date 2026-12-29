import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../worker/index";
import {
  fetchLiveStockFundamentals,
  formatTickerPrice,
  getYahooCrumb,
  resetYahooCrumbCache,
  type Env,
} from "../../worker/internal";
import { createStubWorkerEnv } from "../test-helpers/env";
import { downsampleLTTB } from "./chartData";
import { formatUsdWithJpyEstimate } from "./currency";
import { redistributeWeightsExact } from "./indexEngine";
import { calculateDiversificationScore } from "./indexSerialization";
import { createTreemapLayout } from "./treemap";

beforeEach(() => {
  resetYahooCrumbCache();
  vi.restoreAllMocks();
});

afterEach(() => {
  resetYahooCrumbCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("weight / geometry allocation avoids overflow to Infinity", () => {
  it("redistributeWeightsExact keeps the 100% total when weights sum to Infinity", () => {
    const items = [
      { ticker: "A", weight: 1e308 },
      { ticker: "B", weight: 1e308 },
      { ticker: "C", weight: 1 },
    ];
    const out = redistributeWeightsExact(items, 2);
    const sum = out.reduce((acc, item) => acc + item.weight, 0);
    expect(sum).toBeCloseTo(100, 6);
    expect(out.every((item) => item.weight > 0)).toBe(true);
    expect(out[0].weight).toBeCloseTo(out[1].weight, 1);
    expect(out[2].weight).toBe(0.01);
  });

  it("redistributeWeightsExact still spreads a large remainder across every entry", () => {
    const items = Array.from({ length: 26 }, (_, index) => ({
      ticker: "T" + index,
      weight: index < 2 ? 1e308 : index === 2 ? 1 : 0,
    }));
    const out = redistributeWeightsExact(items, 4);
    expect(out.reduce((acc, item) => acc + item.weight, 0)).toBeCloseTo(100, 6);
    expect(out.every((item) => item.weight > 0)).toBe(true);
  });

  it("redistributeWeightsExact leaves normal proportional weights unchanged", () => {
    const out = redistributeWeightsExact(
      [{ ticker: "A", weight: 1 }, { ticker: "B", weight: 1 }, { ticker: "C", weight: 1 }],
      2,
    );
    expect(out.map((item) => item.weight)).toEqual([33.34, 33.33, 33.33]);
  });

  it("createTreemapLayout preserves tile area when values overflow their sum", () => {
    const layout = createTreemapLayout([
      { key: "a", value: 1e308 },
      { key: "b", value: 1e308 },
      { key: "c", value: 1 },
    ]);
    const area = layout.reduce((acc, tile) => acc + tile.width * tile.height, 0);
    expect(area).toBeCloseTo(1, 6);
    const byKey = new Map(layout.map((tile) => [tile.key, tile]));
    expect(byKey.get("a")!.width * byKey.get("a")!.height).toBeCloseTo(0.5, 3);
    expect(byKey.get("b")!.width * byKey.get("b")!.height).toBeCloseTo(0.5, 3);
    expect(byKey.get("c")!.value).toBeGreaterThan(0);
    expect([byKey.get("c")!.x, byKey.get("c")!.width, byKey.get("c")!.height].every(Number.isFinite)).toBe(true);
  });

  it("calculateDiversificationScore treats equal huge weights as two constituents", () => {
    const score = calculateDiversificationScore([1e308, 1e308]);
    expect(score.hhi).toBe(5000);
    expect(score.effectiveConstituentCount).toBe(2);
    expect(score.level).toBe("CONCENTRATED");
  });
});

describe("currency and ticker formatting boundary values", () => {
  it("formatUsdWithJpyEstimate omits a non-finite yen estimate instead of printing infinity", () => {
    const text = formatUsdWithJpyEstimate(1e308, 155);
    expect(text).not.toContain("∞");
    expect(text).not.toContain("Infinity");
    expect(text.startsWith("$100,")).toBe(true);
  });

  it("formatUsdWithJpyEstimate keeps the normal estimate", () => {
    expect(formatUsdWithJpyEstimate(229.28, 155)).toBe(
      "$229.28 (約" + Math.round(229.28 * 155).toLocaleString("ja-JP") + "円)",
    );
  });

  it("formatTickerPrice never renders negative zero", () => {
    expect(formatTickerPrice(-0)).toBe("0.00");
    expect(formatTickerPrice(-0, 4)).toBe("0.0000");
    expect(formatTickerPrice(1234.5)).toBe("1,234.50");
    expect(formatTickerPrice(Number.NaN)).toBe("0.00");
  });

  it("downsampleLTTB ignores a non-finite threshold budget instead of collapsing the series", () => {
    const data = Array.from({ length: 500 }, (_, index) => ({ date: String(index), value: index }));
    const out = downsampleLTTB(data, Number.NaN);
    expect(out.length).toBe(200);
    expect(out[0]).toBe(data[0]);
    expect(out[out.length - 1]).toBe(data[data.length - 1]);
  });
});

describe("snapshot D1 cache freshness", () => {
  const CACHED_PAYLOAD = {
    snapshot: {
      symbol: "^GSPC",
      label: "S&P 500 (米国)",
      current: 11111,
      change: 1,
      changePct: 0.01,
      updatedAt: "2026-12-27 09:00:00",
      description: "S&P 500",
    },
    series: [
      { date: "2026-12-26", close: 11110 },
      { date: "2026-12-27", close: 11111 },
    ],
  };
  const YAHOO_CHART = {
    chart: {
      result: [
        {
          timestamp: [1766880000, 1766966400],
          indicators: { quote: [{ close: [20000, 20100], volume: [1000, 2000] }] },
        },
      ],
    },
  };

  function createCacheDb(cachedAtSec: number) {
    const statement = {
      bind: vi.fn(() => statement),
      all: vi.fn(async () => ({
        results: [{ data: JSON.stringify(CACHED_PAYLOAD), cached_at: cachedAtSec }],
      })),
      run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
    };
    return {
      prepare: vi.fn(() => statement),
      batch: vi.fn(async () => []),
    };
  }

  function stubYahooFetch() {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("finance.yahoo.com")) {
        return new Response(JSON.stringify(YAHOO_CHART), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("refetches when cached_at is far in the future instead of pinning the stale row", async () => {
    const cachedAt = Math.floor(Date.now() / 1000) + 3600;
    const fetchMock = stubYahooFetch();
    const env = createStubWorkerEnv({ DB: createCacheDb(cachedAt) });

    const res = await worker.fetch(
      new Request("http://localhost/api/snapshot?symbol=^GSPC"),
      env as Env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { snapshot: { current: number } };
    expect(fetchMock).toHaveBeenCalled();
    expect(body.snapshot.current).toBe(20100);
  });

  it("still serves a cache row within the tolerated clock skew", async () => {
    const cachedAt = Math.floor(Date.now() / 1000) + 60;
    const fetchMock = stubYahooFetch();
    const env = createStubWorkerEnv({ DB: createCacheDb(cachedAt) });

    const res = await worker.fetch(
      new Request("http://localhost/api/snapshot?symbol=^GSPC"),
      env as Env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { snapshot: { current: number } };
    expect(fetchMock).not.toHaveBeenCalled();
    expect(body.snapshot.current).toBe(11111);
  });
});

describe("fundamentals D1 fallback sanitizes stored price rows", () => {
  it("sorts stored rows and ignores an invalid tail instead of dropping the live price", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Offline")));
    const prices = JSON.stringify([
      { date: "2026-10-14", close: 1.0842 },
      { date: "2026-10-16", close: null },
      { date: "2026-10-13", close: 1.0801 },
      { date: "2026-10-15", close: 0 },
      { date: "2026-10-17", close: -1 },
    ]);
    const db = {
      prepare: (sql: string) => {
        const statement = {
          bind: () => statement,
          first: async () => (sql.includes("FROM stock_series") ? { prices } : null),
          all: async () => ({ results: [] }),
          run: async () => ({ success: true, meta: { changes: 1 } }),
        };
        return statement;
      },
      batch: async () => [],
    };
    const env = createStubWorkerEnv({ DB: db });

    const data = await fetchLiveStockFundamentals("EURUSD=X", env as Env);
    expect(data.price).toBe(1.0842);
    expect(data.previousClose).toBe(1.0801);
    expect(data.change).toBe(0.0041);
    expect(data.sparkline).toEqual([1.0801, 1.0842]);
    expect(data.isDemoData).not.toBe(true);
  });
});

describe("getYahooCrumb single-flight exchange", () => {
  function stubDeferredFetch() {
    let releaseFc: ((response: Response) => void) | null = null;
    let fcCalls = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("https://fc.yahoo.com")) {
        fcCalls += 1;
        if (fcCalls === 1) {
          return new Promise<Response>((resolve) => {
            releaseFc = resolve;
          });
        }
        return Promise.resolve(
          new Response(null, { status: 302, headers: { "set-cookie": "A3=xyz; Path=/" } }),
        );
      }
      if (url.includes("getcrumb")) {
        return Promise.resolve(new Response("crumb_SINGLEFLIGHT_123", { status: 200 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    return {
      fetchMock,
      release: () => {
        releaseFc?.(new Response(null, { status: 302, headers: { "set-cookie": "A3=xyz; Path=/" } }));
      },
    };
  }

  it("runs one upstream exchange for concurrent callers", async () => {
    const { fetchMock, release } = stubDeferredFetch();
    const first = getYahooCrumb();
    const second = getYahooCrumb();
    const third = getYahooCrumb();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    release();

    const results = await Promise.all([first, second, third]);
    for (const result of results) {
      expect(result?.crumb).toBe("crumb_SINGLEFLIGHT_123");
    }
    // fc.yahoo.com once + getcrumb once, instead of three full exchanges.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a waiting caller returns at its own deadline without cancelling the shared exchange", async () => {
    const { fetchMock, release } = stubDeferredFetch();
    const pending = getYahooCrumb();
    const timedOut = await getYahooCrumb(false, Date.now() + 15);
    expect(timedOut).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    release();
    await expect(pending).resolves.toEqual({
      crumb: "crumb_SINGLEFLIGHT_123",
      cookie: "A3=xyz",
    });
  });

  it("an exchange started before a reset does not repopulate the cache", async () => {
    const { fetchMock, release } = stubDeferredFetch();
    const inFlight = getYahooCrumb();
    resetYahooCrumbCache();
    release();
    await expect(inFlight).resolves.toEqual({
      crumb: "crumb_SINGLEFLIGHT_123",
      cookie: "A3=xyz",
    });

    // The stale exchange did not cache its crumb, so the next call fetches again.
    const next = await getYahooCrumb();
    expect(next?.crumb).toBe("crumb_SINGLEFLIGHT_123");
    expect(fetchMock.mock.calls.filter((call) => String(call[0]).startsWith("https://fc.yahoo.com")).length).toBe(2);
  });
});
