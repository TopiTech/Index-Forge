import React, { useEffect, useRef, useState, useCallback } from "react";
import { createPortal } from "react-dom";
import {
  X,
  ExternalLink,
  TrendingUp,
  TrendingDown,
  BarChart2,
  Maximize2,
  Minimize2,
  RotateCcw,
  AlertCircle,
  RefreshCw,
} from "lucide-react";
import { useTheme } from "../lib/theme";
import { useModalFocus } from "../hooks/useModalFocus";
import { getTradingViewWebUrl } from "../lib/tradingView";
import { useOverlayRoot } from "./ModalBase";

export interface PopupSymbolInfo {
  proName: string;
  title: string;
  price?: string;
  change?: string;
  changePercent?: string;
  isPositive?: boolean;
}

interface TradingViewChartModalProps {
  symbol: PopupSymbolInfo | null;
  onClose: () => void;
}

const STORAGE_KEY_SIZE = "tv_chart_popup_custom_size";

// Default generous dimensions for high-resolution & comfortable analysis
const DEFAULT_SIZE = {
  width: 880,
  height: 560,
};

interface CardDimensions {
  width: number;
  height: number;
}

function getSafeStorage(): Storage | null {
  try {
    const storage = (globalThis as { localStorage?: Storage }).localStorage;
    return storage && typeof storage.getItem === "function" ? storage : null;
  } catch {
    return null;
  }
}

export function getSavedDimensions(): CardDimensions {
  if (typeof window === "undefined") return DEFAULT_SIZE;
  const isMobile = window.innerWidth <= 640;
  const minW = isMobile
    ? Math.min(320, Math.floor(window.innerWidth * 0.94))
    : Math.min(480, Math.floor(window.innerWidth * 0.94));
  const minH = isMobile
    ? Math.min(300, Math.floor(window.innerHeight * 0.80))
    : Math.min(360, Math.floor(window.innerHeight * 0.88));

  try {
    const storage = getSafeStorage();
    const saved = storage?.getItem(STORAGE_KEY_SIZE);
    if (saved) {
      const parsed: unknown = JSON.parse(saved);
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof (parsed as { width?: unknown }).width === "number" &&
        Number.isFinite((parsed as { width: number }).width) &&
        typeof (parsed as { height?: unknown }).height === "number" &&
        Number.isFinite((parsed as { height: number }).height)
      ) {
        const pWidth = (parsed as { width: number }).width;
        const pHeight = (parsed as { height: number }).height;
        if (pWidth >= minW && pHeight >= minH) {
          // Clamp to current viewport
          const maxW = Math.max(minW, Math.floor(window.innerWidth * 0.94));
          const maxH = Math.max(minH, Math.floor(window.innerHeight * 0.92));
          return {
            width: Math.min(Math.round(pWidth), maxW),
            height: Math.min(Math.round(pHeight), maxH),
          };
        }
      }
    }
  } catch {
    // Ignore storage parse errors
  }
  // Default based on screen width
  const responsiveW = Math.min(DEFAULT_SIZE.width, Math.floor(window.innerWidth * 0.94));
  const responsiveH = Math.min(DEFAULT_SIZE.height, Math.floor(window.innerHeight * 0.88));
  return { width: Math.max(minW, responsiveW), height: Math.max(minH, responsiveH) };
}

export function TradingViewChartModal({ symbol, onClose }: TradingViewChartModalProps) {
  const { theme } = useTheme();
  const isOpen = Boolean(symbol);
  const widgetContainerRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  const [dimensions, setDimensions] = useState<CardDimensions>(getSavedDimensions);
  const [isMaximized, setIsMaximized] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const [isAnimating, setIsAnimating] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [scriptError, setScriptError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const overlayRoot = useOverlayRoot();

  // Lazy init: passing getSavedDimensions() to useRef evaluates it on every
  // render (storage read + possible JSON.parse) even though only the first
  // result is kept.
  const preMaximizedSizeRef = useRef<CardDimensions | null>(null);
  if (preMaximizedSizeRef.current === null) {
    preMaximizedSizeRef.current = getSavedDimensions();
  }
  const isBackdropMouseDownRef = useRef(false);
  const lastResizeTimeRef = useRef(0);
  const isResizingRef = useRef(false);
  const resizeStartRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
  const animTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const pendingDimensionsRef = useRef<CardDimensions | null>(null);
  /**
   * Timers scheduled for the TradingView canvas resize notification.
   *
   * They must be owned by the component: without an unmount cleanup they
   * fired after the modal was gone and dispatched a global `resize` event
   * that nothing handled any more.
   */
  const pendingTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  useModalFocus(Boolean(symbol), cardRef, onClose);

  // Dispatch a global resize event to inform TradingView widget to adapt its internal canvas.
  // The window "resize" listener below re-enters this function when the card is
  // maximized, so the re-entrancy guard is mandatory: without it a single
  // maximize dispatch becomes unbounded synchronous recursion and the tab dies
  // with "Maximum call stack size exceeded".
  const isNotifyingResizeRef = useRef(false);
  const notifyTradingViewResize = useCallback(() => {
    if (typeof window === "undefined") return;
    if (isNotifyingResizeRef.current) return;
    isNotifyingResizeRef.current = true;
    try {
      window.dispatchEvent(new Event("resize"));
    } finally {
      isNotifyingResizeRef.current = false;
    }
  }, []);

  // Trigger smooth transition animation only for button-based sizing (maximize / reset)
  const triggerAnimation = useCallback(() => {
    setIsAnimating(true);
    if (animTimeoutRef.current) clearTimeout(animTimeoutRef.current);
    animTimeoutRef.current = setTimeout(() => {
      setIsAnimating(false);
    }, 250);
  }, []);

  /**
   * Schedule a TradingView canvas resize notification.
   *
   * The timer is tracked so the unmount cleanup can cancel it: a notification
   * that fires after the modal was closed dispatches a global `resize` event
   * that nothing handles any more.
   */
  const scheduleResizeNotify = useCallback(
    (delay: number) => {
      const timer = setTimeout(() => {
        pendingTimersRef.current.delete(timer);
        notifyTradingViewResize();
      }, delay);
      pendingTimersRef.current.add(timer);
    },
    [notifyTradingViewResize],
  );

  // Cancel every scheduled timer and animation frame when the modal closes.
  // The component stays mounted while `symbol` is null (the render returns
  // null), so an unmount-only cleanup left a maximize/reset notification
  // firing after the dialog was gone. Keying the cleanup on the open state
  // closes that window without clearing timers on ordinary re-renders.
  useEffect(() => {
    if (!isOpen) return;
    // The Set instance never changes, so the cleanup can close over it
    // directly instead of reading the ref at cleanup time.
    const timers = pendingTimersRef.current;
    return () => {
      for (const timer of timers) {
        clearTimeout(timer);
      }
      timers.clear();
      if (animTimeoutRef.current) {
        clearTimeout(animTimeoutRef.current);
        animTimeoutRef.current = null;
      }
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      isResizingRef.current = false;
      resizeStartRef.current = null;
      pendingDimensionsRef.current = null;
      setIsResizing(false);
      setIsAnimating(false);
    };
  }, [isOpen]);

  // Save dimensions whenever they change (debounce to localStorage)
  const saveDimensions = useCallback((dims: CardDimensions) => {
    try {
      getSafeStorage()?.setItem(STORAGE_KEY_SIZE, JSON.stringify(dims));
    } catch {
      // Ignore
    }
  }, []);

  // Track external resize with ResizeObserver (guarded against active pointer resizing, animation, and jitter loops)
  useEffect(() => {
    const cardEl = cardRef.current;
    if (!cardEl) return;

    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    // Capability-safe: runtimes without ResizeObserver (very old browsers,
    // privacy-hardened webviews) keep the persisted/default dimensions and
    // still notify the widget on window resize instead of throwing here.
    if (typeof ResizeObserver !== "function") {
      const handleWindowResize = (): void => {
        notifyTradingViewResize();
      };
      window.addEventListener("resize", handleWindowResize);
      return () => {
        window.removeEventListener("resize", handleWindowResize);
        if (resizeTimer) clearTimeout(resizeTimer);
      };
    }
    const observer = new ResizeObserver((entries) => {
      // Skip updates when the user is actively dragging the corner handle
      if (isResizingRef.current) return;
      // Skip updates during maximize transitions or while maximized
      if (isAnimating || isMaximized) return;

      for (const entry of entries) {
        // Use borderBoxSize or offsetWidth to prevent content-box border recursive shrinkage
        const borderBoxW = entry.borderBoxSize?.[0]?.inlineSize ?? cardEl.offsetWidth;
        const borderBoxH = entry.borderBoxSize?.[0]?.blockSize ?? cardEl.offsetHeight;

        // Persist against responsive floors (mobile 300x280, desktop 460x340)
        const minW = window.innerWidth <= 640 ? 300 : 460;
        const minH = window.innerWidth <= 640 ? 280 : 340;
        if (
          borderBoxW >= minW &&
          borderBoxH >= minH &&
          !isMaximized &&
          (Math.abs(borderBoxW - dimensions.width) > 4 || Math.abs(borderBoxH - dimensions.height) > 4)
        ) {
          lastResizeTimeRef.current = Date.now();
          if (resizeTimer) clearTimeout(resizeTimer);
          resizeTimer = setTimeout(() => {
            const newDims = { width: Math.round(borderBoxW), height: Math.round(borderBoxH) };
            setDimensions(newDims);
            saveDimensions(newDims);
            notifyTradingViewResize();
          }, 300);
        }
      }
    });

    observer.observe(cardEl);
    return () => {
      observer.disconnect();
      if (resizeTimer) clearTimeout(resizeTimer);
    };
  }, [symbol, isMaximized, isAnimating, dimensions.width, dimensions.height, saveDimensions, notifyTradingViewResize]);

  // Toggle maximize with smooth animation and auto canvas recalculation
  const handleToggleMaximize = useCallback(() => {
    triggerAnimation();
    if (!isMaximized) {
      preMaximizedSizeRef.current = dimensions;
      const maxW = Math.floor(window.innerWidth * 0.96);
      const maxH = Math.floor(window.innerHeight * 0.94);
      setDimensions({ width: maxW, height: maxH });
      setIsMaximized(true);
      scheduleResizeNotify(60);
      scheduleResizeNotify(260);
    } else {
      const isMobile = window.innerWidth <= 640;
      const minW = isMobile ? 300 : 480;
      const minH = isMobile ? 280 : 380;
      const maxW = Math.max(minW, Math.floor(window.innerWidth * 0.96));
      const maxH = Math.max(minH, Math.floor(window.innerHeight * 0.94));
      const savedSize = preMaximizedSizeRef.current ?? getSavedDimensions();
      const clamped = {
        width: Math.min(maxW, Math.max(minW, savedSize.width)),
        height: Math.min(maxH, Math.max(minH, savedSize.height)),
      };
      setDimensions(clamped);
      saveDimensions(clamped);
      setIsMaximized(false);
      scheduleResizeNotify(60);
      scheduleResizeNotify(260);
    }
  }, [isMaximized, dimensions, saveDimensions, triggerAnimation, scheduleResizeNotify]);

  // Reset to default size with smooth animation
  const handleResetSize = useCallback(() => {
    triggerAnimation();
    const isMobile = typeof window !== "undefined" && window.innerWidth <= 640;
    const minW = isMobile ? Math.min(320, Math.floor(window.innerWidth * 0.94)) : 480;
    const minH = isMobile ? Math.min(300, Math.floor(window.innerHeight * 0.80)) : 380;
    const responsiveW = Math.min(DEFAULT_SIZE.width, window.innerWidth * 0.94);
    const responsiveH = Math.min(DEFAULT_SIZE.height, window.innerHeight * 0.88);
    const newDims = { width: Math.max(minW, responsiveW), height: Math.max(minH, responsiveH) };
    setDimensions(newDims);
    setIsMaximized(false);
    saveDimensions(newDims);
    scheduleResizeNotify(60);
    scheduleResizeNotify(260);
  }, [saveDimensions, triggerAnimation, scheduleResizeNotify]);

  // Keep modal within viewport when browser window is resized or device rotated
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleWindowResize = () => {
      if (isMaximized) {
        const maxW = Math.floor(window.innerWidth * 0.96);
        const maxH = Math.floor(window.innerHeight * 0.94);
        setDimensions({ width: maxW, height: maxH });
        notifyTradingViewResize();
        return;
      }
      // State updaters must stay pure: writing localStorage and dispatching a
      // global event from inside the reducer re-entered this listener while the
      // update queue was still being built.
      const maxW = Math.floor(window.innerWidth * 0.96);
      const maxH = Math.floor(window.innerHeight * 0.94);
      if (dimensions.width > maxW || dimensions.height > maxH) {
        const isMobile = window.innerWidth <= 640;
        const minW = isMobile ? Math.min(320, maxW) : Math.min(480, maxW);
        const minH = isMobile ? Math.min(300, maxH) : Math.min(360, maxH);
        const clamped = {
          width: Math.max(minW, Math.min(dimensions.width, maxW)),
          height: Math.max(minH, Math.min(dimensions.height, maxH)),
        };
        setDimensions(clamped);
        saveDimensions(clamped);
        notifyTradingViewResize();
      }
    };

    window.addEventListener("resize", handleWindowResize);
    return () => window.removeEventListener("resize", handleWindowResize);
  }, [isMaximized, dimensions.width, dimensions.height, saveDimensions, notifyTradingViewResize]);

  // Corner pointer drag resize handlers with requestAnimationFrame throttling and pointer capture
  const handleResizePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (isMaximized) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    setIsResizing(true);
    isResizingRef.current = true;
    lastResizeTimeRef.current = Date.now();
    resizeStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      w: cardRef.current?.offsetWidth || dimensions.width,
      h: cardRef.current?.offsetHeight || dimensions.height,
    };
  }, [dimensions, isMaximized]);

  const handleResizePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!resizeStartRef.current) return;
    lastResizeTimeRef.current = Date.now();
    const dx = e.clientX - resizeStartRef.current.x;
    const dy = e.clientY - resizeStartRef.current.y;
    const isMobile = typeof window !== "undefined" && window.innerWidth <= 640;
    const minW = isMobile
      ? Math.min(320, Math.floor(window.innerWidth * 0.94))
      : Math.min(480, Math.floor(window.innerWidth * 0.94));
    const minH = isMobile
      ? Math.min(300, Math.floor(window.innerHeight * 0.80))
      : Math.min(380, Math.floor(window.innerHeight * 0.88));
    const maxW = Math.max(minW, Math.floor(window.innerWidth * 0.96));
    const maxH = Math.max(minH, Math.floor(window.innerHeight * 0.94));
    const newW = Math.min(maxW, Math.max(minW, Math.round(resizeStartRef.current.w + dx)));
    const newH = Math.min(maxH, Math.max(minH, Math.round(resizeStartRef.current.h + dy)));

    pendingDimensionsRef.current = { width: newW, height: newH };

    // Direct DOM manipulation during drag for zero-latency 60fps tracking
    if (cardRef.current) {
      cardRef.current.style.width = `${newW}px`;
      cardRef.current.style.height = `${newH}px`;
    }

    if (rafIdRef.current === null) {
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null;
        if (pendingDimensionsRef.current) {
          setDimensions(pendingDimensionsRef.current);
        }
      });
    }
  }, []);

  const handleResizePointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!resizeStartRef.current) return;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }

    const finalDims = pendingDimensionsRef.current || dimensions;
    resizeStartRef.current = null;
    pendingDimensionsRef.current = null;
    setIsResizing(false);
    isResizingRef.current = false;
    lastResizeTimeRef.current = Date.now();

    setDimensions(finalDims);
    saveDimensions(finalDims);

    // Notify TradingView widget to recalibrate canvas dimensions
    notifyTradingViewResize();
  }, [dimensions, saveDimensions, notifyTradingViewResize]);

  // Keyboard resize: the corner grip is pointer-only by default, so
  // keyboard users had no way to resize the card. Arrow keys adjust
  // width/height (Shift accelerates); bounds mirror the pointer drag.
  const handleResizeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (isMaximized) return;
      const isMobile =
        typeof window !== "undefined" && window.innerWidth <= 640;
      const minW = isMobile
        ? Math.min(320, Math.floor(window.innerWidth * 0.94))
        : Math.min(480, Math.floor(window.innerWidth * 0.94));
      const minH = isMobile
        ? Math.min(300, Math.floor(window.innerHeight * 0.8))
        : Math.min(380, Math.floor(window.innerHeight * 0.88));
      const maxW = Math.max(minW, Math.floor(window.innerWidth * 0.96));
      const maxH = Math.max(minH, Math.floor(window.innerHeight * 0.94));
      const step = e.shiftKey ? 80 : 24;
      let { width, height } = dimensions;
      switch (e.key) {
        case "ArrowRight":
          width = Math.min(maxW, width + step);
          break;
        case "ArrowLeft":
          width = Math.max(minW, width - step);
          break;
        case "ArrowUp":
          height = Math.min(maxH, height + step);
          break;
        case "ArrowDown":
          height = Math.max(minH, height - step);
          break;
        default:
          return;
      }
      e.preventDefault();
      e.stopPropagation();
      const next = { width, height };
      setDimensions(next);
      saveDimensions(next);
      notifyTradingViewResize();
    },
    [dimensions, isMaximized, saveDimensions, notifyTradingViewResize],
  );

  // Safe backdrop click handlers
  const handleBackdropMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    isBackdropMouseDownRef.current = e.target === e.currentTarget;
  }, []);

  const handleBackdropClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    // Suppress modal close if resize just finished within 400ms
    const timeSinceLastResize = Date.now() - lastResizeTimeRef.current;
    if (timeSinceLastResize < 400) {
      isBackdropMouseDownRef.current = false;
      return;
    }
    // Only close if mousedown was also initiated directly on the backdrop (not dragging from inside)
    if (isBackdropMouseDownRef.current && e.target === e.currentTarget) {
      onClose();
    }
    isBackdropMouseDownRef.current = false;
  }, [onClose]);

  const handleRetry = useCallback(() => {
    setReloadKey((prev) => prev + 1);
  }, []);

  // Load TradingView Symbol Overview widget inside popup
  useEffect(() => {
    if (!symbol) return;
    const container = widgetContainerRef.current;
    if (!container) return;

    let isCancelled = false;
    let scriptLoaded = false;
    setIsLoading(true);
    setScriptError(false);
    container.innerHTML = "";

    const timeoutId = setTimeout(() => {
      if (!isCancelled && !scriptLoaded) {
        setIsLoading(false);
        setScriptError(true);
      }
    }, 5000);

    const widgetInner = document.createElement("div");
    widgetInner.className = "tradingview-widget-container__widget";
    widgetInner.style.width = "100%";
    widgetInner.style.height = "100%";
    container.appendChild(widgetInner);

    const script = document.createElement("script");
    script.src = "https://s3.tradingview.com/external-embedding/embed-widget-symbol-overview.js";
    script.type = "text/javascript";
    script.async = true;
    let resizeTimerId: ReturnType<typeof setTimeout> | null = null;
    script.onload = () => {
      scriptLoaded = true;
      if (!isCancelled) {
        clearTimeout(timeoutId);
        setIsLoading(false);
        setScriptError(false);
        resizeTimerId = setTimeout(notifyTradingViewResize, 100);
      }
    };
    script.onerror = () => {
      if (!isCancelled) {
        clearTimeout(timeoutId);
        setIsLoading(false);
        setScriptError(true);
      }
    };
    // Escape `<` so an untrusted symbol title/proName can never terminate the
    // script element when the serialized form is reparsed; the widget reads
    // the JSON identically either way.
    script.textContent = JSON.stringify({
      symbols: [
        [symbol.title, `${symbol.proName}|1D`],
      ],
      chartOnly: false,
      width: "100%",
      height: "100%",
      locale: "ja",
      colorTheme: theme === "light" ? "light" : "dark",
      autosize: true,
      showVolume: false,
      showMA: false,
      hideDateRanges: false,
      hideMarketStatus: false,
      hideSymbolLogo: false,
      scalePosition: "right",
      scaleMode: "Normal",
      fontFamily: "-apple-system, BlinkMacSystemFont, Trebuchet MS, Roboto, Ubuntu, sans-serif",
      fontSize: "10",
      noTimeScale: false,
      valuesTracking: "1",
      changeMode: "price-and-percent",
      chartType: "area",
      maLineColor: "#2962FF",
      maLineWidth: 1,
      maLength: 9,
      headerFontSize: "medium",
      lineWidth: 2,
      lineType: 0,
      dateRanges: ["1d|1", "1m|30", "3m|60", "12m|1D", "all|1M"],
    }).replace(/</g, "\\u003c");

    container.appendChild(script);

    return () => {
      isCancelled = true;
      clearTimeout(timeoutId);
      if (resizeTimerId) clearTimeout(resizeTimerId);
      container.innerHTML = "";
    };
  }, [symbol, theme, reloadKey, notifyTradingViewResize]);

  if (!symbol) return null;

  const tradingViewSymbolUrl = getTradingViewWebUrl(symbol.proName);

  const modalContent = (
    <div
      className="tv-chart-popover-backdrop"
      onMouseDown={handleBackdropMouseDown}
      onClick={handleBackdropClick}
    >
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-label={`${symbol.title}のTradingViewチャートプレビュー`}
        data-modal-dialog="true"
        tabIndex={-1}
        className={`tv-chart-popover-card ${isMaximized ? "is-maximized" : ""} ${isResizing ? "is-resizing" : ""} ${isAnimating ? "is-animating" : ""}`}
        style={{
          width: isMaximized ? undefined : `${dimensions.width}px`,
          height: isMaximized ? undefined : `${dimensions.height}px`,
        }}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="tv-chart-popover-header">
          <div className="row" style={{ gap: 8, alignItems: "center" }}>
            <div
              style={{
                width: 26,
                height: 26,
                borderRadius: 6,
                background: "var(--accent-subtle)",
                border: "1px solid var(--accent-border)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "var(--accent-text)",
              }}
            >
              <BarChart2 size={15} />
            </div>
            <div>
              <div className="row" style={{ gap: 8, alignItems: "baseline" }}>
                <strong style={{ fontSize: 14, color: "var(--text-heading)", fontWeight: 700 }}>
                  {symbol.title}
                </strong>
                <span className="mono tiny muted" style={{ fontSize: 10 }}>
                  {symbol.proName}
                </span>
              </div>
            </div>
          </div>

          <div className="row" style={{ gap: 8, alignItems: "center" }}>
            {symbol.price && (
              <span className="mono bold" style={{ fontSize: 13, color: "var(--text-primary)" }}>
                {symbol.price}
              </span>
            )}
            {symbol.changePercent && (
              <span
                className={`mono tiny ${symbol.isPositive ? "positive" : "negative"}`}
                style={{
                  fontSize: 11,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                  color: symbol.isPositive ? "var(--neon-green)" : "var(--neon-red)",
                  padding: "1px 6px",
                  borderRadius: 4,
                  background: symbol.isPositive ? "rgba(16, 185, 129, 0.12)" : "rgba(255, 51, 102, 0.12)",
                }}
              >
                {symbol.isPositive ? <TrendingUp size={11} /> : <TrendingDown size={11} />}
                {symbol.changePercent}
              </span>
            )}

            {/* Window controls */}
            <div className="row" style={{ gap: 4, marginLeft: 4 }}>
              <button
                type="button"
                onClick={handleResetSize}
                className="tv-window-control-btn"
                title="サイズを初期値に戻す"
                aria-label="サイズを初期値に戻す"
              >
                <RotateCcw size={12} />
              </button>

              <button
                type="button"
                onClick={handleToggleMaximize}
                className="tv-window-control-btn"
                title={isMaximized ? "元のサイズに戻す" : "画面に合わせて最大化"}
                aria-label={isMaximized ? "元のサイズに戻す" : "画面に合わせて最大化"}
              >
                {isMaximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>

              <button
                type="button"
                onClick={onClose}
                className="tv-window-control-btn tv-close-btn"
                title="チャートを閉じる (Esc)"
                aria-label="チャートを閉じる"
              >
                <X size={14} />
              </button>
            </div>
          </div>
        </div>

        {/* TradingView Chart Container */}
        <div className="tv-chart-popover-body" style={{ position: "relative" }}>
          {/* Loading state indicator */}
          {isLoading && !scriptError && (
            <div className="tv-chart-loading-overlay">
              <div className="tv-chart-loading-spinner" />
              <span className="mono tiny muted" style={{ fontSize: 11 }}>
                TradingView チャート読み込み中...
              </span>
            </div>
          )}

          <div
            ref={widgetContainerRef}
            style={{
              width: "100%",
              height: "100%",
              display: scriptError ? "none" : "block",
              opacity: isLoading ? 0.3 : 1,
              transition: "opacity 0.2s ease",
            }}
            className="tradingview-widget-container"
          />

          {/* The script loading is not proof that the cross-origin iframe drew
              anything. A permanent escape hatch keeps the chart usable even
              when only the embed, not the script, is blocked. */}
          {!scriptError && (
            <a
              href={tradingViewSymbolUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                position: "absolute",
                right: 8,
                bottom: 8,
                padding: "4px 8px",
                borderRadius: 6,
                background: "var(--surface-neutral, rgba(0,0,0,0.6))",
                border: "1px solid var(--border-subtle)",
                fontSize: 11,
                zIndex: 2,
              }}
            >
              公式サイトでチャートを開く <ExternalLink size={11} />
            </a>
          )}

          {scriptError && (
            <div
              className="column"
              style={{
                width: "100%",
                height: "100%",
                alignItems: "center",
                justifyContent: "center",
                padding: 24,
                textAlign: "center",
                gap: 12,
              }}
            >
              <AlertCircle size={32} style={{ color: "var(--neon-amber, #f59e0b)" }} />
              <div style={{ fontSize: 13, fontWeight: 600 }}>チャートウィジェットを読み込めませんでした</div>
              <p className="muted tiny" style={{ maxWidth: 360, margin: 0 }}>
                コンテンツブロッカーやネットワーク環境の影響により、外部ウィジェットスクリプトがブロックされた可能性があります。
              </p>
              <div className="row" style={{ gap: 8, marginTop: 8 }}>
                <button
                  type="button"
                  onClick={handleRetry}
                  className="btn btn-sm btn-outline"
                  style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                >
                  <RefreshCw size={12} />
                  <span>再読み込み</span>
                </button>
                <a
                  href={tradingViewSymbolUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-sm btn-default"
                  style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                >
                  <span>公式サイトで開く</span>
                  <ExternalLink size={12} />
                </a>
              </div>

              {/* Automatic Fallback Summary Card */}
              <div
                style={{
                  marginTop: 10,
                  padding: "12px 16px",
                  borderRadius: 8,
                  background: "var(--surface-neutral)",
                  border: "1px solid var(--border-subtle)",
                  width: "100%",
                  maxWidth: 380,
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  textAlign: "left",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontWeight: 600, fontSize: 13 }}>{symbol.title} ({symbol.proName})</span>
                  {symbol.price && <span className="mono" style={{ fontWeight: 700, fontSize: 13 }}>{symbol.price}</span>}
                </div>
                {(symbol.change || symbol.changePercent) && (
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11 }}>
                    <span className="muted">変動情報</span>
                    <span className={`mono ${symbol.isPositive ? "positive" : "negative"}`}>
                      {symbol.change} ({symbol.changePercent})
                    </span>
                  </div>
                )}
                <div className="tiny muted" style={{ fontSize: 10, marginTop: 4 }}>
                  ※外部ウィジェットの接続制限を検知したため、銘柄サマリーの自動フォールバックを表示しています。
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="tv-chart-popover-footer">
          <div className="row" style={{ gap: 8, alignItems: "center" }}>
            <span className="muted" style={{ fontSize: 10 }}>
              TradingView リアルタイム・インタラクティブ分析
            </span>
            <span className="mono tiny muted" style={{ fontSize: 9 }}>
              ※枠右下の角をドラッグして好みの大きさに調整可能（次回以降も記憶）
            </span>
          </div>

          <a
            href={tradingViewSymbolUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="row"
            style={{
              gap: 4,
              alignItems: "center",
              color: "var(--accent-text)",
              textDecoration: "none",
              fontSize: 10,
              marginRight: isMaximized ? 0 : 16,
            }}
          >
            <span>TradingViewで開く</span>
            <ExternalLink size={10} />
          </a>
        </div>

        {/* Corner Resize Grip Handle (pointer drag + arrow keys) */}
        {!isMaximized && (
          <div
            className="tv-resize-handle"
            role="separator"
            tabIndex={0}
            onPointerDown={handleResizePointerDown}
            onPointerMove={handleResizePointerMove}
            onPointerUp={handleResizePointerUp}
            onPointerCancel={handleResizePointerUp}
            onKeyDown={handleResizeKeyDown}
            title="ドラッグして表示枠サイズを調整"
            aria-label="枠のサイズを調整 (方向キーでも調整できます)"
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 12 12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <line x1="10" y1="3" x2="3" y2="10" opacity="0.35" />
              <line x1="10" y1="6.5" x2="6.5" y2="10" opacity="0.65" />
              <line x1="10" y1="10" x2="10" y2="10" opacity="1" />
            </svg>
          </div>
        )}
      </div>
    </div>
  );

  return overlayRoot ? createPortal(modalContent, overlayRoot) : modalContent;
}
