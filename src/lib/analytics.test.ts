import { describe, it, expect } from "vitest";
import { calculateSMA, calculateRiskMetrics, calculateStockDetails, roundSafe } from "./analytics";
import type { BasketItem, PricePoint, StockSeries } from "../types";

describe("analytics library", () => {
  describe("calculateSMA", () => {
    it("correctly calculates 3-period SMA", () => {
      const data = [10, 20, 30, 40, 50];
      const sma = calculateSMA(data, 3);
      expect(sma).toEqual([null, null, 20, 30, 40]);
    });

    it("handles window larger than data length", () => {
      const data = [10, 20];
      const sma = calculateSMA(data, 5);
      expect(sma).toEqual([null, null]);
    });

    it("handles invalid window <= 0 or empty array", () => {
      expect(calculateSMA([10, 20], 0)).toEqual([null, null]);
      expect(calculateSMA([], 5)).toEqual([]);
    });

    it("returns null for windows containing NaN (does not propagate NaN)", () => {
      const data = [10, 20, NaN, 40, 50, 60];
      const sma = calculateSMA(data, 3);
      // Windows containing NaN should be null, not NaN
      expect(sma).toEqual([null, null, null, null, null, 50]);
    });

    it("returns null for windows containing Infinity", () => {
      const data = [10, 20, Infinity, 40, 50, 60];
      const sma = calculateSMA(data, 3);
      expect(sma).toEqual([null, null, null, null, null, 50]);
    });

    it("recovers after NaN passes out of window", () => {
      const data = [10, 20, 30, NaN, 50, 60, 70];
      const sma = calculateSMA(data, 3);
      // First valid window is [10,20,30] = 20
      // Then windows with NaN are null
      // After NaN passes: [50,60,70] = 60
      expect(sma).toEqual([null, null, 20, null, null, null, 60]);
    });
  });

  describe("calculateRiskMetrics", () => {
    it("computes risk metrics correctly for sample series", () => {
      const custom: PricePoint[] = [
        { date: "2026-01-01", close: 1000, value: 1000 },
        { date: "2026-01-02", close: 1020, value: 1020 },
        { date: "2026-01-03", close: 1010, value: 1010 },
        { date: "2026-01-04", close: 1050, value: 1050 },
      ];
      const bench: PricePoint[] = [
        { date: "2026-01-01", close: 38000 },
        { date: "2026-01-02", close: 38380 },
        { date: "2026-01-03", close: 38000 },
        { date: "2026-01-04", close: 38760 },
      ];

      const metrics = calculateRiskMetrics(custom, bench);
      expect(metrics.maxDrawdown).toBeGreaterThanOrEqual(0);
      expect(metrics.winRate).toBeGreaterThan(0);
      expect(typeof metrics.beta).toBe("number");
      expect(typeof metrics.annualVolatility).toBe("number");
    });

    it("returns safe default metrics for empty or single-point series", () => {
      const metrics = calculateRiskMetrics([], []);
      expect(metrics.annualReturn).toBe(0);
      expect(metrics.annualVolatility).toBe(0);
      expect(metrics.sharpeRatio).toBe(0);
      expect(metrics.maxDrawdown).toBe(0);
      expect(metrics.beta).toBeNull();
    });

    it("handles negative returns and down markets correctly", () => {
      const custom: PricePoint[] = [
        { date: "2026-01-01", close: 1000, value: 1000 },
        { date: "2026-01-02", close: 900, value: 900 },
        { date: "2026-01-03", close: 800, value: 800 },
      ];
      const bench: PricePoint[] = [
        { date: "2026-01-01", close: 38000 },
        { date: "2026-01-02", close: 36000 },
        { date: "2026-01-03", close: 34000 },
      ];
      const metrics = calculateRiskMetrics(custom, bench);
      expect(metrics.annualReturn).toBeLessThan(0);
      expect(metrics.maxDrawdown).toBe(20);
      expect(metrics.winRate).toBe(0);
      expect(metrics.worstDay).toBeLessThan(0);
    });

    it("ignores corrupted non-positive points and prevents false 100% MDD", () => {
      const customWithZero: PricePoint[] = [
        { date: "2026-01-01", close: 1000, value: 1000 },
        { date: "2026-01-02", close: 0, value: 0 }, // corrupted point
        { date: "2026-01-03", close: 950, value: 950 },
      ];
      const bench: PricePoint[] = [
        { date: "2026-01-01", close: 38000 },
        { date: "2026-01-02", close: 38000 },
        { date: "2026-01-03", close: 38000 },
      ];
      const metrics = calculateRiskMetrics(customWithZero, bench);
      // MDD should be based on valid positive points (1000 to 950 = 5%), not 100% from 0
      expect(metrics.maxDrawdown).toBe(5);
      expect(metrics.beta).toBeNull();
      expect(Number.isFinite(metrics.sharpeRatio)).toBe(true);
    });

    it("ensures all returned metrics are finite numbers for flat series", () => {
      const flatCustom: PricePoint[] = [
        { date: "2026-01-01", close: 1000, value: 1000 },
        { date: "2026-01-02", close: 1000, value: 1000 },
        { date: "2026-01-03", close: 1000, value: 1000 },
      ];
      const flatBench: PricePoint[] = [
        { date: "2026-01-01", close: 38000 },
        { date: "2026-01-02", close: 38000 },
        { date: "2026-01-03", close: 38000 },
      ];
      const metrics = calculateRiskMetrics(flatCustom, flatBench);
      expect(Number.isFinite(metrics.annualReturn)).toBe(true);
      expect(Number.isFinite(metrics.annualVolatility)).toBe(true);
      expect(Number.isFinite(metrics.sharpeRatio)).toBe(true);
      expect(Number.isFinite(metrics.maxDrawdown)).toBe(true);
      expect(metrics.beta).toBeNull();
      expect(Number.isFinite(metrics.winRate)).toBe(true);
      expect(Number.isFinite(metrics.bestDay)).toBe(true);
      expect(Number.isFinite(metrics.worstDay)).toBe(true);
    });

    it("does not propagate NaN from corrupted data points into risk metrics", () => {
      const corruptedCustom: PricePoint[] = [
        { date: "2026-01-01", close: 1000, value: 1000 },
        { date: "2026-01-02", close: NaN, value: NaN }, // corrupted point
        { date: "2026-01-03", close: 1050, value: 1050 },
        { date: "2026-01-04", close: 1100, value: 1100 },
      ];
      const bench: PricePoint[] = [
        { date: "2026-01-01", close: 38000 },
        { date: "2026-01-02", close: 38000 },
        { date: "2026-01-03", close: 38000 },
        { date: "2026-01-04", close: 38000 },
      ];
      const metrics = calculateRiskMetrics(corruptedCustom, bench);
      // All metrics must be finite, not NaN
      expect(Number.isFinite(metrics.annualReturn)).toBe(true);
      expect(Number.isFinite(metrics.annualVolatility)).toBe(true);
      expect(Number.isFinite(metrics.sharpeRatio)).toBe(true);
      expect(Number.isFinite(metrics.maxDrawdown)).toBe(true);
      expect(metrics.beta).toBeNull();
    });

    it("safely handles total wipeout scenarios (totalReturn <= -100%) without NaN", () => {
      const wipeoutCustom: PricePoint[] = [
        { date: "2026-01-01", close: 1000, value: 1000 },
        { date: "2026-01-02", close: 0.01, value: 0.01 },
      ];
      const bench: PricePoint[] = [
        { date: "2026-01-01", close: 38000 },
        { date: "2026-01-02", close: 38000 },
      ];
      const metrics = calculateRiskMetrics(wipeoutCustom, bench);
      expect(metrics.annualReturn).toBeLessThanOrEqual(-99);
      expect(Number.isFinite(metrics.annualReturn)).toBe(true);
      expect(metrics.maxDrawdown).toBeGreaterThanOrEqual(99.9);
    });

    it("sorts dates and ignores invalid points before calculating metrics", () => {
      const metrics = calculateRiskMetrics(
        [
          { date: "2026-01-03", close: 120, value: 120 },
          { date: "2026-01-02", close: 0, value: 0 },
          { date: "2026-01-01", close: 100, value: 100 },
          { date: "2026-01-01", close: 105, value: 105 },
        ],
        [
          { date: "2026-01-03", close: 39000 },
          { date: "2026-01-01", close: 38000 },
          { date: "2026-01-02", close: Number.NaN },
        ],
      );

      expect(metrics.annualReturn).toBeGreaterThan(0);
      expect(Number.isFinite(metrics.annualVolatility)).toBe(true);
      expect(metrics.beta).toBeNull();
    });
  });

  describe("calculateStockDetails", () => {
    it("computes stock changes, contributions, and sparklines", () => {
      const basket: BasketItem[] = [
        { ticker: "7203", name: "トヨタ", weight: 50, theme: "自動車" },
        { ticker: "9984", name: "ソフトバンクG", weight: 50, theme: "AI" },
      ];
      const universe: StockSeries[] = [
        {
          ticker: "7203",
          name: "トヨタ",
          theme: "自動車",
          sector: "Auto",
          latestPrice: 2800,
          series: [
            { date: "2026-01-01", close: 2700 },
            { date: "2026-01-02", close: 2800 },
          ],
        },
        {
          ticker: "9984",
          name: "ソフトバンクG",
          theme: "AI",
          sector: "Tech",
          latestPrice: 8500,
          series: [
            { date: "2026-01-01", close: 8600 },
            { date: "2026-01-02", close: 8500 },
          ],
        },
      ];

      const details = calculateStockDetails(basket, universe, 1000, [
        { date: "2026-01-01", close: 1000, value: 1000 },
        { date: "2026-01-02", close: 1010, value: 1010 },
      ]);

      expect(details).toHaveLength(2);
      const toyota = details.find((d) => d.ticker === "7203")!;
      expect(toyota.change).toBe(100);
      expect(toyota.changePct).toBeCloseTo(3.7, 1);
      expect(toyota.contributionPt).toBeGreaterThan(0);
      expect(toyota.sparkline).toEqual([2700, 2800]);
    });

    it("uses the latest chronological valid stock prices", () => {
      const details = calculateStockDetails(
        [{ ticker: "7203", name: "トヨタ", weight: 100, theme: "自動車" }],
        [
          {
            ticker: "7203",
            name: "トヨタ",
            theme: "自動車",
            sector: "Auto",
            latestPrice: 0,
            series: [
              { date: "2026-01-02", close: 110 },
              { date: "2026-01-03", close: 0 },
              { date: "2026-01-01", close: 100 },
            ],
          },
        ],
        1000,
        [
          { date: "2026-01-02", close: 1100, value: 1100 },
          { date: "2026-01-01", close: 1000, value: 1000 },
        ],
      );

      expect(details[0].currentPrice).toBe(110);
      expect(details[0].previousPrice).toBe(100);
      expect(details[0].change).toBe(10);
      expect(details[0].contributionPt).toBe(100);
      expect(details[0].sparkline).toEqual([100, 110]);
    });

    it("measures each stock on the index date axis instead of its own last two points", () => {
      // 7203 did not print a price on 2026-01-03: the index carries its
      // 2026-01-02 close forward. Its own last two points (100 -> 110) are
      // therefore not the move applied to the index on 2026-01-03; using them
      // credited the previous session's gain to the newest date.
      const details = calculateStockDetails(
        [{ ticker: "7203", name: "トヨタ", weight: 100, theme: "自動車" }],
        [
          {
            ticker: "7203",
            name: "トヨタ",
            theme: "自動車",
            sector: "Auto",
            latestPrice: 110,
            series: [
              { date: "2026-01-01", close: 100 },
              { date: "2026-01-02", close: 110 },
            ],
          },
        ],
        1000,
        [
          { date: "2026-01-02", close: 1100, value: 1100 },
          { date: "2026-01-03", close: 1100, value: 1100 },
        ],
      );

      expect(details[0].currentPrice).toBe(110);
      expect(details[0].previousPrice).toBe(110);
      expect(details[0].change).toBe(0);
      expect(details[0].changePct).toBe(0);
      expect(details[0].contributionPt).toBe(0);
    });

    it("matches stock details case-insensitively for legacy basket tickers", () => {
      const details = calculateStockDetails(
        [{ ticker: "aapl", name: "Apple", weight: 100, theme: "Tech" }],
        [
          {
            ticker: "AAPL",
            name: "Apple",
            theme: "Tech",
            sector: "Technology",
            latestPrice: 110,
            series: [
              { date: "2026-01-01", close: 100 },
              { date: "2026-01-02", close: 110 },
            ],
          },
        ],
        1000,
        [
          { date: "2026-01-01", close: 1000, value: 1000 },
          { date: "2026-01-02", close: 1100, value: 1100 },
        ],
      );

      expect(details[0].currentPrice).toBe(110);
      expect(details[0].changePct).toBe(10);
      expect(details[0].sparkline).toEqual([100, 110]);
    });

    it("propagates isDemoData for unanchored tickers and explicit stock.isDemoData", () => {
      const details = calculateStockDetails(
        [
          { ticker: "7203", name: "トヨタ", weight: 30, theme: "自動車" },
          { ticker: "UNKNOWN_TICKER_999", name: "Unknown Co", weight: 35, theme: "Tech" },
          { ticker: "CUSTOM_DEMO", name: "Demo Co", weight: 35, theme: "AI" },
        ],
        [
          {
            ticker: "7203",
            name: "トヨタ",
            theme: "自動車",
            sector: "Auto",
            latestPrice: 2800,
            series: [
              { date: "2026-01-01", close: 2700 },
              { date: "2026-01-02", close: 2800 },
            ],
          },
          {
            ticker: "CUSTOM_DEMO",
            name: "Demo Co",
            theme: "AI",
            sector: "Tech",
            latestPrice: 500,
            series: [
              { date: "2026-01-01", close: 490 },
              { date: "2026-01-02", close: 500 },
            ],
            isDemoData: true,
          },
        ],
      );

      const toyota = details.find((d) => d.ticker === "7203");
      const unknown = details.find((d) => d.ticker === "UNKNOWN_TICKER_999");
      const demo = details.find((d) => d.ticker === "CUSTOM_DEMO");

      expect(toyota?.isDemoData).toBeUndefined();
      expect(unknown?.isDemoData).toBe(true);
      expect(demo?.isDemoData).toBe(true);
    });

    it("does not flag unanchored tickers (e.g. 3103 Unitika, 3350 Metaplanet) as demo data when actual stock price data is available", () => {
      const details = calculateStockDetails(
        [
          { ticker: "3103", name: "ユニチカ", weight: 50, theme: "繊維" },
          { ticker: "3350", name: "メタプラネット", weight: 50, theme: "情報" },
        ],
        [
          {
            ticker: "3103",
            name: "ユニチカ",
            theme: "繊維",
            sector: "Textile",
            latestPrice: 1331,
            series: [
              { date: "2026-01-01", close: 1320 },
              { date: "2026-01-02", close: 1331 },
            ],
          },
          {
            ticker: "3350",
            name: "メタプラネット",
            theme: "情報",
            sector: "Information",
            latestPrice: 267,
            series: [
              { date: "2026-01-01", close: 275 },
              { date: "2026-01-02", close: 267 },
            ],
          },
        ],
      );

      const unitika = details.find((d) => d.ticker === "3103");
      const metaplanet = details.find((d) => d.ticker === "3350");

      expect(unitika?.isDemoData).toBeUndefined();
      expect(metaplanet?.isDemoData).toBeUndefined();
      expect(unitika?.currentPrice).toBe(1331);
      expect(metaplanet?.currentPrice).toBe(267);
    });

    it("preserves contributionPct for micro-fluctuation stocks where contributionPt is below 0.005pt", () => {
      // Setup a low-value index where rawContributionPt < 0.005pt but contributionPct >= 0.005%
      const basket: BasketItem[] = [
        { ticker: "MICRO_STOCK", name: "Micro Corp", weight: 50, theme: "Tech" },
        { ticker: "STABLE_STOCK", name: "Stable Corp", weight: 50, theme: "Finance" },
      ];
      const stockUniverse: StockSeries[] = [
        {
          ticker: "MICRO_STOCK",
          name: "Micro Corp",
          theme: "Tech",
          sector: "Tech",
          latestPrice: 100.08,
          series: [
            { date: "2026-01-01", close: 100 },
            { date: "2026-01-02", close: 100.08 },
          ],
        },
        {
          ticker: "STABLE_STOCK",
          name: "Stable Corp",
          theme: "Finance",
          sector: "Finance",
          latestPrice: 100,
          series: [
            { date: "2026-01-01", close: 100 },
            { date: "2026-01-02", close: 100 },
          ],
        },
      ];
      const customSeries: PricePoint[] = [
        { date: "2026-01-01", close: 10 },
        { date: "2026-01-02", close: 10.004 },
      ];

      const details = calculateStockDetails(basket, stockUniverse, 10, customSeries);
      const microStock = details.find((d) => d.ticker === "MICRO_STOCK");

      expect(microStock).toBeDefined();
      // changePct is 0.08%
      expect(microStock?.changePct).toBe(0.08);
      // rawContributionPt is (0.08/100) * 0.5 * 10 = 0.004pt, which rounds to 0pt (< 0.005pt)
      expect(microStock?.contributionPt).toBe(0);
      // contributionPct is calculated from rawContributionPt / prevIndexVal: (0.004 / 10) * 100 = 0.04%
      // and must not be dropped to 0% due to contributionPt rounding
      expect(microStock?.contributionPct).toBe(0.04);
    });

    it("safely handles non-finite prices, weights, and baseValue without producing NaN or -0", () => {
      const details = calculateStockDetails(
        [
          { ticker: "NAN_STOCK", name: "NaN Corp", weight: NaN, theme: "Tech" },
          { ticker: "ZERO_STOCK", name: "Zero Corp", weight: 0, theme: "Finance" },
        ],
        [
          {
            ticker: "NAN_STOCK",
            name: "NaN Corp",
            theme: "Tech",
            sector: "Tech",
            latestPrice: NaN,
            series: [],
          },
          {
            ticker: "ZERO_STOCK",
            name: "Zero Corp",
            theme: "Finance",
            sector: "Finance",
            latestPrice: 0,
            series: [],
          },
        ],
        NaN,
        [],
      );

      for (const item of details) {
        expect(Number.isFinite(item.weight)).toBe(true);
        expect(item.weight).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(item.change)).toBe(true);
        expect(Number.isFinite(item.changePct)).toBe(true);
        expect(Number.isFinite(item.contributionPt)).toBe(true);
        expect(Number.isFinite(item.contributionPct)).toBe(true);
        expect(Object.is(item.change, -0)).toBe(false);
        expect(Object.is(item.changePct, -0)).toBe(false);
        expect(Object.is(item.contributionPt, -0)).toBe(false);
        expect(Object.is(item.contributionPct, -0)).toBe(false);
      }
    });
  });

  describe("roundSafe", () => {
    it("handles standard rounding, negative numbers, -0 normalization and non-finite inputs", () => {
      expect(roundSafe(12.3456, 2)).toBe(12.35);
      expect(roundSafe(-0.0001, 2)).toBe(0);
      expect(Object.is(roundSafe(-0.0001, 2), -0)).toBe(false);
      expect(roundSafe(NaN, 2, 0)).toBe(0);
      expect(roundSafe(Infinity, 2, -1)).toBe(-1);
      expect(roundSafe(-Infinity, 2, 0)).toBe(0);
      expect(roundSafe(100, 0)).toBe(100);
    });

    it("clamps out-of-range or non-finite decimals instead of throwing RangeError", () => {
      expect(() => roundSafe(1.2345, 101)).not.toThrow();
      expect(roundSafe(1.2345, 101)).toBe(1.2345);
      expect(roundSafe(1.2345, -3)).toBe(1);
      expect(roundSafe(1.5, 2.9)).toBe(1.5);
      expect(roundSafe(1.6, Number.NaN)).toBe(2);
      expect(roundSafe(1.6, Number.POSITIVE_INFINITY)).toBe(2);
      expect(roundSafe(Number.MAX_VALUE, 2)).toBe(Number.MAX_VALUE);
    });
  });
});

