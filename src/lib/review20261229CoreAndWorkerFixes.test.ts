import { afterEach, describe, expect, it, vi } from "vitest";
import { REDACTED_VALUE, redactLogText, sanitizeLogValue } from "./logger";
import { toSafeDownloadFileName } from "./downloadFileName";
import { downloadBlob } from "./downloadFile";
import { parseCsv } from "./csv";
import { normalizeWeights, sanitizeBasketForRequest } from "./indexEngine";
import { calculateSMA } from "./analytics";
import { resolveEventYear } from "./eventCalendar";
import { getTradingViewWebUrl, resolveTradingViewSymbol } from "./tradingView";
import { verifyAdminSecretCodeDetailed } from "../../worker/internal";
import worker from "../../worker/index";
import {
  adminSessionToken,
  createIntegrationEnv,
  createSqliteHarness,
} from "../test-helpers/sqliteD1";
import type { BasketItem } from "../types";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("2026-12-29 Core & Worker Review Fixes", () => {
  describe("logger secret redaction for compound keys", () => {
    it("redacts adminToken, newPassword, newSecretCode, and turnstileSecretKey in objects and JSON text", () => {
      const sanitized = sanitizeLogValue({
        role: "admin",
        adminToken: "live-admin-token-xyz",
        currentPassword: "old-password-123",
        newPassword: "new-password-456",
        currentSecretCode: "old-secret-code",
        newSecretCode: "new-secret-code",
        turnstileSecretKey: "cf-secret-key-abc",
        tokenCount: 3,
      }) as Record<string, unknown>;

      expect(sanitized.role).toBe("admin");
      expect(sanitized.adminToken).toBe(REDACTED_VALUE);
      expect(sanitized.currentPassword).toBe(REDACTED_VALUE);
      expect(sanitized.newPassword).toBe(REDACTED_VALUE);
      expect(sanitized.currentSecretCode).toBe(REDACTED_VALUE);
      expect(sanitized.newSecretCode).toBe(REDACTED_VALUE);
      expect(sanitized.turnstileSecretKey).toBe(REDACTED_VALUE);
      expect(sanitized.tokenCount).toBe(3);

      const jsonText = JSON.stringify({
        adminToken: "live-admin-token-xyz",
        newSecretCode: "my-secret-phrase",
        newPassword: "my-password-1234",
      });
      const redacted = redactLogText(jsonText);
      expect(redacted).not.toContain("live-admin-token-xyz");
      expect(redacted).not.toContain("my-secret-phrase");
      expect(redacted).not.toContain("my-password-1234");
    });
  });

  describe("downloadFileName sanitization", () => {
    it("neutralizes dot-only names, trailing dots/spaces, and Windows reserved device names", () => {
      expect(toSafeDownloadFileName(".")).toBe("download");
      expect(toSafeDownloadFileName("..")).toBe("download");
      expect(toSafeDownloadFileName("..json")).toBe("download");
      expect(toSafeDownloadFileName(".csv")).toBe("download");
      expect(toSafeDownloadFileName("CON")).toBe("_CON");
      expect(toSafeDownloadFileName("NUL.json")).toBe("_NUL.json");
      expect(toSafeDownloadFileName("lpt1.csv")).toBe("_lpt1.csv");
      expect(toSafeDownloadFileName("index...")).toBe("index");
      expect(toSafeDownloadFileName("my-index   .csv")).toBe("my-index.csv");
    });
  });

  describe("downloadBlob safety when document.body is null", () => {
    it("exits early without creating or leaking an object URL when document.body is null", () => {
      const createObjectURL = vi.fn(() => "blob:test");
      const revokeObjectURL = vi.fn();
      vi.stubGlobal("document", { body: null });
      vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });

      expect(() => downloadBlob(new Blob(["hello"]), "test.txt")).not.toThrow();
      expect(createObjectURL).not.toHaveBeenCalled();
    });
  });

  describe("CSV parser RFC 4180 handling", () => {
    it("treats mid-field quotes in unquoted cells as literals without swallowing commas", () => {
      const rows = parseCsv('7203,12"モニター,電機,50\n6758,12"A,14"B,50');
      expect(rows).toEqual([
        ["7203", '12"モニター', "電機", "50"],
        ["6758", '12"A', '14"B', "50"],
      ]);
    });

    it("rejects trailing characters immediately after a closing quote", () => {
      expect(() => parseCsv('"7203"abc,トヨタ,自動車,50')).toThrow(
        "CSVの引用符の後に不正な文字があります",
      );
    });
  });

  describe("indexEngine weight overflow and repair metadata", () => {
    it("prevents Infinity overflow in normalizeWeights for large finite weights", () => {
      const items: BasketItem[] = [
        { ticker: "7203", name: "Toyota", theme: "Auto", weight: 1e308 },
        { ticker: "6758", name: "Sony", theme: "Tech", weight: 1e308 },
      ];
      const normalized = normalizeWeights(items);
      expect(normalized[0].weight).toBeCloseTo(50, 5);
      expect(normalized[1].weight).toBeCloseTo(50, 5);
    });

    it("records repaired metadata for all-missing weights and syncs redistributed weights", () => {
      const allMissing = sanitizeBasketForRequest(
        [
          { ticker: "7203", name: "Toyota", theme: "Auto", weight: 0 },
          { ticker: "6758", name: "Sony", theme: "Tech", weight: 0 },
        ],
        { repairMissingWeights: true },
      );
      expect(allMissing.repaired).toEqual([
        { ticker: "7203", from: 0, to: 50 },
        { ticker: "6758", from: 0, to: 50 },
      ]);

      const partialMissing = sanitizeBasketForRequest(
        [
          { ticker: "7203", name: "Toyota", theme: "Auto", weight: 100 },
          { ticker: "6758", name: "Sony", theme: "Tech", weight: 0 },
        ],
        { repairMissingWeights: true },
      );
      const finalSony = partialMissing.basket.find((b) => b.ticker === "6758");
      expect(partialMissing.repaired).toHaveLength(1);
      expect(partialMissing.repaired[0].to).toBe(finalSony?.weight);
    });
  });

  describe("calculateSMA numerical stability", () => {
    it("recovers from overflow, avoids catastrophic cancellation, and normalizes -0 to 0", () => {
      const overflowRecovered = calculateSMA([1e308, 1e308, 100, 100], 2);
      expect(overflowRecovered).toEqual([null, null, 5e307, 100]);

      const cancellationSafe = calculateSMA([1e17, 100, 100], 2);
      expect(cancellationSafe[2]).toBe(100);

      const noNegZero = calculateSMA([-0.001, -0.001], 2);
      expect(Object.is(noNegZero[1], -0)).toBe(false);
      expect(noNegZero[1]).toBe(0);
    });
  });

  describe("resolveEventYear invalid Date handling", () => {
    it("returns null instead of throwing RangeError on Invalid Date", () => {
      expect(resolveEventYear(1, 15, new Date(Number.NaN))).toBeNull();
    });
  });

  describe("tradingView symbol and URL normalization", () => {
    it("handles full-width tickers, US share classes, empty exchange suffixes, and empty TSE codes", () => {
      expect(resolveTradingViewSymbol("７２０３")).toEqual({
        symbol: "TSE:7203",
        isSupported: true,
      });
      expect(resolveTradingViewSymbol("BRK.B")).toEqual({
        symbol: "BRK.B",
        isSupported: true,
      });
      expect(resolveTradingViewSymbol("TSE:")).toEqual({
        symbol: null,
        isSupported: false,
      });
      expect(getTradingViewWebUrl("TSE:")).toBe("https://jp.tradingview.com/");
      expect(getTradingViewWebUrl("---", "PRIME")).toBe("https://jp.tradingview.com/");
    });
  });

  describe("Worker security and admin session contract", () => {
    it("rejects oversized admin secret code before hashing", async () => {
      const harness = await createSqliteHarness();
      const env = createIntegrationEnv(harness);
      const oversized = "a".repeat(101);
      const res = await verifyAdminSecretCodeDetailed(env, oversized, true);
      expect(res).toEqual({ valid: false });
      harness.close();
    });

    it("accepts x-admin-session alone for admin index creation and stock mutations", async () => {
      const harness = await createSqliteHarness();
      const env = createIntegrationEnv(harness);
      const ctx = {
        waitUntil: vi.fn(),
        passThroughOnException: vi.fn(),
      } as unknown as Parameters<typeof worker.fetch>[2];

      const rawToken = await adminSessionToken(env);

      // Create a new index with ONLY x-admin-session (no x-auth-password)
      const createRes = await worker.fetch(
        new Request("http://localhost/api/indices", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-admin-session": rawToken,
          },
          body: JSON.stringify({
            id: "idx-session-only-test",
            name: "Session Only Index",
            description: "Created with admin session header only",
            baseValue: 1000,
            basket: [{ ticker: "7203", name: "Toyota", theme: "Auto", weight: 100 }],
          }),
        }),
        env,
        ctx,
      );
      expect(createRes.status).toBe(200);

      // Add a stock with ONLY x-admin-session
      const addStockRes = await worker.fetch(
        new Request("http://localhost/api/indices/stock", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-admin-session": rawToken,
          },
          body: JSON.stringify({
            indexId: "idx-session-only-test",
            stock: { ticker: "6758", name: "Sony", theme: "Tech", weight: 50 },
          }),
        }),
        env,
        ctx,
      );
      expect(addStockRes.status).toBe(200);

      // Delete a stock with ONLY x-admin-session
      const delStockRes = await worker.fetch(
        new Request(
          "http://localhost/api/indices/stock?indexId=idx-session-only-test&ticker=6758",
          {
            method: "DELETE",
            headers: {
              "x-admin-session": rawToken,
            },
          },
        ),
        env,
        ctx,
      );
      expect(delStockRes.status).toBe(200);
      harness.close();
    });
  });
});
