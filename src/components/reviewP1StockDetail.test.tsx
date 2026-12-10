// @vitest-environment jsdom
/**
 * UI-1 P1-06: a failed fetch must be announced as such instead of claiming
 * that the displayed cached values are "latest data", and must offer a retry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { StockQuoteFundamentals } from "../lib/marketDataService";

const { fetchStockFundamentals, getCachedStockFundamentals } = vi.hoisted(() => ({
  fetchStockFundamentals: vi.fn(),
  getCachedStockFundamentals: vi.fn(),
}));

vi.mock("../lib/marketDataService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/marketDataService")>();
  return { ...actual, fetchStockFundamentals, getCachedStockFundamentals };
});
vi.mock("../lib/theme", () => ({ useTheme: () => ({ theme: "dark", toggleTheme: vi.fn() }) }));
vi.mock("../contexts/FreshnessContext", () => ({ useRegisterFreshness: vi.fn() }));
vi.mock("./StockTechnicalChart", () => ({ StockTechnicalChart: () => null }));

import { StockDetailPage } from "./StockDetailPage";

function quote(): StockQuoteFundamentals {
  return {
    ticker: "7203",
    name: "トヨタ",
    theme: "自動車",
    sector: "製造",
    market: "PRIME",
    price: 2800,
    change: 10,
    changePercent: 0.4,
    volume: 1000,
    previousClose: 2790,
    dayHigh: 2820,
    dayLow: 2780,
    yearHigh: 3200,
    yearLow: 2000,
    marketCap: 1000000,
    per: 12,
    pbr: 1,
    dividendYield: 2,
    roe: 8,
    equityRatio: 50,
    eps: 200,
    dps: 40,
    sparkline: [2700, 2800],
    technicalSignal: "NEUTRAL",
    historicalFinances: [],
  } as StockQuoteFundamentals;
}

beforeEach(() => {
  vi.clearAllMocks();
  getCachedStockFundamentals.mockImplementation(() => quote());
});
afterEach(() => cleanup());

describe("StockDetailPage fetch failure (P1-06)", () => {
  it("announces a failed refresh and lets the user retry", async () => {
    fetchStockFundamentals.mockRejectedValueOnce(new Error("offline"));
    fetchStockFundamentals.mockResolvedValue(quote());

    render(<StockDetailPage ticker="7203" onNavigate={vi.fn()} />);
    await waitFor(() => expect(fetchStockFundamentals).toHaveBeenCalledTimes(1));

    expect(screen.getByRole("status").textContent).toContain("取得失敗（前回データを表示中）");
    expect(screen.getByRole("status").textContent).not.toContain("最新データを表示中");
    expect(screen.getByRole("alert").textContent).toContain("最新値を取得できませんでした");

    const retry = screen.getByRole("button", { name: "再試行" });
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(fetchStockFundamentals).toHaveBeenCalledTimes(2);
    expect(fetchStockFundamentals.mock.calls[1]?.[1]).toBe(true);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("最新データを表示中"));
  });

  it("preserves 4-decimal FX pip precision in the hero price for non-JPY FX pairs like EURUSD=X", async () => {
    const fxQuote: StockQuoteFundamentals = {
      ...quote(),
      ticker: "EURUSD=X",
      name: "ユーロ / 米ドル",
      market: "FX",
      price: 1.0842,
      change: 0.0042,
      changePercent: 0.39,
      previousClose: 1.08,
      dayHigh: 1.086,
      dayLow: 1.079,
      yearHigh: 1.12,
      yearLow: 1.05,
    };
    getCachedStockFundamentals.mockReturnValue(fxQuote);
    fetchStockFundamentals.mockResolvedValue(fxQuote);

    render(<StockDetailPage ticker="EURUSD=X" onNavigate={vi.fn()} />);
    await waitFor(() => expect(fetchStockFundamentals).toHaveBeenCalledTimes(1));

    expect(screen.getByText(/\$1\.0842/)).toBeTruthy();
    expect(screen.getByText(/\+\$0\.0042/)).toBeTruthy();

    cleanup();
    const usQuote: StockQuoteFundamentals = {
      ...quote(),
      ticker: "AAPL",
      name: "Apple Inc.",
      market: "US",
      price: 229,
      change: 1.5,
      changePercent: 0.66,
      previousClose: 227.5,
    };
    getCachedStockFundamentals.mockReturnValue(usQuote);
    fetchStockFundamentals.mockResolvedValue(usQuote);

    render(<StockDetailPage ticker="AAPL" onNavigate={vi.fn()} />);
    await waitFor(() => expect(fetchStockFundamentals).toHaveBeenCalledTimes(2));

    expect(document.querySelector(".stock-hero-price")?.textContent).toContain("$229.00");
  });
});
