import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { motion } from "framer-motion";
import {
  AlertTriangle,
  ArrowRight,
  Calendar as CalendarIcon,
  RefreshCw,
  Download,
  Search,
  List,
  Grid,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  X,
  FileSpreadsheet,
} from "lucide-react";
import {
  fetchUpcomingEvents,
  UPCOMING_EVENTS,
  exportCalendarToIcs,
  exportCalendarToCsv,
  type CalendarEvent,
  type CalendarValueProvenance,
} from "../lib/marketDataService";
import { normalizeSearchQuery, getUniverseStockByTicker } from "../data/stockUniverse";
import { daysInMonth } from "../lib/apiContract";
import { resolveEventYear } from "../lib/eventCalendar";
import { jstDateString } from "../lib/marketCache";
import { detectStockCurrency } from "../lib/currency";
import { toSafeDownloadFileName } from "../lib/downloadFileName";
import { downloadBlob } from "../lib/downloadFile";
import { ModalBase } from "./ModalBase";
import { useToast } from "./Toast";
import type { PageView } from "../lib/navigation";
import { useRegisterFreshness } from "../contexts/FreshnessContext";

/**
 * N-3: フィールド単位の来歴バッジ。参考値 (静的デフォルト) や推計値を
 * 実データ (公式公表値) と区別して表示する。来歴の無いフィールドは実データ
 * なので何も描画しない。
 */
const FIELD_PROVENANCE_LABEL: Record<CalendarValueProvenance, string> = {
  reference: "参考値",
  estimated: "推計",
};

const FIELD_PROVENANCE_TOOLTIP: Record<CalendarValueProvenance, string> = {
  reference: "実データではなく静的な参考デフォルト値です",
  estimated: "公式実績ではなく推計値です",
};

function getCurrentJstMonthDate(): Date {
  const jstYmd = jstDateString(new Date());
  const [yearStr, monthStr] = jstYmd.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  if (Number.isFinite(year) && Number.isFinite(month) && month >= 1 && month <= 12) {
    return new Date(year, month - 1, 1);
  }
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

function normalizeYmdKey(raw: string): string | null {
  const cleaned = raw.trim().replace(/\//g, "-");
  const prefixMatch = cleaned.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:\b|T)/);
  if (!prefixMatch) return null;
  const yNum = parseInt(prefixMatch[1], 10);
  const mNum = parseInt(prefixMatch[2], 10);
  const dNum = parseInt(prefixMatch[3], 10);
  if (Number.isNaN(yNum) || Number.isNaN(mNum) || Number.isNaN(dNum)) return null;
  return `${yNum}-${String(mNum).padStart(2, "0")}-${String(dNum).padStart(2, "0")}`;
}

function getActualResultColor(actual?: string): string {
  const trimmed = typeof actual === "string" ? actual.trim() : "";
  if (!trimmed || trimmed === "--" || trimmed === "---" || trimmed === "N/A") {
    return "var(--text-muted)";
  }
  const tone = metricTone(trimmed);
  if (tone === "positive") return "var(--color-positive)";
  if (tone === "negative") return "var(--color-negative)";
  return "var(--text-primary)";
}

function FieldValueBadge({ provenance }: { provenance?: CalendarValueProvenance }) {
  if (!provenance) return null;
  return (
    <span
      className="badge mono tiny"
      title={FIELD_PROVENANCE_TOOLTIP[provenance]}
      style={{
        marginLeft: "4px",
        verticalAlign: "middle",
        background: "rgba(245, 158, 11, 0.12)",
        border: "1px solid rgba(245, 158, 11, 0.35)",
        color: "var(--neon-amber)",
      }}
    >
      {FIELD_PROVENANCE_LABEL[provenance]}
    </span>
  );
}

/**
 * N-10: provider の改定後前回値ラベル。改定前の `previous` はそのまま残し、
 * 改定後は追加情報として表示する。`revision` が 0/未設定の場合は回数を
 * 捏造せず、改定後値だけを出す。
 */
function revisedPreviousLabel(event: CalendarEvent): string | null {
  const normalizedRevised = normalizeMetricText(event.revisedPrevious);
  if (!normalizedRevised) return null;
  const revisionCount =
    typeof event.revision === "number" && event.revision > 0 ? `（${event.revision}回改定）` : "";
  return `改定後 ${normalizedRevised}${revisionCount}`;
}

function RevisedPreviousNote({ event, block = false }: { event: CalendarEvent; block?: boolean }) {
  const label = revisedPreviousLabel(event);
  if (!label) return null;
  return (
    <span
      className={block ? "tiny muted mono block" : "tiny mono"}
      title="provider が前回値を改定しています"
      style={{ marginLeft: block ? 0 : "6px", color: "var(--text-secondary)" }}
    >
      {label}
    </span>
  );
}

interface CalendarPageProps {
  onNavigate: (view: PageView, searchParams?: string) => void;
  onOpenStockDetail: (ticker: string) => void;
}

export function getEventDayOfWeek(dateStr: string, fullDate?: string): string {
  const days = ["日", "月", "火", "水", "木", "金", "土"];
  const target = fullDate || dateStr;
  if (target) {
    const fullMatch = target.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (fullMatch) {
      const y = parseInt(fullMatch[1], 10);
      const m = parseInt(fullMatch[2], 10);
      const d = parseInt(fullMatch[3], 10);
      if (
        !isNaN(y) &&
        !isNaN(m) &&
        !isNaN(d) &&
        m >= 1 &&
        m <= 12 &&
        d >= 1
      ) {
        // The days-per-month rule is shared with the API contract: a date the
        // calendar does not contain must yield no weekday rather than being
        // rolled into the next month by `Date`.
        if (d > daysInMonth(y, m)) return "";
        const dObj = new Date(Date.UTC(y, m - 1, d));
        if (!isNaN(dObj.getTime())) {
          return days[dObj.getUTCDay()] || "";
        }
      }
    }
  }
  const shortMatch = dateStr.match(/^(\d{1,2})[-/](\d{1,2})$/);
  if (shortMatch) {
    const m = parseInt(shortMatch[1], 10);
    const d = parseInt(shortMatch[2], 10);
    if (!isNaN(m) && !isNaN(d) && m >= 1 && m <= 12 && d >= 1) {
      // The year is resolved on the JST calendar by the same rule the month
      // grid and the ICS export use, and impossible month/day pairs yield no
      // weekday instead of a rolled-over date.
      const year = resolveEventYear(m, d);
      if (year !== null) {
        const dateObj = new Date(Date.UTC(year, m - 1, d));
        if (!isNaN(dateObj.getTime())) {
          return days[dateObj.getUTCDay()] || "";
        }
      }
    }
  }
  return "";
}

type EventTypeFilter = "ALL" | "MACRO" | "EARNINGS";
type ImportanceFilter = "ALL" | "HIGH" | "MEDIUM" | "LOW";
type MarketFilter = "ALL" | "JP" | "US";

/**
 * Labels used by the empty state. They must describe the predicate that is
 * actually applied: importance filtering is an exact match, so "MEDIUM" cannot
 * be described as "標準以上 (MEDIUM+)".
 */
const IMPORTANCE_FILTER_LABELS: Record<Exclude<ImportanceFilter, "ALL">, string> = {
  HIGH: "最重要 (HIGH)",
  MEDIUM: "標準 (MEDIUM)",
  LOW: "低 (LOW)",
};

/**
 * Normalize a macro / earnings metric string for display.
 *
 * `-0.0` renders as "-0.0%" although the value is zero (e.g. a rounded
 * year-on-year change). A zero has no sign, so the minus is dropped.
 */
export function normalizeMetricText(raw: string | undefined): string {
  if (!raw) return "";
  return raw.replace(/^-(0(?:\.0+)?)(\s*(?:%|pt|倍|件)?)$/, "$1$2");
}

export type MetricTone = "positive" | "negative" | "neutral";

/**
 * Tone for a metric value: zero is neutral, never "positive".
 *
 * Previously every 発表結果 was painted green, so a flat 0.0% looked like an
 * improvement. Unparseable values are neutral too (the badge text carries the
 * meaning).
 */
export function metricTone(raw: string | undefined): MetricTone {
  const text = normalizeMetricText(raw).trim();
  if (!text || text === "--" || text === "---" || text === "N/A") return "neutral";
  const numeric = Number(text.replace(/[,¥$%pt倍件\s]/g, "").replace(/^\+/, ""));
  if (!Number.isFinite(numeric) || numeric === 0) return "neutral";
  return numeric > 0 ? "positive" : "negative";
}

function metricToneColor(tone: MetricTone): string {
  if (tone === "positive") return "var(--neon-green)";
  if (tone === "negative") return "var(--neon-red)";
  return "var(--text-secondary)";
}

export function CalendarPage({
  onNavigate,
  onOpenStockDetail,
}: CalendarPageProps) {
  const [events, setEvents] = useState<CalendarEvent[]>(UPCOMING_EVENTS);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  const [activeFilter, setActiveFilter] = useState<EventTypeFilter>("ALL");

  useRegisterFreshness("calendar", {
    loading,
    updatedAt: lastUpdatedAt,
    typeLabel: "経済カレンダー",
    // Calendar events are scheduled data, not a live quote: with no timestamp
    // the header says so instead of borrowing another tab's fetch time.
    customStatusText: "決算・マクロ日程（実データ未取得時は参考値）",
  });
  const [importanceFilter, setImportanceFilter] = useState<ImportanceFilter>("ALL");
  const [marketFilter, setMarketFilter] = useState<MarketFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [viewMode, setViewMode] = useState<"LIST" | "CALENDAR">("LIST");
  const [currentMonthDate, setCurrentMonthDate] = useState(getCurrentJstMonthDate);
  const [selectedEvent, setSelectedEvent] = useState<CalendarEvent | null>(null);
  const [selectedDayOverview, setSelectedDayOverview] = useState<{
    dateStr: string;
    fullDate?: string;
    events: CalendarEvent[];
  } | null>(null);

  const { success: toastSuccess, info: toastInfo } = useToast();

  /**
   * Clear every filter, not just the event-type tab. The empty state offers
   * "すべてのイベントを表示", which used to leave the importance/market/search
   * filters applied and immediately showed the same empty state again.
   */
  const resetAllFilters = useCallback(() => {
    setActiveFilter("ALL");
    setImportanceFilter("ALL");
    setMarketFilter("ALL");
    setSearchQuery("");
  }, []);

  const mountedRef = useRef(true);
  const requestIdRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
    };
  }, []);

  const loadEvents = useCallback(async (forceRefresh = false) => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const data = await fetchUpcomingEvents(forceRefresh);
      if (!mountedRef.current || requestId !== requestIdRef.current) return;
      if (data && data.length > 0) {
        setEvents(data);
        // A fallback response is generated locally from the schedule template,
        // so it says nothing about the freshness of remote data. Stamping a
        // fetch time for it made the header claim LIVE for events that were
        // never retrieved (and are labeled 参考値 right below).
        if (data.some((event) => event.source !== "fallback")) {
          setLastUpdatedAt(Date.now());
        } else {
          // Degrading to locally generated fallback events invalidates any
          // prior live timestamp so DataFreshness does not keep showing LIVE.
          setLastUpdatedAt(null);
        }
      }
    } catch (err: unknown) {
      if (!mountedRef.current || requestId !== requestIdRef.current) return;
      const message =
        err instanceof Error && err.message.trim()
          ? err.message
          : "カレンダー情報の取得に失敗しました。時間をおいて再試行してください。";
      setLoadError(message);
      setLastUpdatedAt(null);
    } finally {
      if (mountedRef.current && requestId === requestIdRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadEvents();
  }, [loadEvents]);

  // Multi-axis filtering & text search
  const filteredEvents = useMemo(() => {
    const rawQ = searchQuery.trim().toLowerCase();
    const normQ = normalizeSearchQuery(searchQuery);
    const tokens = normQ ? normQ.split(/\s+/).filter(Boolean) : [];

    return events.filter((e) => {
      if (activeFilter !== "ALL" && e.type !== activeFilter) return false;
      if (importanceFilter !== "ALL" && e.importance !== importanceFilter) return false;
      if (marketFilter !== "ALL") {
        const isUS =
          e.market === "US" ||
          (e.ticker ? detectStockCurrency(e.ticker, e.market) === "USD" : false);
        if (marketFilter === "US" && !isUS) return false;
        if (marketFilter === "JP" && isUS) return false;
      }
      if (rawQ) {
        const uStock = e.ticker ? getUniverseStockByTicker(e.ticker) : undefined;
        const titleNorm = normalizeSearchQuery(e.title);
        const titleLower = e.title.toLowerCase();
        const tickerUpper = e.ticker ? e.ticker.toUpperCase() : "";
        const tickerLower = e.ticker ? e.ticker.toLowerCase() : "";
        const compNorm = e.companyName ? normalizeSearchQuery(e.companyName) : "";
        const compLower = e.companyName ? e.companyName.toLowerCase() : "";
        const descNorm = e.description ? normalizeSearchQuery(e.description) : "";
        const descLower = e.description ? e.description.toLowerCase() : "";
        const aliasesNorm = uStock?.normAliases || "";
        const aliasesRaw = uStock?.rawAliasesLower || (uStock?.aliases ? uStock.aliases.toLowerCase() : "");

        const matchesToken = (tok: string): boolean => {
          const tokUpper = tok.toUpperCase();
          const tokLower = tok.toLowerCase();
          return (
            (tickerUpper.length > 0 &&
              (tickerUpper === tokUpper || tickerUpper.includes(tokUpper) || tickerLower.includes(tokLower))) ||
            titleNorm.includes(tok) ||
            titleLower.includes(tokLower) ||
            compNorm.includes(tok) ||
            compLower.includes(tokLower) ||
            descNorm.includes(tok) ||
            descLower.includes(tokLower) ||
            aliasesNorm.includes(tok) ||
            aliasesRaw.includes(tokLower)
          );
        };

        if (tokens.length > 1) {
          if (!tokens.every(matchesToken)) return false;
        } else {
          const match =
            (tickerUpper.length > 0 &&
              (tickerUpper.includes(normQ.toUpperCase()) || tickerLower.includes(rawQ))) ||
            titleNorm.includes(normQ) ||
            titleLower.includes(rawQ) ||
            compNorm.includes(normQ) ||
            compLower.includes(rawQ) ||
            descNorm.includes(normQ) ||
            descLower.includes(rawQ) ||
            aliasesNorm.includes(normQ) ||
            aliasesRaw.includes(rawQ);
          if (!match) return false;
        }
      }
      return true;
    });
  }, [events, activeFilter, importanceFilter, marketFilter, searchQuery]);

  // Export handlers
  const handleExportIcs = () => {
    if (filteredEvents.length === 0) {
      toastInfo("エクスポート対象のイベントがありません");
      return;
    }
    const icsContent = exportCalendarToIcs(filteredEvents);
    const blob = new Blob([icsContent], { type: "text/calendar;charset=utf-8" });
    const dStr = jstDateString();
    downloadBlob(blob, toSafeDownloadFileName(`indexforge_calendar_${dStr}.ics`));
    toastSuccess("カレンダー (.ics) をダウンロードしました");
  };

  const handleExportCsv = () => {
    if (filteredEvents.length === 0) {
      toastInfo("エクスポート対象のイベントがありません");
      return;
    }
    const csvContent = exportCalendarToCsv(filteredEvents);
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8" });
    const dStr = jstDateString();
    downloadBlob(blob, toSafeDownloadFileName(`indexforge_calendar_${dStr}.csv`));
    toastSuccess(`${filteredEvents.length}件のイベントをCSVエクスポートしました`);
  };

  // Month Calendar Navigation & Grid Generation
  const viewYear = currentMonthDate.getFullYear();
  const viewMonth = currentMonthDate.getMonth(); // 0-indexed

  const handlePrevMonth = () => {
    setCurrentMonthDate(new Date(viewYear, viewMonth - 1, 1));
  };
  const handleNextMonth = () => {
    setCurrentMonthDate(new Date(viewYear, viewMonth + 1, 1));
  };
  const handleTodayMonth = () => {
    setCurrentMonthDate(getCurrentJstMonthDate());
  };

  const calendarGrid = useMemo(() => {
    const firstDayOfMonth = new Date(viewYear, viewMonth, 1);
    const startDayOfWeek = (firstDayOfMonth.getDay() + 6) % 7; // 0 = Mon, 6 = Sun
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const daysInPrevMonth = new Date(viewYear, viewMonth, 0).getDate();

    const totalCells = Math.ceil((startDayOfWeek + daysInMonth) / 7) * 7;
    const cells = [];

    const pad = (n: number) => String(n).padStart(2, "0");
    // "Today" is a JST calendar day: the TODAY highlight and the year of a
    // month/day-only event must not follow the viewer's local time zone (west
    // of JST the browser marks the previous day for the first 17 hours).
    const today = new Date();
    const todayStr = jstDateString(today);

    for (let i = 0; i < totalCells; i++) {
      let cellYear = viewYear;
      let cellMonth = viewMonth;
      let cellDay = 1;
      let isCurrentMonth = true;

      if (i < startDayOfWeek) {
        // Prev month
        cellMonth = viewMonth - 1;
        if (cellMonth < 0) {
          cellMonth = 11;
          cellYear -= 1;
        }
        cellDay = daysInPrevMonth - startDayOfWeek + i + 1;
        isCurrentMonth = false;
      } else if (i >= startDayOfWeek + daysInMonth) {
        // Next month
        cellMonth = viewMonth + 1;
        if (cellMonth > 11) {
          cellMonth = 0;
          cellYear += 1;
        }
        cellDay = i - (startDayOfWeek + daysInMonth) + 1;
        isCurrentMonth = false;
      } else {
        // Current month
        cellDay = i - startDayOfWeek + 1;
        isCurrentMonth = true;
      }

      const dateKeyFull = `${cellYear}-${pad(cellMonth + 1)}-${pad(cellDay)}`;
      const dateKeyShort = `${pad(cellMonth + 1)}/${pad(cellDay)}`;
      const isToday = dateKeyFull === todayStr;

      // Find events matching this date
      const cellEvents = filteredEvents.filter((e) => {
        if (e.fullDate) {
          const fullKey = normalizeYmdKey(e.fullDate);
          return fullKey ? fullKey === dateKeyFull : e.fullDate.startsWith(dateKeyFull);
        }
        if (!e.date) return false;
        const dateKey = normalizeYmdKey(e.date);
        if (dateKey) {
          return dateKey === dateKeyFull;
        }
        if (e.date.startsWith(dateKeyFull)) {
          return true;
        }
        const parts = e.date.trim().split(/[-/]/);
        if (parts.length !== 2) return false;
        const mNum = parseInt(parts[0], 10);
        const dNum = parseInt(parts[1], 10);
        if (Number.isNaN(mNum) || Number.isNaN(dNum)) return false;
        const normalizedShort = `${pad(mNum)}/${pad(dNum)}`;
        if (normalizedShort !== dateKeyShort) return false;

        const eventYear = resolveEventYear(mNum, dNum, today);
        return eventYear !== null && cellYear === eventYear;
      });

      cells.push({
        year: cellYear,
        month: cellMonth,
        day: cellDay,
        isCurrentMonth,
        isToday,
        dateKeyFull,
        events: cellEvents,
      });
    }

    return cells;
  }, [viewYear, viewMonth, filteredEvents]);

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3 }}
      className="page-container calendar-page"
    >
      {/* Top Banner */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          marginBottom: "20px",
          flexWrap: "wrap",
          gap: "16px",
        }}
      >
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "4px" }}>
            <span className="badge badge-accent mono tiny">FINANCIAL CALENDAR</span>
            <span className="tiny muted mono">EARNINGS & MACRO SCHEDULE</span>
          </div>
          <h2 className="page-header-title">決算・マクロ経済イベントカレンダー</h2>
          <p className="muted tiny" style={{ margin: "4px 0 0" }}>
            日銀金融政策決定会合、FOMC、米雇用統計、および国内主要企業の決算発表スケジュール
          </p>
        </div>

        {/* Global Toolbar Controls */}
        <div className="calendar-header-actions" style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
          {/* Dual View Toggle */}
          <div
            role="group"
            aria-label="表示形式切り替え"
            style={{
              display: "flex",
              background: "var(--surface-control)",
              borderRadius: "20px",
              padding: "2px",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <button
              type="button"
              className={`btn btn-xs ${viewMode === "LIST" ? "btn-accent" : "btn-ghost"}`}
              style={{ borderRadius: "18px", padding: "4px 12px", border: "none" }}
              onClick={() => setViewMode("LIST")}
              aria-pressed={viewMode === "LIST"}
              title="リストタイムライン表示"
            >
              <List size={13} style={{ marginRight: 4 }} />
              <span>リスト表示</span>
            </button>
            <button
              type="button"
              className={`btn btn-xs ${viewMode === "CALENDAR" ? "btn-accent" : "btn-ghost"}`}
              style={{ borderRadius: "18px", padding: "4px 12px", border: "none" }}
              onClick={() => setViewMode("CALENDAR")}
              aria-pressed={viewMode === "CALENDAR"}
              title="月間カレンダーグリッド表示"
            >
              <Grid size={13} style={{ marginRight: 4 }} />
              <span>月間表示</span>
            </button>
          </div>

          {/* Refresh Button */}
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={() => void loadEvents(true)}
            disabled={loading}
            title="最新カレンダーを再取得"
            style={{ borderRadius: "20px", padding: "5px 12px" }}
          >
            <RefreshCw size={12} className={loading ? "spin" : ""} />
            <span>更新</span>
          </button>

          {/* Export Dropdown / Action Buttons */}
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={handleExportIcs}
            disabled={filteredEvents.length === 0}
            title={
              filteredEvents.length === 0
                ? "エクスポート対象のイベントがありません"
                : "iCalendar (.ics) ファイルをダウンロードして各種カレンダーアプリに追加"
            }
            style={{ borderRadius: "20px", padding: "5px 12px" }}
          >
            <Download size={12} />
            <span>.ICS 保存</span>
          </button>
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={handleExportCsv}
            disabled={filteredEvents.length === 0}
            title={
              filteredEvents.length === 0
                ? "エクスポート対象のイベントがありません"
                : "Excel対応のCSV形式でダウンロード"
            }
            style={{ borderRadius: "20px", padding: "5px 12px" }}
          >
            <FileSpreadsheet size={12} />
            <span>CSV 保存</span>
          </button>

          {/* Navigate to Market */}
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={() => onNavigate("market")}
            title="マーケット概況へ移動"
            style={{ borderRadius: "20px", padding: "5px 14px" }}
          >
            マーケット概況へ
          </button>
        </div>
      </div>

      {/* Filter and Search Bar */}
      <div
        className="card calendar-filter-bar"
        style={{
          padding: "14px 18px",
          marginBottom: "16px",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
          background: "var(--bg-card)",
        }}
      >
        {/* Category Tabs */}
        <div
          role="group"
          aria-label="イベント種別フィルター"
          style={{ display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" }}
        >
          {(
            [
              { id: "ALL", label: "全イベント" },
              { id: "MACRO", label: "マクロ・中央銀行" },
              { id: "EARNINGS", label: "主要企業決算" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              aria-pressed={activeFilter === tab.id}
              className={`btn btn-sm ${activeFilter === tab.id ? "btn-accent" : "btn-ghost"}`}
              onClick={() => setActiveFilter(tab.id)}
              style={{ borderRadius: "20px", padding: "5px 14px" }}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Secondary Filters & Search Bar */}
        <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
          {/* Market Region Filter */}
          <select
            value={marketFilter}
            onChange={(e) => setMarketFilter(e.target.value as "ALL" | "JP" | "US")}
            className="input input-sm"
            aria-label="市場・地域フィルター"
            style={{ borderRadius: "16px", padding: "4px 10px", fontSize: "0.82rem" }}
          >
            <option value="ALL">全市場・地域</option>
            <option value="JP">国内東証 (TSE)</option>
            <option value="US">米国市場 (US)</option>
          </select>

          {/* Importance Filter */}
          <select
            value={importanceFilter}
            onChange={(e) => setImportanceFilter(e.target.value as "ALL" | "HIGH" | "MEDIUM" | "LOW")}
            className="input input-sm"
            aria-label="重要度フィルター"
            style={{ borderRadius: "16px", padding: "4px 10px", fontSize: "0.82rem" }}
          >
            <option value="ALL">全重要度</option>
            <option value="HIGH">最重要 (HIGH)</option>
            <option value="MEDIUM">標準 (MEDIUM)</option>
            <option value="LOW">低 (LOW)</option>
          </select>

          {/* Search Box */}
          <div style={{ position: "relative", minWidth: "180px" }}>
            <Search
              size={13}
              style={{
                position: "absolute",
                left: "10px",
                top: "50%",
                transform: "translateY(-50%)",
                color: "var(--text-muted)",
              }}
            />
            <input
              type="text"
              aria-label="イベント・銘柄名検索"
              className="input input-sm"
              placeholder="イベント・銘柄名検索..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              style={{
                paddingLeft: "30px",
                borderRadius: "16px",
                width: "100%",
                fontSize: "0.82rem",
              }}
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="検索キーワードを消去"
                onClick={() => setSearchQuery("")}
                style={{
                  position: "absolute",
                  right: "8px",
                  top: "50%",
                  transform: "translateY(-50%)",
                  background: "transparent",
                  border: "none",
                  cursor: "pointer",
                  color: "var(--text-muted)",
                }}
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Main Container */}
      <div className="card" style={{ padding: "20px" }}>
        {loadError && (
          <div
            role="alert"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: "12px",
              padding: "10px 14px",
              marginBottom: "16px",
              borderRadius: "8px",
              background: "rgba(255, 51, 102, 0.12)",
              border: "1px solid var(--neon-red)",
              fontSize: "0.85rem",
              color: "var(--neon-red)",
            }}
          >
            <span>{loadError}</span>
            <button
              type="button"
              className="btn btn-xs btn-outline"
              onClick={() => void loadEvents(true)}
              disabled={loading}
            >
              再試行
            </button>
          </div>
        )}
        {/* Dynamic Fallback Notice */}
        {events.some((evt) => evt.source === "fallback") && (
          <div
            role="note"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: "12px",
              padding: "10px 14px",
              marginBottom: "16px",
              borderRadius: "8px",
              background: "rgba(245, 158, 11, 0.08)",
              border: "1px solid rgba(245, 158, 11, 0.3)",
              fontSize: "0.85rem",
              color: "var(--text-secondary)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <AlertTriangle size={14} style={{ color: "var(--neon-amber)", flexShrink: 0 }} />
              <span>
                {events.every((evt) => evt.source === "fallback") ? (
                  <>
                    実データの取得に失敗したため、<strong>動的フォールバックデータ</strong>を表示しています。日付・予想値は参考値です。
                  </>
                ) : (
                  <>
                    一部のイベント（「参考値」バッジ付き）は実データ取得不可のため、<strong>動的推計データ</strong>を表示しています。
                  </>
                )}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-xs btn-outline"
              onClick={() => void loadEvents(true)}
              disabled={loading}
              style={{ borderRadius: "14px", padding: "3px 10px", fontSize: "0.75rem" }}
            >
              <RefreshCw size={10} className={loading ? "spin" : ""} style={{ marginRight: "4px" }} />
              <span>再取得</span>
            </button>
          </div>
        )}

        {/* Empty State */}
        {filteredEvents.length === 0 ? (
          <div
            role="status"
            aria-live="polite"
            style={{
              padding: "48px 20px",
              textAlign: "center",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: "12px",
            }}
          >
            <CalendarIcon size={40} style={{ color: "var(--text-muted)", opacity: 0.6 }} />
            <div style={{ fontWeight: 600, fontSize: "1rem" }}>
              該当するイベントが見つかりませんでした
            </div>
            <p className="tiny muted" style={{ margin: 0, maxWidth: "360px" }}>
              {(() => {
                // 実際に絞り込んでいる条件だけを列挙する。ALL 選択時に
                // 「決算発表」と断定する旧メッセージは誤案内だった。
                const activeLabels = [
                  activeFilter === "MACRO"
                    ? "マクロ・中央銀行"
                    : activeFilter === "EARNINGS"
                      ? "主要企業決算"
                      : null,
                  importanceFilter === "ALL" ? null : IMPORTANCE_FILTER_LABELS[importanceFilter],
                  marketFilter === "JP"
                    ? "国内東証 (TSE)"
                    : marketFilter === "US"
                      ? "米国市場 (US)"
                      : null,
                  searchQuery.trim() ? `検索「${searchQuery.trim()}」` : null,
                ].filter((v): v is string => v !== null);
                return activeLabels.length > 0
                  ? `選択中のフィルター条件（${activeLabels.join(" / ")}）に一致する予定はありません。`
                  : "現在の表示条件に一致する予定はありません。";
              })()}
            </p>
            <button
              type="button"
              className="btn btn-sm btn-outline"
              onClick={resetAllFilters}
              style={{ marginTop: "8px" }}
            >
              すべてのイベントを表示
            </button>
          </div>
        ) : viewMode === "LIST" ? (
          /* List Timeline View */
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            {filteredEvents.map((evt) => {
              const isMacro = evt.type === "MACRO";
              const ticker = evt.ticker;
              return (
                <div
                  key={evt.id}
                  className="calendar-event-item"
                  style={{
                    padding: "16px",
                    borderRadius: "10px",
                    background: "var(--bg-card-hover)",
                    border: "1px solid var(--border-subtle)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: "14px",
                    cursor: ticker ? "pointer" : "default",
                    transition: "border-color 0.15s ease",
                  }}
                  onClick={() => {
                    if (ticker) {
                      onOpenStockDetail(ticker);
                    }
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "16px", flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        width: "68px",
                        flexShrink: 0,
                        textAlign: "center",
                        padding: "8px 0",
                        background: isMacro ? "rgba(56, 189, 248, 0.1)" : "rgba(16, 185, 129, 0.1)",
                        borderRadius: "8px",
                        border: `1px solid ${isMacro ? "var(--accent-border)" : "rgba(16, 185, 129, 0.3)"}`,
                      }}
                    >
                      <span
                        className="mono bold"
                        style={{ fontSize: "1.05rem", color: isMacro ? "var(--accent-text)" : "#10b981" }}
                      >
                        {evt.date}
                      </span>
                      <div className="tiny muted mono" style={{ fontSize: "0.68rem" }}>
                        {getEventDayOfWeek(evt.date, evt.fullDate) ? `(${getEventDayOfWeek(evt.date, evt.fullDate)}) ` : ""}{isMacro ? "マクロ" : "決算"}
                      </div>
                    </div>

                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "3px", flexWrap: "wrap" }}>
                        <span className="badge badge-default mono tiny">{evt.importance} 重要度</span>
                        {evt.time && (
                          <span className="tiny muted mono" style={{ display: "inline-flex", alignItems: "center", gap: "3px" }}>
                            <Clock size={11} /> {evt.time}
                          </span>
                        )}
                        {evt.market && (
                          <span className="badge badge-default mono tiny">
                            {evt.market === "US" ? "米国" : "国内東証"}
                          </span>
                        )}
                        {evt.ticker && <span className="badge badge-accent mono tiny">{evt.ticker}</span>}
                        {evt.source === "official" && (
                          <span
                            className="badge mono tiny"
                            title="中央銀行公表の公定日程スケジュールです"
                            style={{
                              background: "rgba(59, 130, 246, 0.12)",
                              border: "1px solid rgba(59, 130, 246, 0.35)",
                              color: "var(--neon-cyan, #06b6d4)",
                            }}
                          >
                            公定日程
                          </span>
                        )}
                        {evt.source === "fallback" && (
                          <span
                            className="badge mono tiny"
                            title="このイベントは実データではなく静的フォールバックです"
                            style={{
                              background: "rgba(245, 158, 11, 0.12)",
                              border: "1px solid rgba(245, 158, 11, 0.35)",
                              color: "var(--neon-amber)",
                            }}
                          >
                            参考値
                          </span>
                        )}
                      </div>
                      <h3 style={{ fontSize: "1.05rem", fontWeight: 600, margin: 0, wordBreak: "break-word" }}>
                        {ticker ? (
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
                            }}
                            aria-label={`${evt.title} (${ticker}) の詳細を見る`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenStockDetail(ticker);
                            }}
                          >
                            {evt.title}
                          </button>
                        ) : (
                          evt.title
                        )}
                      </h3>
                      {evt.description && (
                        <p className="tiny muted" style={{ margin: "4px 0 0", lineHeight: 1.4 }}>
                          {evt.description}
                        </p>
                      )}
                    </div>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: "14px", flexWrap: "wrap" }}>
                    {(evt.previous || evt.revisedPrevious) && (
                      <div className="tiny muted">
                        {evt.previous && (
                          <>
                            前回: <strong className="mono">{normalizeMetricText(evt.previous)}</strong>
                            <FieldValueBadge provenance={evt.fieldProvenance?.previous} />
                          </>
                        )}
                        <RevisedPreviousNote event={evt} />
                      </div>
                    )}
                    {evt.forecast && (
                      <div className="tiny muted">
                        市場予想: <strong className="mono" style={{ color: "var(--accent-text)" }}>{normalizeMetricText(evt.forecast)}</strong>
                        <FieldValueBadge provenance={evt.fieldProvenance?.forecast} />
                      </div>
                    )}
                    {evt.actual && (
                      <div className="tiny muted">
                        結果: <strong className="mono" style={{ color: metricToneColor(metricTone(evt.actual)) }}>{normalizeMetricText(evt.actual)}</strong>
                        <FieldValueBadge provenance={evt.fieldProvenance?.actual} />
                      </div>
                    )}

                    <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                      <button
                        type="button"
                        className="btn btn-xs btn-outline"
                        style={{ borderRadius: "14px", padding: "4px 10px" }}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedEvent(evt);
                        }}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                        }}
                        aria-label={`${evt.title}のイベント詳細を表示`}
                        title="イベントの詳細情報を表示"
                      >
                        詳細
                      </button>

                      {evt.ticker && (
                        <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                          <span className="tiny mono" style={{ color: "var(--accent-text)" }}>
                            銘柄分析
                          </span>
                          <ArrowRight size={14} style={{ color: "var(--accent-text)" }} />
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          /* Month Grid View */
          <div className="calendar-month-container" tabIndex={0} role="region" aria-label="月間カレンダーグリッド">
            {/* Month Header Controller */}
            <div
              className="calendar-month-header"
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "16px",
                padding: "8px 12px",
                background: "var(--surface-control)",
                borderRadius: "8px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <button
                  type="button"
                  className="btn btn-xs btn-outline"
                  onClick={handlePrevMonth}
                  title="前月へ"
                >
                  <ChevronLeft size={14} />
                  <span>前月</span>
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-outline"
                  onClick={handleTodayMonth}
                  title="当月へジャンプ"
                >
                  今月
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-outline"
                  onClick={handleNextMonth}
                  title="翌月へ"
                >
                  <span>翌月</span>
                  <ChevronRight size={14} />
                </button>
              </div>

              <div style={{ fontSize: "1.2rem", fontWeight: 700 }} className="mono">
                {viewYear}年 {viewMonth + 1}月
              </div>

              <div className="tiny muted mono">
                該当イベント: {filteredEvents.length}件
              </div>
            </div>

            {/* Weekday Header */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(7, 1fr)",
                gap: "6px",
                marginBottom: "6px",
                textAlign: "center",
                fontWeight: 600,
                fontSize: "0.85rem",
              }}
            >
              {["月", "火", "水", "木", "金", "土", "日"].map((dayName, idx) => (
                <div
                  key={dayName}
                  style={{
                    padding: "6px 0",
                    color: idx === 5 ? "#38bdf8" : idx === 6 ? "#f43f5e" : "var(--text-secondary)",
                  }}
                >
                  {dayName}
                </div>
              ))}
            </div>

            {/* Calendar Month Grid */}
            <div
              className="calendar-month-grid"
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(7, 1fr)",
                gap: "6px",
              }}
            >
              {calendarGrid.map((cell) => {
                return (
                  <div
                    key={cell.dateKeyFull}
                    style={{
                      minHeight: "88px",
                      padding: "6px 8px",
                      borderRadius: "6px",
                      background: cell.isCurrentMonth
                        ? cell.isToday
                          ? "rgba(56, 189, 248, 0.08)"
                          : "var(--bg-card-hover)"
                        : "var(--surface-inset)",
                      border: cell.isToday
                        ? "1px solid var(--accent-border)"
                        : "1px solid var(--border-subtle)",
                      opacity: cell.isCurrentMonth ? 1 : 0.45,
                      display: "flex",
                      flexDirection: "column",
                      overflow: "hidden",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        marginBottom: "4px",
                      }}
                    >
                      <span
                        className="mono bold"
                        style={{
                          fontSize: "0.85rem",
                          color: cell.isToday ? "var(--neon-cyan)" : "var(--text-primary)",
                        }}
                      >
                        {cell.day}
                      </span>
                      {cell.isToday && (
                        <span className="badge badge-accent mono" style={{ fontSize: "0.6rem", padding: "1px 4px" }}>
                          TODAY
                        </span>
                      )}
                    </div>

                    {/* Cell Event Badges */}
                    <div style={{ display: "flex", flexDirection: "column", gap: "3px", flex: 1 }}>
                      {cell.events.slice(0, 3).map((evt) => {
                        const isMacro = evt.type === "MACRO";
                        return (
                          <div
                            key={evt.id}
                            role="button"
                            tabIndex={0}
                            onClick={() => setSelectedEvent(evt)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                setSelectedEvent(evt);
                              }
                            }}
                            title={`${evt.title} (${evt.importance}重要度)`}
                            aria-label={`${evt.title} (${evt.importance}重要度) の詳細を表示`}
                            style={{
                              padding: "2px 5px",
                              borderRadius: "4px",
                              fontSize: "0.68rem",
                              lineHeight: 1.2,
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              cursor: "pointer",
                              background: isMacro ? "rgba(56, 189, 248, 0.15)" : "rgba(16, 185, 129, 0.15)",
                              color: isMacro ? "var(--neon-cyan)" : "var(--neon-green)",
                              border: `1px solid ${isMacro ? "rgba(56, 189, 248, 0.3)" : "rgba(16, 185, 129, 0.3)"}`,
                            }}
                          >
                            {evt.ticker ? `[${evt.ticker}] ` : ""}
                            {evt.title}
                          </div>
                        );
                      })}
                      {cell.events.length > 3 && (
                        <button
                          type="button"
                          className="calendar-more-events-btn tiny mono"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedDayOverview({
                              dateStr: `${cell.day}日`,
                              fullDate: cell.dateKeyFull,
                              events: cell.events,
                            });
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              e.stopPropagation();
                              setSelectedDayOverview({
                                dateStr: `${cell.day}日`,
                                fullDate: cell.dateKeyFull,
                                events: cell.events,
                              });
                            }
                          }}
                          aria-label={`${cell.day}日のすべてのイベント (${cell.events.length}件) を表示`}
                          style={{
                            border: "none",
                            background: "rgba(0, 229, 255, 0.12)",
                            color: "var(--neon-cyan)",
                            borderRadius: "4px",
                            padding: "2px 4px",
                            fontSize: "0.65rem",
                            textAlign: "center",
                            cursor: "pointer",
                            width: "100%",
                            fontWeight: 600,
                          }}
                        >
                          +{cell.events.length - 3}件を表示
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Event Detail Modal */}
      {selectedEvent && (
        <ModalBase
          isOpen={Boolean(selectedEvent)}
          onClose={() => setSelectedEvent(null)}
          ariaLabel="イベント詳細"
          title={
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <CalendarIcon size={18} style={{ color: "var(--accent-text)" }} />
              <span>イベント詳細</span>
            </div>
          }
          maxWidth={500}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
            {/* Header info */}
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px" }}>
                <span className={`badge ${selectedEvent.type === "MACRO" ? "badge-accent" : "badge-success"} mono tiny`}>
                  {selectedEvent.type === "MACRO" ? "マクロ経済指標" : "企業決算"}
                </span>
                <span className="badge badge-default mono tiny">
                  {selectedEvent.importance} 重要度
                </span>
                {selectedEvent.market && (
                  <span className="badge badge-default mono tiny">
                    {selectedEvent.market === "US" ? "米国市場" : "国内東証"}
                  </span>
                )}
                {selectedEvent.source === "official" && (
                  <span className="badge badge-accent mono tiny">公定日程</span>
                )}
                {selectedEvent.source === "fallback" && (
                  <span className="badge badge-warning mono tiny">参考値 (推計)</span>
                )}
              </div>
              <h3 style={{ fontSize: "1.2rem", fontWeight: 700, margin: "4px 0" }}>
                {selectedEvent.title}
              </h3>
              {selectedEvent.companyName && (
                <div className="tiny muted">{selectedEvent.companyName}</div>
              )}
            </div>

            {/* Schedule Details */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(2, 1fr)",
                gap: "10px",
                padding: "12px",
                background: "var(--surface-control)",
                borderRadius: "8px",
              }}
            >
              <div>
                <span className="tiny muted mono block">日程</span>
                <strong className="mono" style={{ fontSize: "0.95rem" }}>
                  {selectedEvent.fullDate || selectedEvent.date}{" "}
                  {getEventDayOfWeek(selectedEvent.date, selectedEvent.fullDate) && `(${getEventDayOfWeek(selectedEvent.date, selectedEvent.fullDate)})`}
                </strong>
              </div>
              <div>
                <span className="tiny muted mono block">発表予定時刻</span>
                <strong className="mono" style={{ fontSize: "0.95rem" }}>
                  {selectedEvent.time || "未定"}
                </strong>
              </div>
            </div>

            {/* Estimates & Forecasts */}
            {(selectedEvent.forecast ||
              selectedEvent.previous ||
              selectedEvent.revisedPrevious ||
              selectedEvent.actual) && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(3, 1fr)",
                  gap: "10px",
                  padding: "12px",
                  background: "var(--surface-control)",
                  borderRadius: "8px",
                  textAlign: "center",
                }}
              >
                <div>
                  <span className="tiny muted mono block">前回値</span>
                  <div className="mono bold" style={{ fontSize: "1.1rem" }}>
                    {normalizeMetricText(selectedEvent.previous) || "--"}
                  </div>
                  {selectedEvent.previous && (
                    <FieldValueBadge provenance={selectedEvent.fieldProvenance?.previous} />
                  )}
                  <RevisedPreviousNote event={selectedEvent} block />
                </div>
                <div>
                  <span className="tiny muted mono block">市場予想</span>
                  <div className="mono bold" style={{ fontSize: "1.1rem", color: "var(--accent-text)" }}>
                    {normalizeMetricText(selectedEvent.forecast) || "--"}
                  </div>
                  {selectedEvent.forecast && (
                    <FieldValueBadge provenance={selectedEvent.fieldProvenance?.forecast} />
                  )}
                </div>
                <div>
                  <span className="tiny muted mono block">発表結果</span>
                  <div className="mono bold" style={{ fontSize: "1.1rem", color: getActualResultColor(selectedEvent.actual) }}>
                    {normalizeMetricText(selectedEvent.actual) || "--"}
                  </div>
                  {selectedEvent.actual && (
                    <FieldValueBadge provenance={selectedEvent.fieldProvenance?.actual} />
                  )}
                </div>
              </div>
            )}

            {/* Description / Summary */}
            {selectedEvent.description && (
              <div>
                <span className="tiny muted mono block" style={{ marginBottom: "4px" }}>
                  イベント概要・市場の注目点
                </span>
                <p style={{ margin: 0, fontSize: "0.9rem", lineHeight: 1.5, color: "var(--text-secondary)" }}>
                  {selectedEvent.description}
                </p>
              </div>
            )}

            {/* Action buttons */}
            <div
              style={{
                display: "flex",
                justifyContent: "flex-end",
                gap: "8px",
                marginTop: "12px",
                paddingTop: "12px",
                borderTop: "1px solid var(--border-subtle)",
              }}
            >
              <button
                type="button"
                className="btn btn-sm btn-outline"
                onClick={() => {
                  const singleIcs = exportCalendarToIcs([selectedEvent]);
                  const blob = new Blob([singleIcs], { type: "text/calendar;charset=utf-8" });
                  downloadBlob(blob, toSafeDownloadFileName(`event_${selectedEvent.id}.ics`));
                }}
              >
                <Download size={13} />
                <span>カレンダーに追加 (.ics)</span>
              </button>

              {selectedEvent.ticker && (
                <button
                  type="button"
                  className="btn btn-sm btn-accent"
                  onClick={() => {
                    const t = selectedEvent.ticker;
                    if (!t) return;
                    setSelectedEvent(null);
                    onOpenStockDetail(t);
                  }}
                >
                  <ExternalLink size={13} />
                  <span>銘柄詳細分析へ</span>
                </button>
              )}
            </div>
          </div>
        </ModalBase>
      )}

      {/* Day Events Overview Modal */}
      {selectedDayOverview && (
        <ModalBase
          isOpen={Boolean(selectedDayOverview)}
          onClose={() => setSelectedDayOverview(null)}
          ariaLabel={`${selectedDayOverview.fullDate || selectedDayOverview.dateStr} のイベント一覧 (${selectedDayOverview.events.length}件)`}
          title={
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <CalendarIcon size={18} style={{ color: "var(--accent-text)" }} />
              <span>
                {selectedDayOverview.fullDate || selectedDayOverview.dateStr}
                {getEventDayOfWeek(selectedDayOverview.dateStr, selectedDayOverview.fullDate)
                  ? ` (${getEventDayOfWeek(selectedDayOverview.dateStr, selectedDayOverview.fullDate)})`
                  : ""}{" "}
                のイベント一覧 ({selectedDayOverview.events.length}件)
              </span>
            </div>
          }
          maxWidth={560}
        >
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "10px",
              maxHeight: "60vh",
              overflowY: "auto",
              paddingRight: "4px",
            }}
          >
            {selectedDayOverview.events.map((evt) => {
              const isMacro = evt.type === "MACRO";
              return (
                <div
                  key={evt.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    setSelectedDayOverview(null);
                    setSelectedEvent(evt);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedDayOverview(null);
                      setSelectedEvent(evt);
                    }
                  }}
                  aria-label={`${evt.title} の詳細を表示`}
                  style={{
                    padding: "12px",
                    borderRadius: "8px",
                    background: "var(--bg-card-hover)",
                    border: `1px solid ${isMacro ? "rgba(56, 189, 248, 0.3)" : "rgba(16, 185, 129, 0.3)"}`,
                    cursor: "pointer",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "10px",
                    transition: "border-color 0.15s ease",
                  }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "6px",
                        marginBottom: "4px",
                        flexWrap: "wrap",
                      }}
                    >
                      <span
                        className={`badge ${isMacro ? "badge-accent" : "badge-success"} mono tiny`}
                      >
                        {isMacro ? "マクロ指標" : "企業決算"}
                      </span>
                      <span className="badge badge-default mono tiny">{evt.importance}</span>
                      {evt.time && <span className="tiny muted mono">{evt.time}</span>}
                      {evt.ticker && (
                        <span className="badge badge-accent mono tiny">{evt.ticker}</span>
                      )}
                      {evt.source === "official" && (
                        <span className="badge badge-accent mono tiny">公定日程</span>
                      )}
                      {evt.source === "fallback" && (
                        <span className="badge badge-warning mono tiny">参考値</span>
                      )}
                    </div>
                    <div
                      style={{
                        fontWeight: 600,
                        fontSize: "0.9rem",
                        color: "var(--text-primary)",
                      }}
                    >
                      {evt.title}
                    </div>
                    {evt.companyName && (
                      <div className="tiny muted" style={{ marginTop: "2px" }}>
                        {evt.companyName}
                      </div>
                    )}
                  </div>
                  <ChevronRight size={16} className="muted" style={{ flexShrink: 0 }} />
                </div>
              );
            })}
          </div>
        </ModalBase>
      )}
    </motion.div>
  );
}
