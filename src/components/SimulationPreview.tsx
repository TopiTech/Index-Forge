import React, { useId, useMemo } from "react";
import { MiniStatCard } from "./ui";
import {
  ResponsiveContainer,
  ComposedChart,
  Area,
  Line,
  CartesianGrid,
  XAxis,
  YAxis,
  Tooltip,
  ReferenceLine,
} from "recharts";
import {
  Activity,
  RefreshCw,
  Sparkles,
  Zap,
} from "lucide-react";
import type { PricePoint, Timeframe, BenchmarkSymbol } from "../types";
import { AVAILABLE_BENCHMARKS } from "../hooks/useBenchmark";
import type { SimulationResult } from "../hooks/useSimulation";
import { changeTone, formatDrawdownPercent, formatSignedPercent } from "./changeTone";
import { normalizeRoundedZero } from "./changeTone";

interface SimulationPreviewProps {
  simulation: SimulationResult;
  baseValue: number;
  indexName?: string;
}

const TIMEFRAMES: { label: string; value: Timeframe }[] = [
  { label: "1週間", value: "1W" },
  { label: "1ヶ月", value: "1M" },
  { label: "3ヶ月", value: "3M" },
  { label: "6ヶ月", value: "6M" },
  { label: "年初来 (YTD)", value: "YTD" },
  { label: "1年 (全期間)", value: "1Y" },
];

/**
 * Tone for a performance figure. Zero is neither a gain nor a loss, so it keeps
 * the neutral text colour instead of turning green (UI-28).
 */
function toneColor(value: number): string {
  const tone = changeTone(value);
  return tone === "positive"
    ? "var(--neon-green)"
    : tone === "negative"
      ? "var(--neon-red)"
      : "var(--text-primary)";
}

/** Signed percentage text; a zero value is printed as `0%` without a `+`. */
function signedPctText(value: number): string {
  if (changeTone(value) === "neutral") return "0%";
  return `${value > 0 ? "+" : ""}${value}%`;
}

/** One aligned point of the relative-performance chart. */
export interface SimulationChartPoint {
  date: string;
  customValue: number;
  customReturnPct: number;
  benchmarkReturnPct: number | null;
}

/**
 * Build the aligned chart data with relative percentage returns from the
 * start of the period.
 *
 * Both series are rebased on their own start value, so the first point of the
 * chart is 0% for the custom index *and* for the benchmark. The benchmark
 * baseline is the last benchmark close on or before the custom start date, and
 * a benchmark that is closed on that day carries its last known value
 * forward.
 */
export function buildSimulationChartData(
  filteredCustomSeries: PricePoint[],
  filteredBenchmarkSeries: PricePoint[],
  baseValue: number,
): SimulationChartPoint[] {
  if (filteredCustomSeries.length === 0) return [];

  const safeBase =
    typeof baseValue === "number" && Number.isFinite(baseValue) && baseValue > 0
      ? baseValue
      : 1000;
  const rawFirst = filteredCustomSeries[0].value ?? filteredCustomSeries[0].close;
  const customBase =
    typeof rawFirst === "number" && Number.isFinite(rawFirst) && rawFirst > 0
      ? rawFirst
      : safeBase;

  // Create a benchmark lookup map by date
  const benchmarkMap = new Map(filteredBenchmarkSeries.map((b) => [b.date, b.close]));

  // Find the benchmark baseline price corresponding to custom start date.
  const customStartDate = filteredCustomSeries[0].date;
  let benchmarkBase = 0;
  for (const b of filteredBenchmarkSeries) {
    if (b.date <= customStartDate && b.close > 0) {
      benchmarkBase = b.close;
    } else if (b.date > customStartDate) {
      break;
    }
  }
  if (benchmarkBase <= 0 && filteredBenchmarkSeries.length > 0) {
    benchmarkBase = filteredBenchmarkSeries.find((b) => b.close > 0)?.close || 0;
  }

  let lastKnownBmVal = benchmarkBase;

  return filteredCustomSeries.map((point) => {
    const customVal = point.value ?? point.close;
    const customReturnPct =
      customBase > 0 ? ((customVal - customBase) / customBase) * 100 : 0;

    const rawBmVal = benchmarkMap.get(point.date);
    if (rawBmVal !== undefined && rawBmVal > 0) {
      lastKnownBmVal = rawBmVal;
    }
    const bmVal = rawBmVal ?? (lastKnownBmVal > 0 ? lastKnownBmVal : undefined);
    const benchmarkReturnPct =
      bmVal !== undefined && benchmarkBase > 0
        ? ((bmVal - benchmarkBase) / benchmarkBase) * 100
        : null;

    return {
      date: point.date,
      customValue: customVal,
      customReturnPct:
        Number.isFinite(customReturnPct) ? Number(customReturnPct.toFixed(2)) : 0,
      benchmarkReturnPct:
        benchmarkReturnPct !== null && Number.isFinite(benchmarkReturnPct)
          ? Number(benchmarkReturnPct.toFixed(2))
          : null,
    };
  });
}

export function SimulationPreview({
  simulation,
  baseValue,
  indexName,
}: SimulationPreviewProps) {
  const gradientId = `simColorCustom-${useId().replace(/:/g, "")}`;
  const {
    filteredCustomSeries,
    filteredBenchmarkSeries,
    metrics,
    periodCustomReturnPct,
    periodBenchmarkReturnPct,
    alphaPct,
    constituentsPerformance,
    loading,
    error,
    syncWarnings,
    usingDemoData,
    usingDemoBenchmark,
    timeframe,
    setTimeframe,
    selectedBenchmark,
    setSelectedBenchmark,
    runSimulation,
  } = simulation;

  // Build aligned chart data with relative percentage returns from start of period
  const chartData = useMemo(
    () =>
      buildSimulationChartData(filteredCustomSeries, filteredBenchmarkSeries, baseValue),
    [filteredCustomSeries, filteredBenchmarkSeries, baseValue],
  );

  const currentBenchmarkLabel =
    AVAILABLE_BENCHMARKS.find((b) => b.symbol === selectedBenchmark)?.shortLabel || "ベンチマーク";
  const normalizedSharpe = normalizeRoundedZero(metrics.sharpeRatio, 2);

  return (
    <div
      className="simulation-preview-container"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 16,
        background: "var(--surface-neutral)",
        border: "1px solid var(--border-subtle)",
        borderRadius: 10,
        padding: 16,
      }}
    >
      {/* Header bar: Title, guest badge, timeframe and benchmark toggles */}
      <div className="row space-between flex-wrap" style={{ gap: 10, alignItems: "center" }}>
        <div className="row" style={{ gap: 8, alignItems: "center" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 28,
              height: 28,
              borderRadius: 6,
              background: "rgba(6, 182, 212, 0.15)",
              color: "var(--accent-text)",
              border: "1px solid var(--accent-border)",
            }}
          >
            <Sparkles size={15} />
          </div>
          <div>
            <div className="row" style={{ gap: 6, alignItems: "center" }}>
              <span style={{ fontWeight: 700, fontSize: 13, color: "var(--text-heading)" }}>
                リアルタイム・シミュレーション
              </span>
              <span
                className="badge"
                style={{
                  fontSize: 10,
                  padding: "1px 6px",
                  background: "rgba(16, 185, 129, 0.15)",
                  color: "var(--neon-green)",
                  border: "1px solid rgba(16, 185, 129, 0.3)",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                }}
              >
                <Zap size={10} /> ログイン不要
              </span>
            </div>
            <span className="mono tiny muted" style={{ fontSize: 10 }}>
              {indexName ? `「${indexName}」` : "作成中指数"} の過去バックテスト推移
            </span>
          </div>
        </div>

        {/* Controls: Timeframe and Benchmark */}
        <div className="row flex-wrap" style={{ gap: 6, alignItems: "center" }}>
          {/* Benchmark selector */}
          <select
            aria-label="比較ベンチマーク選択"
            value={selectedBenchmark}
            onChange={(e) => setSelectedBenchmark(e.target.value as BenchmarkSymbol)}
            className="input-search"
            style={{
              padding: "2px 8px",
              height: 28,
              fontSize: 11,
              background: "var(--bg-card)",
              borderRadius: 6,
              width: "auto",
            }}
          >
            {AVAILABLE_BENCHMARKS.map((b) => (
              <option key={b.symbol} value={b.symbol}>
                vs {b.shortLabel}
              </option>
            ))}
          </select>

          {/* Timeframe buttons */}
          <div
            className="row simulation-timeframe-group"
            role="group"
            aria-label="シミュレーションの表示期間"
            style={{
              background: "var(--surface-control)",
              borderRadius: 6,
              padding: 2,
              gap: 2,
            }}
          >
            {TIMEFRAMES.map((tf) => (
              <button
                key={tf.value}
                type="button"
                onClick={() => setTimeframe(tf.value)}
                aria-pressed={timeframe === tf.value}
                className={`btn btn-sm simulation-tf-btn ${timeframe === tf.value ? "btn-default" : "btn-outline"}`}
                style={{
                  padding: "2px 7px",
                  fontSize: 11,
                  height: 24,
                  border: timeframe === tf.value ? "none" : "1px solid transparent",
                }}
              >
                {tf.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => runSimulation(true)}
            disabled={loading}
            className="btn btn-sm btn-outline"
            style={{ height: 28, padding: "0 8px" }}
            title="最新データを再取得してシミュレーション更新"
            aria-label="シミュレーションを再実行"
          >
            <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      {/* Error state alert */}
      {error && (
        <div
          role="alert"
          style={{
            padding: "8px 12px",
            background: "rgba(255, 51, 102, 0.15)",
            border: "1px solid var(--neon-red)",
            borderRadius: 6,
            color: "var(--neon-red)",
            fontSize: 11,
          }}
        >
          {error}
        </div>
      )}

      {/* Non-fatal warnings (e.g. a price-sync batch that failed) */}
      {syncWarnings.length > 0 && (
        <div
          role="status"
          style={{
            padding: "8px 12px",
            background: "rgba(255, 171, 0, 0.12)",
            border: "1px solid var(--neon-amber)",
            borderRadius: 6,
            color: "var(--neon-amber)",
            fontSize: 11,
          }}
        >
          {syncWarnings.join(" / ")}
        </div>
      )}

      {/* Demo data notice: generated prices must never read as real market data */}
      {(usingDemoData || usingDemoBenchmark) && !error && (
        <div
          role="status"
          style={{
            padding: "8px 12px",
            background: "rgba(255, 171, 0, 0.12)",
            border: "1px solid var(--neon-amber)",
            borderRadius: 6,
            color: "var(--neon-amber)",
            fontSize: 11,
          }}
        >
          {usingDemoData && usingDemoBenchmark
            ? `⚠️ 指数および${currentBenchmarkLabel}の実データを取得できなかったため、デモデータで表示しています。数値・比較線・超過リターン (α) は参考値です。`
            : usingDemoData
              ? "⚠️ 実データを取得できなかったため、デモデータで表示しています。数値は参考値です。"
              : `⚠️ ${currentBenchmarkLabel}の実データを取得できなかったため、比較線・超過リターン (α) はデモデータに基づいています。`}
        </div>
      )}

      {/* Key Stats Cards Grid */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))",
          gap: 8,
        }}
      >
        <MiniStatCard
          label="期間リターン"
          value={signedPctText(periodCustomReturnPct)}
          valueColor={toneColor(periodCustomReturnPct)}
          sub={`vs ${currentBenchmarkLabel} (${signedPctText(periodBenchmarkReturnPct)})`}
        />
        <MiniStatCard
          label="超過リターン (α)"
          value={signedPctText(alphaPct)}
          valueColor={toneColor(alphaPct)}
          sub={`vs ${currentBenchmarkLabel}${usingDemoBenchmark ? " (デモ比較)" : ""}`}
        />
        <MiniStatCard
          label="年率換算リターン"
          value={formatSignedPercent(metrics.annualReturn, 1)}
          valueColor={toneColor(metrics.annualReturn)}
          sub="CAGR 相当"
        />
        <MiniStatCard
          label="ボラティリティ (年率)"
          value={`${normalizeRoundedZero(metrics.annualVolatility, 1).toFixed(1)}%`}
          valueColor="var(--text-primary)"
          sub="価格変動リスク"
        />
        <MiniStatCard
          label="シャープレシオ"
          value={normalizedSharpe.toFixed(2)}
          valueColor={
            normalizedSharpe >= 1
              ? "var(--neon-green)"
              : normalizedSharpe >= 0
                ? "var(--accent-text)"
                : "var(--neon-red)"
          }
          sub="リスク調整後収益"
        />
        <MiniStatCard
          label="最大ドローダウン"
          // `-${maxDrawdown.toFixed(1)}%` rendered "-0.0%" for a flat period;
          // a zero drawdown is neutral, not a loss (UI-28).
          value={formatDrawdownPercent(metrics.maxDrawdown)}
          valueColor={
            changeTone(metrics.maxDrawdown, 1) === "neutral"
              ? "var(--text-primary)"
              : "var(--neon-red)"
          }
          sub="ピークからの最大下落"
        />
      </div>

      {/* Interactive Performance Chart */}
      <div
        style={{
          background: "var(--bg-dark)",
          border: "1px solid var(--border-subtle)",
          borderRadius: 8,
          padding: "12px 14px 4px 6px",
          height: 240,
          position: "relative",
        }}
      >
        {loading && (
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: "color-mix(in srgb, var(--bg-dark) 82%, transparent)",
              borderRadius: 8,
              zIndex: 10,
              gap: 8,
              color: "var(--accent-text)",
              fontSize: 12,
            }}
          >
            <RefreshCw size={16} className="animate-spin" />
            <span>シミュレーション計算中...</span>
          </div>
        )}

        {chartData.length === 0 ? (
          <div
            style={{
              height: "100%",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              color: "var(--text-muted)",
              fontSize: 12,
            }}
          >
            <Activity size={24} style={{ opacity: 0.5 }} />
            <span>銘柄を追加するとシミュレーションチャートが表示されます</span>
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={200}>
            <ComposedChart data={chartData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="var(--accent-color)" stopOpacity={0.4} />
                  <stop offset="95%" stopColor="var(--accent-color)" stopOpacity={0.0} />
                </linearGradient>
              </defs>
              <CartesianGrid
                strokeDasharray="3 3"
                stroke="var(--border-subtle)"
                vertical={false}
              />
              <XAxis
                dataKey="date"
                stroke="var(--text-muted)"
                fontSize={10}
                tickLine={false}
                tickFormatter={(d: string) =>
                  typeof d === "string" && d.length >= 5 ? d.slice(5) : String(d ?? "")
                }
              />
              <YAxis
                stroke="var(--text-muted)"
                fontSize={10}
                tickLine={false}
                domain={["auto", "auto"]}
                tickFormatter={(v: number) =>
                  typeof v === "number" && Number.isFinite(v) ? `${v > 0 ? "+" : ""}${v}%` : "--"
                }
              />
              <ReferenceLine y={0} stroke="var(--chart-reference)" strokeDasharray="2 2" />
              <Tooltip
                content={({ active, payload, label }) => {
                  if (!active || !payload || !payload.length) return null;
                  const custom = payload.find((p) => p.dataKey === "customReturnPct");
                  const bm = payload.find((p) => p.dataKey === "benchmarkReturnPct");
                  return (
                    <div
                      style={{
                        background: "var(--bg-surface)",
                        border: "1px solid var(--accent-border)",
                        borderRadius: 6,
                        padding: "8px 10px",
                        fontSize: 11,
                        boxShadow: "0 4px 20px rgba(0,0,0,0.5)",
                      }}
                    >
                      <div className="mono tiny muted" style={{ marginBottom: 4 }}>
                        {label}
                      </div>
                      <div className="row" style={{ gap: 8, justifyContent: "space-between" }}>
                        <span style={{ color: "var(--accent-text)" }}>
                          {indexName || "独自指数"}:
                        </span>
                        <span className="mono bold">
                          {custom?.value !== undefined && custom?.value !== null && Number.isFinite(Number(custom.value))
                            ? formatSignedPercent(Number(custom.value), 2)
                            : "--"}
                        </span>
                      </div>
                      {bm && bm.value !== null && bm.value !== undefined && (
                        <div className="row" style={{ gap: 8, justifyContent: "space-between" }}>
                          <span style={{ color: "var(--text-secondary)" }}>
                            {currentBenchmarkLabel}:
                          </span>
                          <span className="mono bold">
                            {bm.value !== undefined && bm.value !== null && Number.isFinite(Number(bm.value))
                              ? formatSignedPercent(Number(bm.value), 2)
                              : "--"}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                }}
              />
              <Area
                type="monotone"
                dataKey="customReturnPct"
                stroke="var(--accent-color)"
                strokeWidth={2}
                fill={`url(#${gradientId})`}
                isAnimationActive={false}
                name="独自指数"
              />
              <Line
                type="monotone"
                dataKey="benchmarkReturnPct"
                stroke="var(--chart-reference-strong)"
                strokeWidth={1.5}
                strokeDasharray="4 4"
                dot={false}
                isAnimationActive={false}
                name={currentBenchmarkLabel}
              />
            </ComposedChart>
          </ResponsiveContainer>
        )}
      </div>

      {/* Constituent Performance & Contribution Table */}
      {constituentsPerformance.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="row space-between" style={{ alignItems: "center" }}>
            <span className="mono tiny bold uppercase" style={{ color: "var(--accent-text)" }}>
              構成銘柄別パフォーマンス内訳 ({constituentsPerformance.length} 銘柄)
            </span>
            <span className="tiny muted mono" style={{ fontSize: 10 }}>
              ※ 寄与度 = 構成比率 × 期間リターン
            </span>
          </div>

          <div
            tabIndex={0}
            role="region"
            aria-label="構成銘柄パフォーマンス寄与度テーブル"
            style={{
              maxHeight: 140,
              overflowY: "auto",
              border: "1px solid var(--border-subtle)",
              borderRadius: 6,
              background: "var(--bg-card)",
            }}
          >
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11 }}>
              <thead>
                <tr
                  style={{
                    borderBottom: "1px solid var(--border-subtle)",
                    background: "var(--surface-control)",
                    textAlign: "left",
                    color: "var(--text-muted)",
                  }}
                >
                  <th style={{ padding: "6px 8px" }}>銘柄</th>
                  <th style={{ padding: "6px 8px", textAlign: "right" }}>比率</th>
                  <th style={{ padding: "6px 8px", textAlign: "right" }}>期間リターン</th>
                  <th style={{ padding: "6px 8px", textAlign: "right" }}>寄与度</th>
                </tr>
              </thead>
              <tbody>
                {constituentsPerformance.map((item) => (
                  <tr
                    key={item.ticker}
                    style={{ borderBottom: "1px solid var(--border-row)" }}
                  >
                    <td style={{ padding: "6px 8px" }}>
                      <span className="mono bold" style={{ color: "var(--accent-text)" }}>
                        {item.ticker}
                      </span>{" "}
                      <span style={{ color: "var(--text-primary)" }}>{item.name}</span>
                    </td>
                    <td style={{ padding: "6px 8px", textAlign: "right" }} className="mono">
                      {typeof item.weight === "number" && Number.isFinite(item.weight)
                        ? `${item.weight.toFixed(1)}%`
                        : "--"}
                    </td>
                    <td
                      style={{
                        padding: "6px 8px",
                        textAlign: "right",
                        color:
                          changeTone(item.periodReturnPct, 2) === "positive"
                            ? "var(--neon-green)"
                            : changeTone(item.periodReturnPct, 2) === "negative"
                              ? "var(--neon-red)"
                              : "var(--text-primary)",
                      }}
                      className="mono bold"
                    >
                      {formatSignedPercent(item.periodReturnPct, 2)}
                    </td>
                    <td
                      style={{
                        padding: "6px 8px",
                        textAlign: "right",
                        color:
                          changeTone(item.contributionPct, 2) === "positive"
                            ? "var(--neon-green)"
                            : changeTone(item.contributionPct, 2) === "negative"
                              ? "var(--neon-red)"
                              : "var(--text-primary)",
                      }}
                      className="mono bold"
                    >
                      {formatSignedPercent(item.contributionPct, 2)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
