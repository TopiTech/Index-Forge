import React, { useRef, useState, useMemo, useEffect } from "react";
import { Plus, AlertCircle, Sparkles } from "lucide-react";
import type { BasketItem } from "../types";
import { searchPopularStocks, PRESET_STOCKS } from "../data/popularStocks";
import { normalizeTicker } from "../lib/indexEngine";
import { isValidTicker } from "../lib/apiContract";
import { toFiniteNumberOr } from "../lib/downloadFileName";
import { useAuth } from "../hooks/useAuth";
import { ModalBase } from "./ModalBase";

const MAX_SEARCH_RESULTS = 80;

interface AddStockModalProps {
  isOpen: boolean;
  onClose: () => void;
  indexName: string;
  currentCount: number;
  maxStocks: number | null;
  onAddStock: (stock: BasketItem) => Promise<{ ok: boolean; error?: string }>;
}

export function AddStockModal({
  isOpen,
  onClose,
  indexName,
  currentCount,
  maxStocks,
  onAddStock,
}: AddStockModalProps) {
  const [ticker, setTicker] = useState("");
  const [name, setName] = useState("");
  const [theme, setTheme] = useState("");
  const [weight, setWeight] = useState(10);
  const [weightDraft, setWeightDraft] = useState("10");
  const [isWeightFocused, setIsWeightFocused] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tickerInputRef = useRef<HTMLInputElement>(null);
  const isMountedRef = useRef(true);
  // The parent (ConstituentsTable) applies maxStocks only to general users.
  // Use the same gate here instead of trusting the raw prop alone.
  const { isUser } = useAuth();

  const commitWeight = (): number => {
    const parsed = toFiniteNumberOr(weightDraft, 10);
    const clamped = Math.min(100, Math.max(0.1, Number(parsed.toFixed(1))));
    setWeight(clamped);
    setWeightDraft(String(clamped));
    return clamped;
  };

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (isOpen) {
      setTicker("");
      setName("");
      setTheme("");
      setWeight(10);
      setWeightDraft("10");
      setIsWeightFocused(false);
      setError(null);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isWeightFocused) {
      setWeightDraft(String(weight));
    }
  }, [weight, isWeightFocused]);

  const handleClose = () => {
    if (!loading) onClose();
  };

  const popularSuggestions = useMemo(() => {
    const query = ticker || name;
    if (!query.trim() || query.trim().length < 1) return [];
    return searchPopularStocks(query, 8);
  }, [ticker, name]);

  const isLimitReached =
    isUser && maxStocks !== null && maxStocks > 0 && currentCount >= maxStocks;

  const handleSelectPreset = (p: { ticker: string; name: string; theme: string }) => {
    setTicker(p.ticker);
    setName(p.name);
    setTheme(p.theme);
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    if (isLimitReached) {
      setError(`この権限/プランの上限（最大${maxStocks}銘柄）に達しているため、追加できません`);
      return;
    }

    const cleanTicker = normalizeTicker(ticker);
    const cleanName = name.trim();
    if (!cleanTicker || !cleanName) {
      setError("銘柄コードと銘柄名は必須です");
      return;
    }

    if (!isValidTicker(cleanTicker)) {
      setError("銘柄コードは英数字、記号（. - _ ^ =、最大20文字）で入力してください (例: 7203, AAPL, ^N225, USDJPY=X)");
      return;
    }

    if (cleanName.length > 100) {
      setError("銘柄名は100文字以内で入力してください");
      return;
    }

    if (theme.trim().length > 100) {
      setError("テーマ・業種は100文字以内で入力してください");
      return;
    }

    const rawWeight = weightDraft.trim() === "" ? 10 : parseFloat(weightDraft);
    if (!Number.isFinite(rawWeight) || rawWeight < 0.1 || rawWeight > 100) {
      setError("構成比率は0.1%から100%の間で入力してください");
      return;
    }
    const numericWeight = Number(rawWeight.toFixed(1));
    setWeight(numericWeight);
    setWeightDraft(String(numericWeight));

    setLoading(true);
    setError(null);
    try {
      const res = await onAddStock({
        ticker: cleanTicker,
        name: cleanName,
        theme: theme.trim() || "カスタム",
        weight: numericWeight,
      });
      if (!isMountedRef.current) return;
      if (res.ok) {
        setTicker("");
        setName("");
        setTheme("");
        setWeight(10);
        setWeightDraft("10");
        onClose();
      } else {
        setError(res.error || "銘柄の追加に失敗しました");
      }
    } catch (err) {
      // A rejected request must not strand the dialog in "追加中..." — the
      // user has to be able to retry or cancel after a network failure.
      if (isMountedRef.current) {
        setError(err instanceof Error ? err.message : "銘柄の追加に失敗しました");
      }
    } finally {
      if (isMountedRef.current) {
        setLoading(false);
      }
    }
  };

  const modalFooter = (
    <div className="row space-between flex-wrap" style={{ width: "100%", gap: 10, alignItems: "center" }}>
      <div className="muted tiny">
        ※ 追加後はD1データベースに即座に同期・保存されます
      </div>
      <div className="row" style={{ gap: 10 }}>
        <button
          type="button"
          onClick={handleClose}
          className="btn btn-sm btn-outline"
          disabled={loading}
        >
          キャンセル
        </button>
        <button
          type="submit"
          form="add-stock-form"
          className="btn btn-sm btn-default"
          disabled={loading || isLimitReached || !ticker.trim() || !name.trim()}
          style={{ minWidth: 100 }}
        >
          {loading ? "追加中..." : "銘柄を追加"}
        </button>
      </div>
    </div>
  );

  return (
    <ModalBase
      isOpen={isOpen}
      onClose={handleClose}
      title="構成銘柄の追加"
      subtitle={<span id="add-stock-modal-description">対象指数: {indexName}</span>}
      ariaDescribedBy="add-stock-modal-description"
      icon={<Plus size={18} style={{ color: "var(--accent-text)" }} />}
      maxWidth={620}
      initialFocusRef={tickerInputRef}
      footer={modalFooter}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        {/* Stock Limit Meter */}
        <div
          style={{
            padding: "10px 14px",
            background: isLimitReached ? "rgba(255, 51, 102, 0.1)" : "var(--accent-subtle)",
            border: `1px solid ${isLimitReached ? "var(--neon-red)" : "var(--border-subtle)"}`,
            borderRadius: 8,
          }}
        >
          <div className="row space-between" style={{ fontSize: 12 }}>
            <span style={{ fontWeight: 600, color: isLimitReached ? "var(--neon-red)" : "var(--accent-text)" }}>
              銘柄登録状況
            </span>
            <span className="mono">
              {currentCount} / {maxStocks ? `${maxStocks} 銘柄` : "無制限"}
            </span>
          </div>
          {isLimitReached && (
            <div style={{ fontSize: 12, color: "var(--neon-red)", marginTop: 4 }}>
              ⚠️ 現在の権限/プランで許可されている銘柄数上限 ({maxStocks}銘柄) に達しています。追加するには既存銘柄を削除するか管理者にお問い合わせください。
            </div>
          )}
        </div>

        {error && (
          <div
            id="add-stock-modal-error"
            role="alert"
            aria-live="assertive"
            className="row"
            style={{
              gap: 8,
              padding: "10px 12px",
              background: "rgba(255, 51, 102, 0.15)",
              border: "1px solid var(--neon-red)",
              borderRadius: 8,
              color: "var(--neon-red)",
              fontSize: 12,
            }}
          >
            <AlertCircle size={15} style={{ flexShrink: 0 }} />
            <span>{error}</span>
          </div>
        )}

        {/* Quick presets */}
        <div>
          <div className="row" style={{ gap: 6, marginBottom: 8, fontSize: 12, color: "var(--text-secondary)" }}>
            <Sparkles size={13} style={{ color: "var(--accent-text)" }} />
            <span>プリセット銘柄から選択:</span>
          </div>
          <div className="row flex-wrap" style={{ gap: 6, maxHeight: 110, overflowY: "auto" }}>
            {PRESET_STOCKS.slice(0, MAX_SEARCH_RESULTS).map((p) => (
              <button
                key={p.ticker}
                type="button"
                onClick={() => handleSelectPreset(p)}
                disabled={loading || isLimitReached}
                style={{
                  padding: "4px 8px",
                  background: ticker === p.ticker ? "var(--surface-selection)" : "var(--surface-inset)",
                  border: `1px solid ${ticker === p.ticker ? "var(--accent-border)" : "var(--border-subtle)"}`,
                  borderRadius: 6,
                  color: ticker === p.ticker ? "var(--text-on-selection)" : "var(--text-secondary)",
                  fontSize: 11,
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 4,
                }}
              >
                <span className="mono" style={{ color: "var(--accent-text)" }}>{p.ticker}</span>
                <span>{p.name}</span>
              </button>
            ))}
            {PRESET_STOCKS.length > MAX_SEARCH_RESULTS && (
              <span className="tiny muted" style={{ alignSelf: "center", padding: "4px 8px", fontSize: 11 }}>
                他 {PRESET_STOCKS.length - MAX_SEARCH_RESULTS} 件... 検索条件を絞り込んでください
              </span>
            )}
          </div>
        </div>

        {/* Custom Input Form */}
        <form onSubmit={handleSubmit} id="add-stock-form">
          <div className="add-stock-form-grid" style={{ marginBottom: 12 }}>
            <div>
              <label htmlFor="add-stock-ticker" style={{ display: "block", fontSize: 12, color: "var(--text-secondary)", marginBottom: 4 }}>
                銘柄コード <span style={{ color: "var(--neon-red)" }}>*</span>
              </label>
              <input
                id="add-stock-ticker"
                ref={tickerInputRef}
                type="text"
                value={ticker}
                onChange={(e) => setTicker(normalizeTicker(e.target.value))}
                placeholder="例: 7203, AAPL"
                disabled={loading || isLimitReached}
                aria-invalid={Boolean(error)}
                aria-describedby={error ? "add-stock-modal-error" : undefined}
                style={{
                  width: "100%",
                  padding: "8px 10px",
                  background: "var(--bg-input)",
                  border: "1px solid var(--border-subtle)",
                  borderRadius: 6,
                  color: "var(--text-primary)",
                  fontSize: 13,
                  boxSizing: "border-box",
                }}
              />
            </div>
            <div>
              <label htmlFor="add-stock-name" style={{ display: "block", fontSize: 12, color: "var(--text-secondary)", marginBottom: 4 }}>
                銘柄名 <span style={{ color: "var(--neon-red)" }}>*</span>
              </label>
              <input
                id="add-stock-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例: トヨタ自動車"
                disabled={loading || isLimitReached}
                style={{
                  width: "100%",
                  padding: "8px 10px",
                  background: "var(--bg-input)",
                  border: "1px solid var(--border-subtle)",
                  borderRadius: 6,
                  color: "var(--text-primary)",
                  fontSize: 13,
                  boxSizing: "border-box",
                }}
              />
            </div>
          </div>

          {/* Incremental suggestions if typing */}
          {popularSuggestions.length > 0 && (
            <div className="row flex-wrap" style={{ gap: 6, alignItems: "center", marginBottom: 14 }}>
              <span className="mono tiny muted" style={{ fontSize: 10, display: "inline-flex", alignItems: "center", gap: 3 }}>
                <Sparkles size={11} style={{ color: "var(--accent-text)" }} /> 候補補完:
              </span>
              {popularSuggestions.map((s) => (
                <button
                  key={s.ticker}
                  type="button"
                  onClick={() => handleSelectPreset(s)}
                  disabled={loading || isLimitReached}
                  className="tag tag-muted"
                  style={{
                    cursor: "pointer",
                    fontSize: 10,
                    padding: "2px 6px",
                    background: "var(--accent-subtle)",
                    border: "1px solid var(--accent-border)",
                    color: "var(--text-primary)",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                  }}
                  title="クリックして自動入力"
                >
                  <strong style={{ color: "var(--accent-text)" }}>{s.ticker}</strong>
                  <span>{s.name}</span>
                  <span className="muted" style={{ fontSize: 9 }}>({s.theme})</span>
                </button>
              ))}
            </div>
          )}

          <div className="add-stock-form-grid add-stock-form-grid-secondary">
            <div>
              <label htmlFor="add-stock-theme" style={{ display: "block", fontSize: 12, color: "var(--text-secondary)", marginBottom: 4 }}>
                テーマ / セクター
              </label>
              <input
                id="add-stock-theme"
                type="text"
                value={theme}
                onChange={(e) => setTheme(e.target.value)}
                placeholder="例: EV・モビリティ"
                disabled={loading || isLimitReached}
                style={{
                  width: "100%",
                  padding: "8px 10px",
                  background: "var(--bg-input)",
                  border: "1px solid var(--border-subtle)",
                  borderRadius: 6,
                  color: "var(--text-primary)",
                  fontSize: 13,
                  boxSizing: "border-box",
                }}
              />
            </div>
            <div>
              <label htmlFor="add-stock-weight" style={{ display: "block", fontSize: 12, color: "var(--text-secondary)", marginBottom: 4 }}>
                構成比率 (重み)
              </label>
              <div style={{ position: "relative" }}>
                <input
                  id="add-stock-weight"
                  type="number"
                  min="0.1"
                  max="100"
                  step="0.5"
                  value={weightDraft}
                  onFocus={() => setIsWeightFocused(true)}
                  onChange={(e) => {
                    const next = e.target.value;
                    setWeightDraft(next);
                    const parsed = parseFloat(next);
                    if (Number.isFinite(parsed) && parsed >= 0.1 && parsed <= 100) {
                      setWeight(Number(parsed.toFixed(1)));
                    }
                  }}
                  onBlur={() => {
                    setIsWeightFocused(false);
                    commitWeight();
                  }}
                  disabled={loading || isLimitReached}
                  style={{
                    width: "100%",
                    padding: "8px 24px 8px 10px",
                    background: "var(--bg-input)",
                    border: "1px solid var(--border-subtle)",
                    borderRadius: 6,
                    color: "var(--text-primary)",
                    fontSize: 13,
                    boxSizing: "border-box",
                  }}
                />
                <span style={{ position: "absolute", right: 8, top: 8, fontSize: 12, color: "var(--text-secondary)" }}>
                  %
                </span>
              </div>
            </div>
          </div>
        </form>
      </div>
    </ModalBase>
  );
}
