export interface TreemapDatum {
  key: string;
  value: number;
}

export interface TreemapLayout extends TreemapDatum {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const MIN_VALUE = 0.0001;

function getWorstAspectRatio(row: TreemapDatum[], rowValue: number, shortSide: number): number {
  if (row.length === 0 || rowValue <= 0 || shortSide <= 0) return Number.POSITIVE_INFINITY;

  // Iterate instead of Math.max(...row.map(...)): spreading a very large row
  // overflows the argument stack and throws RangeError.
  let maxValue = Number.NEGATIVE_INFINITY;
  let minValue = Number.POSITIVE_INFINITY;
  for (const item of row) {
    if (item.value > maxValue) maxValue = item.value;
    if (item.value < minValue) minValue = item.value;
  }
  if (minValue <= 0) return Number.POSITIVE_INFINITY;

  const shortSideSquared = shortSide * shortSide;
  const rowValueSquared = rowValue * rowValue;

  return Math.max(
    (shortSideSquared * maxValue) / rowValueSquared,
    rowValueSquared / (shortSideSquared * minValue),
  );
}

function normalizeData(data: readonly TreemapDatum[]): TreemapDatum[] {
  const values = data.map((item) => (Number.isFinite(item.value) ? Math.max(item.value, 0) : 0));
  const total = values.reduce((sum, value) => sum + value, 0);
  const smallestPositive = values.filter((value) => value > 0).sort((a, b) => a - b)[0] ?? 1;
  const safeValues = values.map((value) => (value > 0 ? value : Math.min(MIN_VALUE, smallestPositive)));
  const safeTotal = safeValues.reduce((sum, value) => sum + value, 0);
  const equalShare = data.length > 0 ? 1 / data.length : 0;
  const usableTotals = Number.isFinite(total) && total > 0 && Number.isFinite(safeTotal) && safeTotal > 0;
  // Values near Number.MAX_VALUE overflow both sums to Infinity; dividing by
  // Infinity would zero every tile. Scale by the largest value in that case so
  // the relative areas are preserved and the tile area sum stays at 1.
  const maxSafeValue = safeValues.reduce((max, value) => (value > max ? value : max), 0);
  const scaledTotal =
    maxSafeValue > 0 ? safeValues.reduce((sum, value) => sum + value / maxSafeValue, 0) : 0;

  return data.map((item, index) => ({
    key: item.key,
    value: usableTotals
      ? safeValues[index] / safeTotal
      : total > 0 && scaledTotal > 0 && Number.isFinite(scaledTotal)
        ? safeValues[index] / maxSafeValue / scaledTotal
        : equalShare,
  }));
}

/**
 * Creates a squarified treemap in normalized (0..1) coordinates.
 * The resulting rectangle areas follow each datum's value, while keeping
 * the tiles reasonably close to square for easier scanning.
 */
export function createTreemapLayout(data: readonly TreemapDatum[]): TreemapLayout[] {
  if (data.length === 0) return [];

  const remaining = normalizeData(data).sort((a, b) => b.value - a.value);
  const layouts: TreemapLayout[] = [];
  let available: Rect = { x: 0, y: 0, width: 1, height: 1 };

  while (remaining.length > 0 && available.width > 0 && available.height > 0) {
    const row: TreemapDatum[] = [];
    let rowValue = 0;
    const shortSide = Math.min(available.width, available.height);

    while (remaining.length > 0) {
      const next = remaining[0];
      const candidateRow = [...row, next];
      const candidateValue = rowValue + next.value;
      const currentWorst = getWorstAspectRatio(row, rowValue, shortSide);
      const candidateWorst = getWorstAspectRatio(candidateRow, candidateValue, shortSide);

      if (row.length === 0 || candidateWorst <= currentWorst) {
        row.push(next);
        rowValue = candidateValue;
        remaining.shift();
      } else {
        break;
      }
    }

    if (row.length === 0) break;

    // In squarified treemaps, the row is laid out along the shorter side (shortSide)
    // to keep the sub-rectangles as close to square as possible and drive the remaining
    // bounding box towards a 1:1 aspect ratio.
    if (available.width >= available.height) {
      // Shorter edge is height: lay out a vertical strip of width = rowValue / height
      const stripWidth = available.height > 0 ? Math.min(available.width, rowValue / available.height) : 0;
      let offset = 0;

      for (const item of row) {
        const itemHeight = stripWidth > 0 ? item.value / stripWidth : 0;
        layouts.push({
          ...item,
          x: available.x,
          y: available.y + offset,
          width: stripWidth,
          height: itemHeight,
        });
        offset += itemHeight;
      }

      available = {
        x: available.x + stripWidth,
        y: available.y,
        width: Math.max(0, available.width - stripWidth),
        height: available.height,
      };
    } else {
      // Shorter edge is width: lay out a horizontal strip of height = rowValue / width
      const stripHeight = available.width > 0 ? Math.min(available.height, rowValue / available.width) : 0;
      let offset = 0;

      for (const item of row) {
        const itemWidth = stripHeight > 0 ? item.value / stripHeight : 0;
        layouts.push({
          ...item,
          x: available.x + offset,
          y: available.y,
          width: itemWidth,
          height: stripHeight,
        });
        offset += itemWidth;
      }

      available = {
        x: available.x,
        y: available.y + stripHeight,
        width: available.width,
        height: Math.max(0, available.height - stripHeight),
      };
    }
  }

  // If numerical truncation or zero area caused remaining items to not be laid out,
  // ensure every input item is returned to prevent constituents from disappearing.
  for (const item of remaining) {
    layouts.push({
      ...item,
      x: available.x,
      y: available.y,
      width: Math.max(0, available.width),
      height: Math.max(0, available.height),
    });
  }

  return layouts;
}
