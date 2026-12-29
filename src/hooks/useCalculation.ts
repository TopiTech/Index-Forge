import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import type { CustomIndex } from "../data/indices";
import type { BasketItem, PricePoint, StockDetail, StockSeries } from "../types";
import { calculateStockDetails } from "../lib/analytics";
import {
  CALCULATION_REQUEST_TIMEOUT_MS,
  fetchWithNetworkMark,
  parseCalculateResponse,
  readJsonBody,
  readResponseErrorMessage,
  releaseResponse,
} from "../lib/apiContract";
import { getIndexCoverageWarnings, sanitizeBasketForRequest } from "../lib/indexEngine";
import { getAuthHeaders } from "../lib/auth";
import { isPriceCacheFresh } from "../lib/marketCache";
import { normalizeTicker } from "../lib/yahooSymbol";
// The "sync prices → calculate" contract (batch size, auth headers, warning
// texts, abort policy) is owned by src/lib/priceSync so the dashboard and the
// builder preview cannot drift apart again.
import { determineSyncForce, syncPricesInBatches } from "../lib/priceSync";
// The shared sync cache lives in src/lib/syncCache so the dashboard and the
// builder cannot overwrite each other's entries. The re-exports keep the
// historical import surface (`../hooks/useCalculation`) working for existing
// callers and tests.
import {
  SYNC_STORAGE_KEY,
  mergeSyncCache,
  parseLocalSyncCache,
  pruneSyncCacheMap,
  readSyncCache,
  removeFromSyncCache,
  type SyncCacheUpdateEntry,
} from "../lib/syncCache";
import { useAuth } from "./useAuth";

const API_BASE = "/api";

// The force-sync policy moved to src/lib/priceSync (the single owner of the
// sync contract); the re-export keeps the historical import surface working
// for existing callers and tests.
export { SYNC_STORAGE_KEY, determineSyncForce, parseLocalSyncCache, type SyncCacheUpdateEntry };

/**
 * Merge freshly synced tickers into the shared browser sync cache.
 *
 * Kept as a named export because callers outside this hook rely on it.
 */
export function updateLocalSyncCache(entries: (string | SyncCacheUpdateEntry)[]): void {
  mergeSyncCache(entries);
}

// In-memory cache for calculated index results across tab clicks (bounded to 50 entries)
const MAX_CLIENT_CALC_CACHE_SIZE = 50;

/** One cached calculation result. */
export interface ClientCalcCacheEntry {
  series: PricePoint[];
  stockUniverse: StockSeries[];
  timestamp: number;
}

const clientCalcCache = new Map<string, ClientCalcCacheEntry>();

export function setClientCalcCache(key: string, entry: ClientCalcCacheEntry): void {
  // Delete first: overwriting an existing key must not evict an unrelated
  // entry. The freed slot is reused by the new value, so the cache keeps its
  // 50-entry bound without dropping a still-useful calculation.
  clientCalcCache.delete(key);
  if (clientCalcCache.size >= MAX_CLIENT_CALC_CACHE_SIZE) {
    const oldestKey = clientCalcCache.keys().next().value;
    if (oldestKey) clientCalcCache.delete(oldestKey);
  }
  clientCalcCache.set(key, entry);
}

/**
 * Read a cached calculation and mark it as the most recently used entry.
 *
 * The cache is a true LRU: a hit moves the entry to the end of the insertion
 * order, so the entry evicted first is the one that has not been used for the
 * longest time. Without the refresh the cache behaved like a FIFO and threw
 * away the index the user keeps coming back to.
 *
 * Freshness uses the same market-aware policy as the sync decision
 * (`isPriceCacheFresh`): a calculation is only as fresh as the prices it was
 * computed from. A hit older than that is dropped and reported as a miss, so
 * a tab switch after a market move cannot keep showing yesterday's series
 * with a stale `lastUpdatedAt` presented as current.
 */
export function getClientCalcCache(key: string): ClientCalcCacheEntry | undefined {
  const entry = clientCalcCache.get(key);
  if (!entry) return undefined;
  const nowSec = Math.floor(Date.now() / 1000);
  if (!isPriceCacheFresh(nowSec, Math.floor(entry.timestamp / 1000))) {
    clientCalcCache.delete(key);
    return undefined;
  }
  clientCalcCache.delete(key);
  clientCalcCache.set(key, entry);
  return entry;
}

export function getClientCalcCacheSize(): number {
  return clientCalcCache.size;
}

export function clearClientCalcCache(): void {
  clientCalcCache.clear();
}

/**
 * The Worker includes a StockSeries entry for every requested ticker, even
 * when no usable price points were found. Treat an empty/invalid series as
 * missing so the UI can warn the user and retry it on a later calculation.
 */
export function getMissingPriceDataTickers(
  basket: readonly BasketItem[],
  stockUniverse: readonly StockSeries[],
): string[] {
  const tickersWithPriceData = new Set(
    stockUniverse
      .filter(
        (stock) =>
          Array.isArray(stock.series) &&
          stock.series.some(
            (point) =>
              typeof point?.close === "number" && Number.isFinite(point.close) && point.close > 0,
          ),
      )
      .map((stock) => normalizeTicker(stock.ticker)),
  );

  const seen = new Set<string>();
  return basket.flatMap((item) => {
    const normalizedTicker = normalizeTicker(item.ticker);
    if (
      !normalizedTicker ||
      tickersWithPriceData.has(normalizedTicker) ||
      seen.has(normalizedTicker)
    ) {
      return [];
    }
    seen.add(normalizedTicker);
    return [item.ticker];
  });
}

export function useCalculation(selectedIndex: CustomIndex | null, enabled = true) {
  const { session } = useAuth();
  const [customSeries, setCustomSeries] = useState<PricePoint[]>([]);
  const [stockUniverse, setStockUniverse] = useState<StockSeries[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncProgress, setSyncProgress] = useState(0);
  const [syncWarnings, setSyncWarnings] = useState<string[]>([]);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const activeCalculationKeyRef = useRef<string | null>(null);
  const syncedTickersRef = useRef<Map<string, number>>(new Map());

  const calculate = useCallback(
    async (force = false) => {
      if (!selectedIndex || selectedIndex.basket.length === 0) {
        if (abortRef.current) {
          abortRef.current.abort();
          abortRef.current = null;
        }
        activeCalculationKeyRef.current = null;
        setCustomSeries([]);
        setStockUniverse([]);
        setLastUpdatedAt(null);
        setLoading(false);
        setSyncing(false);
        setError(null);
        return;
      }

      const basketKey = JSON.stringify({
        id: selectedIndex.id,
        baseValue: selectedIndex.baseValue,
        basket: selectedIndex.basket.map(({ ticker, name, theme, weight }) => ({
          ticker,
          name,
          theme,
          weight,
        })),
      });

      // Never carry a previous index's values into a new index. A failed
      // request must leave the dashboard empty rather than showing the old
      // series under the new index label.
      if (force || activeCalculationKeyRef.current !== basketKey) {
        setCustomSeries([]);
        setStockUniverse([]);
        setLastUpdatedAt(null);
      }
      activeCalculationKeyRef.current = basketKey;

      // SWR pattern: immediately populate from client memory cache if available
      // (a hit refreshes the LRU order, so the entry survives longer). A forced
      // recalculation must not read the cache at all: keeping the hit suppressed
      // `setLoading(true)` below, so the old series was cleared while the UI
      // showed neither data nor a loading state.
      const cachedResult = force ? undefined : getClientCalcCache(basketKey);
      if (cachedResult) {
        setCustomSeries(cachedResult.series);
        setStockUniverse(cachedResult.stockUniverse);
        setLastUpdatedAt(cachedResult.timestamp);
      }

      // Abort previous request to prevent race conditions
      if (abortRef.current) {
        abortRef.current.abort();
      }
      const controller = new AbortController();
      abortRef.current = controller;

      if (!cachedResult) {
        setLoading(true);
      }
      setError(null);
      setSyncing(false);
      setSyncProgress(0);
      setSyncWarnings([]);

      // POST /api/calculate は1件の不正エントリで全体を400にする。レガシー行の
      // weight NULL(GET /api/indices が 0 と返す)や全角ティッカーが混ざると
      // ダッシュボードがエラーのまま永久に空になるため、送信前に修復する。
      const sanitizedBasket = sanitizeBasketForRequest(selectedIndex.basket);
      const requestBasket = sanitizedBasket.basket;
      if (requestBasket.length === 0) {
        setCustomSeries([]);
        setStockUniverse([]);
        setLastUpdatedAt(null);
        setError("構成銘柄に有効なティッカーが含まれていないため計算できません。銘柄を編集してください。");
        setLoading(false);
        setSyncing(false);
        return;
      }
      if (sanitizedBasket.dropped.length > 0) {
        setSyncWarnings((prev) =>
          Array.from(
            new Set([
              ...prev,
              `無効な構成銘柄を除外しました: ${sanitizedBasket.dropped.join(", ")}`,
            ]),
          ),
        );
      }
      // A sync request may be handled by a different warm Worker isolate than
      // the subsequent calculation request. Bypass the Worker calculation cache
      // whenever this run had to contact the sync endpoint (and on an explicit
      // retry) so freshly written D1 prices cannot be hidden by a stale isolate
      // local cache.
      let bypassServerCalculationCache = force;

      try {
        // Worker と同じ市場時間ポリシーで同期済み銘柄を判定する。固定12時間の
        // ブラウザキャッシュでは、場中に開いた画面が引け後の終値を取りこぼす。
        if (selectedIndex.basket.length > 0) {
          const allTickers = requestBasket.map((b) => b.ticker);
          const localSyncCache = readSyncCache();
          const nowMs = Date.now();
          pruneSyncCacheMap(syncedTickersRef.current, nowMs);

          const tickersToSync = force
            ? allTickers
            : allTickers.filter((t) => {
                const normalizedTicker = normalizeTicker(t);
                const lastSynced =
                  syncedTickersRef.current.get(normalizedTicker) ??
                  localSyncCache[normalizedTicker];
                if (
                  lastSynced &&
                  isPriceCacheFresh(Math.floor(nowMs / 1000), Math.floor(lastSynced / 1000))
                ) {
                  syncedTickersRef.current.set(normalizedTicker, lastSynced);
                  return false;
                }
                return true;
              });

          if (tickersToSync.length > 0) {
            bypassServerCalculationCache = true;
            setSyncing(true);
            const syncForce = determineSyncForce(force, session);
            // The Worker caps one sync request at 12 tickers and rejects a
            // larger batch with 400, so the batching, the auth headers, the
            // warning texts and the abort policy all live in
            // src/lib/priceSync (shared with the builder preview).
            const { synced, warnings } = await syncPricesInBatches({
              tickers: tickersToSync,
              signal: controller.signal,
              force: syncForce,
              // Guests send no auth header at all.
              authHeaders: getAuthHeaders(session),
              isSuperseded: () => activeCalculationKeyRef.current !== basketKey,
              onProgress: (completed, total) => {
                setSyncProgress(Math.round((completed / total) * 100));
              },
            });
            // An aborted sync (unmount, a newer index or a superseded
            // request) must not publish any state.
            if (controller.signal.aborted || activeCalculationKeyRef.current !== basketKey) {
              return;
            }

            if (synced.length > 0) {
              for (const entry of synced) {
                syncedTickersRef.current.set(entry.ticker, entry.lastSynced);
              }
              updateLocalSyncCache(synced);
            }

            setSyncing(false);
            if (warnings.length > 0) {
              // 機能的更新に変更: 直前に追加した「除外した銘柄」の警告を
              // 上書きせず、同期警告と合わせて提示するため（重複排除を実施）。
              setSyncWarnings((prev) => Array.from(new Set([...prev, ...warnings])));
            }
          }
        }

        if (controller.signal.aborted || activeCalculationKeyRef.current !== basketKey) return;

        const res = await fetchWithNetworkMark(`${API_BASE}/calculate`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(bypassServerCalculationCache ? { "Cache-Control": "no-cache" } : {}),
            ...getAuthHeaders(session),
          },
          body: JSON.stringify({
            basket: requestBasket,
            baseValue: selectedIndex.baseValue,
          }),
          signal: controller.signal,
          timeoutMs: CALCULATION_REQUEST_TIMEOUT_MS,
        });

        if (controller.signal.aborted || activeCalculationKeyRef.current !== basketKey) {
          releaseResponse(res);
          return;
        }

        if (!res.ok) {
          throw new Error(await readResponseErrorMessage(res, "指数の計算に失敗しました"));
        }
        // HTTP 200 でも JSON でない本文(プロキシのHTMLエラー画面等)や
        // 契約と違う JSON (配列・プリミティブ・別物のオブジェクト) は、
        // 生の SyntaxError として、あるいは「データなし」として利用者に
        // 見えていた。共有パーサに通し、どのフィールドも持たない本文は
        // 無効な応答として明示的に失敗させる。
        const rawData: unknown = await readJsonBody(res);
        if (controller.signal.aborted || activeCalculationKeyRef.current !== basketKey) return;
        const data = parseCalculateResponse(rawData);
        if (!data) {
          throw new Error("サーバーから無効な応答が返されました");
        }
        // The response is untrusted even at HTTP 200 (a proxy or a buggy
        // deployment can return an unrelated JSON shape). Sanitizing here is
        // what keeps one malformed entry from crashing calculateStockDetails
        // during the next render.
        const calculatedSeries = data.series;
        setCustomSeries(calculatedSeries);
        const universe = data.stockUniverse;
        setStockUniverse(universe);

        if (requestBasket.length > 0) {
          // Forward-filled prices are invisible in the series itself: disclose
          // which constituents are carried forward (H-4) alongside the
          // all-missing tickers below.
          const coverageWarnings = getIndexCoverageWarnings(requestBasket, universe);
          if (coverageWarnings.length > 0) {
            setSyncWarnings((prev) => Array.from(new Set([...prev, ...coverageWarnings])));
          }
          const missingTickers = getMissingPriceDataTickers(requestBasket, universe);
          if (missingTickers.length > 0) {
            for (const mt of missingTickers) {
              syncedTickersRef.current.delete(normalizeTicker(mt));
            }
            removeFromSyncCache(missingTickers);
            setSyncWarnings((prev) =>
              Array.from(
                new Set([
                  ...prev,
                  `一部銘柄の価格データが取得できませんでした: ${missingTickers.join(", ")}`,
                ]),
              ),
            );
          }
        }

        const updatedAt = Date.now();
        setLastUpdatedAt(updatedAt);
        setClientCalcCache(basketKey, {
          series: calculatedSeries,
          stockUniverse: universe,
          timestamp: updatedAt,
        });
      } catch (err: unknown) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError"))
          return;
        if (activeCalculationKeyRef.current !== basketKey) return;
        const message = err instanceof Error ? err.message : "計算に失敗しました";
        setError(message);
      } finally {
        if (!controller.signal.aborted && activeCalculationKeyRef.current === basketKey) {
          setLoading(false);
          setSyncing(false);
        }
      }
    },
    [selectedIndex, session],
  );

  const stockDetails: StockDetail[] = useMemo(() => {
    if (!selectedIndex || selectedIndex.basket.length === 0) return [];
    return calculateStockDetails(
      selectedIndex.basket,
      stockUniverse,
      selectedIndex.baseValue,
      customSeries,
    );
  }, [selectedIndex, stockUniverse, customSeries]);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      setSyncing(false);
      return;
    }

    calculate();
    return () => {
      if (abortRef.current) {
        abortRef.current.abort();
      }
    };
  }, [calculate, enabled]);

  return {
    customSeries,
    stockUniverse,
    stockDetails,
    loading,
    error,
    syncing,
    syncProgress,
    syncWarnings,
    lastUpdatedAt,
    recalculate: calculate,
  };
}
