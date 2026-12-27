import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../worker/index";
import { parseActiveFlag, parseJsonBody } from "../../worker/internal-impl";
import { clearAuthCache, hashPassword, resetPasswordTableEnsured } from "../../worker/internal";
import { createStubWorkerEnv } from "../test-helpers/env";
import {
  savePortfolioPositions,
  saveWatchlist,
  loadPortfolioPositions,
  loadWatchlist,
  createPortfolioPosition,
} from "./portfolioStorage";
import { getTradingViewWebUrl } from "./tradingView";
import { normalizeTicker } from "./yahooSymbol";
import { generateFallbackStockUniverse } from "../hooks/useSimulation";
import { clampSyncProgress } from "../components/PerformanceChart";

/**
 * Regression tests for the 2026-12-28 exhaustive review ledger.
 * Each case pins one root-cause fix at a consumer-visible boundary.
 */

beforeEach(() => {
  clearAuthCache();
  resetPasswordTableEnsured();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("W-F2: parseJsonBody requires an application/json content type", () => {
  it("rejects text/plain bodies with 415 before parsing", async () => {
    const req = new Request("http://localhost/api/sync-prices", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ tickers: ["7203"] }),
    });
    const parsed = await parseJsonBody(req);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.response.status).toBe(415);
    }
  });

  it("rejects a missing content type", async () => {
    const req = new Request("http://localhost/api/sync-prices", {
      method: "POST",
      body: JSON.stringify({ tickers: ["7203"] }),
    });
    const parsed = await parseJsonBody(req);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.response.status).toBe(415);
    }
  });

  it("accepts application/json with a charset parameter", async () => {
    const req = new Request("http://localhost/api/sync-prices", {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ tickers: ["7203"] }),
    });
    const parsed = await parseJsonBody(req);
    expect(parsed.ok).toBe(true);
  });

  it("sync-prices driven by a simple cross-site request is refused", async () => {
    const env = createStubWorkerEnv();
    const res = await worker.fetch(
      new Request("http://localhost/api/sync-prices", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ tickers: ["7203"] }),
      }),
      env as never,
    );
    expect(res.status).toBe(415);
  });
});

describe("W-F3: parseActiveFlag accepts only the documented enum", () => {
  it("maps the documented forms", () => {
    expect(parseActiveFlag(true)).toBe(true);
    expect(parseActiveFlag(false)).toBe(false);
    expect(parseActiveFlag(1)).toBe(true);
    expect(parseActiveFlag(0)).toBe(false);
    expect(parseActiveFlag("1")).toBe(true);
    expect(parseActiveFlag("true")).toBe(true);
    expect(parseActiveFlag("0")).toBe(false);
    expect(parseActiveFlag("/false")).toBe(null);
  });

  it("rejects objects, arrays and arbitrary strings instead of activating", () => {
    expect(parseActiveFlag({})).toBe(null);
    expect(parseActiveFlag([])).toBe(null);
    expect(parseActiveFlag("yes")).toBe(null);
    expect(parseActiveFlag(2)).toBe(null);
    expect(parseActiveFlag(null)).toBe(null);
    expect(parseActiveFlag(undefined)).toBe(null);
  });
});

describe("W-F1: master password rotation requires the current password", () => {
  it("returns 400 when currentPassword is omitted", async () => {
    const masterHash = await hashPassword("current-admin-secret-123");
    const mockDb = {
      prepare: (sql: string) => {
        const stmt = {
          bind: () => stmt,
          all: async () => {
            if (sql.includes("FROM access_passwords WHERE id = 'admin-master'")) {
              return {
                results: [
                  {
                    id: "admin-master",
                    name: "マスター管理者",
                    role: "admin",
                    is_active: 1,
                    password_hash: masterHash,
                  },
                ],
              };
            }
            return { results: [] };
          },
          run: async () => ({ success: true, meta: { changes: 1 } }),
          first: async () => null,
        };
        return stmt;
      },
      batch: async () => [],
    };
    const env = {
      DB: mockDb,
      ADMIN_PASSWORD: "current-admin-secret-123",
    };
    const res = await worker.fetch(
      new Request("http://localhost/api/admin/admin-password", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-auth-password": "current-admin-secret-123",
        },
        body: JSON.stringify({ newPassword: "BrandNewSecurePassword456!" }),
      }),
      env as never,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("現在の管理者パスワード");
  });
});

describe("L-F5: TradingView URL builder encodes path segments", () => {
  it("encodes slashes and traversal in colon symbols", () => {
    const url = getTradingViewWebUrl("TSE:7203/../../x");
    expect(url).not.toContain("/../../");
    expect(url).toContain("%2F");
  });

  it("keeps ordinary symbols readable", () => {
    expect(getTradingViewWebUrl("7203")).toBe("https://jp.tradingview.com/symbols/TSE-7203/");
    expect(getTradingViewWebUrl("AAPL", "US")).toBe("https://jp.tradingview.com/symbols/AAPL/");
  });
});

describe("L-F3: canonical ticker normalization", () => {
  it("folds full-width digits to the same key as half-width", () => {
    expect(normalizeTicker("７２０３")).toBe("7203");
    expect(normalizeTicker(" ７２０３．Ｔ ")).toBe("7203.T");
  });
});

describe("L-F6: portfolio saves sanitize through the load boundary", () => {
  function stubStorage() {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    });
    return store;
  }

  it("reports failure and drops nothing valid when a row is corrupt", () => {
    stubStorage();
    const good = createPortfolioPosition({
      ticker: "7203",
      name: "トヨタ自動車",
      shares: 10,
      averageCost: 2500,
    });
    const corrupt = { ...good, id: "corrupt-1", shares: Number.NaN };
    const ok = savePortfolioPositions([good, corrupt] as never);
    expect(ok).toBe(false);
    const loaded = loadPortfolioPositions();
    expect(loaded.some((p) => p.id === good.id)).toBe(true);
    expect(loaded.some((p) => p.id === "corrupt-1")).toBe(false);
  });

  it("returns true and persists a fully valid list", () => {
    stubStorage();
    const good = createPortfolioPosition({
      ticker: "7203",
      name: "トヨタ自動車",
      shares: 10,
      averageCost: 2500,
    });
    expect(savePortfolioPositions([good])).toBe(true);
    expect(loadPortfolioPositions().some((p) => p.id === good.id)).toBe(true);
  });

  it("watchlist save drops invalid entries and reports failure", () => {
    stubStorage();
    expect(saveWatchlist(["7203", "", "9984"])).toBe(false);
    expect(loadWatchlist()).toEqual(["7203", "9984"]);
  });
});

describe("L-F7: demo series dates are unique JST calendar days", () => {
  it("emits strictly increasing unique dates", () => {
    const [series] = generateFallbackStockUniverse(
      [{ ticker: "7203", name: "トヨタ自動車", weight: 100, theme: "自動車" }],
      180,
    );
    const dates = series.series.map((p) => p.date);
    expect(new Set(dates).size).toBe(dates.length);
    const sorted = [...dates].sort();
    expect(dates).toEqual(sorted);
  });
});

describe("U-F7: sync progress clamp", () => {
  it("clamps out-of-range and non-finite values", () => {
    expect(clampSyncProgress(150)).toBe(100);
    expect(clampSyncProgress(-5)).toBe(0);
    expect(clampSyncProgress(Number.NaN)).toBe(0);
    expect(clampSyncProgress(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampSyncProgress(42.5)).toBe(42.5);
  });
});
