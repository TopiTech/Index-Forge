import React, { useState, useMemo, useEffect, useRef, useCallback } from "react";
import {
  Plus,
  Trash2,
  Sliders,
  Check,
  RefreshCw,
  KeyRound,
  Sparkles,
  Scale,
  Zap,
  Copy,
  ExternalLink,
  Download,
  Upload,
  PieChart,
  Coins,
} from "lucide-react";
import type { BasketItem } from "../types";
import type { CustomIndex } from "../data/indices";
import { useAuth } from "../hooks/useAuth";
import { AuthModal } from "./AuthModal";
import { useToast } from "./Toast";
import { equalizeWeightsExact, redistributeWeightsExact, normalizeTicker } from "../lib/indexEngine";
import { isValidTicker } from "../lib/apiContract";
import { searchPopularStocks, PRESET_STOCKS, type PopularStock } from "../data/popularStocks";
import { toFiniteNumberOr } from "../lib/downloadFileName";
import { useSimulation } from "../hooks/useSimulation";
import { SimulationPreview } from "./SimulationPreview";
import {
  allocateMarketCapWeights,
  allocateDividendYieldWeights,
  normalizeMarketCapToOkuYen,
} from "../lib/weights";
import { getStockFundamentals } from "../lib/marketDataService";
import {
  serializeIndexToJson,
  deserializeIndexFromJson,
  serializeBasketToCsv,
  deserializeBasketFromCsv,
  calculateDiversificationScore,
} from "../lib/indexSerialization";
import { toSafeDownloadFileName } from "../lib/downloadFileName";
import { downloadBlob } from "../lib/downloadFile";
import { safeRandomId } from "../lib/randomId";
import { WeightDraftInput } from "./ui";

export interface StrategyPreset {
  id: string;
  name: string;
  badge: string;
  description: string;
  stocks: { ticker: string; name: string; theme: string; weight: number }[];
}

export const STRATEGY_PRESETS: StrategyPreset[] = [
  {
    id: "ai-semi",
    name: "先端AI・次世代半導体",
    badge: "成長テーマ",
    description: "国内AI投資と半導体製造装置の主要企業で構成",
    stocks: [
      { ticker: "8035", name: "東京エレクトロン", theme: "半導体", weight: 30 },
      { ticker: "6857", name: "アドバンテスト", theme: "半導体検査", weight: 25 },
      { ticker: "9984", name: "ソフトバンクグループ", theme: "AI・投資", weight: 25 },
      { ticker: "3778", name: "さくらインターネット", theme: "クラウド・AI", weight: 20 },
    ],
  },
  {
    id: "dividend-value",
    name: "高配当メガバリュー",
    badge: "安定・好配当",
    description: "メガバンク・総合商社・通信インフラの代表的バリュー株",
    stocks: [
      { ticker: "8306", name: "三菱UFJ FG", theme: "メガバンク", weight: 25 },
      { ticker: "8058", name: "三菱商事", theme: "総合商社", weight: 25 },
      { ticker: "9432", name: "日本電信電話 (NTT)", theme: "通信・IOWN", weight: 25 },
      { ticker: "7203", name: "トヨタ自動車", theme: "モビリティ", weight: 25 },
    ],
  },
  {
    id: "entertainment-ip",
    name: "グローバルIP・エンタメ",
    badge: "IP・ブランド",
    description: "世界に誇るゲーム・IPコンテンツ・FA精密電機",
    stocks: [
      { ticker: "7974", name: "任天堂", theme: "ゲーム・IP", weight: 35 },
      { ticker: "6758", name: "ソニーグループ", theme: "エンタメ・電機", weight: 35 },
      { ticker: "6861", name: "キーエンス", theme: "FA・センサ", weight: 30 },
    ],
  },
  {
    id: "tech-leaders",
    name: "日本テック・リーダーズ",
    badge: "大型ハイテク",
    description: "時価総額上位のテクノロジー・イノベーション企業群",
    stocks: [
      { ticker: "6501", name: "日立製作所", theme: "社会イノベーション", weight: 25 },
      { ticker: "6920", name: "レーザーテック", theme: "最先端マスク検査", weight: 25 },
      { ticker: "8035", name: "東京エレクトロン", theme: "半導体", weight: 25 },
      { ticker: "9984", name: "ソフトバンクグループ", theme: "AI・投資", weight: 25 },
    ],
  },
];

// SAMPLE_STOCKS is now PRESET_STOCKS from ../data/popularStocks

export interface IndexBuilderContentProps {
  onSave: (
    index: CustomIndex,
    ownerToken?: string,
  ) => Promise<{ ok: boolean; error?: string; ownerToken?: string }>;
  onClose?: () => void;
  onPreviewInDashboard?: (index: CustomIndex) => void;
  isFullPage?: boolean;
  /**
   * Notified whenever the save request starts or settles.
   *
   * The modal shell needs this to block Escape/backdrop dismissal while the
   * request is in flight: the basket lives in this component, so closing the
   * dialog mid-save discards everything the user typed.
   */
  onSavingChange?: (isSaving: boolean) => void;
}

/**
 * Largest index definition file (JSON / CSV) accepted by the importer.
 *
 * `FileReader.readAsText` materialises the whole file as one string on the
 * main thread, so a multi-gigabyte selection froze the builder (or exhausted
 * the tab's memory) before any parser could reject it. An exported index of a
 * few thousand constituents is a few hundred kilobytes; 5 MB is far beyond any
 * valid definition and rejects pathological files up front.
 */
const MAX_IMPORT_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_IMPORT_FILE_SIZE_LABEL = "5MB";

/**
 * WeightNumberInput backed by shared WeightDraftInput.
 */
function WeightNumberInput({
  value,
  onChange,
  ariaLabel,
}: {
  value: number;
  onChange: (newVal: number) => void;
  ariaLabel: string;
}) {
  return (
    <WeightDraftInput
      value={value}
      onChange={onChange}
      ariaLabel={ariaLabel}
      className="input-search builder-weight-number-input"
    />
  );
}

export function IndexBuilderContent({
  onSave,
  onClose,
  onPreviewInDashboard,
  isFullPage = false,
  onSavingChange,
}: IndexBuilderContentProps) {
  const { session, isAuthenticated, isUser, maxStocks } = useAuth();
  const { success: toastSuccess, info: toastInfo, error: toastError, warning: toastWarning } =
    useToast();
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const pendingSaveAfterAuthRef = useRef(false);
  // Incremented once the authenticated session has been committed, so the retry
  // effect re-runs after login with the post-login role and limits.
  const [postAuthSaveNonce, setPostAuthSaveNonce] = useState(0);
  // The post-login save must re-read the freshly authenticated session (role,
  // stock quota). AuthModal calls login() and onSuccess() in the same batch, so
  // an executeSave captured by that closure still sees the pre-login session.
  const executeSaveRef = useRef<() => Promise<void>>(async () => {});

  const mountedRef = useRef(true);
  const fileReaderRef = useRef<FileReader | null>(null);
  const fileImportSequenceRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      fileImportSequenceRef.current += 1;
      fileReaderRef.current?.abort();
      fileReaderRef.current = null;
    };
  }, []);

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [baseValue, setBaseValue] = useState(1000);
  const [baseValueDraft, setBaseValueDraft] = useState("1000");
  const [isBaseValueFocused, setIsBaseValueFocused] = useState(false);

  useEffect(() => {
    if (!isBaseValueFocused) {
      setBaseValueDraft(String(baseValue));
    }
  }, [baseValue, isBaseValueFocused]);

  const resolveCommittedBaseValue = (): number | null => {
    const trimmed = baseValueDraft.trim();
    const rawVal = trimmed === "" ? 1000 : Number(trimmed);
    if (!Number.isFinite(rawVal) || rawVal <= 0 || rawVal > 1000000) {
      setError("基準値は1〜1,000,000の正の数値を入力してください");
      return null;
    }
    const committed = Math.min(1000000, Math.max(1, rawVal));
    setBaseValue(committed);
    setBaseValueDraft(String(committed));
    return committed;
  };

  const commitBaseValue = (): number => {
    const parsed = toFiniteNumberOr(baseValueDraft, 1000);
    const clamped = Math.min(1000000, Math.max(1, parsed));
    setBaseValue(clamped);
    setBaseValueDraft(String(clamped));
    return clamped;
  };
  const [basket, setBasket] = useState<BasketItem[]>([
    { ticker: "9984", name: "ソフトバンクグループ", theme: "AI・投資", weight: 30 },
    { ticker: "8035", name: "東京エレクトロン", theme: "半導体", weight: 30 },
    { ticker: "7203", name: "トヨタ自動車", theme: "モビリティ", weight: 40 },
  ]);

  const [activeTab, setActiveTab] = useState<"builder" | "simulation">("builder");

  // Arrow-key navigation for the mobile tablist (WAI-ARIA tabs pattern).
  const handleMobileTabKeyDown = (
    e: React.KeyboardEvent,
    current: "builder" | "simulation",
  ) => {
    let next: "builder" | "simulation" | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      next = current === "builder" ? "simulation" : "builder";
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      next = current === "simulation" ? "builder" : "simulation";
    } else if (e.key === "Home") {
      next = "builder";
    } else if (e.key === "End") {
      next = "simulation";
    }
    if (!next) return;
    e.preventDefault();
    setActiveTab(next);
    const targetId = next === "builder" ? "builder-tab-builder" : "builder-tab-simulation";
    document.getElementById(targetId)?.focus();
  };
  const [customTicker, setCustomTicker] = useState("");
  const [customName, setCustomName] = useState("");
  const [customTheme, setCustomTheme] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The modal shell decides whether Escape/backdrop may close the dialog, so
  // the in-flight flag is lifted through a ref-stable callback (the shell
  // re-renders on every save start/settle, the builder must not).
  const onSavingChangeRef = useRef(onSavingChange);
  useEffect(() => {
    onSavingChangeRef.current = onSavingChange;
  });
  const updateSaving = useCallback((next: boolean) => {
    if (mountedRef.current) {
      setSaving(next);
    }
    onSavingChangeRef.current?.(next);
  }, []);
  // A closed/unmounted builder must not leave the shell thinking a save is
  // still running, otherwise the reopen would be impossible to dismiss.
  useEffect(() => () => onSavingChangeRef.current?.(false), []);

  // Real-time unauthenticated simulation hook
  const simulation = useSimulation(basket, baseValue);

  const popularSuggestions = useMemo(() => {
    const query = customTicker || customName;
    if (!query.trim() || query.trim().length < 1) return [];
    return searchPopularStocks(query, 10).filter(
      (s) => !basket.some((b) => normalizeTicker(b.ticker) === normalizeTicker(s.ticker)),
    );
  }, [customTicker, customName, basket]);

  const isLimitReached =
    isUser && maxStocks !== null && maxStocks > 0 && basket.length >= maxStocks;

  const handleSelectSuggestion = (s: PopularStock) => {
    setCustomTicker(s.ticker);
    setCustomName(s.name);
    setCustomTheme(s.theme);
    setError(null);
  };

  const handleApplyPreset = (preset: StrategyPreset) => {
    // Apply the same quota rule as handleAddStock / save: silently replacing a
    // basket with more stocks than the password allows would only defer the
    // failure to save (and leave the user with an unsaveable draft).
    if (isUser && maxStocks !== null && maxStocks > 0 && preset.stocks.length > maxStocks) {
      setError(
        `このパスワードの上限（最大${maxStocks}銘柄）を超えています（${preset.stocks.length}銘柄のプリセット）`,
      );
      return;
    }
    setName(preset.name);
    setDescription(preset.description);
    setBasket(preset.stocks.map((s) => ({ ...s })));
    setError(null);
    toastInfo(`プリセット「${preset.name}」を適用しました`);
  };

  const handleAddStock = (stock: { ticker: string; name: string; theme: string }) => {
    if (isLimitReached) {
      setError(
        `このパスワードの上限（最大${maxStocks}銘柄）に達しているため、これ以上追加できません`,
      );
      return;
    }
    const cleanTicker = normalizeTicker(stock.ticker);
    if (basket.some((b) => normalizeTicker(b.ticker) === cleanTicker)) {
      setError(`銘柄コード ${cleanTicker} は既に追加されています`);
      return;
    }
    setError(null);
    const newWeight = Math.max(5, Math.floor(100 / (basket.length + 1)));
    setBasket([...basket, { ...stock, ticker: cleanTicker, weight: newWeight }]);
  };

  const handleAddCustom = (e: React.FormEvent) => {
    e.preventDefault();
    if (isLimitReached) {
      setError(
        `このパスワードの上限（最大${maxStocks}銘柄）に達しているため、これ以上追加できません`,
      );
      return;
    }
    if (!customTicker.trim() || !customName.trim()) {
      setError("銘柄コードと銘柄名は必須です");
      return;
    }
    const cleanTicker = normalizeTicker(customTicker);
    if (!isValidTicker(cleanTicker)) {
      setError(
        "銘柄コードは半角英数字、記号（. - _ ^ =、最大20文字）のみ使用可能です (例: 7203, AAPL, ^N225, USDJPY=X)",
      );
      return;
    }
    if (basket.some((b) => normalizeTicker(b.ticker) === cleanTicker)) {
      setError(`銘柄コード ${cleanTicker} は既に追加されています`);
      return;
    }
    setError(null);
    setBasket([
      ...basket,
      {
        ticker: cleanTicker,
        name: customName.trim().slice(0, 100),
        theme: customTheme.trim().slice(0, 100) || "カスタム",
        weight: 10,
      },
    ]);
    setCustomTicker("");
    setCustomName("");
    setCustomTheme("");
  };

  const handleRemoveStock = (ticker: string) => {
    const cleanTicker = normalizeTicker(ticker);
    setBasket(basket.filter((b) => normalizeTicker(b.ticker) !== cleanTicker));
  };

  const handleWeightChange = (ticker: string, raw: string) => {
    const cleanTicker = normalizeTicker(ticker);
    const weight = Math.min(100, Math.max(0.1, toFiniteNumberOr(raw, 1)));
    setBasket(
      basket.map((b) => (normalizeTicker(b.ticker) === cleanTicker ? { ...b, weight } : b)),
    );
  };

  const handleEqualWeight = () => {
    if (basket.length === 0) return;
    setBasket(equalizeWeightsExact(basket));
  };

  const handleNormalizeWeights = () => {
    if (basket.length === 0) return;
    setBasket(redistributeWeightsExact(basket));
  };

  const handleMarketCapWeight = () => {
    if (basket.length === 0) return;
    const caps = basket.map((b) => {
      const fund = getStockFundamentals(b.ticker);
      const capInOkuYen = normalizeMarketCapToOkuYen(fund.marketCap, fund.market);
      return capInOkuYen > 0 ? capInOkuYen : 1000;
    });
    const weights = allocateMarketCapWeights(caps, 100);
    setBasket(basket.map((b, idx) => ({ ...b, weight: weights[idx] })));
    toastInfo("時価総額比率に基づいてウェイトを自動配分しました");
  };

  const handleDividendYieldWeight = () => {
    if (basket.length === 0) return;
    const yields = basket.map((b) => {
      const fund = getStockFundamentals(b.ticker);
      const dividendYield = fund.dividendYield ?? 0;
      return dividendYield > 0 ? dividendYield : 0.5;
    });
    const weights = allocateDividendYieldWeights(yields, 100);
    setBasket(basket.map((b, idx) => ({ ...b, weight: weights[idx] })));
    toastInfo("配当利回り比率に基づいてウェイトを自動配分しました");
  };

  const diversification = useMemo(() => {
    return calculateDiversificationScore(basket.map((b) => b.weight));
  }, [basket]);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleExportJson = () => {
    const finalBaseValue = resolveCommittedBaseValue();
    if (finalBaseValue === null) return;
    const currentIndex: CustomIndex = {
      id: `custom-export-${Date.now()}-${safeRandomId(6)}`,
      name: name || "カスタム指数",
      description: description || "",
      baseValue: finalBaseValue,
      basket,
    };
    const jsonStr = serializeIndexToJson(currentIndex);
    const blob = new Blob([jsonStr], { type: "application/json;charset=utf-8;" });
    const baseName = name ? `indexforge-${name.replace(/\s+/g, "_")}` : "indexforge-custom";
    downloadBlob(blob, toSafeDownloadFileName(`${baseName}.json`, "indexforge-custom.json"));
    toastSuccess("指数定義(JSON)をエクスポートしました");
  };

  const handleExportCsv = () => {
    const csvStr = serializeBasketToCsv(basket);
    // Excelでの文字化け防止のためUTF-8 BOMを付与
    const blob = new Blob(["\uFEFF" + csvStr], { type: "text/csv;charset=utf-8;" });
    const baseName = name ? `indexforge-${name.replace(/\s+/g, "_")}-basket` : "indexforge-custom-basket";
    downloadBlob(blob, toSafeDownloadFileName(`${baseName}.csv`, "indexforge-custom-basket.csv"));
    toastSuccess("構成銘柄(CSV)をエクスポートしました");
  };

  const handleImportFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > MAX_IMPORT_FILE_BYTES) {
      // Reject before reading: also supersede/abort any read still in flight
      // for the previous selection so its late result cannot land after this.
      fileImportSequenceRef.current += 1;
      fileReaderRef.current?.abort();
      fileReaderRef.current = null;
      if (fileInputRef.current) fileInputRef.current.value = "";
      setError(
        `ファイルサイズが大きすぎます（最大${MAX_IMPORT_FILE_SIZE_LABEL}まで）。`,
      );
      return;
    }

    const sequence = fileImportSequenceRef.current + 1;
    fileImportSequenceRef.current = sequence;
    const isCurrent = () =>
      fileImportSequenceRef.current === sequence && mountedRef.current;

    // 先行する FileReader があれば中断し、競合やアンマウント後更新を防ぐ
    fileReaderRef.current?.abort();
    const reader = new FileReader();
    fileReaderRef.current = reader;

    const resetInput = () => {
      if (isCurrent() && fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    };

    reader.onload = (event) => {
      if (!isCurrent()) return;
      try {
        const text = event.target?.result;
        if (typeof text !== "string") {
          setError("ファイルの読み込み結果が不正です");
          return;
        }
        if (file.name.endsWith(".json") || text.trim().startsWith("{")) {
          const res = deserializeIndexFromJson(text);
          if (res.ok && res.data) {
            setName(res.data.name);
            setDescription(res.data.description);
            setBaseValue(res.data.baseValue);
            setBaseValueDraft(String(res.data.baseValue));
            setBasket(res.data.basket);
            setError(null);
            toastSuccess(`JSONから指数「${res.data.name}」を取り込みました`);
            if (res.error) toastWarning(res.error);
          } else {
            setError(res.error || "JSONインポートに失敗しました");
          }
        } else {
          const res = deserializeBasketFromCsv(text);
          if (res.ok && res.data) {
            setBasket(res.data);
            setError(null);
            toastSuccess(`CSVから${res.data.length}銘柄を取り込みました`);
            // 重み列を解決できなかった場合、全重みが既定値 1 で取り込まれる。
            // 配分が意図と違うと気づけるよう警告を表示する。
            if (res.error) toastWarning(res.error);
          } else {
            setError(res.error || "CSVインポートに失敗しました");
          }
        }
      } catch (err) {
        if (isCurrent()) {
          setError(err instanceof Error ? err.message : "ファイルの解析に失敗しました");
        }
      } finally {
        resetInput();
        if (isCurrent()) fileReaderRef.current = null;
      }
    };

    reader.onerror = () => {
      if (!isCurrent()) return;
      resetInput();
      setError("ファイルの読み込みに失敗しました");
      fileReaderRef.current = null;
    };

    reader.onabort = () => {
      if (isCurrent()) resetInput();
    };

    try {
      reader.readAsText(file, "UTF-8");
    } catch {
      if (isCurrent()) {
        resetInput();
        fileReaderRef.current = null;
        setError("ファイルの読み込みに失敗しました");
      }
    }
  };

  const totalWeight = basket.reduce((sum, b) => sum + b.weight, 0);

  const executeSave = async () => {
    if (saving) return;
    if (!name.trim()) {
      setError("指数名を入力してください");
      return;
    }
    if (name.trim().length > 100) {
      setError("指数名は100文字以内で入力してください");
      return;
    }
    if (basket.length === 0) {
      setError("構成銘柄を1つ以上追加してください");
      return;
    }

    const finalBaseValue = resolveCommittedBaseValue();
    if (finalBaseValue === null) return;

    if (isUser && maxStocks !== null && maxStocks > 0 && basket.length > maxStocks) {
      setError(
        `このパスワードの上限（最大${maxStocks}銘柄）を超えています（現在${basket.length}銘柄）`,
      );
      return;
    }

    updateSaving(true);
    setError(null);
    try {
      const ownerToken = safeRandomId(24);
      const newIndex: CustomIndex = {
        id: `idx-${safeRandomId(12)}`,
        name: name.trim(),
        description:
          description.trim().slice(0, 500) || `${basket.length}銘柄で構成されたカスタム指数`,
        baseValue: finalBaseValue,
        basket,
      };

      const res = await onSave(newIndex, ownerToken);

      if (!mountedRef.current) return;

      if (res.ok) {
        toastSuccess(`独自指数「${newIndex.name}」を作成・保存しました`);
        if (onClose) onClose();
      } else {
        setError(res.error || "保存に失敗しました");
      }
    } catch (err) {
      if (!mountedRef.current) return;
      console.error("Index save failed:", err);
      setError(err instanceof Error ? err.message : "保存処理中に予期せぬエラーが発生しました");
    } finally {
      updateSaving(false);
    }
  };

  // Keep the ref pointing at the latest executeSave so the post-login retry
  // always re-runs the current validation with the current session.
  // The assignment must not happen during render: React forbids writing refs
  // in the render phase, and a discarded render could leave the ref holding a
  // closure over state that was never committed (saving a stale name/basket).
  useEffect(() => {
    executeSaveRef.current = executeSave;
  });

  // Retry the save once the authenticated session has been committed. Driving
  // this from state (instead of a setTimeout closure) means it cannot fire after
  // unmount and always sees the post-login role/limits.
  useEffect(() => {
    if (postAuthSaveNonce === 0) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      void executeSaveRef.current();
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [postAuthSaveNonce]);

  const handleSubmit = async () => {
    if (saving) return;
    if (!isAuthenticated) {
      pendingSaveAfterAuthRef.current = true;
      setIsAuthModalOpen(true);
      setError(null);
      return;
    }
    await executeSave();
  };

  const handleCopySettings = async () => {
    const committedBaseValue = resolveCommittedBaseValue();
    if (committedBaseValue === null) return;
    const config = {
      name: name.trim() || "未命名独自指数",
      baseValue: committedBaseValue,
      description: description.trim(),
      basket,
    };
    const text = JSON.stringify(config, null, 2);
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = text;
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        const copied = document.execCommand("copy");
        document.body.removeChild(textarea);
        if (!copied) throw new Error("Clipboard copy was rejected by the browser");
      }
      toastSuccess("指数設定（JSON）をクリップボードにコピーしました");
    } catch (err) {
      console.warn("Failed to copy index settings:", err);
      toastError("クリップボードへのコピーに失敗しました");
    }
  };

  const handlePreviewInDashboardClick = () => {
    if (basket.length === 0) {
      setError("構成銘柄を1つ以上追加してください");
      return;
    }
    const finalBaseValue = resolveCommittedBaseValue();
    if (finalBaseValue === null) return;
    const tempIndex: CustomIndex = {
      id: `temp-${Date.now()}-${safeRandomId(6)}`,
      name: name.trim() || "シミュレーションプレビュー指数",
      description: description.trim() || "シミュレーターから一時表示中の独自指数",
      baseValue: finalBaseValue,
      basket,
    };
    if (onPreviewInDashboard) {
      onPreviewInDashboard(tempIndex);
      toastInfo("ダッシュボードで一時プレビュー表示します");
    }
  };

  return (
    <div
      className="builder-content-root"
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        maxHeight: isFullPage ? "none" : "85vh",
      }}
    >
      {/* Auth status & simulation banner */}
      <div className={`builder-auth-banner ${isAuthenticated ? "is-auth" : ""}`}>
        <div className="row" style={{ gap: 8, alignItems: "center" }}>
          {isAuthenticated ? (
            <>
              <KeyRound size={14} style={{ color: "var(--accent-text)" }} />
              <span>
                ログイン中: <strong>{session?.name}</strong>
              </span>
              <span className="mono tiny" style={{ color: "var(--accent-text)" }}>
                ({maxStocks ? `最大${maxStocks}銘柄` : "銘柄無制限"})
              </span>
            </>
          ) : (
            <>
              <div className="row" style={{ gap: 6, alignItems: "center" }}>
                <span
                  className="badge"
                  style={{
                    background: "rgba(16, 185, 129, 0.2)",
                    color: "var(--neon-green)",
                    border: "1px solid rgba(16, 185, 129, 0.4)",
                    fontSize: 11,
                    padding: "2px 8px",
                  }}
                >
                  <Zap size={11} /> ゲスト・シミュレーション可能
                </span>
                <span style={{ color: "var(--text-secondary)" }}>
                  ログインなしで構成・バックテストを自由にお試しいただけます。保存時にパスワード認証できます。
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  pendingSaveAfterAuthRef.current = false;
                  setIsAuthModalOpen(true);
                }}
                className="btn btn-sm btn-outline"
                style={{
                  padding: "2px 8px",
                  fontSize: 11,
                  borderColor: "var(--accent-border)",
                  color: "var(--accent-text)",
                }}
              >
                <KeyRound size={11} /> パスワード認証
              </button>
            </>
          )}
        </div>

        {/* Mobile Tab Switcher */}
        <div className="mobile-builder-tabs-container">
          <div className="mobile-builder-tabs-segmented" role="tablist" aria-label="ビルダーモード切替">
            <button
              type="button"
              role="tab"
              id="builder-tab-builder"
              aria-controls="builder-panel-builder"
              aria-selected={activeTab === "builder"}
              tabIndex={activeTab === "builder" ? 0 : -1}
              className={`mobile-builder-tab-btn ${activeTab === "builder" ? "active" : ""}`}
              onClick={() => setActiveTab("builder")}
              onKeyDown={(e) => handleMobileTabKeyDown(e, "builder")}
            >
              <Sliders size={13} />
              <span>構成・ウェイト</span>
              <span className="mobile-tab-count-badge mono">{basket.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              id="builder-tab-simulation"
              aria-controls="builder-panel-simulation"
              aria-selected={activeTab === "simulation"}
              tabIndex={activeTab === "simulation" ? 0 : -1}
              className={`mobile-builder-tab-btn ${activeTab === "simulation" ? "active" : ""}`}
              onClick={() => setActiveTab("simulation")}
              onKeyDown={(e) => handleMobileTabKeyDown(e, "simulation")}
            >
              <Sparkles size={13} />
              <span>シミュレーション</span>
              {simulation && (
                <span className="mobile-tab-indicator-dot" title="計算完了" />
              )}
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div role="alert" aria-live="assertive" className="form-alert-error">
          {error}
        </div>
      )}

      {/* Main 2-column layout body */}
      <div
        className="builder-main-split"
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: 20,
          padding: "16px 20px",
          flex: 1,
          overflowY: "auto",
        }}
      >
        {/* Left Column: Form & Basket Controls */}
        <div
          className={`builder-left-pane ${activeTab === "builder" ? "active-pane" : ""}`}
          id="builder-panel-builder"
          role="tabpanel"
          aria-labelledby="builder-tab-builder"
          tabIndex={0}
          style={{ display: "flex", flexDirection: "column", gap: 14 }}
        >
          {/* Strategy Presets quick bar */}
          <div>
            <div className="row space-between" style={{ marginBottom: 6 }}>
              <span className="mono tiny muted uppercase" style={{ display: "flex", alignItems: "center", gap: 4 }}>
                <Sparkles size={11} style={{ color: "var(--accent-text)" }} /> 戦略プリセット（ワンクリック適用）
              </span>
            </div>
            <div role="group" aria-label="戦略プリセット一覧" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
              {STRATEGY_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => handleApplyPreset(preset)}
                  className="preset-card-btn"
                  aria-label={`戦略プリセット「${preset.name}」を適用 (${preset.description})`}
                  style={{
                    textAlign: "left",
                    padding: "8px 10px",
                    borderRadius: 8,
                    cursor: "pointer",
                    color: "inherit",
                  }}
                >
                  <div className="row space-between" style={{ marginBottom: 2 }}>
                    <span style={{ fontWeight: 600, fontSize: 11, color: "var(--text-heading)" }}>
                      {preset.name}
                    </span>
                    <span
                      className="mono tiny"
                      style={{
                        fontSize: 9,
                        padding: "1px 4px",
                        borderRadius: 4,
                        background: "var(--accent-subtle)",
                        color: "var(--accent-text)",
                      }}
                    >
                      {preset.badge}
                    </span>
                  </div>
                  <div className="tiny muted" style={{ fontSize: 10, lineHeight: 1.2 }}>
                    {preset.description}
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* Basic Info: Name & Base Value */}
          <div className="grid grid-2" style={{ gap: 12 }}>
            <div>
              <label
                htmlFor="builder-name-input"
                className="mono tiny muted uppercase"
                style={{ display: "block", marginBottom: 4 }}
              >
                指数名 *
              </label>
              <input
                id="builder-name-input"
                type="text"
                className="input-search"
                style={{ paddingLeft: 10, height: 34 }}
                placeholder="例: 次世代AIフロンティア指数"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            <div>
              <label
                htmlFor="builder-base-input"
                className="mono tiny muted uppercase"
                style={{ display: "block", marginBottom: 4 }}
              >
                基準値 (Base Value)
              </label>
              <input
                id="builder-base-input"
                type="number"
                className="input-search"
                style={{ paddingLeft: 10, height: 34 }}
                placeholder="1000"
                value={baseValueDraft}
                onFocus={() => setIsBaseValueFocused(true)}
                onChange={(e) => {
                  const next = e.target.value;
                  setBaseValueDraft(next);
                  const parsed = parseFloat(next);
                  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 1000000) {
                    setBaseValue(parsed);
                  }
                }}
                onBlur={() => {
                  setIsBaseValueFocused(false);
                  commitBaseValue();
                }}
              />
            </div>
          </div>

          {/* Concept Description */}
          <div>
            <label
              htmlFor="builder-desc-input"
              className="mono tiny muted uppercase"
              style={{ display: "block", marginBottom: 4 }}
            >
              指数のコンセプト・説明
            </label>
            <input
              id="builder-desc-input"
              type="text"
              className="input-search"
              style={{ paddingLeft: 10, height: 32 }}
              placeholder="例: 国内AIスタートアップおよび先端半導体関連の加重平均指数"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          {/* Sample Stock Quick Picker */}
          <div>
            <div className="row space-between" style={{ marginBottom: 6 }}>
              <span className="mono tiny muted uppercase">代表銘柄クイック追加</span>
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
              {PRESET_STOCKS.map((s: PopularStock) => {
                const isAdded = basket.some((b) => normalizeTicker(b.ticker) === normalizeTicker(s.ticker));
                const isDisabled = isAdded || isLimitReached;
                return (
                  <button
                    key={s.ticker}
                    type="button"
                    disabled={isDisabled}
                    onClick={() => handleAddStock(s)}
                    className="tag"
                    style={{
                      cursor: isDisabled ? "default" : "pointer",
                      opacity: isDisabled ? 0.35 : 1,
                      border: isDisabled
                        ? "1px solid var(--border-subtle)"
                        : "1px solid var(--border-cyan)",
                      background: isDisabled ? "transparent" : "rgba(0,229,255,0.06)",
                      fontSize: 10,
                      padding: "3px 7px",
                    }}
                  >
                    <Plus size={9} style={{ marginRight: 3 }} />
                    {s.name} ({s.ticker})
                  </button>
                );
              })}
            </div>
          </div>

          {/* Custom Stock Form */}
          <form
            onSubmit={handleAddCustom}
            className="column"
            style={{
              gap: 6,
              padding: "8px 10px",
              background: "var(--surface-inset)",
              border: "1px dashed var(--border-subtle)",
              borderRadius: 8,
              opacity: isLimitReached ? 0.6 : 1,
            }}
          >
            <div className="row flex-wrap" style={{ gap: 6 }}>
              <input
                type="text"
                placeholder="コード (例: 6701)"
                aria-label="銘柄コード"
                className="input-search"
                disabled={isLimitReached}
                style={{ flex: "1 1 80px", height: 30, paddingLeft: 8, fontSize: 11 }}
                value={customTicker}
                onChange={(e) => setCustomTicker(e.target.value)}
              />
              <input
                type="text"
                placeholder="銘柄名 (例: NEC)"
                aria-label="銘柄名"
                className="input-search"
                disabled={isLimitReached}
                style={{ flex: "2 1 110px", height: 30, paddingLeft: 8, fontSize: 11 }}
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
              />
              <input
                type="text"
                placeholder="テーマ"
                aria-label="テーマ"
                className="input-search"
                disabled={isLimitReached}
                style={{ flex: "1 1 80px", height: 30, paddingLeft: 8, fontSize: 11 }}
                value={customTheme}
                onChange={(e) => setCustomTheme(e.target.value)}
              />
              <button
                type="submit"
                disabled={isLimitReached}
                className="btn btn-sm btn-default"
                style={{ height: 30, fontSize: 11 }}
              >
                <Plus size={11} /> 追加
              </button>
            </div>

            {popularSuggestions.length > 0 && (
              <div className="row flex-wrap" style={{ gap: 4, alignItems: "center", paddingTop: 2 }}>
                <span className="mono tiny muted" style={{ fontSize: 9 }}>
                  <Sparkles size={9} style={{ color: "var(--accent-text)" }} /> 候補:
                </span>
                {popularSuggestions.map((s) => (
                  <button
                    key={s.ticker}
                    type="button"
                    onClick={() => handleSelectSuggestion(s)}
                    className="tag tag-muted"
                    style={{
                      cursor: "pointer",
                      fontSize: 9,
                      padding: "1px 5px",
                      background: "var(--accent-subtle)",
                      border: "1px solid var(--accent-border)",
                      color: "var(--text-primary)",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 3,
                    }}
                  >
                    <strong>{s.ticker}</strong> {s.name}
                  </button>
                ))}
              </div>
            )}
          </form>

          {/* Basket List & Weight Sliders */}
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {/* Export / Import & Diversification Header */}
            <div
              className="row space-between flex-wrap"
              style={{
                gap: 6,
                padding: "6px 8px",
                background: "var(--surface-control)",
                borderRadius: 6,
              }}
            >
              <div className="row flex-wrap" style={{ gap: 6, alignItems: "center" }}>
                <span className="mono tiny muted" style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 10 }}>
                  <Download size={11} /> 定義バックアップ:
                </span>
                <button
                  type="button"
                  onClick={handleExportJson}
                  className="btn btn-sm btn-outline"
                  style={{ fontSize: 10, padding: "2px 6px", height: 20 }}
                  title="指数定義をJSON形式でローカル保存"
                >
                  JSON
                </button>
                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="btn btn-sm btn-outline"
                  style={{ fontSize: 10, padding: "2px 6px", height: 20 }}
                  title="構成銘柄をCSV形式でローカル保存"
                >
                  CSV
                </button>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="btn btn-sm btn-outline"
                  style={{ fontSize: 10, padding: "2px 6px", height: 20 }}
                  title="JSONまたはCSVから定義を読み込み"
                >
                  <Upload size={10} /> インポート
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,.csv"
                  style={{ display: "none" }}
                  onChange={handleImportFile}
                  aria-label="指数定義ファイル（JSONまたはCSV）をインポート"
                />
              </div>

              {basket.length > 0 && (
                <span
                  className={`provenance-pill ${
                    diversification.level === "HIGH"
                      ? "provenance-pill-live"
                      : diversification.level === "MODERATE"
                        ? "provenance-pill-cached"
                        : "provenance-pill-standby"
                  }`}
                  style={{ fontSize: "10px", padding: "1px 8px" }}
                  title={`HHIスコア: ${diversification.hhi} (有効銘柄数: 約${diversification.effectiveConstituentCount}銘柄相当)`}
                >
                  HHI {diversification.hhi}・{diversification.label}
                </span>
              )}
            </div>

            <div className="row space-between flex-wrap" style={{ gap: 6 }}>
              <span className="mono tiny bold uppercase" style={{ color: "var(--accent-text)" }}>
                構成銘柄 & ウェイト ({basket.length} 銘柄 / 合計:{" "}
                <span
                  style={{
                    color:
                      Math.abs(totalWeight - 100) <= 0.05
                        ? "var(--neon-green)"
                        : totalWeight > 100
                          ? "var(--neon-red)"
                          : "var(--neon-yellow)",
                  }}
                >
                  {totalWeight.toFixed(1)}%
                </span>
                {Math.abs(totalWeight - 100) > 0.05 ? " ※自動正規化" : ""})
              </span>
              <div className="row flex-wrap" style={{ gap: 4 }}>
                <button
                  type="button"
                  onClick={handleEqualWeight}
                  className="btn btn-sm btn-outline"
                  style={{ fontSize: 10, padding: "2px 6px", height: 22 }}
                  title="全銘柄を均等配分"
                >
                  <Scale size={10} /> 均等
                </button>
                <button
                  type="button"
                  onClick={handleMarketCapWeight}
                  className="btn btn-sm btn-outline"
                  style={{ fontSize: 10, padding: "2px 6px", height: 22 }}
                  title="銘柄の時価総額に応じて加重配分"
                >
                  <PieChart size={10} /> 時価総額
                </button>
                <button
                  type="button"
                  onClick={handleDividendYieldWeight}
                  className="btn btn-sm btn-outline"
                  style={{ fontSize: 10, padding: "2px 6px", height: 22 }}
                  title="予想配当利回りに応じて加重配分"
                >
                  <Coins size={10} /> 高配当
                </button>
                <button
                  type="button"
                  onClick={handleNormalizeWeights}
                  className="btn btn-sm btn-outline"
                  style={{ fontSize: 10, padding: "2px 6px", height: 22 }}
                  title="比率バランスを保ち100%に再配分"
                >
                  100%再配分
                </button>
              </div>
            </div>

            {/* Total Weight Progress Bar Indicator */}
            <div
              className="weight-total-bar-bg"
              style={{
                height: 4,
                background: "var(--border-subtle)",
                borderRadius: 2,
                overflow: "hidden",
                margin: "2px 0 6px",
              }}
              title={`合計ウェイト: ${totalWeight.toFixed(1)}%`}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Number(totalWeight.toFixed(1))}
              aria-valuetext={`合計ウェイト: ${totalWeight.toFixed(1)}%`}
            >
              <div
                style={{
                  height: "100%",
                  width: `${Math.min(totalWeight, 100)}%`,
                  background:
                    Math.abs(totalWeight - 100) <= 0.05
                      ? "var(--neon-green)"
                      : totalWeight > 100
                        ? "var(--neon-red)"
                        : "var(--neon-yellow)",
                  transition: "width 0.2s ease, background 0.2s ease",
                }}
              />
            </div>

            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 6,
                maxHeight: 210,
                overflowY: "auto",
                border: "1px solid var(--border-subtle)",
                borderRadius: 6,
                padding: 6,
                background: "var(--surface-neutral)",
              }}
            >
              {basket.length === 0 ? (
                <div className="tiny muted text-center" style={{ padding: "20px 0" }}>
                  銘柄がありません。上の代表銘柄やフォームから追加してください。
                </div>
              ) : (
                basket.map((item) => (
                  <div
                    key={item.ticker}
                    className="builder-basket-row"
                  >
                    <div className="builder-basket-info">
                      <div className="row" style={{ gap: 6, alignItems: "center" }}>
                        <span className="mono bold builder-ticker-badge">
                          {item.ticker}
                        </span>
                        <span className="builder-stock-name">{item.name}</span>
                      </div>
                      <span className="tiny muted builder-stock-theme">
                        {item.theme}
                      </span>
                    </div>

                    <div className="builder-basket-controls">
                      <input
                        type="range"
                        min={0.1}
                        max={100}
                        step={0.1}
                        value={item.weight}
                        onChange={(e) => handleWeightChange(item.ticker, e.target.value)}
                        className="builder-weight-slider"
                        aria-label={`${item.name}のウェイト比率スライダー`}
                      />
                      <div className="builder-weight-input-group row" style={{ alignItems: "center", gap: 2 }}>
                        <WeightNumberInput
                          value={item.weight}
                          onChange={(w) => handleWeightChange(item.ticker, String(w))}
                          ariaLabel={`${item.name}のウェイト比率数値`}
                        />
                        <span className="mono tiny bold" style={{ fontSize: 10, color: "var(--text-secondary)" }}>
                          %
                        </span>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => handleRemoveStock(item.ticker)}
                      className="builder-basket-remove-btn"
                      title={`${item.name}を削除`}
                      aria-label={`${item.name}を削除`}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        {/* Right Column: Interactive Simulation Preview */}
        <div
          className={`builder-right-pane ${activeTab === "simulation" ? "active-pane" : ""}`}
          id="builder-panel-simulation"
          role="tabpanel"
          aria-labelledby="builder-tab-simulation"
          tabIndex={0}
          style={{ display: "flex", flexDirection: "column" }}
        >
          <SimulationPreview
            simulation={simulation}
            baseValue={baseValue}
            indexName={name.trim()}
          />
        </div>
      </div>

      {/* Footer Controls */}
      <div
        className="row space-between flex-wrap builder-footer-actions"
        style={{
          padding: "12px 20px",
          borderTop: "1px solid var(--border-subtle)",
          background: "var(--surface-footer)",
          gap: 10,
          alignItems: "center",
        }}
      >
        <div className="row builder-footer-group" style={{ gap: 8, alignItems: "center" }}>
          {onPreviewInDashboard && (
            <button
              type="button"
              onClick={handlePreviewInDashboardClick}
              className="btn btn-outline builder-preview-btn"
              style={{ fontSize: 12, padding: "6px 12px" }}
              title="保存せずにダッシュボードでフル分析を体験"
            >
              <ExternalLink size={13} /> ダッシュボードで一時プレビュー
            </button>
          )}

          <button
            type="button"
            onClick={handleCopySettings}
            className="btn btn-outline"
            style={{ fontSize: 12, padding: "6px 10px" }}
            title="指数構成をJSONとしてコピー"
          >
            <Copy size={13} /> 設定コピー
          </button>
        </div>

        <div className="row builder-footer-group" style={{ gap: 10 }}>
          {onClose && (
            <button
              type="button"
              className="btn btn-outline"
              onClick={onClose}
              disabled={saving}
              style={{ fontSize: 12 }}
            >
              キャンセル
            </button>
          )}

          <button
            type="button"
            className="btn btn-default builder-save-btn"
            onClick={handleSubmit}
            disabled={saving || basket.length === 0}
            style={{ fontSize: 12, padding: "6px 16px" }}
          >
            {saving ? (
              <>
                <RefreshCw size={13} className="animate-spin" /> 保存中...
              </>
            ) : isAuthenticated ? (
              <>
                <Check size={13} /> 指数を保存・追跡開始
              </>
            ) : (
              <>
                <KeyRound size={13} /> 認証して指数を保存
              </>
            )}
          </button>
        </div>
      </div>

      {/* Auth Modal for continuing save after login */}
      <AuthModal
        isOpen={isAuthModalOpen}
        onClose={() => {
          pendingSaveAfterAuthRef.current = false;
          setIsAuthModalOpen(false);
        }}
        onSuccess={() => {
          const shouldRetrySave = pendingSaveAfterAuthRef.current;
          pendingSaveAfterAuthRef.current = false;
          setIsAuthModalOpen(false);
          setError(null);
          // Only retry saving when authentication was triggered by handleSubmit,
          // never when the user clicked the top-banner auth button merely to unlock.
          if (shouldRetrySave) {
            setPostAuthSaveNonce((n) => n + 1);
          }
        }}
      />
    </div>
  );
}
