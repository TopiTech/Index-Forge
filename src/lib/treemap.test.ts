import { describe, expect, it } from "vitest";
import { createTreemapLayout } from "./treemap";

describe("createTreemapLayout", () => {
  it("keeps every tile inside the chart and preserves weighted area", () => {
    const layout = createTreemapLayout([
      { key: "large", value: 60 },
      { key: "medium", value: 30 },
      { key: "small", value: 10 },
    ]);

    expect(layout).toHaveLength(3);
    for (const tile of layout) {
      expect(tile.x).toBeGreaterThanOrEqual(0);
      expect(tile.y).toBeGreaterThanOrEqual(0);
      expect(tile.x + tile.width).toBeLessThanOrEqual(1.000001);
      expect(tile.y + tile.height).toBeLessThanOrEqual(1.000001);
    }

    const areas = new Map(layout.map((tile) => [tile.key, tile.width * tile.height]));
    expect(areas.get("large")! / areas.get("small")!).toBeCloseTo(6, 4);
    expect(areas.get("medium")! / areas.get("small")!).toBeCloseTo(3, 4);
  });

  it("returns visible fallback tiles when all values are zero", () => {
    const layout = createTreemapLayout([
      { key: "first", value: 0 },
      { key: "second", value: 0 },
    ]);

    expect(layout).toHaveLength(2);
    expect(layout[0].width * layout[0].height).toBeGreaterThan(0);
    expect(layout[1].width * layout[1].height).toBeGreaterThan(0);
  });

  it("returns empty array for empty inputs without error or division-by-zero", () => {
    expect(createTreemapLayout([])).toEqual([]);
  });

  it("handles a single tile occupying the full layout", () => {
    const layout = createTreemapLayout([{ key: "only", value: 100 }]);
    expect(layout).toHaveLength(1);
    expect(layout[0].x).toBe(0);
    expect(layout[0].y).toBe(0);
    expect(layout[0].width).toBeCloseTo(1, 4);
    expect(layout[0].height).toBeCloseTo(1, 4);
  });

  it("FE-07: ensures all input items are returned even with extreme aspect ratios or many items", () => {
    const items = Array.from({ length: 50 }, (_, i) => ({
      key: `item-${i}`,
      value: i === 0 ? 1000 : 0.0001,
    }));
    const layout = createTreemapLayout(items);
    expect(layout).toHaveLength(50);
  });

  it("falls back to an equal split when finite values overflow the sum to Infinity", () => {
    const layout = createTreemapLayout([
      { key: "a", value: Number.MAX_VALUE },
      { key: "b", value: Number.MAX_VALUE },
    ]);
    expect(layout).toHaveLength(2);
    const areas = layout.map((tile) => tile.width * tile.height);
    for (const area of areas) expect(area).toBeGreaterThan(0);
    expect(areas[0] + areas[1]).toBeCloseTo(1, 4);
    expect(areas[0]).toBeCloseTo(areas[1], 4);
  });

  it("treats NaN/Infinity/-Infinity values as zero without producing NaN coordinates", () => {
    const layout = createTreemapLayout([
      { key: "nan", value: Number.NaN },
      { key: "pos", value: Number.POSITIVE_INFINITY },
      { key: "neg", value: Number.NEGATIVE_INFINITY },
      { key: "ok", value: 10 },
    ]);
    expect(layout).toHaveLength(4);
    for (const tile of layout) {
      expect(Number.isFinite(tile.x)).toBe(true);
      expect(Number.isFinite(tile.y)).toBe(true);
      expect(Number.isFinite(tile.width)).toBe(true);
      expect(Number.isFinite(tile.height)).toBe(true);
    }
  });

  it("lays out a very large row without overflowing the Math.max argument stack", () => {
    const items = Array.from({ length: 3000 }, (_, i) => ({ key: `k${i}`, value: i + 1 }));
    expect(() => createTreemapLayout(items)).not.toThrow();
    expect(createTreemapLayout(items)).toHaveLength(3000);
  });
});
