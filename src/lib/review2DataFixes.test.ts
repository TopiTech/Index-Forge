import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isValidTicker } from "./apiContract";
import {
  clearScreenerUniverseClientCache,
  clearStockFundamentalsClientCache,
  fetchScreenerStocks,
  getCachedStockFundamentals,
  normalizeMarketOverview,
} from "./marketDataService";
import { buildChartData } from "./chartData";
import { allocateIntegerWeights } from "./weights";
import { formatDynamicIndustry, formatDynamicSector } from "./marketFormatter";
import { toSafeDownloadFileName } from "./downloadFileName";
import { calculateRiskMetrics } from "./analytics";
import {
  addWatchlistTickerDetailed,
  loadPortfolioPositions,
  sanitizeWatchlist,
  STORAGE_KEY_PORTFOLIO,
} from "./portfolioStorage";
import { normalizePathname, parseViewFromLocation } from "./navigation";
import { shouldShowTutorialOnLaunch } from "./tutorialStorage";

function makeStorage(initial: Record<string, string> = {}) {
  const backing = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => (backing.has(key) ? (backing.get(key) as string) : null),
    setItem: (key: string, value: string) => void backing.set(key, value),
    removeItem: (key: string) => void backing.delete(key),
    clear: () => void backing.clear(),
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  clearScreenerUniverseClientCache();
  clearStockFundamentalsClientCache();
});

afterEach(() => {
  clearScreenerUniverseClientCache();
  clearStockFundamentalsClientCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("L1: screener fallback rows carry demo provenance", () => {
  it("flags every static baseline row as demo on fetch failure and during cooldown", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );

    const fallback = await fetchScreenerStocks({});
    expect(fallback.length).toBeGreaterThan(0);
    expect(fallback.every((row) => row.isDemoData === true)).toBe(true);

    const duringCooldown = await fetchScreenerStocks({});
    expect(duringCooldown.length).toBeGreaterThan(0);
    expect(duringCooldown.every((row) => row.isDemoData === true)).toBe(true);
  });
});

describe("L2: unparseable news timestamps are dropped", () => {
  it("keeps valid timestamps and omits invalid ones", () => {
    const normalized = normalizeMarketOverview({
      indices: [{ symbol: "^N225", name: "日経225", price: 38000 }],
      news: [
        {
          id: "n1",
          title: "タイトル1",
          source: "source",
          publishedAt: "2026-01-01T00:00:00Z",
          publishedTimestamp: "not-a-date",
        },
        {
          id: "n2",
          title: "タイトル2",
          source: "source",
          publishedAt: "2026-01-01T00:00:00Z",
          publishedTimestamp: "2026-01-01T00:00:00Z",
        },
      ],
    });

    expect(normalized).not.toBeNull();
    expect(normalized?.news[0].publishedTimestamp).toBeUndefined();
    expect(normalized?.news[1].publishedTimestamp).toBe("2026-01-01T00:00:00Z");
  });
});

describe("L3: formatter maps ignore Object.prototype properties", () => {
  it("returns inherited property names verbatim instead of formatting them", () => {
    expect(formatDynamicSector("constructor")).toBe("constructor");
    expect(formatDynamicSector("__proto__")).toBe("__proto__");
    expect(formatDynamicIndustry("toString")).toBe("toString");
    expect(formatDynamicSector("Technology")).toBe("テクノロジー (Technology)");
    expect(formatDynamicIndustry("Semiconductors")).toBe("半導体 (Semiconductors)");
  });
});

describe("L4: benchmark forward-fill advances to the latest observation on or before each date", () => {
  it("uses a benchmark point between two custom dates", () => {
    const nikkei = [
      { date: "2026-01-01", close: 100 },
      { date: "2026-01-03", close: 110 },
    ];
    const custom = [
      { date: "2026-01-01", close: 10, value: 1000 },
      { date: "2026-01-04", close: 11, value: 1100 },
    ];

    const result = buildChartData(nikkei, custom, 1000);
    expect(result[0].nikkei).toBe(1000);
    expect(result[1].nikkei).toBe(1100);
  });
});

describe("L5: screener rows with invalid tickers are rejected", () => {
  it("drops empty and malformed tickers from a live response", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse([
          { ticker: "7203", name: "トヨタ", price: 3000 },
          { ticker: "bad ticker!", name: "不正", price: 100 },
          { ticker: "", name: "空", price: 100 },
        ]),
      ),
    );

    const rows = await fetchScreenerStocks({});
    expect(rows.map((row) => row.ticker)).toEqual(["7203"]);
    expect(rows.every((row) => isValidTicker(row.ticker))).toBe(true);
  });
});

describe("L6: fundamentals lookup consults the full screener snapshot", () => {
  it("resolves a row evicted from the bounded 500-entry cache", async () => {
    vi.stubGlobal("window", {});
    const rawRows = Array.from({ length: 510 }, (_, i) => ({
      ticker: `A${String(i).padStart(4, "0")}`,
      name: `Stock ${i}`,
      price: 100 + i,
    }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(rawRows)),
    );

    await fetchScreenerStocks({});

    const first = getCachedStockFundamentals("A0000");
    expect(first.price).toBe(100);
  });
});

describe("L7: allocateIntegerWeights handles overflowing magnitudes", () => {
  it("returns the requested total instead of falling back to one unit each", () => {
    const weights = allocateIntegerWeights([Number.MAX_VALUE, Number.MAX_VALUE], 100);
    expect(weights).toEqual([50, 50]);
    expect(weights.reduce((sum, value) => sum + value, 0)).toBe(100);
  });
});

describe("L8: download file names preserve their extension when clamped", () => {
  it("keeps .json/.csv and the total length budget", () => {
    const json = toSafeDownloadFileName(`${"x".repeat(200)}.json`);
    expect(json.endsWith(".json")).toBe(true);
    expect(Array.from(json).length).toBe(80);

    const csv = toSafeDownloadFileName(`${"x".repeat(200)}.csv`);
    expect(csv.endsWith(".csv")).toBe(true);
    expect(Array.from(csv).length).toBe(80);

    const noExtension = toSafeDownloadFileName("x".repeat(500));
    expect(Array.from(noExtension).length).toBe(80);
  });

  it("never splits a surrogate pair when clamping the base name", () => {
    const safe = toSafeDownloadFileName(`${"x".repeat(78)}😀.csv`);
    expect(safe.endsWith(".csv")).toBe(true);
    expect(Array.from(safe).length).toBeLessThanOrEqual(80);
    for (let i = 0; i < safe.length; i += 1) {
      const code = safe.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = safe.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
        i += 1;
      } else {
        expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
      }
    }
  });
});

describe("L12: risk metrics order parseable non-ISO dates chronologically", () => {
  it("computes beta = 1 when custom and benchmark have identical non-constant returns", () => {
    const custom = [
      { date: "2026-1-9", close: 100, value: 100 },
      { date: "2026-1-10", close: 110, value: 110 },
      { date: "2026-1-11", close: 132, value: 132 },
      { date: "2026-1-12", close: 118.8, value: 118.8 },
    ];
    const bench = [
      { date: "2026-1-9", close: 1000 },
      { date: "2026-1-10", close: 1100 },
      { date: "2026-1-11", close: 1320 },
      { date: "2026-1-12", close: 1188 },
    ];

    expect(calculateRiskMetrics(custom, bench).beta).toBe(1);
  });
});

describe("L13: portfolio storage rejects malformed tickers", () => {
  it("drops invalid tickers when sanitizing the watchlist and adding one", () => {
    vi.stubGlobal("localStorage", makeStorage());
    expect(sanitizeWatchlist(["nvda", "bad ticker!", "", "7203"])).toEqual(["NVDA", "7203"]);
    expect(addWatchlistTickerDetailed("bad ticker!")).toEqual({ ok: false, reason: "invalid" });
  });

  it("drops persisted positions whose ticker is invalid", () => {
    const storage = makeStorage({
      [STORAGE_KEY_PORTFOLIO]: JSON.stringify([
        {
          id: "pos-valid",
          ticker: "7203",
          name: "トヨタ自動車",
          shares: 100,
          averageCost: 2500,
        },
        {
          id: "pos-invalid",
          ticker: "bad ticker!",
          name: "不正",
          shares: 10,
          averageCost: 100,
        },
      ]),
    });
    vi.stubGlobal("localStorage", storage);

    const positions = loadPortfolioPositions();
    expect(positions.map((position) => position.ticker)).toEqual(["7203"]);
  });
});

describe("L16: navigation normalizes trailing slashes", () => {
  it("matches views and tutorial launch for paths ending with a slash", () => {
    expect(normalizePathname("/market/")).toBe("/market");
    expect(normalizePathname("/")).toBe("/");
    expect(parseViewFromLocation("/market/")).toBe("market");
    expect(parseViewFromLocation("/stock/7203/")).toBe("stock");
    expect(parseViewFromLocation("/tutorial/")).toBe("tutorial");

    vi.stubGlobal("window", {
      localStorage: makeStorage({ indexforge_tutorial_seen_v1: "true" }),
      location: { pathname: "/", search: "" },
    });
    expect(shouldShowTutorialOnLaunch({ pathname: "/tutorial/" })).toBe(true);
    expect(shouldShowTutorialOnLaunch({ pathname: "/market/" })).toBe(false);
  });
});
