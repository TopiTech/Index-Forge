import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { motion } from "framer-motion";
import {
  Briefcase,
  TrendingUp,
  TrendingDown,
  Plus,
  Trash2,
  Sparkles,
  BookmarkPlus,
  Check,
  Lock,
  KeyRound,
  Eye,
  EyeOff,
  ArrowLeft,
  AlertCircle,
  RefreshCw,
  Download,
  Upload,
  PieChart,
  Coins,
  Shield,
  User,
} from "lucide-react";
import { useAuth, type AuthAttemptResult } from "../hooks/useAuth";
import { useLockoutCountdown } from "../hooks/useLockoutCountdown";
import { useTurnstileConfig } from "../hooks/useTurnstileConfig";
import { ModalBase } from "./ModalBase";
import { TurnstileWidget, type TurnstileWidgetRef } from "./TurnstileWidget";
import {
  loadPortfolioPositions,
  savePortfolioPositions,
  loadWatchlist,
  saveWatchlist,
  hasPersistedPortfolio,
  hasPersistedWatchlist,
  calculatePortfolioSummary,
  convertPortfolioToCustomIndexBasket,
  createPortfolioPosition,
  consumeSaveFailure,
  readPersistedJson,
  todayJstDateString,
  STORAGE_KEY_PORTFOLIO,
  STORAGE_KEY_WATCHLIST,
  type PortfolioPosition,
} from "../lib/portfolioStorage";
import {
  serializePortfolioToCsv,
  deserializePortfolioFromCsv,
  calculateDiversificationScore,
} from "../lib/indexSerialization";
import { toSafeDownloadFileName } from "../lib/downloadFileName";
import { downloadBlob } from "../lib/downloadFile";
import { normalizeTicker } from "../lib/indexEngine";
import { isValidTicker } from "../lib/apiContract";
import {
  changeTone,
  formatSignedAmount,
  formatSignedPercent,
  type ChangeTone,
} from "./changeTone";
import {
  getStockFundamentals,
  fetchStockFundamentals,
  type StockQuoteFundamentals,
} from "../lib/marketDataService";
import { POPULAR_STOCKS, PRESET_STOCKS, searchPopularStocks } from "../data/popularStocks";
import { getUniverseStockByTicker } from "../data/stockUniverse";
import { DEFAULT_USD_JPY_RATE } from "../data/marketConstants";
import { getStockCurrency, formatStockPrice } from "../lib/currency";
import { useTheme } from "../lib/theme";
import type { PageView } from "../lib/navigation";
import { useToast } from "./Toast";
import { useRegisterFreshness } from "../contexts/FreshnessContext";

interface PortfolioManagerPageProps {
  onNavigate: (view: PageView, searchParams?: string) => void;
  onOpenStockDetail: (ticker: string) => void;
  onConvertAndCreateCustomIndex?: (
    basket: { ticker: string; name: string; theme: string; weight: number }[],
  ) => void;
}

const SECTOR_COLORS = [
  "#00e5ff",
  "#a855f7",
  "#10b981",
  "#f59e0b",
  "#ec4899",
  "#3b82f6",
  "#14b8a6",
  "#8b5cf6",
  "#f97316",
  "#64748b",
];

/**
 * Largest portfolio CSV accepted by the importer.
 *
 * `FileReader.readAsText` loads the whole selection into memory as one string,
 * so an accidentally chosen huge file froze the page before any row parser
 * could reject it. A holdings export is a few kilobytes; 5 MB is a generous
 * ceiling that still bounds memory use.
 */
const MAX_CSV_IMPORT_BYTES = 5 * 1024 * 1024;
export const MAX_CSV_IMPORT_SIZE_LABEL = "5MB";

export function PortfolioManagerPage({
  onNavigate,
  onOpenStockDetail,
  onConvertAndCreateCustomIndex,
}: PortfolioManagerPageProps) {
  const { isAuthenticated, login, adminLogin, loading: authLoading } = useAuth();
  const { theme } = useTheme();
  const [positions, setPositions] = useState<PortfolioPosition[]>(() =>
    isAuthenticated ? loadPortfolioPositions() : [],
  );
  const [watchlist, setWatchlist] = useState<string[]>(() =>
    isAuthenticated ? loadWatchlist() : [],
  );
  const [liveQuotes, setLiveQuotes] = useState<Map<string, StockQuoteFundamentals>>(new Map());
  // Live USD/JPY rate for the JPY valuation of USD positions. Kept out of
  // liveQuotes so the summary never picks up a demo/reference FX price from
  // the map; when unset the summary keeps its documented fallback constant.
  const [usdJpyRate, setUsdJpyRate] = useState<number | undefined>(undefined);
  /**
   * S9: the FX rate and its provenance are shown in three notes. They are
   * derived once here so a fallback constant can never be labelled
   * "real-time" by one of the notes while another says "reference".
   */
  const fxRate = usdJpyRate ?? DEFAULT_USD_JPY_RATE;
  const fxRateIsLive = usdJpyRate !== undefined;
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  const [activeTab, setActiveTab] = useState<"HOLDINGS" | "WATCHLIST">("HOLDINGS");

  useRegisterFreshness("portfolio", {
    loading: refreshing,
    updatedAt: lastUpdatedAt,
    typeLabel: "ポートフォリオ",
  });
  // The preset portfolio/watchlist is a first-visit preview. Persisting it
  // before the user edits the lists would silently store holdings they never
  // entered, so the save effects stay disabled until the first user edit.
  const positionsPersistedRef = useRef(hasPersistedPortfolio());
  const watchlistPersistedRef = useRef(hasPersistedWatchlist());
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // G-5: CSV reads are owned by this component. A new selection aborts the
  // previous FileReader and advances the sequence, so a slow earlier read can
  // never overwrite the latest file or call setState after unmount.
  const csvReaderRef = useRef<FileReader | null>(null);
  const csvImportSequenceRef = useRef(0);
  const { success, info, warning, error: notifySaveError } = useToast();
  // 自動保存失敗は同一エラーの連打を避けるため1回だけ通知し、
  // 次の成功保存で再通知を許可する。
  const positionsSaveFailureNotifiedRef = useRef(false);
  const watchlistSaveFailureNotifiedRef = useRef(false);

  // Auth gate inline login state
  const [authMode, setAuthMode] = useState<"admin" | "user">("admin");
  const [authPassword, setAuthPassword] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [authSecretCode, setAuthSecretCode] = useState("");
  const [showSecretCode, setShowSecretCode] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [remainingAttempts, setRemainingAttempts] = useState<number | null>(null);
  const [adminLockout, setAdminLockout] = useState(false);
  const {
    isLocked,
    remainingSeconds: lockoutRemainingSeconds,
    syncLockout,
  } = useLockoutCountdown({
    onExpire: () => {
      setAuthError(null);
      setAdminLockout(false);
      setRemainingAttempts(null);
    },
  });
  const [isSubmittingAuth, setIsSubmittingAuth] = useState(false);
  const turnstileRef = useRef<TurnstileWidgetRef>(null);
  const adminLocked = authMode === "admin" && (adminLockout || isLocked);

  useEffect(() => {
    if (!adminLocked) return;
    setTurnstileToken("");
    turnstileRef.current?.reset();
  }, [adminLocked]);

  // New position form state
  const [newTicker, setNewTicker] = useState("7203");
  const [newName, setNewName] = useState("トヨタ自動車");
  const [newShares, setNewShares] = useState("100");
  const [newAverageCost, setNewAverageCost] = useState("2500");
  const [addError, setAddError] = useState<string | null>(null);
  const addTickerInputRef = useRef<HTMLInputElement>(null);
  const lastAutoResolvedNameRef = useRef("トヨタ自動車");
  const lastAutoCostRef = useRef("2500");

  const openAddModal = useCallback(() => {
    setAddError(null);
    setIsAddModalOpen(true);
  }, []);

  const selectStockForAddForm = useCallback((ticker: string, name: string) => {
    setNewTicker(ticker);
    setNewName(name);
    lastAutoResolvedNameRef.current = name;
    const f = getStockFundamentals(ticker);
    if (f && f.price > 0) {
      const priceText = String(f.price);
      setNewAverageCost(priceText);
      lastAutoCostRef.current = priceText;
    }
    setAddError(null);
  }, []);

  const mountedRef = useRef(true);
  const requestIdRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
      csvImportSequenceRef.current += 1;
      csvReaderRef.current?.abort();
      csvReaderRef.current = null;
    };
  }, []);

  // Fetch Turnstile config and lockout state if unauthenticated
  const { siteKey: turnstileSiteKey, loading: turnstileConfigLoading } = useTurnstileConfig({
    enabled: !isAuthenticated,
    onUnavailable: () => {
      setTurnstileToken("");
      setAuthError("ロボット確認の設定を取得できませんでした。時間をおいて再試行してください");
    },
    onLockout: (lockout) => {
      syncLockout(lockout.locked, lockout.remainingSeconds);
      setAdminLockout(lockout.locked);
      setRemainingAttempts(lockout.remainingAttempts);
    },
  });

  // Synchronize positions & watchlist when auth state changes.
  //
  // The transition is handled in an effect, not during render: doing it in
  // the render phase wrote to refs and called setState from the render body,
  // so a discarded render left the "already handled" flag flipped while the
  // queued state update was never committed. The portfolio then stayed empty
  // and the sample-portfolio banner was suppressed as well, with no error
  // shown anywhere.
  const isAuthTransitionRef = useRef(false);
  useEffect(() => {
    // The auto-save effects below must not run for the state that is about to
    // be replaced by the persisted positions.
    isAuthTransitionRef.current = true;
    if (isAuthenticated) {
      positionsPersistedRef.current = hasPersistedPortfolio();
      watchlistPersistedRef.current = hasPersistedWatchlist();
      setPositions(loadPortfolioPositions());
      setWatchlist(loadWatchlist());
    } else {
      // Invalidate any in-flight live quote fetch and clear session-scoped
      // market state so previous session data cannot leak into logged-out UI.
      requestIdRef.current += 1;
      setPositions([]);
      setWatchlist([]);
      setLiveQuotes(new Map());
      setUsdJpyRate(undefined);
      setLastUpdatedAt(null);
      setRefreshing(false);
    }
  }, [isAuthenticated]);

  // Keep this tab in sync with other tabs that changed the persisted
  // portfolio. Without this, a tab that still holds the pre-change array
  // silently deleted the other tab's entries on its next auto-save.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleStorage = (event: StorageEvent) => {
      if (!isAuthenticated) return;
      // `key === null` means the other tab cleared the whole storage, so both
      // lists have to be reloaded; keeping the stale copy would write it back
      // on this tab's next auto-save.
      if (event.key === null || event.key === STORAGE_KEY_PORTFOLIO) {
        // The incoming list is persisted data, so the "first visit sample"
        // flag has to follow it. Without this the next add takes the
        // sample branch (`setPositions([newPos])`) and deletes the other
        // tab's holdings.
        positionsPersistedRef.current = hasPersistedPortfolio();
        setPositions(loadPortfolioPositions());
      }
      if (event.key === null || event.key === STORAGE_KEY_WATCHLIST) {
        watchlistPersistedRef.current = hasPersistedWatchlist();
        setWatchlist(loadWatchlist());
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, [isAuthenticated]);

  useEffect(() => {
    if (isAuthTransitionRef.current) {
      return;
    }
    if (isAuthenticated && positionsPersistedRef.current) {
      // Writing an identical payload is a no-op that still fires a `storage`
      // event in the other tabs, which would start a cross-tab write loop.
      if (JSON.stringify(positions) === readPersistedJson(STORAGE_KEY_PORTFOLIO)) {
        return;
      }
      savePortfolioPositions(positions);
      // 保存結果を黙って捨てると、クォータ超過やストレージ無効で
      // 「保存済み」のままデータを失う。失敗はトーストで明示する
      // (同一エラーは1回だけ通知し、成功保存で再通知を再開)。
      if (consumeSaveFailure()) {
        if (!positionsSaveFailureNotifiedRef.current) {
          positionsSaveFailureNotifiedRef.current = true;
          notifySaveError(
            "保有銘柄の自動保存に失敗しました。ブラウザのストレージ容量を確認してください(保存されていない変更がある可能性があります)",
          );
        }
      } else {
        positionsSaveFailureNotifiedRef.current = false;
      }
    }
  }, [positions, isAuthenticated, notifySaveError]);

  useEffect(() => {
    if (isAuthTransitionRef.current) {
      return;
    }
    if (isAuthenticated && watchlistPersistedRef.current) {
      // Same no-op guard as the positions list.
      if (JSON.stringify(watchlist) === readPersistedJson(STORAGE_KEY_WATCHLIST)) {
        return;
      }
      saveWatchlist(watchlist);
      // 保有銘柄と同じ理由で、ウォッチリストの自動保存失敗も通知する。
      if (consumeSaveFailure()) {
        if (!watchlistSaveFailureNotifiedRef.current) {
          watchlistSaveFailureNotifiedRef.current = true;
          notifySaveError(
            "ウォッチリストの自動保存に失敗しました。ブラウザのストレージ容量を確認してください(保存されていない変更がある可能性があります)",
          );
        }
      } else {
        watchlistSaveFailureNotifiedRef.current = false;
      }
    }
  }, [watchlist, isAuthenticated, notifySaveError]);

  useEffect(() => {
    if (isAuthTransitionRef.current) {
      // Reset after this commit's save effects have run. Microtasks drain
      // before React commits the follow-up render that carries the loaded
      // positions, so a microtask reset could clear the flag early and let
      // the save effects rewrite the loaded state. A macrotask (setTimeout 0)
      // runs after that commit, and the equality guard in the save effects
      // still prevents a redundant write in between. When the auth transition
      // loads identical arrays (empty -> empty) this is the only reset path,
      // so the flag can never wedge and swallow the first real edit.
      const timer = setTimeout(() => {
        isAuthTransitionRef.current = false;
      }, 0);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [positions, watchlist]);

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(event.key)) {
      return;
    }
    event.preventDefault();
    const tabs = Array.from(
      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]') || [],
    );
    const currentIndex = tabs.indexOf(event.currentTarget);
    if (currentIndex < 0) return;

    let nextIndex = currentIndex;
    if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    else if (event.key === "ArrowRight" || event.key === "ArrowDown")
      nextIndex = (currentIndex + 1) % tabs.length;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp")
      nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;

    tabs[nextIndex]?.focus();
    tabs[nextIndex]?.click();
  };

  const handleInlineLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = authPassword.trim();


    if (authMode === "admin") {
      if (adminLocked) {
        setAuthError(`アカウントが一時ロックされています。残り約${Math.ceil(lockoutRemainingSeconds / 60)}分後に再試行してください。`);
        return;
      }
      if (!trimmed) {
        setAuthError("管理者パスワードを入力してください");
        return;
      }
      if (!authSecretCode.trim()) {
        setAuthError("秘密の暗号を入力してください（ひらがな・カタカナも入力可能です）");
        return;
      }
      if (!turnstileSiteKey) {
        setAuthError("ロボット確認を利用できません。時間をおいてページを再読み込みしてください");
        return;
      }
      if (!turnstileToken.trim()) {
        setAuthError("Turnstile認証（ロボット確認）を完了してください");
        return;
      }

      setAuthError(null);
      setIsSubmittingAuth(true);
      let res: AuthAttemptResult;
      try {
        res = await adminLogin(
          trimmed,
          authSecretCode.normalize("NFC").trim(),
          turnstileToken.trim(),
        );
      } catch (loginErr) {
        // A rejected login (network abort, non-JSON 5xx) must not strand the
        // form in the authenticating state: surface the failure and reset.
        if (mountedRef.current) {
          setIsSubmittingAuth(false);
          setAuthError(
            loginErr instanceof Error
              ? loginErr.message
              : "ログイン処理に失敗しました。時間をおいて再試行してください",
          );
        }
        return;
      }
      if (!mountedRef.current) return;
      setIsSubmittingAuth(false);

      if (res.ok) {
        positionsPersistedRef.current = hasPersistedPortfolio();
        watchlistPersistedRef.current = hasPersistedWatchlist();
        setPositions(loadPortfolioPositions());
        setWatchlist(loadWatchlist());
        setAuthPassword("");
        setAuthSecretCode("");
        setTurnstileToken("");
        success("管理者としてログインしました。ポートフォリオ管理機能をご利用いただけます。");
      } else if (res.cancelled) {
        // The attempt was superseded (a newer attempt or a logout): it did not
        // fail, so no error is shown and the solved Turnstile token is kept.
        return;
      } else {
        if (res.locked) {
          setAdminLockout(true);
          syncLockout(true, res.remainingSeconds || 900);
          setRemainingAttempts(0);
        } else if (typeof res.remainingAttempts === "number") {
          setRemainingAttempts(res.remainingAttempts);
        }
        setAuthError(res.error || "管理者認証に失敗しました");
        if (turnstileRef.current) {
          turnstileRef.current.reset();
          setTurnstileToken("");
        }
      }
    } else {
      if (!trimmed) {
        setAuthError("パスワードを入力してください");
        return;
      }

      setAuthError(null);
      setIsSubmittingAuth(true);
      let res: AuthAttemptResult;
      try {
        res = await login(trimmed);
      } catch (loginErr) {
        if (mountedRef.current) {
          setIsSubmittingAuth(false);
          setAuthError(
            loginErr instanceof Error
              ? loginErr.message
              : "ログイン処理に失敗しました。時間をおいて再試行してください",
          );
        }
        return;
      }
      if (!mountedRef.current) return;
      setIsSubmittingAuth(false);
      if (res.ok) {
        positionsPersistedRef.current = hasPersistedPortfolio();
        watchlistPersistedRef.current = hasPersistedWatchlist();
        setPositions(loadPortfolioPositions());
        setWatchlist(loadWatchlist());
        setAuthPassword("");
        success("ログインしました。ポートフォリオ管理機能をご利用いただけます。");
      } else if (!res.cancelled) {
        setAuthError(res.error || "パスワードが正しくありません");
      }
    }
  };

  const quoteTickersKey = useMemo(
    () =>
      Array.from(
        new Set([
          ...positions.map((p) => normalizeTicker(p.ticker)),
          ...watchlist.map((w) => normalizeTicker(w)),
        ]),
      )
        .filter(Boolean)
        .join("|"),
    [positions, watchlist],
  );

  const loadLiveQuotes = useCallback(
    async (forceRefresh = false) => {
      const baseTickers = quoteTickersKey ? quoteTickersKey.split("|") : [];
      if (baseTickers.length === 0) return;
      const needsUsdJpy = baseTickers.some((ticker) => getStockCurrency(ticker) === "$");
      const allTickers = Array.from(
        new Set([
          ...baseTickers,
          // Only fetched when a USD position exists: the JPY totals otherwise
          // silently used a hardcoded FX constant instead of the live rate.
          ...(needsUsdJpy ? ["USDJPY=X"] : []),
        ]),
      ).filter(Boolean);
      if (allTickers.length === 0) return;
      const requestId = ++requestIdRef.current;
      setRefreshing(true);
      try {
        const entries = await Promise.all(
          allTickers.map(async (ticker) => {
            try {
              const data = await fetchStockFundamentals(ticker, forceRefresh);
              return [normalizeTicker(ticker), data] as const;
            } catch {
              return null;
            }
          }),
        );
        if (!mountedRef.current || requestId !== requestIdRef.current) return;
        setLiveQuotes((prev) => {
          const next = new Map(prev);
          for (const entry of entries) {
            if (entry && entry[0] !== "USDJPY=X") {
              next.set(entry[0], entry[1]);
            }
          }
          return next;
        });
        // Demo/reference rows are generated locally, so a fetch timestamp for
        // them made the header claim a fresh refresh (same DATA-26 rule the
        // screener already applies: only rows with real provenance are live).
        // FX is fetched only to value USD holdings; it is not a holding quote.
        // Counting it here made a demo-only portfolio claim a fresh refresh
        // just because USDJPY=X happened to be real (P1-02).
        const hasLiveRows = entries.some(
          (entry) =>
            entry !== null && entry[0] !== "USDJPY=X" && !entry[1].isDemoData,
        );
        setLastUpdatedAt(hasLiveRows ? Date.now() : null);
        const fxEntry = entries.find((entry) => entry && entry[0] === "USDJPY=X");
        if (
          fxEntry &&
          !fxEntry[1].isDemoData &&
          Number.isFinite(fxEntry[1].price) &&
          fxEntry[1].price > 0
        ) {
          setUsdJpyRate(fxEntry[1].price);
        } else {
          // No usable live FX rate in this refresh: drop a previously fetched
          // rate so the UI falls back to the disclosed reference rate instead
          // of keeping a stale value labeled as real-time.
          setUsdJpyRate(undefined);
        }
      } finally {
        if (mountedRef.current && requestId === requestIdRef.current) {
          setRefreshing(false);
        }
      }
    },
    [quoteTickersKey],
  );

  useEffect(() => {
    if (isAuthenticated) {
      void loadLiveQuotes();
    }
  }, [isAuthenticated, loadLiveQuotes]);

  // positions / liveQuotes / usdJpyRate が変わらない再描画(入力欄のタイピング
  // 等)でサマリー全体を再計算しない。結果はソート済みリストや表示全体に
  // 波及するため、依存が変わったときだけ再構築する。
  const summary = useMemo(
    () => calculatePortfolioSummary(positions, { liveQuotes, usdJpyRate }),
    [positions, liveQuotes, usdJpyRate],
  );
  const [tableSortField, setTableSortField] = useState<"name" | "marketValue" | "unrealizedProfitPercent" | null>(null);
  const [tableSortAsc, setTableSortAsc] = useState<boolean>(true);

  const sortedPositions = useMemo(() => {
    const list = [...summary.positions];
    if (tableSortField === "name") {
      list.sort((a, b) => {
        const cmp = a.name.localeCompare(b.name, "ja", { numeric: true });
        return tableSortAsc ? cmp : -cmp;
      });
    } else if (tableSortField === "marketValue") {
      list.sort((a, b) => {
        const valA = Number.isFinite(a.marketValueJpy) ? (a.marketValueJpy as number) : a.marketValue;
        const valB = Number.isFinite(b.marketValueJpy) ? (b.marketValueJpy as number) : b.marketValue;
        const safeA = Number.isFinite(valA) ? valA : 0;
        const safeB = Number.isFinite(valB) ? valB : 0;
        return tableSortAsc ? safeA - safeB : safeB - safeA;
      });
    } else if (tableSortField === "unrealizedProfitPercent") {
      list.sort((a, b) => {
        const pA = Number.isFinite(a.unrealizedProfitPercent) ? a.unrealizedProfitPercent : 0;
        const pB = Number.isFinite(b.unrealizedProfitPercent) ? b.unrealizedProfitPercent : 0;
        return tableSortAsc ? pA - pB : pB - pA;
      });
    }
    return list;
  }, [summary.positions, tableSortField, tableSortAsc]);

  /**
   * Toggle the holdings sort on the name column.
   *
   * Shared by the click and keyboard handlers so the header is operable
   * without a mouse (the other screens' sortable headers already accept
   * Enter/Space).
   */
  const toggleNameSort = () => {
    if (tableSortField === "name") {
      setTableSortAsc((prev) => !prev);
    } else {
      setTableSortField("name");
      setTableSortAsc(true);
    }
  };

  // A break-even portfolio is neither a gain nor a loss. The shared tone
  // helper decides that, so a flat day is no longer painted green.
  const totalProfitTone = changeTone(summary.totalProfit, 2);
  const dailyProfitTone = changeTone(summary.dailyTotalChange, 2);
  const profitColor = (tone: ChangeTone) =>
    tone === "positive"
      ? "var(--color-positive)"
      : tone === "negative"
        ? "var(--color-negative)"
        : "var(--text-secondary)";

  const handleAddPosition = (e: React.FormEvent) => {
    e.preventDefault();
    const ticker = normalizeTicker(newTicker);
    const shares = parseFloat(newShares);
    const avgCost = parseFloat(newAverageCost);

    if (!ticker) {
      setAddError("銘柄コードを入力してください");
      return;
    }
    if (!isValidTicker(ticker)) {
      setAddError("銘柄コードは英数字、記号（. - _ ^ =、最大20文字）で入力してください (例: 7203, AAPL, ^N225, USDJPY=X)");
      return;
    }
    if (!Number.isFinite(shares) || shares <= 0) {
      setAddError("保有株数は正の数値を入力してください");
      return;
    }
    if (!Number.isFinite(avgCost) || avgCost <= 0) {
      setAddError("平均取得単価は正の数値を入力してください");
      return;
    }

    const fund = getStockFundamentals(ticker);
    const resolvedName = newName.trim() || fund.name || ticker;

    // Identity is owned by the storage layer: this call must not build an id
    // from a timestamp, which collides when two positions are added within
    // the same millisecond.
    const newPos = createPortfolioPosition({
      ticker,
      name: resolvedName,
      shares,
      averageCost: avgCost,
      acquiredAt: todayJstDateString(),
    });

    setAddError(null);
    const isFirstPersist = !positionsPersistedRef.current;
    positionsPersistedRef.current = true;
    setPositions((prev) => (isFirstPersist ? [newPos] : [...prev, newPos]));
    setIsAddModalOpen(false);
    success(`「${resolvedName} (${ticker})」を保有ポートフォリオに追加しました`);
  };

  const handleDeletePosition = (id: string, name: string) => {
    positionsPersistedRef.current = true;
    setPositions((prev) => prev.filter((p) => p.id !== id));
    info(`「${name}」をポートフォリオから削除しました`);
  };

  const handleRemoveFromWatchlist = (ticker: string) => {
    watchlistPersistedRef.current = true;
    setWatchlist((prev) => prev.filter((t) => t !== ticker));
    info(`「${ticker}」をウォッチリストから削除しました`);
  };

  const handleConvertToCustomIndex = () => {
    const basket = convertPortfolioToCustomIndexBasket(positions, usdJpyRate);
    if (basket.length === 0) {
      info("保有数量や評価額が有効な銘柄が登録されていないため、指数への変換ができません");
      return;
    }

    if (onConvertAndCreateCustomIndex) {
      onConvertAndCreateCustomIndex(basket);
    } else {
      onNavigate("builder");
    }
    success(`保有ポートフォリオ（${basket.length}銘柄）を指数ビルダーに一括エクスポートしました！`);
  };

  const handleExportCsv = () => {
    if (positions.length === 0) {
      info("エクスポートする保有銘柄がありません");
      return;
    }
    const csv = serializePortfolioToCsv(positions);
    // Excelでの文字化け防止のためUTF-8 BOMを付与
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
    downloadBlob(
      blob,
      toSafeDownloadFileName(
        `indexforge_portfolio_${todayJstDateString()}.csv`,
        "portfolio.csv",
      ),
    );
    success("ポートフォリオ（CSV形式）をダウンロードしました");
  };

  const handleImportCsv = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    // Clear the input as soon as the file is captured. Waiting until the read
    // settles left the same path selected, so re-picking that file while a
    // large read was in flight did not fire `change` at all. The later reset
    // remains for the normal completion path and is sequence-guarded.
    if (fileInputRef.current) fileInputRef.current.value = "";
    if (file.size > MAX_CSV_IMPORT_BYTES) {
      // Reject before reading, and supersede/abort any read still in flight so
      // the previous selection's late callback cannot win after this one.
      csvImportSequenceRef.current += 1;
      csvReaderRef.current?.abort();
      csvReaderRef.current = null;
      info(`CSVファイルが大きすぎます（最大${MAX_CSV_IMPORT_SIZE_LABEL}まで）。`);
      return;
    }
    const sequence = csvImportSequenceRef.current + 1;
    csvImportSequenceRef.current = sequence;
    const isCurrent = () =>
      csvImportSequenceRef.current === sequence && mountedRef.current;
    // Abort before constructing the replacement so an older reader's late
    // onload/onerror cannot act after the user chose a different file.
    csvReaderRef.current?.abort();
    const reader = new FileReader();
    csvReaderRef.current = reader;
    // The input must be cleared on every outcome: otherwise a failed read
    // leaves the same file selected and re-picking it fires no change event.
    // Only the current sequence may clear it; a stale abort must not wipe the
    // newly selected file from the input.
    const resetInput = () => {
      if (isCurrent() && fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    };
    reader.onload = (event) => {
      if (!isCurrent()) return;
      const result = event.target?.result;
      const content = typeof result === "string" ? result : "";
      if (!content) {
        info("有効な保有銘柄データが見つかりませんでした");
        resetInput();
        return;
      }
      try {
        const res = deserializePortfolioFromCsv(content);
        if (!res.ok) {
          info(res.error || "有効な保有銘柄データが見つかりませんでした");
          return;
        }
        if (res.data.length === 0) {
          info("有効な保有銘柄データが見つかりませんでした");
          return;
        }
        positionsPersistedRef.current = true;
        setPositions(res.data);
        if (res.error) warning(res.error);
        success(`${res.data.length}件の保有銘柄をCSVからインポートしました`);
      } catch {
        info("CSVファイルの読み込みまたは解析に失敗しました");
      } finally {
        resetInput();
        if (isCurrent()) csvReaderRef.current = null;
      }
    };
    reader.onerror = () => {
      if (!isCurrent()) return;
      resetInput();
      info("CSVファイルの読み込みに失敗しました");
      csvReaderRef.current = null;
    };
    reader.onabort = () => {
      if (isCurrent()) resetInput();
    };
    try {
      reader.readAsText(file, "UTF-8");
    } catch {
      if (isCurrent()) {
        resetInput();
        csvReaderRef.current = null;
        info("CSVファイルの読み込みに失敗しました");
      }
    }
  };

  const sectorAllocation = useMemo(() => {
    if (
      summary.positions.length === 0 ||
      summary.totalMarketValue <= 0 ||
      !Number.isFinite(summary.totalMarketValue)
    )
      return [];
    const sectorMap = new Map<string, { name: string; valueJpy: number; count: number }>();
    for (const pos of summary.positions) {
      const sec = pos.sector?.trim() || pos.theme?.trim() || "その他";
      const existing = sectorMap.get(sec) || { name: sec, valueJpy: 0, count: 0 };
      existing.valueJpy += pos.marketValueJpy ?? pos.marketValue;
      existing.count += 1;
      sectorMap.set(sec, existing);
    }
    const total = summary.totalMarketValue;
    return Array.from(sectorMap.values())
      .map((item) => ({
        ...item,
        percent: total > 0 ? Number(((item.valueJpy / total) * 100).toFixed(1)) : 0,
      }))
      .sort((a, b) => (b.valueJpy !== a.valueJpy ? b.valueJpy - a.valueJpy : a.name.localeCompare(b.name, "ja", { numeric: true })));
  }, [summary.positions, summary.totalMarketValue]);

  const diversification = useMemo(() => {
    return calculateDiversificationScore(
      summary.positions.map((p) => p.weightPercent),
    );
  }, [summary.positions]);

  if (!isAuthenticated) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3 }}
        className="page-container portfolio-manager-page portfolio-auth-gate"
      >
        {/* Subpage Top Bar */}
        <div
          className="subpage-nav-bar"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            marginBottom: "24px",
          }}
        >
          <button
            type="button"
            onClick={() => onNavigate("dashboard")}
            className="btn btn-default subpage-back-btn"
            aria-label="ダッシュボードへ戻る"
          >
            <ArrowLeft size={16} />
            <span>ダッシュボードに戻る</span>
          </button>
          <span className="mono tiny muted uppercase">ASSET MANAGEMENT · LOGIN REQUIRED</span>
        </div>

        {/* Hero Header */}
        <div style={{ textAlign: "center", marginBottom: "32px" }}>
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "8px",
              marginBottom: "8px",
            }}
          >
            <span className="badge badge-accent mono tiny">
              <Lock size={12} /> AUTH REQUIRED
            </span>
            <span className="tiny muted mono">MEMBERS ONLY</span>
          </div>
          <h1 className="page-header-title" style={{ fontSize: "1.9rem", margin: "4px 0 8px" }}>
            マイ・ポートフォリオ & ウォッチリスト
          </h1>
          <p
            className="muted"
            style={{ maxWidth: "620px", margin: "0 auto", fontSize: "0.95rem", lineHeight: 1.6 }}
          >
            実際の保有株式の損益・利回り管理、ウォッチリスト、および保有資産に基づく客観的カスタム指数バックテストはログインユーザー限定の機能です。
          </p>
        </div>

        {/* Login Form Card */}
        <div style={{ maxWidth: "480px", margin: "0 auto 40px" }}>
          <div
            className="card portfolio-gate-card"
            style={{
              padding: "32px 28px",
              background: "var(--bg-surface)",
              border: "1px solid var(--border-cyan)",
              borderRadius: "16px",
              boxShadow: "0 20px 50px rgba(0, 0, 0, 0.4), 0 0 30px rgba(0, 229, 255, 0.12)",
            }}
          >
            <div style={{ textAlign: "center", marginBottom: "24px" }}>
              <div
                style={{
                  width: "56px",
                  height: "56px",
                  margin: "0 auto 14px",
                  borderRadius: "50%",
                  background: "rgba(0, 229, 255, 0.12)",
                  border: "1px solid var(--border-cyan)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Lock size={26} style={{ color: "var(--neon-cyan)" }} />
              </div>
              <h2 style={{ fontSize: "1.25rem", fontWeight: 700, margin: "0 0 6px" }}>
                ポートフォリオのロック解除
              </h2>
              <p className="tiny muted" style={{ margin: 0 }}>
                パスワードを入力してポートフォリオ管理機能を開始してください
              </p>
            </div>

            {/* Mode Selector Tabs */}
            <div
              role="tablist"
              aria-label="認証モード切替"
              style={{
                display: "flex",
                gap: 6,
                padding: 4,
                background: "var(--surface-inset)",
                borderRadius: 10,
                border: "1px solid var(--border-subtle)",
                marginBottom: 20,
              }}
            >
              <button
                type="button"
                role="tab"
                id="portfolio-auth-tab-admin"
                aria-selected={authMode === "admin"}
                aria-controls="portfolio-inline-auth-form"
                tabIndex={authMode === "admin" ? 0 : -1}
                onKeyDown={handleTabKeyDown}
                onClick={() => {
                  if (authMode !== "admin") {
                    setTurnstileToken("");
                    turnstileRef.current?.reset();
                  }
                  setAuthMode("admin");
                  setAuthError(null);
                }}
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 6,
                  padding: "8px 12px",
                  borderRadius: 8,
                  border: "none",
                  cursor: "pointer",
                  fontSize: 13,
                  fontWeight: 600,
                  transition: "all 0.15s ease",
                  background: authMode === "admin" ? "var(--accent-subtle)" : "transparent",
                  color: authMode === "admin" ? "var(--accent-text)" : "var(--text-muted)",
                  boxShadow: authMode === "admin" ? "0 1px 3px rgba(0,0,0,0.2)" : "none",
                }}
              >
                <Shield size={14} />
                管理者ログイン
              </button>
              <button
                type="button"
                role="tab"
                id="portfolio-auth-tab-user"
                aria-selected={authMode === "user"}
                aria-controls="portfolio-inline-auth-form"
                tabIndex={authMode === "user" ? 0 : -1}
                onKeyDown={handleTabKeyDown}
                onClick={() => {
                  if (authMode !== "user") {
                    setTurnstileToken("");
                    turnstileRef.current?.reset();
                  }
                  setAuthMode("user");
                  setAuthError(null);
                }}
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 6,
                  padding: "8px 12px",
                  borderRadius: 8,
                  border: "none",
                  cursor: "pointer",
                  fontSize: 13,
                  fontWeight: 600,
                  transition: "all 0.15s ease",
                  background: authMode === "user" ? "var(--bg-card)" : "transparent",
                  color: authMode === "user" ? "var(--text-primary)" : "var(--text-muted)",
                  boxShadow: authMode === "user" ? "0 1px 3px rgba(0,0,0,0.2)" : "none",
                }}
              >
                <User size={14} />
                一般ユーザー
              </button>
            </div>

            {/* Lockout Warning */}
            {adminLocked && (
              <div
                role="alert"
                aria-live="assertive"
                className="row"
                style={{
                  gap: 8,
                  padding: "10px 14px",
                  background: "rgba(255, 51, 102, 0.2)",
                  border: "1px solid var(--neon-red)",
                  borderRadius: "8px",
                  color: "var(--neon-red)",
                  fontSize: "12px",
                  marginBottom: "18px",
                }}
              >
                <Lock size={16} style={{ flexShrink: 0 }} />
                <div>
                  <strong>セキュリティロック発動中</strong>
                  <div style={{ marginTop: 2 }}>
                    試行上限超過のため一時ロックされています。
                    残り約{Math.ceil(lockoutRemainingSeconds / 60)}分（{lockoutRemainingSeconds}秒）後に再試行できます。
                  </div>
                </div>
              </div>
            )}

            {authError && !adminLocked && (
              <div
                role="alert"
                aria-live="assertive"
                className="row"
                style={{
                  gap: 8,
                  padding: "10px 14px",
                  background: "rgba(255, 51, 102, 0.15)",
                  border: "1px solid var(--neon-red)",
                  borderRadius: "8px",
                  color: "var(--neon-red)",
                  fontSize: "13px",
                  marginBottom: "18px",
                }}
              >
                <AlertCircle size={16} style={{ flexShrink: 0 }} />
                <span>{authError}</span>
              </div>
            )}

            <form id="portfolio-inline-auth-form" onSubmit={handleInlineLogin}>
              <div style={{ marginBottom: "18px" }}>
                <label
                  htmlFor="portfolio-auth-input"
                  style={{
                    display: "block",
                    fontSize: "12px",
                    fontWeight: 600,
                    color: "var(--text-secondary)",
                    marginBottom: "6px",
                  }}
                >
                  {authMode === "admin" ? "管理者パスワード" : "アクセスパスワード"} <span style={{ color: "var(--neon-red)" }}>*必須</span>
                </label>
                <div style={{ position: "relative" }}>
                  <input
                    id="portfolio-auth-input"
                    type={showPassword ? "text" : "password"}
                    value={authPassword}
                    onChange={(e) => setAuthPassword(e.target.value)}
                    placeholder={authMode === "admin" ? "管理者パスワード" : "ユーザー用アクセスパスワード"}
                    autoComplete="current-password"
                    disabled={isSubmittingAuth || authLoading || adminLocked}
                    style={{
                      width: "100%",
                      padding: "11px 44px 11px 14px",
                      background: "var(--bg-input)",
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "8px",
                      color: "var(--text-primary)",
                      fontSize: "14px",
                      boxSizing: "border-box",
                    }}
                  />
                  <button
                    type="button"
                    className="password-visibility-btn"
                    onClick={() => setShowPassword(!showPassword)}
                    aria-label={showPassword ? "パスワードを隠す" : "パスワードを表示"}
                    aria-pressed={showPassword}
                    style={{
                      position: "absolute",
                      right: "10px",
                      top: "50%",
                      transform: "translateY(-50%)",
                      background: "transparent",
                      border: "none",
                      color: "var(--text-secondary)",
                      cursor: "pointer",
                      padding: "4px",
                      display: "flex",
                      alignItems: "center",
                    }}
                  >
                    {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
                <p className="tiny muted" style={{ margin: "6px 0 0", fontSize: "11px" }}>
                  {authMode === "admin"
                    ? "※ マスター管理者のパスワードを入力してください"
                    : "※ 管理者が発行したユーザーパスワード（アクセスパスワード）を入力してください（管理者の方は「管理者ログイン」タブをご利用ください）"}
                </p>
              </div>

              {/* Admin-only fields: Secret Code + Turnstile */}
              {authMode === "admin" && (
                <>
                  <div style={{ marginBottom: "18px" }}>
                    <label
                      htmlFor="portfolio-secret-code-input"
                      style={{
                        display: "block",
                        fontSize: "12px",
                        fontWeight: 600,
                        color: "var(--text-secondary)",
                        marginBottom: "6px",
                      }}
                    >
                      秘密の暗号 (Admin Secret Code) <span style={{ color: "var(--neon-red)" }}>*必須</span>
                    </label>
                    <div style={{ position: "relative" }}>
                      <input
                        id="portfolio-secret-code-input"
                        type={showSecretCode ? "text" : "password"}
                        inputMode="text"
                        lang="ja"
                        autoComplete="off"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck="false"
                        value={authSecretCode}
                        onChange={(e) => setAuthSecretCode(e.target.value)}
                        placeholder="ひらがな・カタカナ・英数字・記号で入力"
                        disabled={isSubmittingAuth || authLoading || adminLocked}
                        style={{
                          width: "100%",
                          padding: "11px 44px 11px 14px",
                          background: "var(--bg-input)",
                          border: "1px solid var(--border-subtle)",
                          borderRadius: "8px",
                          color: "var(--text-primary)",
                          fontSize: "14px",
                          boxSizing: "border-box",
                          WebkitTextSecurity: showSecretCode ? "none" : "disc",
                        } as React.CSSProperties}
                      />
                      <button
                        type="button"
                        className="password-visibility-btn"
                        onClick={() => setShowSecretCode(!showSecretCode)}
                        aria-label={showSecretCode ? "秘密の暗号を隠す" : "秘密の暗号を表示"}
                        aria-pressed={showSecretCode}
                        style={{
                          position: "absolute",
                          right: "10px",
                          top: "50%",
                          transform: "translateY(-50%)",
                          background: "transparent",
                          border: "none",
                          color: "var(--text-secondary)",
                          cursor: "pointer",
                          padding: "4px",
                          display: "flex",
                          alignItems: "center",
                        }}
                      >
                        {showSecretCode ? <EyeOff size={16} /> : <Eye size={16} />}
                      </button>
                    </div>
                    <div className="tiny muted" style={{ margin: "6px 0 0", fontSize: "11px", lineHeight: 1.4 }}>
                      ※ ひらがな・カタカナ・漢字・英数記号も自由に入力できます（全角・半角完全対応）。
                      {remainingAttempts !== null && (
                        <span style={{ marginLeft: 6, color: remainingAttempts <= 2 ? "var(--neon-red)" : "inherit" }}>
                          (残り試行可能回数: {remainingAttempts}回)
                        </span>
                      )}
                    </div>
                  </div>

                  {!adminLocked && turnstileConfigLoading && (
                    <div className="muted tiny" style={{ marginBottom: "18px" }}>
                      ロボット確認を読み込み中...
                    </div>
                  )}
                  {!adminLocked && !turnstileConfigLoading && !turnstileSiteKey && (
                    <div role="alert" style={{ marginBottom: "18px", color: "var(--neon-red)", fontSize: "12px" }}>
                      ロボット確認を利用できません。時間をおいてページを再読み込みしてください。
                    </div>
                  )}

                  {!adminLocked && turnstileSiteKey && (
                    <div style={{ marginBottom: "18px" }}>
                      <span
                        id="portfolio-turnstile-label"
                        style={{
                          display: "block",
                          fontSize: "12px",
                          fontWeight: 600,
                          color: "var(--text-secondary)",
                          marginBottom: "4px",
                        }}
                      >
                        ロボット検証 (Turnstile) <span style={{ color: "var(--neon-red)" }}>*必須</span>
                      </span>
                      <TurnstileWidget
                        ref={turnstileRef}
                        siteKey={turnstileSiteKey}
                        theme={theme}
                        onVerify={(token) => {
                          setTurnstileToken(token);
                          setAuthError(null);
                        }}
                        onError={(err) => {
                          setAuthError(err || "セキュリティ認証エラーが発生しました");
                        }}
                        onExpire={() => {
                          setTurnstileToken("");
                        }}
                      />
                    </div>
                  )}
                </>
              )}

              <div className="portfolio-gate-actions" style={{ display: "flex", flexWrap: "wrap", gap: "10px", marginTop: "24px" }}>
                <button
                  type="button"
                  onClick={() => onNavigate("dashboard")}
                  className="btn btn-default"
                  style={{ flex: 1, minWidth: "140px" }}
                >
                  ダッシュボードへ戻る
                </button>
                <button
                  type="submit"
                  className="btn btn-accent"
                  style={{
                    flex: 2,
                    display: "inline-flex",
                    justifyContent: "center",
                    alignItems: "center",
                    gap: "6px",
                    background: authMode === "admin" ? "var(--accent-color, #00e5ff)" : undefined,
                    color: authMode === "admin" ? "var(--text-on-accent, #0a0e17)" : undefined,
                    fontWeight: 600,
                  }}
                  disabled={
                    isSubmittingAuth ||
                    authLoading ||
                    adminLocked ||
                    !authPassword.trim() ||
                    (authMode === "admin" &&
                      (!turnstileSiteKey || !authSecretCode.trim() || !turnstileToken.trim()))
                  }
                >
                  <KeyRound size={15} />
                  <span>
                    {isSubmittingAuth || authLoading ? "認証中..." : "ログインして利用開始"}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </div>

        {/* Feature Highlights Grid */}
        <div style={{ maxWidth: "900px", margin: "0 auto" }}>
          <div style={{ textAlign: "center", marginBottom: "18px" }}>
            <span className="mono tiny muted uppercase">FEATURE HIGHLIGHTS</span>
            <h3 style={{ fontSize: "1.1rem", margin: "4px 0 0" }}>ログインで利用可能になる機能</h3>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
              gap: "16px",
            }}
          >
            <div className="card" style={{ padding: "20px 22px" }}>
              <div
                style={{ display: "flex", alignItems: "center", gap: "12px", marginBottom: "10px" }}
              >
                <div
                  style={{
                    padding: "8px",
                    borderRadius: "8px",
                    background: "rgba(0, 229, 255, 0.12)",
                    color: "var(--neon-cyan)",
                    display: "flex",
                  }}
                >
                  <Briefcase size={20} />
                </div>
                <h4 style={{ margin: 0, fontSize: "1rem", fontWeight: 600 }}>
                  リアルタイム損益・利回り管理
                </h4>
              </div>
              <p className="tiny muted" style={{ margin: 0, lineHeight: 1.6 }}>
                保有株数や取得単価を登録し、時価評価額、トータル損益、本日前日比損益および年間予想配当金をリアルタイムで一元管理できます。
              </p>
            </div>

            <div className="card" style={{ padding: "20px 22px" }}>
              <div
                style={{ display: "flex", alignItems: "center", gap: "12px", marginBottom: "10px" }}
              >
                <div
                  style={{
                    padding: "8px",
                    borderRadius: "8px",
                    background: "rgba(168, 85, 247, 0.12)",
                    color: "var(--neon-magenta)",
                    display: "flex",
                  }}
                >
                  <Sparkles size={20} />
                </div>
                <h4 style={{ margin: 0, fontSize: "1rem", fontWeight: 600 }}>
                  ワンクリック指数化バックテスト
                </h4>
              </div>
              <p className="tiny muted" style={{ margin: 0, lineHeight: 1.6 }}>
                保有株式の時価評価額比率からオリジナルカスタム指数を瞬時に自動生成し、日経平均やS&P
                500との客観的なリスク・リターン比較を実行できます。
              </p>
            </div>

            <div className="card" style={{ padding: "20px 22px" }}>
              <div
                style={{ display: "flex", alignItems: "center", gap: "12px", marginBottom: "10px" }}
              >
                <div
                  style={{
                    padding: "8px",
                    borderRadius: "8px",
                    background: "rgba(16, 185, 129, 0.12)",
                    color: "var(--neon-green)",
                    display: "flex",
                  }}
                >
                  <BookmarkPlus size={20} />
                </div>
                <h4 style={{ margin: 0, fontSize: "1rem", fontWeight: 600 }}>
                  銘柄監視ウォッチリスト
                </h4>
              </div>
              <p className="tiny muted" style={{ margin: 0, lineHeight: 1.6 }}>
                気になる銘柄を登録して株価や前日比騰落率を素早く確認でき、財務指標やインタラクティブチャート分析へシームレスにアクセスできます。
              </p>
            </div>
          </div>
        </div>
      </motion.div>
    );
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3 }}
      className="page-container portfolio-manager-page"
    >
      {/* Top Banner */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          marginBottom: "24px",
          flexWrap: "wrap",
          gap: "16px",
        }}
      >
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "4px" }}>
            <span className="badge badge-accent mono tiny">ASSET & WATCHLIST TRACKER</span>
            <span className="tiny muted mono">REAL PORTFOLIO MANAGEMENT</span>
          </div>
          <h2 className="page-header-title">マイ・ポートフォリオ & ウォッチリスト</h2>
          <p className="muted tiny" style={{ margin: "4px 0 0" }}>
            実際の保有株式の損益・利回り管理と、ワンクリックでの客観的カスタム指数バックテスト
          </p>
        </div>

        <div className="portfolio-header-actions" style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={() => void loadLiveQuotes(true)}
            disabled={refreshing}
            title="最新の株価・損益を再取得"
          >
            <RefreshCw size={13} className={refreshing ? "spin" : ""} />
            <span>更新</span>
          </button>
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={handleExportCsv}
            disabled={positions.length === 0}
            title="ポートフォリオ保有銘柄をCSV形式でダウンロード"
          >
            <Download size={13} />
            <span>CSV出力</span>
          </button>
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={() => fileInputRef.current?.click()}
            title="CSV形式のポートフォリオファイルをインポート"
          >
            <Upload size={13} />
            <span>CSV取込</span>
          </button>
          <input
            type="file"
            ref={fileInputRef}
            onChange={handleImportCsv}
            accept=".csv,text/csv"
            style={{ display: "none" }}
            aria-label="ポートフォリオCSVファイルをアップロード"
          />
          <button
            type="button"
            className="btn btn-sm btn-accent"
            onClick={handleConvertToCustomIndex}
            title="保有株の評価額比率でオリジナル指数を即座に作成し、ベンチマーク比較バックテストを実行"
          >
            <Sparkles size={14} />
            <span>★ ワンクリックで指数化</span>
          </button>
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={openAddModal}
          >
            <Plus size={14} />
            <span>保有銘柄を追加</span>
          </button>
        </div>
      </div>

      {/* Sample Portfolio Preview Notice */}
      {/* hasPersistedPortfolio() をレンダー中に直接読むと、初回追加/CSV取込直後の
          保存前のフレームで「サンプル」バナーが残り続ける。ref は初回編集時に
          true へ同期済みなので、こちらを使うと即座に消える。 */}
      {!positionsPersistedRef.current && positions.length > 0 && (
        <div
          role="note"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "12px",
            padding: "10px 16px",
            marginBottom: "16px",
            borderRadius: "8px",
            background: "rgba(0, 229, 255, 0.08)",
            border: "1px solid var(--border-cyan)",
            fontSize: "0.85rem",
            color: "var(--accent-text)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <Sparkles size={16} style={{ flexShrink: 0 }} />
            <span>
              現在<strong>サンプルポートフォリオ（参考例）</strong>を表示しています。銘柄の追加・削除やCSV取込を行うと、あなた専用のマイポートフォリオに自動保存されます。
            </span>
          </div>
          <button
            type="button"
            className="btn btn-xs btn-outline"
            onClick={() => {
              positionsPersistedRef.current = true;
              setPositions([]);
              info("サンプルポートフォリオをクリアしました");
            }}
          >
            <span>クリアして新規作成</span>
          </button>
        </div>
      )}

      {/* FX Rate & Currency Conversion Notice */}
      <div
        className="card"
        style={{
          padding: "10px 16px",
          marginBottom: "16px",
          background: "rgba(0, 229, 255, 0.04)",
          border: "1px solid var(--border-cyan)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "8px",
          fontSize: "0.85rem",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <Coins size={16} style={{ color: "var(--accent-text)" }} />
          <span>
            為替換算基準レート:{" "}
            <strong className="mono" style={{ color: "var(--neon-cyan)" }}>
              1 USD = {fxRate.toFixed(2)} JPY
            </strong>{" "}
            <span className="tiny muted">
              {fxRateIsLive ? "(リアルタイム為替市場レート適用)" : "(基準参考レート)"}
            </span>
          </span>
        </div>
        <span className="tiny muted">
          ※ 米国株（USD）は為替レートに基づき円換算され、ポートフォリオ全体の円評価額・損益に合算されます
        </span>
      </div>

      {/* Financial Summary KPI Cards */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
          gap: "12px",
          marginBottom: "24px",
        }}
      >
        <div className="card" style={{ padding: "16px 18px" }}>
          <span className="tiny muted mono uppercase">総評価額 (現在価値)</span>
          <div className="mono bold" style={{ fontSize: "1.6rem", marginTop: 4 }}>
            ¥{summary.totalMarketValue.toLocaleString()}
          </div>
          <span className="tiny muted">取得総額: ¥{summary.totalCost.toLocaleString()}</span>
        </div>

        <div className="card" style={{ padding: "16px 18px" }}>
          <span className="tiny muted mono uppercase">トータル含み損益</span>
          <div
            className="mono bold"
            style={{
              fontSize: "1.6rem",
              marginTop: 4,
              color: profitColor(totalProfitTone),
            }}
          >
            {formatSignedAmount(summary.totalProfit, (n) => `¥${n.toLocaleString()}`)}
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 4,
              fontSize: "0.85rem",
              fontWeight: 600,
              color: profitColor(totalProfitTone),
            }}
            className="mono"
          >
            {totalProfitTone === "positive" ? (
              <TrendingUp size={13} />
            ) : totalProfitTone === "negative" ? (
              <TrendingDown size={13} />
            ) : null}
            <span>{formatSignedPercent(summary.totalProfitPercent, 2)}</span>
          </div>
        </div>

        <div className="card" style={{ padding: "16px 18px" }}>
          <span className="tiny muted mono uppercase">前日比 損益</span>
          <div
            className="mono bold"
            style={{
              fontSize: "1.6rem",
              marginTop: 4,
              color: profitColor(dailyProfitTone),
            }}
          >
            {formatSignedAmount(summary.dailyTotalChange, (n) => `¥${n.toLocaleString()}`)}
          </div>
          <span className="tiny muted">本日の保有資産変動</span>
        </div>

        <div className="card" style={{ padding: "16px 18px" }}>
          <span className="tiny muted mono uppercase">年間予想配当金合計</span>
          <div className="mono bold" style={{ fontSize: "1.6rem", marginTop: 4, color: "var(--neon-green)" }}>
            ¥{summary.totalAnnualDividend.toLocaleString()}
          </div>
          <span className="tiny muted mono" style={{ color: "var(--accent-text)" }}>
            ポートフォリオ利回り: {summary.dividendYield.toFixed(2)}%
          </span>
        </div>
      </div>

      {/* Sector Allocation & Diversification Overview */}
      {positions.length > 0 && (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
            gap: "12px",
            marginBottom: "24px",
          }}
        >
          {/* Sector Allocation Card */}
          <div className="card" style={{ padding: "16px 18px" }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "12px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <PieChart size={16} style={{ color: "var(--accent-text)" }} />
                <span className="tiny bold uppercase">業種・セクター配分比率</span>
              </div>
              <div
                className={`mono tiny ${
                  diversification.level === "HIGH"
                    ? "badge-diversification-high"
                    : diversification.level === "MODERATE"
                      ? "badge-diversification-mod"
                      : "badge-diversification-conc"
                }`}
                style={{ padding: "2px 8px", borderRadius: "12px" }}
                title={`HHI指数: ${diversification.hhi} - ${diversification.label}`}
              >
                HHI: {diversification.hhi} · {diversification.label}
              </div>
            </div>

            {/* Stacked Percentage Bar */}
            <div
              style={{
                height: "10px",
                width: "100%",
                background: "var(--surface-control)",
                borderRadius: "5px",
                overflow: "hidden",
                display: "flex",
                marginBottom: "12px",
              }}
            >
              {sectorAllocation.map((sec, idx) => (
                <div
                  key={sec.name}
                  style={{
                    width: `${sec.percent}%`,
                    backgroundColor: SECTOR_COLORS[idx % SECTOR_COLORS.length],
                  }}
                  title={`${sec.name}: ${sec.percent}% (¥${sec.valueJpy.toLocaleString()})`}
                />
              ))}
            </div>

            {/* Sector Tags Grid */}
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "8px",
              }}
            >
              {sectorAllocation.map((sec, idx) => (
                <div
                  key={sec.name}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                    background: "var(--bg-input)",
                    padding: "4px 8px",
                    borderRadius: "6px",
                    fontSize: "12px",
                  }}
                >
                  <span
                    style={{
                      width: "8px",
                      height: "8px",
                      borderRadius: "50%",
                      backgroundColor: SECTOR_COLORS[idx % SECTOR_COLORS.length],
                      flexShrink: 0,
                    }}
                  />
                  <span style={{ fontWeight: 500 }}>{sec.name}</span>
                  <span className="mono bold tabular-nums" style={{ color: "var(--accent-text)" }}>
                    {sec.percent}%
                  </span>
                  <span className="tiny muted mono tabular-nums">
                    (¥{sec.valueJpy.toLocaleString()})
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* Dividend Projection Card */}
          <div className="card" style={{ padding: "16px 18px" }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "12px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <Coins size={16} style={{ color: "var(--neon-green)" }} />
                <span className="tiny bold uppercase">インカム & 年間配当受取予測</span>
              </div>
              <span className="tiny mono" style={{ color: "var(--accent-text)" }}>
                利回り: {summary.dividendYield.toFixed(2)}%
              </span>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px", marginBottom: "12px" }}>
              <div style={{ padding: "10px", background: "var(--bg-input)", borderRadius: "8px" }}>
                <div className="tiny muted uppercase mono">年間予想受取総額</div>
                <div className="mono bold tabular-nums" style={{ fontSize: "1.25rem", color: "var(--neon-green)", marginTop: "2px" }}>
                  ¥{summary.totalAnnualDividend.toLocaleString()}
                </div>
              </div>
              <div style={{ padding: "10px", background: "var(--bg-input)", borderRadius: "8px" }}>
                <div className="tiny muted uppercase mono">月平均換算 (目安)</div>
                <div className="mono bold tabular-nums" style={{ fontSize: "1.25rem", marginTop: "2px" }}>
                  ¥{Math.round(summary.totalAnnualDividend / 12).toLocaleString()}
                </div>
              </div>
            </div>

            <div className="tiny muted" style={{ lineHeight: 1.5 }}>
              ※ 保有株数と直近配当（DPS）実績に基づく年間税引前受取概算です。為替レート（USD/JPY）は{fxRateIsLive ? "リアルタイム取得値" : "基準参考レート"}を使用しています。
            </div>
          </div>
        </div>
      )}

      {/* Tabs */}
      <div
        role="group"
        aria-label="ポートフォリオ表示切り替え"
        style={{
          display: "flex",
          gap: "8px",
          marginBottom: "16px",
          borderBottom: "1px solid var(--border-subtle)",
          paddingBottom: "8px",
        }}
      >
        <button
          type="button"
          className={`btn btn-sm ${activeTab === "HOLDINGS" ? "btn-accent" : "btn-ghost"}`}
          aria-pressed={activeTab === "HOLDINGS"}
          onClick={() => setActiveTab("HOLDINGS")}
        >
          <Briefcase size={14} />
          <span>保有株式一覧 ({positions.length}銘柄)</span>
        </button>
        <button
          type="button"
          className={`btn btn-sm ${activeTab === "WATCHLIST" ? "btn-accent" : "btn-ghost"}`}
          aria-pressed={activeTab === "WATCHLIST"}
          onClick={() => setActiveTab("WATCHLIST")}
        >
          <BookmarkPlus size={14} />
          <span>監視中ウォッチリスト ({watchlist.length}銘柄)</span>
        </button>
      </div>

      {/* Tab 1: Holdings Table */}
      {activeTab === "HOLDINGS" && (
        <div className="card" style={{ padding: "20px" }}>
          {positions.length === 0 ? (
            <div style={{ textAlign: "center", padding: "48px 20px" }}>
              <Briefcase size={36} className="muted" style={{ marginBottom: 12 }} />
              <p style={{ fontWeight: 600 }}>登録された保有銘柄がありません</p>
              <button
                type="button"
                className="btn btn-sm btn-accent"
                onClick={openAddModal}
                style={{ marginTop: 12 }}
              >
                最初の保有株を登録する
              </button>
            </div>
          ) : (
            <>
              <div tabIndex={0} role="region" aria-label="保有銘柄一覧テーブル" className="portfolio-desktop-table-container" style={{ overflowX: "auto" }}>
              <table className="constituents-table" style={{ width: "100%" }}>
                <thead>
                  <tr>
                    <th
                      style={{ textAlign: "left", cursor: "pointer", userSelect: "none" }}
                      className="table-sticky-col sortable-col-header"
                      onClick={toggleNameSort}
                      onKeyDown={(e) => {
                        if (e.key !== "Enter" && e.key !== " ") return;
                        e.preventDefault();
                        toggleNameSort();
                      }}
                      tabIndex={0}
                      title="銘柄名でソート"
                      role="columnheader"
                      aria-sort={tableSortField === "name" ? (tableSortAsc ? "ascending" : "descending") : "none"}
                    >
                      銘柄 {tableSortField === "name" ? (tableSortAsc ? "▲" : "▼") : ""}
                    </th>
                    <th style={{ textAlign: "right" }} className="tabular-nums">保有株数</th>
                    <th style={{ textAlign: "right" }} className="tabular-nums">取得単価</th>
                    <th style={{ textAlign: "right" }} className="tabular-nums">現在値</th>
                    <th style={{ textAlign: "right" }} className="tabular-nums">評価額</th>
                    <th style={{ textAlign: "right" }} className="tabular-nums">含み損益</th>
                    <th style={{ textAlign: "right" }} className="tabular-nums">損益率</th>
                    <th style={{ textAlign: "right" }} className="tabular-nums">構成比</th>
                    <th style={{ textAlign: "center" }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedPositions.map((p) => {
                    const curr = getStockCurrency(p.ticker);
                    const profitDigits = curr === "$" ? 2 : 0;
                    const profitTone = changeTone(p.unrealizedProfit, profitDigits);
                    const profitPercentTone = changeTone(p.unrealizedProfitPercent, 2);
                    return (
                      <tr key={p.id}>
                        <td className="table-sticky-col">
                          <div
                            role="button"
                            tabIndex={0}
                            style={{ cursor: "pointer" }}
                            onClick={() => onOpenStockDetail(p.ticker)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                onOpenStockDetail(p.ticker);
                              }
                            }}
                            title="銘柄詳細を見る"
                            aria-label={`${p.name} (${p.ticker}) の詳細を見る`}
                          >
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                              <span style={{ fontWeight: 600, color: "var(--accent-text)" }}>
                                {p.name}
                              </span>
                              {p.isDemoData && (
                                <span
                                  className="badge badge-default mono tiny"
                                  style={{ fontSize: "0.62rem", padding: "1px 5px" }}
                                  title="実データ未取得のため推計デモ値を表示しています"
                                >
                                  参考値
                                </span>
                              )}
                            </div>
                            <div className="tiny muted mono">
                              {p.ticker} · {p.theme}
                            </div>
                          </div>
                        </td>
                        <td style={{ textAlign: "right" }} className="mono tabular-nums">
                          {p.shares.toLocaleString()}株
                        </td>
                        <td style={{ textAlign: "right" }} className="mono tabular-nums">
                          {curr}
                          {p.averageCost.toLocaleString("en-US", {
                            minimumFractionDigits: curr === "$" ? 2 : 0,
                            maximumFractionDigits: 2,
                          })}
                        </td>
                        <td style={{ textAlign: "right" }} className="mono bold tabular-nums">
                          {curr}
                          {p.currentPrice.toLocaleString("en-US", {
                            minimumFractionDigits: curr === "$" ? 2 : 0,
                            maximumFractionDigits: 2,
                          })}
                        </td>
                        <td style={{ textAlign: "right" }} className="mono bold tabular-nums">
                          {curr}
                          {p.marketValue.toLocaleString("en-US", {
                            minimumFractionDigits: curr === "$" ? 2 : 0,
                            maximumFractionDigits: 2,
                          })}
                        </td>
                        <td
                          style={{
                            textAlign: "right",
                            color: profitColor(profitTone),
                          }}
                          className="mono bold tabular-nums"
                        >
                          {formatSignedAmount(p.unrealizedProfit, (n) =>
                            `${curr}${n.toLocaleString("en-US", {
                              minimumFractionDigits: profitDigits,
                              maximumFractionDigits: 2,
                            })}`,
                          )}
                        </td>
                        <td
                          style={{
                            textAlign: "right",
                            color: profitColor(profitPercentTone),
                          }}
                          className="mono bold tabular-nums"
                        >
                          {formatSignedPercent(p.unrealizedProfitPercent, 2)}
                        </td>
                        <td style={{ textAlign: "right" }} className="mono tabular-nums">
                          <span className="badge badge-default tiny">{p.weightPercent}%</span>
                        </td>
                        <td style={{ textAlign: "center" }}>
                          <button
                            type="button"
                            className="btn btn-ghost tiny"
                            onClick={() => handleDeletePosition(p.id, p.name)}
                            title="削除"
                            aria-label={`保有銘柄「${p.name}」を削除`}
                            style={{ padding: "4px" }}
                          >
                            <Trash2 size={14} className="muted" aria-hidden="true" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile Card List View (<= 768px) — a labelled list so screen
                readers can announce/navigate the holdings as a collection
                (`aria-label` is prohibited on a role-less generic element). */}
            <div className="portfolio-mobile-list" role="list" aria-label="保有銘柄一覧カードリスト">
              {sortedPositions.map((p) => {
                const curr = getStockCurrency(p.ticker);
                const profitDigits = curr === "$" ? 2 : 0;
                const profitTone = changeTone(p.unrealizedProfit, profitDigits);
                return (
                  <article key={p.id} role="listitem" className="portfolio-mobile-card">
                    <div className="portfolio-mobile-card-header">
                      <div
                        role="button"
                        tabIndex={0}
                        className="portfolio-mobile-identity"
                        onClick={() => onOpenStockDetail(p.ticker)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onOpenStockDetail(p.ticker);
                          }
                        }}
                        aria-label={`${p.name} (${p.ticker}) の詳細を見る`}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span className="mono bold portfolio-mobile-ticker">{p.ticker}</span>
                          <strong className="portfolio-mobile-name">{p.name}</strong>
                          {p.isDemoData && (
                            <span
                              className="badge badge-default mono tiny"
                              style={{ fontSize: "0.62rem", padding: "1px 5px" }}
                              title="実データ未取得のため推計デモ値を表示しています"
                            >
                              参考値
                            </span>
                          )}
                        </div>
                        <span className="tiny muted mono">{p.theme}</span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <span className="badge badge-default tiny mono">{p.weightPercent}%</span>
                        <button
                          type="button"
                          className="icon-button danger portfolio-mobile-delete-btn"
                          onClick={() => handleDeletePosition(p.id, p.name)}
                          title="削除"
                          aria-label={`保有銘柄「${p.name}」を削除`}
                        >
                          <Trash2 size={15} aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    <div className="portfolio-mobile-card-grid">
                      <div className="portfolio-mobile-stat">
                        <span className="portfolio-mobile-stat-label">保有数量 / 取得単価</span>
                        <span className="portfolio-mobile-stat-val mono tabular-nums">
                          {p.shares.toLocaleString()}株 @ {curr}
                          {p.averageCost.toLocaleString("en-US", {
                            minimumFractionDigits: curr === "$" ? 2 : 0,
                            maximumFractionDigits: 2,
                          })}
                        </span>
                      </div>
                      <div className="portfolio-mobile-stat">
                        <span className="portfolio-mobile-stat-label">現在値</span>
                        <span className="portfolio-mobile-stat-val mono bold tabular-nums">
                          {curr}
                          {p.currentPrice.toLocaleString("en-US", {
                            minimumFractionDigits: curr === "$" ? 2 : 0,
                            maximumFractionDigits: 2,
                          })}
                        </span>
                      </div>
                      <div className="portfolio-mobile-stat">
                        <span className="portfolio-mobile-stat-label">評価額</span>
                        <span className="portfolio-mobile-stat-val mono bold tabular-nums" style={{ color: "var(--accent-text)" }}>
                          {curr}
                          {p.marketValue.toLocaleString("en-US", {
                            minimumFractionDigits: curr === "$" ? 2 : 0,
                            maximumFractionDigits: 2,
                          })}
                        </span>
                      </div>
                      <div className="portfolio-mobile-stat">
                        <span className="portfolio-mobile-stat-label">含み損益 (損益率)</span>
                        <span
                          className="portfolio-mobile-stat-val mono bold tabular-nums"
                          style={{ color: profitColor(profitTone) }}
                        >
                          {formatSignedAmount(p.unrealizedProfit, (n) =>
                            `${curr}${n.toLocaleString("en-US", {
                              minimumFractionDigits: profitDigits,
                              maximumFractionDigits: 2,
                            })}`,
                          )}{" "}
                          ({formatSignedPercent(p.unrealizedProfitPercent, 2)})
                        </span>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          </>
        )}
        </div>
      )}

      {/* Tab 2: Watchlist */}
      {activeTab === "WATCHLIST" && (
        <div className="card" style={{ padding: "20px" }}>
          {watchlist.length === 0 ? (
            <div style={{ textAlign: "center", padding: "36px 16px" }}>
              <p className="muted" style={{ marginBottom: "14px" }}>
                監視中の銘柄がありません。気になる銘柄をウォッチリストに追加して値動きを追跡できます。
              </p>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => onNavigate("screener")}
              >
                スクリーナーで銘柄を探す
              </button>
            </div>
          ) : (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))",
                gap: "12px",
              }}
            >
              {watchlist.map((ticker) => {
                const live = liveQuotes.get(normalizeTicker(ticker)) || liveQuotes.get(ticker.toUpperCase());
                const fund = live ?? getStockFundamentals(normalizeTicker(ticker));
                const watchTone = changeTone(fund.changePercent, 2);
                return (
                  <article
                    key={ticker}
                    className="card interactive-card"
                    style={{
                      padding: "14px 16px",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "12px",
                      border: "1px solid var(--border-subtle)",
                    }}
                  >
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <button
                        type="button"
                        style={{
                          background: "none",
                          border: 0,
                          padding: 0,
                          color: "inherit",
                          font: "inherit",
                          cursor: "pointer",
                          textAlign: "left",
                          width: "100%",
                        }}
                        aria-label={`${fund.name} (${ticker}) の詳細を見る`}
                        onClick={() => onOpenStockDetail(ticker)}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                          <span className="mono bold">{ticker}</span>
                          <span className="badge badge-default tiny mono">{fund.market}</span>
                          {fund.isDemoData && (
                            <span
                              className="badge badge-default mono tiny"
                              style={{ fontSize: "0.62rem", padding: "1px 5px" }}
                              title="実データ未取得のため推計デモ値を表示しています"
                            >
                              参考値
                            </span>
                          )}
                        </div>
                        <div style={{ marginTop: 2, fontWeight: 500 }}>{fund.name}</div>
                        <div className="tiny muted">{fund.theme}</div>
                      </button>
                    </div>

                    <div style={{ textAlign: "right" }}>
                      <div className="mono bold" style={{ fontSize: "1.1rem" }}>
                        {formatStockPrice(fund.price, ticker, { market: fund.market })}
                      </div>
                      <div
                        className="mono tiny bold"
                        style={{ color: profitColor(watchTone) }}
                      >
                        {formatSignedPercent(fund.changePercent, 2)}
                      </div>
                      <button
                        type="button"
                        className="btn btn-ghost tiny"
                        onClick={() => handleRemoveFromWatchlist(ticker)}
                        onKeyDown={(e) => e.stopPropagation()}
                        title="ウォッチリストから削除"
                        aria-label={`${fund.name} をウォッチリストから削除`}
                        style={{ padding: "2px", marginTop: 4 }}
                      >
                        <Trash2 size={12} className="muted" aria-hidden="true" />
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Add Position Modal */}
      <ModalBase
        isOpen={isAddModalOpen}
        onClose={() => {
          setIsAddModalOpen(false);
          setAddError(null);
        }}
        title="保有銘柄の新規登録"
        icon={<Briefcase size={18} style={{ color: "var(--accent-text)" }} />}
        maxWidth={500}
        initialFocusRef={addTickerInputRef}
      >
        <form onSubmit={handleAddPosition}>
          {addError && (
            <div
              role="alert"
              aria-live="assertive"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                padding: "8px 12px",
                marginBottom: 14,
                borderRadius: 6,
                background: "rgba(239, 68, 68, 0.12)",
                border: "1px solid rgba(239, 68, 68, 0.4)",
                color: "var(--color-negative)",
                fontSize: "0.85rem",
              }}
            >
              <AlertCircle size={15} />
              <span>{addError}</span>
            </div>
          )}

          {/* Quick preset selector buttons */}
          <div style={{ marginBottom: 12 }}>
            <span className="tiny muted mono uppercase block" style={{ marginBottom: 6 }}>
              人気銘柄クイック選択
            </span>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {PRESET_STOCKS.slice(0, 7).map((p) => (
                <button
                  key={p.ticker}
                  type="button"
                  className="btn btn-ghost tiny"
                  style={{
                    border: "1px solid var(--border-subtle)",
                    padding: "3px 8px",
                    fontSize: "11px",
                    background: newTicker.toUpperCase() === p.ticker.toUpperCase() ? "rgba(0, 229, 255, 0.15)" : undefined,
                    borderColor: newTicker.toUpperCase() === p.ticker.toUpperCase() ? "var(--neon-cyan)" : undefined,
                  }}
                  onClick={() => selectStockForAddForm(p.ticker, p.name)}
                >
                  <span className="mono bold">{p.ticker}</span>
                  <span style={{ marginLeft: 4 }}>{p.name}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Custom ticker input */}
          <div style={{ marginBottom: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <label htmlFor="position-ticker-select" className="tiny muted mono uppercase">
                銘柄コード (ティッカー)
              </label>
              <span className="tiny mono" style={{ color: "var(--accent-text)" }}>
                通貨区分: {getStockCurrency(newTicker) === "$" ? "米ドル (USD)" : "日本円 (JPY)"}
              </span>
            </div>
            <input
              ref={addTickerInputRef}
              id="position-ticker-select"
              type="text"
              className="input-styled mono"
              style={{ width: "100%", padding: "8px 12px", textTransform: "uppercase" }}
              placeholder="例: 7203, AAPL, 6758, NVDA, TSLA"
              value={newTicker}
              onChange={(e) => {
                const val = e.target.value;
                setNewTicker(val);
                setAddError(null);
                const normalized = normalizeTicker(val);
                const popMatch = normalized
                  ? POPULAR_STOCKS.find((s) => s.ticker.toUpperCase() === normalized)
                  : undefined;
                const universeMatch = normalized && !popMatch
                  ? getUniverseStockByTicker(normalized)
                  : undefined;
                const matchedName = popMatch?.name ?? universeMatch?.name ?? "";

                if (newName === lastAutoResolvedNameRef.current || newName.trim() === "") {
                  setNewName(matchedName);
                  lastAutoResolvedNameRef.current = matchedName;
                }
                if (normalized && (popMatch || universeMatch)) {
                  const f = getStockFundamentals(normalized);
                  if (
                    f &&
                    f.price > 0 &&
                    (newAverageCost === lastAutoCostRef.current || newAverageCost.trim() === "")
                  ) {
                    const priceText = String(f.price);
                    setNewAverageCost(priceText);
                    lastAutoCostRef.current = priceText;
                  }
                } else if (newAverageCost === lastAutoCostRef.current) {
                  setNewAverageCost("");
                  lastAutoCostRef.current = "";
                }
              }}
              required
            />

            {/* Suggestions dropdown if user is typing query */}
            {newTicker.trim().length >= 1 && (
              <div style={{ marginTop: 4, display: "flex", flexWrap: "wrap", gap: 4 }}>
                {searchPopularStocks(newTicker, 8)
                  .filter((s) => s.ticker.toUpperCase() !== newTicker.trim().toUpperCase())
                  .map((s) => (
                    <button
                      key={s.ticker}
                      type="button"
                      className="btn btn-ghost tiny"
                      style={{ fontSize: "11px", padding: "2px 6px" }}
                      onClick={() => selectStockForAddForm(s.ticker, s.name)}
                    >
                      候補: <span className="mono bold">{s.ticker}</span> ({s.name})
                    </button>
                  ))}
              </div>
            )}
          </div>

          {/* Stock Name input */}
          <div style={{ marginBottom: 12 }}>
            <label htmlFor="position-name-input" className="tiny muted mono uppercase block" style={{ marginBottom: 4 }}>
              銘柄名・企業名
            </label>
            <input
              id="position-name-input"
              type="text"
              className="input-styled"
              style={{ width: "100%", padding: "8px 12px" }}
              placeholder="例: トヨタ自動車 (未入力の場合は自動解決)"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
          </div>

          {/* Shares input */}
          <div style={{ marginBottom: 12 }}>
            <label
              htmlFor="position-shares-input"
              className="tiny muted mono uppercase block"
              style={{ marginBottom: 4 }}
            >
              保有株数
            </label>
            <input
              id="position-shares-input"
              type="number"
              className="input-styled mono"
              style={{ width: "100%", padding: "8px 12px" }}
              value={newShares}
              onChange={(e) => {
                setNewShares(e.target.value);
                setAddError(null);
              }}
              min="0.001"
              step="any"
              required
            />
          </div>

          {/* Average cost input with clear currency indicator */}
          <div style={{ marginBottom: 16 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <label
                htmlFor="position-avg-cost-input"
                className="tiny muted mono uppercase"
              >
                平均取得単価 ({getStockCurrency(newTicker) === "$" ? "米ドル / USD ($)" : "日本円 / 円 (¥)"})
              </label>
              <button
                type="button"
                className="btn btn-ghost tiny"
                style={{ fontSize: "11px", padding: "1px 6px" }}
                onClick={() => {
                  const normalized = normalizeTicker(newTicker);
                  if (!normalized) return;
                  const f = getStockFundamentals(normalized);
                  if (f && f.price > 0) {
                    setNewAverageCost(String(f.price));
                  }
                }}
              >
                現在参考価格を自動入力
              </button>
            </div>
            <input
              id="position-avg-cost-input"
              type="number"
              className="input-styled mono"
              style={{ width: "100%", padding: "8px 12px" }}
              value={newAverageCost}
              onChange={(e) => {
                setNewAverageCost(e.target.value);
                setAddError(null);
              }}
              placeholder={getStockCurrency(newTicker) === "$" ? "例: 175.50 (USD)" : "例: 2500 (円)"}
              min="0.01"
              step="any"
              required
            />
            <p className="tiny muted" style={{ margin: "4px 0 0", fontSize: "11px" }}>
              ※ {getStockCurrency(newTicker) === "$" ? "米国株は米ドル建単価 (USD) を入力してください。" : "日本株は日本円建単価 (¥) を入力してください。"}
            </p>
          </div>

          <div
            style={{
              padding: "8px 12px",
              marginBottom: 16,
              borderRadius: 6,
              background: "rgba(0, 229, 255, 0.05)",
              border: "1px solid var(--border-cyan)",
              fontSize: "11px",
              color: "var(--text-secondary)",
              lineHeight: 1.5,
            }}
          >
            ※ 米国株 (USD) の評価額および損益は、{fxRateIsLive ? "為替市場のリアルタイムレート" : "基準参考レート"} (1 USD ≒ {fxRate.toFixed(2)} 円) に基づき自動的に円換算されて総合計に反映されます。
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
            <button
              type="button"
              className="btn btn-default"
              onClick={() => {
                setIsAddModalOpen(false);
                setAddError(null);
              }}
            >
              キャンセル
            </button>
            <button type="submit" className="btn btn-accent">
              <Check size={14} />
              <span>登録する</span>
            </button>
          </div>
        </form>
      </ModalBase>
    </motion.div>
  );
}
