import { describe, it, expect } from "vitest";
import {
  serializeIndexToJson,
  deserializeIndexFromJson,
  serializeBasketToCsv,
  deserializeBasketFromCsv,
  serializePortfolioToCsv,
  deserializePortfolioFromCsv,
  calculateDiversificationScore,
  parseNumericValue,
} from "./indexSerialization";
import type { CustomIndex } from "../data/indices";
import type { PortfolioPosition } from "./portfolioStorage";

describe("indexSerialization", () => {
  const sampleIndex: CustomIndex = {
    id: "sample-semi",
    name: "半導体厳選指数",
    description: "テスト用独自指数",
    baseValue: 1000,
    basket: [
      { ticker: "8035", name: "東京エレクトロン", theme: "製造装置", weight: 60 },
      { ticker: "6857", name: "アドバンテスト", theme: "検査装置", weight: 40 },
    ],
  };

  it("serializes and deserializes CustomIndex JSON losslessly", () => {
    const json = serializeIndexToJson(sampleIndex);
    expect(json).toContain("半導体厳選指数");
    expect(json).toContain("8035");

    const result = deserializeIndexFromJson(json);
    expect(result.ok).toBe(true);
    expect(result.data).toBeDefined();
    expect(result.data?.name).toBe("半導体厳選指数");
    expect(result.data?.basket.length).toBe(2);
    expect(result.data?.basket[0].ticker).toBe("8035");
    expect(result.data?.basket[0].weight).toBe(60);
  });

  it("rejects invalid JSON inputs with friendly error messages", () => {
    expect(deserializeIndexFromJson("").ok).toBe(false);
    expect(deserializeIndexFromJson("invalid json{").ok).toBe(false);
    expect(deserializeIndexFromJson(JSON.stringify({ name: "" })).ok).toBe(false);
    expect(deserializeIndexFromJson(JSON.stringify({ name: "テスト", basket: [] })).ok).toBe(false);
  });

  it("generates unique, collision-resistant fallback IDs when imported id is invalid or missing", () => {
    const rawPayload = {
      name: "Fallback ID Index",
      baseValue: 1000,
      basket: [{ ticker: "7203", name: "トヨタ自動車", theme: "自動車", weight: 100 }],
    };
    const res1 = deserializeIndexFromJson(JSON.stringify(rawPayload));
    const res2 = deserializeIndexFromJson(JSON.stringify(rawPayload));

    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);
    expect(res1.data?.id).toMatch(/^custom-\d+-[a-f0-9]+$/);
    expect(res2.data?.id).toMatch(/^custom-\d+-[a-f0-9]+$/);
    expect(res1.data?.id).not.toBe(res2.data?.id);
    expect(res1.data!.id.length).toBeLessThanOrEqual(100);
  });

  it("serializes and deserializes basket CSV", () => {
    const csv = serializeBasketToCsv(sampleIndex.basket);
    expect(csv).toContain("8035");
    expect(csv).toContain("東京エレクトロン");

    const parsed = deserializeBasketFromCsv(csv);
    expect(parsed.ok).toBe(true);
    expect(parsed.data?.length).toBe(2);
    expect(parsed.data?.[0].ticker).toBe("8035");
    expect(parsed.data?.[0].weight).toBe(60);
  });

  it("serializes and deserializes portfolio CSV", () => {
    const samplePositions: PortfolioPosition[] = [
      {
        id: "pos-1",
        ticker: "7203",
        name: "トヨタ自動車",
        shares: 100,
        averageCost: 2800,
        acquiredAt: "2024-01-15",
        notes: "NISA枠",
      },
      {
        id: "pos-2",
        ticker: "9984",
        name: "ソフトバンクグループ",
        shares: 50,
        averageCost: 8500,
      },
    ];

    const csv = serializePortfolioToCsv(samplePositions);
    expect(csv).toContain("7203");
    expect(csv).toContain("トヨタ自動車");
    expect(csv).toContain("NISA枠");

    const parsed = deserializePortfolioFromCsv(csv);
    expect(parsed.ok).toBe(true);
    expect(parsed.data?.length).toBe(2);
    expect(parsed.data?.[0].ticker).toBe("7203");
    expect(parsed.data?.[0].shares).toBe(100);
    expect(parsed.data?.[0].averageCost).toBe(2800);
    expect(parsed.data?.[0].notes).toBe("NISA枠");
  });

  it("deserializes portfolio CSV containing multi-line notes without breaking rows", () => {
    const positionsWithMultilineNotes: PortfolioPosition[] = [
      {
        id: "pos-ml-1",
        ticker: "7203",
        name: "トヨタ自動車",
        shares: 100,
        averageCost: 2800,
        notes: "長期保有予定\n配当利回り重視\n2026年目標",
      },
      {
        id: "pos-ml-2",
        ticker: "6758",
        name: "ソニーグループ",
        shares: 50,
        averageCost: 12000,
        notes: "エンタメ分野伸長期待",
      },
    ];

    const csv = serializePortfolioToCsv(positionsWithMultilineNotes);
    const parsed = deserializePortfolioFromCsv(csv);
    expect(parsed.ok).toBe(true);
    expect(parsed.data?.length).toBe(2);
    expect(parsed.data?.[0].ticker).toBe("7203");
    expect(parsed.data?.[0].notes).toBe("長期保有予定\n配当利回り重視\n2026年目標");
    expect(parsed.data?.[1].ticker).toBe("6758");
    expect(parsed.data?.[1].notes).toBe("エンタメ分野伸長期待");
  });

  it("deserializes basket CSV containing quoted theme with commas or quotes", () => {
    const csv = 'コード,銘柄名,テーマ,比率(%)\n"8035","東京エレクトロン","半導体, 製造装置","60"\n"6857","アドバンテスト","半導体 ""検査""","40"';
    const parsed = deserializeBasketFromCsv(csv);
    expect(parsed.ok).toBe(true);
    expect(parsed.data?.length).toBe(2);
    expect(parsed.data?.[0].theme).toBe("半導体, 製造装置");
    expect(parsed.data?.[1].theme).toBe('半導体 "検査"');
  });

  it("calculates HHI diversification scores accurately", () => {
    // 10 stocks equally weighted (10% each): HHI = 10 * 10^2 = 1000 (Highly diversified)
    const diversified = calculateDiversificationScore([10, 10, 10, 10, 10, 10, 10, 10, 10, 10]);
    expect(diversified.hhi).toBe(1000);
    expect(diversified.level).toBe("HIGH");
    expect(diversified.label).toBe("高度に分散");
    expect(diversified.effectiveConstituentCount).toBe(10);

    // 1 stock 100%: HHI = 100^2 = 10000 (Concentrated)
    const concentrated = calculateDiversificationScore([100]);
    expect(concentrated.hhi).toBe(10000);
    expect(concentrated.level).toBe("CONCENTRATED");
    expect(concentrated.effectiveConstituentCount).toBe(1);

    // 2 stocks (70%, 30%): HHI = 4900 + 900 = 5800 (Concentrated)
    const twoStocks = calculateDiversificationScore([70, 30]);
    expect(twoStocks.hhi).toBe(5800);
    expect(twoStocks.level).toBe("CONCENTRATED");

    // 5 stocks (20% each): HHI = 5 * 400 = 2000 (Moderately diversified)
    const moderate = calculateDiversificationScore([20, 20, 20, 20, 20]);
    expect(moderate.hhi).toBe(2000);
    expect(moderate.level).toBe("MODERATE");
  });

  it("clamps basket CSV constituents to MAX_BASKET_ITEMS (500) and provides a warning message", () => {
    const rows = ["コード,銘柄名,テーマ,比率(%)"];
    for (let i = 1; i <= 550; i++) {
      rows.push(`STOCK${i},銘柄${i},テーマ,1`);
    }
    const csv = rows.join("\n");
    const parsed = deserializeBasketFromCsv(csv);
    expect(parsed.ok).toBe(true);
    expect(parsed.data?.length).toBe(500);
    expect(parsed.error).toContain("構成銘柄数が上限(500件)を超えているため、先頭500件のみ取り込みました");
  });

  it("combines limit warning and missing weight warning when importing >500 items without weight column", () => {
    const rows = ["コード,銘柄名"];
    for (let i = 1; i <= 520; i++) {
      rows.push(`TICKER${i},銘柄${i}`);
    }
    const csv = rows.join("\n");
    const parsed = deserializeBasketFromCsv(csv);
    expect(parsed.ok).toBe(true);
    expect(parsed.data?.length).toBe(500);
    expect(parsed.error).toContain("構成銘柄数が上限(500件)を超えているため");
    expect(parsed.error).toContain("重み(比率)列を解決できなかったため");
  });

  it("FE-09: parses accounting parenthesis negative format correctly", () => {
    expect(parseNumericValue("(1,000)")).toBe(-1000);
    expect(parseNumericValue("(¥5,000)")).toBe(-5000);
    expect(parseNumericValue("($1,234.50)")).toBe(-1234.5);
    expect(parseNumericValue("（500）")).toBe(-500);
    expect(parseNumericValue("(10%)", { allowedSuffixes: ["%"] })).toBe(-10);
  });

  it("falls back cleanly when quoted CSV cells contain only whitespace", () => {
    const basketCsv = 'コード,銘柄名,テーマ,比率(%)\n"7203","   ","   ","50"\n"AAPL","Apple","テック","50"';
    const basketParsed = deserializeBasketFromCsv(basketCsv);
    expect(basketParsed.ok).toBe(true);
    expect(basketParsed.data?.[0]).toEqual({
      ticker: "7203",
      name: "7203",
      theme: "カスタム",
      weight: 50,
    });

    const portfolioCsv = 'コード,銘柄名,保有株数,取得単価,取得日,メモ\n"7203","   ","100","2500","   ","   "';
    const portfolioParsed = deserializePortfolioFromCsv(portfolioCsv);
    expect(portfolioParsed.ok).toBe(true);
    expect(portfolioParsed.data?.[0].name).toBe("7203");
    expect(portfolioParsed.data?.[0].acquiredAt).toBeUndefined();
    expect(portfolioParsed.data?.[0].notes).toBeUndefined();
  });
});
