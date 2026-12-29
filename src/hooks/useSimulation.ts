import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import type {
  BasketItem,
  PricePoint,
  StockSeries,
  BenchmarkSymbol,
  RiskMetrics,
  Timeframe,
} from "../types";
import {
  calculateCustomIndex,
  getIndexCoverageWarnings,
  normalizeWeights,
  normalizeTicker,
  sanitizeBasketForRequest,
} from "../lib/indexEngine";
import { calculateRiskMetrics } from "../lib/analytics";
import {
  CALCULATION_REQUEST_TIMEOUT_MS,
  extractApiErrorMessage,
  fetchWithNetworkMark,
  isFetchTimeoutError,
  parseCalculateResponse,
  readJsonBody,
} from "../lib/apiContract";
import { filterByTimeframe } from "../lib/timeframe";
import { isPriceCacheFresh, jstDateString } from "../lib/marketCache";
import { mergeSyncCache, readSyncCache, removeFromSyncCache } from "../lib/syncCache";
import { getAuthHeaders, getStoredAuth } from "../lib/auth";
// The "sync prices → calculate" contract (batch size, auth headers, warning
// texts, abort policy) is owned by src/lib/priceSync so the builder preview
// and the dashboard cannot drift apart again.
import { determineSyncForce, syncPricesInBatches } from "../lib/priceSync";
import { useBenchmark, isBenchmarkDataForSymbol, type BenchmarkData } from "./useBenchmark";
import { getMissingPriceDataTickers } from "./useCalculation";

export interface ConstituentPerformance {
  ticker: string;
  name: string;
  theme: string;
  weight: number;
  startPrice: number;
  latestPrice: number;
  periodReturnPct: number;
  contributionPct: number;
}

export interface SimulationResult {
  customSeries: PricePoint[];
  filteredCustomSeries: PricePoint[];
  filteredBenchmarkSeries: PricePoint[];
  stockUniverse: StockSeries[];
  metrics: RiskMetrics;
  periodCustomReturnPct: number;
  periodBenchmarkReturnPct: number;
  alphaPct: number;
  constituentsPerformance: ConstituentPerformance[];
  loading: boolean;
  benchmarkLoading: boolean;
  error: string | null;
  /** Non-fatal problems encountered while preparing the data (e.g. sync failures). */
  syncWarnings: string[];
  /** True when the preview shows generated demo prices instead of API data. */
  usingDemoData: boolean;
  /** True when the benchmark comparison line/alpha is based on generated demo data. */
  usingDemoBenchmark: boolean;
  timeframe: Timeframe;
  setTimeframe: (tf: Timeframe) => void;
  selectedBenchmark: BenchmarkSymbol;
  setSelectedBenchmark: (bm: BenchmarkSymbol) => void;
  runSimulation: (force?: boolean) => Promise<void>;
}

const API_BASE = "/api";
// The browser sync cache is owned by src/lib/syncCache so the dashboard and
// the builder share one read-modify-write implementation instead of two that
// overwrite each other's entries.

/**
 * Split tickers into sync batches no larger than the Worker's request limit.
 *
 * The batching itself is implemented by src/lib/priceSync (the single owner
 * of the sync contract); it is re-exported here because existing callers
 * import it from this hook.
 */
export { buildSyncBatches } from "../lib/priceSync";

/**
 * What the simulation effect must do when the basket or its ticker set changes.
 *
 * - "clear": the basket is empty.
 * - "recompute": data was already fetched for this exact ticker set, so the
 *   index can be recomputed in client memory (weights changed, or the server
 *   has no price rows for one of the tickers — re-fetching cannot add data).
 * - "idle": already fetched for this ticker set but no series are available;
 *   fetching again would loop without ever satisfying the completeness check.
 * - "fetch": the ticker set changed; fetch the missing data (debounced).
 */
export type SimulationEffectAction = "clear" | "recompute" | "idle" | "fetch";

export function decideSimulationEffectAction(
  basketLength: number,
  knownTickersKey: string,
  currentTickersKey: string,
  stockUniverseSize: number,
): SimulationEffectAction {
  if (basketLength === 0) return "clear";
  if (knownTickersKey !== currentTickersKey) return "fetch";
  return stockUniverseSize > 0 ? "recompute" : "idle";
}

/**
 * Identity-preserving clear.
 *
 * React only skips a re-render when a state updater returns the previous
 * reference. The simulation effect depends on `stockUniverse`, so writing a
 * fresh `[]` on every run made each run schedule another one: clearing an
 * already-empty basket produced an unbounded "Maximum update depth exceeded"
 * loop. Returning the previous reference keeps the transition idempotent, so
 * the effect can never re-arm itself.
 */
export function clearIfEmpty<T>(previous: T[]): T[] {
  return previous.length === 0 ? previous : [];
}

/** Whether two warning lists have identical content, so the state write can be skipped. */
export function sameWarnings(previous: readonly string[], next: readonly string[]): boolean {
  return previous.length === next.length && previous.every((value, index) => value === next[index]);
}

function serializeBasketSignature(items: readonly BasketItem[]): string {
  return items.map((item) => `${normalizeTicker(item.ticker)}:${item.weight}`).join("|");
}

/**
 * True when two price series are equivalent.
 *
 * The effect recomputes the series locally whenever the basket changes, and
 * it depends on the basket array. A parent that recreates an equal basket
 * array on every render would therefore re-run the effect on every render;
 * writing the freshly computed array each time would turn that into an
 * unbounded render loop. Returning the previous reference when the recomputed
 * series is unchanged keeps the write idempotent.
 */
/**
 * Whether the displayed benchmark comparison is generated demo data.
 *
 * Pure predicate behind the hook's `usingDemoBenchmark` flag: a single-point
 * series cannot yield a return (it is 0% by construction), so alpha would
 * silently equal the whole custom return — that applies to the Worker's
 * baseline placeholder as well as to a comparison window that the timeframe
 * filter collapsed to one point. An empty filtered series means nothing is
 * displayed yet, which is not a demo.
 *
 * The flag describes what is *displayed*, not what has been requested. While
 * the snapshot request is still in flight the displayed comparison line is
 * the generated fallback, so it has to be disclosed from the first frame.
 */
export function isDemoBenchmarkSeries(
  activeBenchmarkData: BenchmarkData | null,
  filteredBenchmarkSeries: readonly PricePoint[],
): boolean {
  if (filteredBenchmarkSeries.length === 0) return false;
  return (
    !activeBenchmarkData ||
    activeBenchmarkData.series.length < 2 ||
    filteredBenchmarkSeries.length < 2
  );
}

export function sameSeries(a: PricePoint[], b: PricePoint[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].date !== b[i].date ||
      a[i].close !== b[i].close ||
      a[i].value !== b[i].value ||
      a[i].volume !== b[i].volume
    ) {
      return false;
    }
  }
  return true;
}

export function useSimulation(
  basket: BasketItem[],
  baseValue: number = 1000,
  initialBenchmark: BenchmarkSymbol = "^N225",
  initialTimeframe: Timeframe = "1M",
): SimulationResult {
  const [selectedBenchmark, setSelectedBenchmark] = useState<BenchmarkSymbol>(initialBenchmark);
  const [timeframe, setTimeframe] = useState<Timeframe>(initialTimeframe);
  const [stockUniverse, setStockUniverse] = useState<StockSeries[]>([]);
  const [customSeries, setCustomSeries] = useState<PricePoint[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** True when the displayed series comes from generated demo prices, not the API. */
  const [usingDemoData, setUsingDemoData] = useState(false);
  /** Non-fatal problems (e.g. a price-sync batch that failed). */
  const [syncWarnings, setSyncWarnings] = useState<string[]>([]);

  const { benchmarkData, loading: benchmarkLoading } = useBenchmark(selectedBenchmark);

  const abortRef = useRef<AbortController | null>(null);
  const knownTickersRef = useRef<string>("");
  const lastFetchedComputationRef = useRef<{
    universe: StockSeries[];
    basketSignature: string;
    baseValue: number;
  } | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  /**
   * Monotonic id of the newest simulation request.
   *
   * The AbortController alone is not enough: the effect's branches can decide
   * that a request is obsolete *before* the replacement request starts (the
   * replacement is debounced), so the obsolete response could still land in
   * that window and overwrite the current basket's data. Every request
   * captures the id it was started with and refuses to publish state when a
   * newer request has superseded it.
   */
  const requestIdRef = useRef(0);
  /** Pending debounce timer for the basket-change effect. */
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * Cancel the in-flight request and invalidate any response still in flight.
   *
   * The abort is the request's last exit path: its own `finally` refuses to
   * touch state once superseded, so this owner must release `loading` here.
   * Without it, aborting a refresh from the debounce window (add a stock, then
   * remove it before the replacement starts) left the refresh control disabled
   * forever.
   */
  const abortInFlight = useCallback(() => {
    requestIdRef.current += 1;
    lastFetchedComputationRef.current = null;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, []);

  // Check if all tickers in current basket are already present in stockUniverse
  const currentTickersKey = useMemo(() => {
    return basket
      .map((b) => normalizeTicker(b.ticker))
      .sort()
      .join(",");
  }, [basket]);

  const hasAllStockData = useMemo(() => {
    if (basket.length === 0) return false;
    if (stockUniverse.length === 0) return false;
    const universeTickers = new Set(
      stockUniverse
        .filter((s) => Array.isArray(s.series) && s.series.length > 0)
        .map((s) => normalizeTicker(s.ticker)),
    );
    return basket.every((b) => universeTickers.has(normalizeTicker(b.ticker)));
  }, [basket, stockUniverse]);

  // Run simulation / fetch stock data
  const runSimulation = useCallback(
    async (force = false) => {
      // A manual refresh (or any caller) supersedes the pending debounce timer;
      // otherwise the timer fires afterwards with force=false and aborts the
      // forced request / downgrades it to a cached recomputation.
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (basket.length === 0) {
        abortInFlight();
        setCustomSeries((prev) => clearIfEmpty(prev));
        setStockUniverse((prev) => clearIfEmpty(prev));
        setError(null);
        setUsingDemoData(false);
        setSyncWarnings((prev) => clearIfEmpty(prev));
        setLoading(false);
        return;
      }

      // If we already have stockUniverse for all basket items and not forcing,
      // compute customSeries purely in client memory (0ms latency)!
      if (!force && hasAllStockData && stockUniverse.length > 0) {
        // Any request still in flight was started for a superseded basket, so
        // it must not be allowed to publish its (different) universe later.
        abortInFlight();
        const computed = calculateCustomIndex(basket, stockUniverse, baseValue);
        setCustomSeries((prev) => (sameSeries(prev, computed) ? prev : computed));
        // Carried-forward prices in the cached universe are still displayed, so
        // the coverage disclosure must match the recompute branch exactly.
        setSyncWarnings((prev) => {
          const next = getIndexCoverageWarnings(basket, stockUniverse);
          return sameWarnings(prev, next) ? prev : next;
        });
        // The fetched data already covers this ticker set; record it so the
        // effect recomputes in memory instead of re-arming a fetch.
        knownTickersRef.current = currentTickersKey;
        lastFetchedComputationRef.current = {
          universe: stockUniverse,
          basketSignature: serializeBasketSignature(basket),
          baseValue,
        };
        return;
      }

      if (abortRef.current) {
        abortRef.current.abort();
      }
      const controller = new AbortController();
      abortRef.current = controller;
      const requestId = ++requestIdRef.current;
      lastFetchedComputationRef.current = null;
      /** True when a newer request has superseded this one. */
      const isSuperseded = () => requestId !== requestIdRef.current;

      setLoading(true);
      setError(null);
      setUsingDemoData(false);
      setSyncWarnings((prev) => clearIfEmpty(prev));

      // POST /api/calculate は1件の不正エントリで全体を400にする。レガシー行の
      // weight 0 や全角ティッカーをそのまま送ると、原因表示もなくデモデータへ
      // フォールバックし続けるため、送信前に Worker 契約へ揃える。
      const sanitizedBasket = sanitizeBasketForRequest(basket);
      const requestBasket = sanitizedBasket.basket;
      if (requestBasket.length === 0) {
        knownTickersRef.current = "";
        setCustomSeries((prev) => clearIfEmpty(prev));
        setStockUniverse((prev) => clearIfEmpty(prev));
        setSyncWarnings((prev) => clearIfEmpty(prev));
        setError("構成銘柄に有効なティッカーが含まれていないため計算できません。銘柄を編集してください。");
        setUsingDemoData(false);
        setLoading(false);
        return;
      }

      try {
        const allTickers = requestBasket.map((b) => normalizeTicker(b.ticker));
        // Blocked storage must not be reported as a network failure, so the
        // cache is read through the exception-safe shared helper.
        const localSyncCache = readSyncCache();
        const nowSec = Math.floor(Date.now() / 1000);

        // 強制更新は認証済みリクエストのみ Worker が受け付ける(未認証の
        // force は 401 とバッチ警告の嵐になる)。判定は priceSync の契約に
        // 一任し、ダッシュボードと同じポリシーをゲストにも適用する。
        const effectiveForce = determineSyncForce(Boolean(force), getStoredAuth());
        const tickersToSync = effectiveForce
          ? allTickers
          : allTickers.filter((t) => {
              const lastSynced = localSyncCache[t];
              if (lastSynced && isPriceCacheFresh(nowSec, Math.floor(lastSynced / 1000))) {
                return false;
              }
              return true;
            });

        // 1. Sync stale prices before calculating (only for missing/stale tickers).
        // The Worker refreshes its D1 price cache; the calculation below then
        // reads the refreshed rows.
        if (tickersToSync.length > 0) {
          // The Worker caps one sync request at 12 tickers and rejects a
          // larger batch with 400, so the batching, the auth headers, the
          // warning texts and the abort policy all live in
          // src/lib/priceSync (shared with the dashboard).
          const { synced, warnings } = await syncPricesInBatches({
            tickers: tickersToSync,
            signal: controller.signal,
            force: effectiveForce,
            // Guests send no auth header at all.
            authHeaders: getAuthHeaders(),
            isSuperseded,
          });
          // An aborted sync (unmount or a superseded basket) must not publish
          // any state.
          if (controller.signal.aborted || isSuperseded()) return;

          if (synced.length > 0) {
            // The freshness lookup is keyed by the normalized ticker, so the
            // shared cache must be written with the same normalization.
            mergeSyncCache(
              synced.map((entry) => ({
                ticker: normalizeTicker(entry.ticker),
                lastSynced: entry.lastSynced,
              })),
            );
          }
          if (warnings.length > 0) {
            setSyncWarnings(Array.from(new Set(warnings)));
          }
        }

        if (controller.signal.aborted || isSuperseded()) return;

        const bypassServerCalculationCache = effectiveForce || tickersToSync.length > 0;

        // 2. Fetch calculated index and stockUniverse from /api/calculate
        const calcRes = await fetchWithNetworkMark(`${API_BASE}/calculate`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(bypassServerCalculationCache ? { "Cache-Control": "no-cache" } : {}),
            ...getAuthHeaders(),
          },
          body: JSON.stringify({
            basket: requestBasket.map(({ ticker, name, theme, weight }) => ({
              ticker,
              name,
              theme,
              weight,
            })),
            baseValue,
          }),
          signal: controller.signal,
          timeoutMs: CALCULATION_REQUEST_TIMEOUT_MS,
        });

        let universe: StockSeries[] = [];
        let series: PricePoint[] = [];
        let serverErrorMessage: string | null = null;

        if (calcRes.ok) {
          const rawData: unknown = await readJsonBody(calcRes);
          // The response body is read asynchronously: a superseded request must
          // not publish its universe/series for a basket that no longer exists.
          if (controller.signal.aborted || isSuperseded()) return;
          // HTTP 200 でも JSON でない本文(プロキシのHTMLエラー画面等)や
          // 契約と違う JSON (配列・プリミティブ・別物のオブジェクト) は、
          // 非2xx応答と同じ理由表示に落とす。生の SyntaxError を汎用の
          // ネットワークエラー扱いにすると原因が消えてしまう。
          const data = parseCalculateResponse(rawData);
          if (!data) {
            serverErrorMessage = `指数の計算に失敗しました (HTTP ${calcRes.status})`;
          } else {
            // Same untrusted-200 rule as the dashboard hook: a malformed
            // entry must fall back to demo data instead of throwing inside
            // calculateCustomIndex.
            universe = data.stockUniverse;
            series = data.series;
          }

          if (requestBasket.length > 0 && universe.length > 0) {
            // Same missing-data disclosure as the dashboard calculation (H-4):
            // carried-forward prices are invisible in the series itself.
            const coverageWarnings = getIndexCoverageWarnings(requestBasket, universe);
            if (coverageWarnings.length > 0) {
              setSyncWarnings((prev) => Array.from(new Set([...prev, ...coverageWarnings])));
            }
            const missingTickers = getMissingPriceDataTickers(requestBasket, universe);
            if (missingTickers.length > 0) {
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
        } else {
          // 非2xx応答でもプレビューは動かしつつ、理由を捨てない。バリデーション
          // エラー(400)やレート制限(429)を黙ってデモ表示に置き換えていたため、
          // 利用者は「なぜ数値が違うのか」を知らされなかった。
          const errBody: unknown = await readJsonBody(calcRes);
          if (controller.signal.aborted || isSuperseded()) return;
          serverErrorMessage = extractApiErrorMessage(
            errBody,
            `指数の計算に失敗しました (HTTP ${calcRes.status})`,
          );
        }

        // If server failed or returned empty universe, use robust client fallback calculation
        const isFallback = universe.length === 0 || series.length === 0;
        if (isFallback) {
          universe = generateFallbackStockUniverse(requestBasket);
          series = calculateCustomIndex(requestBasket, universe, baseValue);
        }

        if (controller.signal.aborted || isSuperseded()) return;
        lastFetchedComputationRef.current = {
          universe,
          basketSignature: serializeBasketSignature(basket),
          baseValue,
        };
        setStockUniverse(universe);
        setCustomSeries(series);
        knownTickersRef.current = currentTickersKey;
        // サーバーが明示的なエラーを返した場合のみ理由を提示する(データ欠如による
        // 静かなフォールバックは従来どおりバッジのみ)。
        setError(
          isFallback && serverErrorMessage
            ? `${serverErrorMessage} — デモデータで表示しているため数値は参考値です`
            : null,
        );
        // The simulated preview must never present generated demo prices as if
        // they were real market data: surface an explicit warning whenever the
        // displayed series did not come from the calculation API.
        setUsingDemoData(isFallback);
      } catch (err: unknown) {
        if (
          controller.signal.aborted ||
          isSuperseded() ||
          (err instanceof DOMException && err.name === "AbortError") ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          // A superseded request must not publish demo data for a basket that
          // no longer exists.
          return;
        }
        // Even on fetch error, generate client-side simulation so guest users always see results
        const fallbackUniverse = generateFallbackStockUniverse(requestBasket);
        const fallbackSeries = calculateCustomIndex(requestBasket, fallbackUniverse, baseValue);
        lastFetchedComputationRef.current = {
          universe: fallbackUniverse,
          basketSignature: serializeBasketSignature(basket),
          baseValue,
        };
        setStockUniverse(fallbackUniverse);
        setCustomSeries(fallbackSeries);
        knownTickersRef.current = currentTickersKey;
        // A network/API failure silently swapped in pseudo-random demo prices
        // before; keep the preview usable but flag it as demo data instead of
        // hiding the failure behind setError(null). A deadline is not the same
        // failure as an unreachable server, so it gets its own reason.
        setError(
          isFetchTimeoutError(err)
            ? "計算がタイムアウトしたため、デモデータで表示しています。数値は参考値です"
            : "サーバーに接続できないため、デモデータで表示しています。数値は参考値です",
        );
        setUsingDemoData(true);
      } finally {
        // Only the current request may clear the flag: a superseded request
        // has already been released by its owner (abortInFlight) and may not
        // race the replacement's setLoading(true).
        if (!isSuperseded()) {
          setLoading(false);
        }
      }
    },
    [basket, baseValue, currentTickersKey, hasAllStockData, stockUniverse, abortInFlight],
  );

  // When basket tickers change or initial mount, trigger simulation fetch
  useEffect(() => {
    const action = decideSimulationEffectAction(
      basket.length,
      knownTickersRef.current,
      currentTickersKey,
      stockUniverse.length,
    );

    if (action === "clear") {
      // Forget the fetched ticker set: re-adding the same tickers must fetch
      // again instead of assuming the cleared universe still covers them.
      knownTickersRef.current = "";
      // A request for the previous basket must not resurrect the cleared
      // state when its response arrives.
      abortInFlight();
      // The writes are identity-preserving: this effect depends on
      // `stockUniverse` and on the basket array, so writing fresh arrays on
      // every run would make the effect re-arm itself forever.
      setCustomSeries((prev) => clearIfEmpty(prev));
      setStockUniverse((prev) => clearIfEmpty(prev));
      setSyncWarnings((prev) => clearIfEmpty(prev));
      setError(null);
      setUsingDemoData(false);
      setLoading(false);
      return;
    }

    if (action === "recompute") {
      // Do not clobber sync/missing-ticker warnings that `runSimulation` just
      // published when React commits its `setStockUniverse(universe)` update.
      const lastFetched = lastFetchedComputationRef.current;
      if (
        lastFetched &&
        lastFetched.universe === stockUniverse &&
        lastFetched.baseValue === baseValue &&
        lastFetched.basketSignature === serializeBasketSignature(basket)
      ) {
        return;
      }
      lastFetchedComputationRef.current = null;
      // Weights changed, or the server returned no price rows for one of the
      // tickers: recompute from the data we already have. Re-fetching cannot
      // add missing data and previously looped forever at ~4 requests/second
      // (each response replaced stockUniverse, re-triggering this effect).
      setCustomSeries((prev) => {
        const next = calculateCustomIndex(basket, stockUniverse, baseValue);
        return sameSeries(prev, next) ? prev : next;
      });
      // The data was computed locally from the cached universe, so a warning
      // about an earlier failed sync no longer describes what is displayed.
      // Carried-forward and missing-ticker disclosures still do.
      setSyncWarnings((prev) => {
        const coverageWarnings = getIndexCoverageWarnings(basket, stockUniverse);
        const requestBasket = sanitizeBasketForRequest(basket).basket;
        const missingTickers = getMissingPriceDataTickers(requestBasket, stockUniverse);
        const next =
          missingTickers.length > 0
            ? Array.from(
                new Set([
                  ...coverageWarnings,
                  `一部銘柄の価格データが取得できませんでした: ${missingTickers.join(", ")}`,
                ]),
              )
            : coverageWarnings;
        return sameWarnings(prev, next) ? prev : next;
      });
      return;
    }

    if (action === "idle") {
      // Already fetched for this ticker set but no series are available;
      // re-fetching would loop without ever satisfying the completeness check.
      return;
    }

    // The ticker set changed: the in-flight request (if any) was started for
    // the previous basket, so it is invalidated immediately. The replacement
    // request is debounced below; without invalidating here the obsolete
    // response could land in that window and overwrite the new basket's data.
    abortInFlight();

    // Debounce server fetch when tickers are added/removed
    const timer = setTimeout(() => {
      debounceTimerRef.current = null;
      runSimulation();
    }, 250);
    debounceTimerRef.current = timer;

    return () => {
      clearTimeout(timer);
      if (debounceTimerRef.current === timer) {
        debounceTimerRef.current = null;
      }
    };
  }, [currentTickersKey, basket, baseValue, stockUniverse, runSimulation, abortInFlight]);

  // Cancel inflight simulation requests when component unmounts
  useEffect(() => {
    return () => {
      abortInFlight();
    };
  }, [abortInFlight]);

  // Filter series according to timeframe
  const filteredCustomSeries = useMemo(() => {
    if (customSeries.length === 0) return [];
    return filterByTimeframe(customSeries, timeframe);
  }, [customSeries, timeframe]);

  const activeBenchmarkData = isBenchmarkDataForSymbol(benchmarkData, selectedBenchmark)
    ? benchmarkData
    : null;

  const filteredBenchmarkSeries = useMemo(() => {
    if (activeBenchmarkData && activeBenchmarkData.series.length > 0) {
      return filterByTimeframe(activeBenchmarkData.series, timeframe);
    }
    if (filteredCustomSeries.length > 0) {
      const dates = filteredCustomSeries.map((p) => p.date);
      return generateFallbackBenchmarkSeries(selectedBenchmark, dates);
    }
    return [];
  }, [activeBenchmarkData, filteredCustomSeries, selectedBenchmark, timeframe]);

  // The benchmark line and the alpha metric must never read as real market
  // data when the snapshot API is unavailable: disclose the generated fallback
  // the same way the custom series does. A single-point series cannot yield a
  // return (it is 0% by construction), so alpha would silently equal the whole
  // custom return — that applies to the Worker's baseline placeholder as well
  // as to a comparison window that the timeframe filter collapsed to one point.
  //
  // The flag describes what is *displayed*, not what has been requested. While
  // the snapshot request is still in flight the displayed comparison line is
  // the generated fallback, so it has to be disclosed from the first frame.
  // Short-circuiting on `benchmarkLoading` reported "not a demo" for the whole
  // request, which presented a fabricated benchmark curve and the alpha
  // derived from it as real market data.
  const usingDemoBenchmark = useMemo(
    () => isDemoBenchmarkSeries(activeBenchmarkData, filteredBenchmarkSeries),
    [activeBenchmarkData, filteredBenchmarkSeries],
  );

  // Calculate quantitative risk metrics
  const metrics = useMemo<RiskMetrics>(() => {
    if (filteredCustomSeries.length < 2) {
      return {
        annualReturn: 0,
        annualVolatility: 0,
        sharpeRatio: 0,
        maxDrawdown: 0,
        beta: null,
        winRate: 0,
        bestDay: 0,
        worstDay: 0,
      };
    }
    return calculateRiskMetrics(filteredCustomSeries, filteredBenchmarkSeries);
  }, [filteredCustomSeries, filteredBenchmarkSeries]);

  // Calculate period returns and alpha
  const { periodCustomReturnPct, periodBenchmarkReturnPct, alphaPct } = useMemo(() => {
    return calculatePeriodReturns(filteredCustomSeries, filteredBenchmarkSeries);
  }, [filteredCustomSeries, filteredBenchmarkSeries]);

  // Calculate constituent performance & contribution
  const constituentsPerformance = useMemo<ConstituentPerformance[]>(() => {
    return calculateConstituentPerformance(basket, stockUniverse, timeframe);
  }, [basket, stockUniverse, timeframe]);

  return {
    customSeries,
    filteredCustomSeries,
    filteredBenchmarkSeries,
    stockUniverse,
    metrics,
    periodCustomReturnPct,
    periodBenchmarkReturnPct,
    alphaPct,
    constituentsPerformance,
    loading,
    benchmarkLoading,
    error,
    syncWarnings,
    /** True when the preview shows generated demo prices instead of API data. */
    usingDemoData,
    /** True when the benchmark comparison is generated demo data. */
    usingDemoBenchmark,
    timeframe,
    setTimeframe,
    selectedBenchmark,
    setSelectedBenchmark,
    runSimulation,
  };
}

function sanitizeMetricPct(val: number): number {
  // 非有限値 (NaN/Infinity) は 0 に落とす。Number(NaN.toFixed(2)) は NaN の
  // ままなので、ここで止めないと表示系へ NaN が漏れる。
  if (!Number.isFinite(val)) return 0;
  return Math.abs(val) < 0.005 || Object.is(val, -0) ? 0 : Number(val.toFixed(2));
}

/** Last point whose date is on or before `date` (series are ISO-dated and ordered). */
function lastPointOnOrBefore(series: PricePoint[], date: string): PricePoint | undefined {
  let match: PricePoint | undefined;
  for (const p of series) {
    if (p.date <= date) {
      match = p;
    } else if (p.date > date) {
      break;
    }
  }
  return match;
}

export function calculatePeriodReturns(
  filteredCustomSeries: PricePoint[],
  filteredBenchmarkSeries: PricePoint[],
): {
  periodCustomReturnPct: number;
  periodBenchmarkReturnPct: number;
  alphaPct: number;
} {
  let customReturn = 0;
  if (filteredCustomSeries.length >= 2) {
    const start = filteredCustomSeries[0].value ?? filteredCustomSeries[0].close;
    const end =
      filteredCustomSeries[filteredCustomSeries.length - 1].value ??
      filteredCustomSeries[filteredCustomSeries.length - 1].close;
    // end が null/欠損だと (end - start) が 0 扱いで -100% と表示されるため、
    // 両端が有限正値のときだけリターンを計算する。
    if (start > 0 && Number.isFinite(start) && Number.isFinite(end)) {
      customReturn = sanitizeMetricPct(((end - start) / start) * 100);
    }
  }

  let benchmarkReturn = 0;
  if (filteredBenchmarkSeries.length >= 1 && filteredCustomSeries.length >= 2) {
    const customStartDate = filteredCustomSeries[0].date;
    const customEndDate = filteredCustomSeries[filteredCustomSeries.length - 1].date;

    // Find the benchmark baseline price corresponding to custom start date.
    let startPoint: PricePoint | undefined;
    for (const p of filteredBenchmarkSeries) {
      if (p.date <= customStartDate && p.close > 0) {
        startPoint = p;
      } else if (p.date > customStartDate) {
        break;
      }
    }
    if (!startPoint && filteredBenchmarkSeries.length > 0) {
      startPoint = filteredBenchmarkSeries.find((p) => p.close > 0);
    }

    // Find the benchmark ending price corresponding to custom end date.
    let endPoint: PricePoint | undefined;
    for (const p of filteredBenchmarkSeries) {
      if (p.date <= customEndDate && p.close > 0) {
        endPoint = p;
      } else if (p.date > customEndDate) {
        break;
      }
    }
    if (!endPoint && filteredBenchmarkSeries.length > 0) {
      endPoint = filteredBenchmarkSeries[filteredBenchmarkSeries.length - 1];
    }

    if (
      startPoint &&
      endPoint &&
      startPoint.close > 0 &&
      endPoint.close > 0 &&
      startPoint !== endPoint &&
      startPoint.date !== endPoint.date
    ) {
      benchmarkReturn = sanitizeMetricPct(
        ((endPoint.close - startPoint.close) / startPoint.close) * 100,
      );

      // The benchmark is capped at 1y of history while a basket can keep a
      // longer legacy history (and a benchmark may simply lack the custom
      // series' holidays). Whenever the chosen benchmark baseline/end lies
      // outside the custom window, the two returns would cover different
      // spans and alpha would silently absorb the uncovered gap, so the
      // custom return is rebased onto exactly the benchmark's window.
      if (startPoint.date > customStartDate || endPoint.date < customEndDate) {
        const alignedStart =
          lastPointOnOrBefore(filteredCustomSeries, startPoint.date) ?? filteredCustomSeries[0];
        const alignedEnd =
          lastPointOnOrBefore(filteredCustomSeries, endPoint.date) ??
          filteredCustomSeries[filteredCustomSeries.length - 1];
        const startValue = alignedStart.value ?? alignedStart.close;
        const endValue = alignedEnd.value ?? alignedEnd.close;
        if (alignedStart === alignedEnd) {
          // No custom observation inside the shared window: report no change
          // rather than a return measured outside the comparison period.
          customReturn = 0;
        } else if (startValue > 0 && Number.isFinite(startValue) && Number.isFinite(endValue)) {
          customReturn = sanitizeMetricPct(((endValue - startValue) / startValue) * 100);
        } else {
          customReturn = 0;
        }
      }
    } else if (
      startPoint &&
      endPoint &&
      startPoint.close > 0 &&
      endPoint.close > 0 &&
      (startPoint === endPoint || startPoint.date === endPoint.date)
    ) {
      // A single usable benchmark point cannot express a return (0% by
      // construction). Keep the custom window so the index's own return stays
      // accurate; `usingDemoBenchmark` discloses that alpha is not comparable.
      benchmarkReturn = 0;
    }
  }
  // 自己系列が1点以下のときはリターン自体が測定不能なので、ベンチマークのみの
  // リターンは計算しない (alpha が -benchmark と誤表示になるのを防ぐ)。
  // 旧実装の「ベンチマークだけ >= 2 点」分岐はこの意図を欠いており、削除した。

  const alpha = sanitizeMetricPct(customReturn - benchmarkReturn);
  return {
    periodCustomReturnPct: customReturn,
    periodBenchmarkReturnPct: benchmarkReturn,
    alphaPct: alpha,
  };
}

export function calculateConstituentPerformance(
  basket: BasketItem[],
  stockUniverse: StockSeries[],
  timeframe: Timeframe,
): ConstituentPerformance[] {
  if (basket.length === 0 || stockUniverse.length === 0) return [];

  const normBasket = normalizeWeights(basket);
  const universeMap = new Map(stockUniverse.map((s) => [normalizeTicker(s.ticker), s]));

  return normBasket.map((item) => {
    const normItemTicker = normalizeTicker(item.ticker);
    const stock = universeMap.get(normItemTicker);
    if (!stock || !Array.isArray(stock.series) || stock.series.length === 0) {
      return {
        ticker: normItemTicker,
        name: item.name,
        theme: item.theme,
        weight: item.weight,
        startPrice: 0,
        latestPrice: 0,
        periodReturnPct: 0,
        contributionPct: 0,
      };
    }

    // Filter stock series to current timeframe
    const filteredStockSeries = filterByTimeframe(stock.series, timeframe);
    const start =
      filteredStockSeries.length > 0 ? filteredStockSeries[0].close : stock.series[0].close;
    const latest =
      filteredStockSeries.length > 0
        ? filteredStockSeries[filteredStockSeries.length - 1].close
        : stock.series[stock.series.length - 1].close;

    // 欠損・非有限の終値は (latest - start) が 0 扱いで -100%/NaN になるため、
    // 両端が有限正値のときだけリターンを計算する。
    const retPct =
      start > 0 && Number.isFinite(start) && Number.isFinite(latest)
        ? ((latest - start) / start) * 100
        : 0;
    const safeRetPct = sanitizeMetricPct(retPct);
    const contribution = sanitizeMetricPct((item.weight / 100) * safeRetPct);

    return {
      ticker: normItemTicker,
      name: item.name,
      theme: item.theme,
      weight: item.weight,
      startPrice: Number.isFinite(start) && start > 0 ? start : 0,
      latestPrice: Number.isFinite(latest) && latest > 0 ? latest : 0,
      periodReturnPct: safeRetPct,
      contributionPct: contribution,
    };
  });
}
export function getTickerBasePrice(ticker: string): number {
  const KNOWN_PRICES: Record<string, number> = {
    "7203": 2850,
    "9984": 9150,
    "8035": 25800,
    "6857": 8450,
    "6758": 3220,
    "9983": 44800,
    "8306": 1650,
    "8058": 3320,
    "7974": 8620,
    "6861": 68500,
    "3778": 4850,
    "6501": 3950,
    "9432": 162,
    "5803": 5420,
    "6920": 21500,
  };
  const cleanTicker = normalizeTicker(ticker).replace(/\.T$/, "");
  if (Object.hasOwn(KNOWN_PRICES, cleanTicker)) return KNOWN_PRICES[cleanTicker];
  let hash = 0;
  for (let i = 0; i < cleanTicker.length; i++)
    hash = (hash * 31 + cleanTicker.charCodeAt(i)) & 0xffff;
  return 1000 + (hash % 4000);
}

/** Weekday of an ISO calendar date, independent of the machine time zone. */
function weekdayOfIsoDate(date: string): number {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

export function generateFallbackStockUniverse(basket: BasketItem[], days = 180): StockSeries[] {
  const dates: string[] = [];
  // Step back by whole JST calendar days, not fixed 24h intervals: across a
  // DST fall-back the local day is 25h long, so `- i * 24h` can land two
  // steps on the same JST date and duplicate series points.
  const todayJst = jstDateString(new Date());
  const [todayYear, todayMonth, todayDay] = todayJst.split("-").map(Number);
  const todayUtcMs = Date.UTC(todayYear, todayMonth - 1, todayDay);
  for (let i = days; i >= 0; i--) {
    const shifted = new Date(todayUtcMs - i * 24 * 60 * 60 * 1000);
    const year = shifted.getUTCFullYear();
    const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
    const day = String(shifted.getUTCDate()).padStart(2, "0");
    const date = `${year}-${month}-${day}`;
    const dayOfWeek = weekdayOfIsoDate(date);
    if (dayOfWeek !== 0 && dayOfWeek !== 6) {
      dates.push(date);
    }
  }

  return basket.map((item) => {
    const normTicker = normalizeTicker(item.ticker);
    const base = getTickerBasePrice(normTicker);
    let current = base;
    let seed = 0;
    for (let i = 0; i < normTicker.length; i++) seed += normTicker.charCodeAt(i);

    const series: PricePoint[] = dates.map((date, idx) => {
      const pseudoRand = Math.sin(seed * (idx + 1) * 0.73) * 0.5 + 0.5;
      const trend = (idx / dates.length) * 0.06;
      const dailyChange = (pseudoRand - 0.48) * 0.035 + trend * 0.008;
      current = Math.max(1, current * (1 + dailyChange));
      return { date, close: Number(current.toFixed(1)) };
    });

    return {
      ticker: item.ticker,
      name: item.name,
      theme: item.theme,
      sector: item.theme,
      latestPrice: series[series.length - 1]?.close ?? base,
      series,
      isDemoData: true,
    };
  });
}

export function generateFallbackBenchmarkSeries(
  symbol: BenchmarkSymbol,
  dates: string[],
): PricePoint[] {
  let basePrice = 38000;
  if (symbol === "^GSPC") basePrice = 5500;
  if (symbol === "USDJPY=X") basePrice = 150;
  if (symbol === "BTC-USD") basePrice = 65000;

  let current = basePrice;
  return dates.map((date, idx) => {
    const pseudoRand = Math.sin((idx + 3) * 0.51) * 0.5 + 0.5;
    const dailyChange = (pseudoRand - 0.49) * 0.02 + 0.0003;
    current = Math.max(1, current * (1 + dailyChange));
    return { date, close: Number(current.toFixed(1)) };
  });
}
