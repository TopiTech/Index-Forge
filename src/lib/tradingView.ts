/**
 * TradingView Integration & Symbol / URL Resolver
 *
 * Provides canonical, 404-free TradingView symbol mapping and web link generation
 * for market indices, FX, commodities, crypto, and Tokyo / US equities.
 */

import { normalizeTicker } from "./yahooSymbol";

export interface TradingViewResolution {
  symbol: string | null;
  isSupported: boolean;
}

/**
 * Explicit symbol mapping for TradingView widget embeds.
 */
const SPECIAL_EMBED_MAP: Record<string, string> = {
  "^GSPC": "FOREXCOM:SPXUSD",
  "^IXIC": "NASDAQ:IXIC",
  "^DJI": "FOREXCOM:DJI",
  "^N225": "INDEX:NKY",
  "^TOPX": "TSE:TOPIX",
  "^TOPIXG": "TSE:2516",
  "USDJPY=X": "FX:USDJPY",
  "EURUSD=X": "FX:EURUSD",
  "EURJPY=X": "FX:EURJPY",
  "GBPJPY=X": "FX:GBPJPY",
  "FX_IDC:USDJPY": "FX:USDJPY",
  "BTC-USD": "COINBASE:BTCUSD",
  "ETH-USD": "COINBASE:ETHUSD",
  "GC=F": "TVC:GOLD",
  "CL=F": "TVC:USOIL",
  "^TNX": "TVC:US10Y",
};

/**
 * Explicit web symbol URL slugs on jp.tradingview.com/symbols/{SLUG}/
 */
const SPECIAL_WEB_SLUGS: Record<string, string> = {
  "^N225": "TVC-NI225",
  "NI225": "TVC-NI225",
  "^TOPX": "TSE-TOPIX",
  "TOPIX": "TSE-TOPIX",
  "^TOPIXG": "TSE-2516",
  "^GSPC": "FOREXCOM-SPXUSD",
  "SPX": "FOREXCOM-SPXUSD",
  "^IXIC": "NASDAQ-IXIC",
  "^DJI": "FOREXCOM-DJI",
  "USDJPY=X": "FX-USDJPY",
  "EURUSD=X": "FX-EURUSD",
  "EURJPY=X": "FX-EURJPY",
  "GBPJPY=X": "FX-GBPJPY",
  "FX_IDC:USDJPY": "FX-USDJPY",
  "BTC-USD": "COINBASE-BTCUSD",
  "ETH-USD": "COINBASE-ETHUSD",
  "GC=F": "TVC-GOLD",
  "CL=F": "TVC-USOIL",
  "^TNX": "TVC-US10Y",
};

const ALLOWED_EXCHANGE_PREFIXES = new Set([
  "NASDAQ",
  "NYSE",
  "AMEX",
  "CBOE",
  "TSE",
  "FOREXCOM",
  "FX",
  "INDEX",
  "TVC",
  "COINBASE",
  "BITSTAMP",
]);

const VALID_EXCHANGE_SYMBOL_RE = /^[A-Z0-9._-]+$/;

/**
 * Map local/Yahoo style tickers to valid TradingView symbol codes for widget embeds.
 * Returns null if the symbol is known to be unsupported in TradingView embeds,
 * triggering automatic fallback to LOCAL QUANT ENGINE.
 */
export function resolveTradingViewSymbol(
  ticker: string,
  isUS = false,
): TradingViewResolution {
  const clean = normalizeTicker(ticker);
  if (!clean) return { symbol: null, isSupported: false };

  // Own-property lookup only: an unguarded index on this object also walks
  // Object.prototype, so a key matching a member name would return a function
  // instead of the declared string symbol.
  if (Object.hasOwn(SPECIAL_EMBED_MAP, clean)) {
    return { symbol: SPECIAL_EMBED_MAP[clean], isSupported: true };
  }

  // Already prefixed with exchange (must carry a non-empty valid symbol part)
  const colonIdx = clean.indexOf(":");
  if (colonIdx > 0) {
    const exchange = clean.slice(0, colonIdx);
    const symbolPart = clean.slice(colonIdx + 1);
    if (ALLOWED_EXCHANGE_PREFIXES.has(exchange) && VALID_EXCHANGE_SYMBOL_RE.test(symbolPart)) {
      return { symbol: clean, isSupported: true };
    }
    return { symbol: null, isSupported: false };
  }

  // Unsupported carets or FX suffixes not in SPECIAL_EMBED_MAP
  if (clean.startsWith("^") || clean.includes("=X")) {
    return { symbol: null, isSupported: false };
  }

  // Tokyo Stock Exchange (digits, 130A style)
  if (/^\d/.test(clean)) {
    const code = clean.replace(/\.T$/i, "").replace(/[^0-9A-Za-z]/g, "");
    if (!code) return { symbol: null, isSupported: false };
    return { symbol: `TSE:${code}`, isSupported: true };
  }

  // Standard US equities and share classes (e.g. AAPL, NVDA, BRK.B, BRK-B)
  if (/^[A-Z]{1,6}(?:[.-][A-Z0-9]{1,2})?$/.test(clean)) {
    return { symbol: clean, isSupported: true };
  }

  return { symbol: isUS ? clean : null, isSupported: isUS };
}

/**
 * Generate accurate, non-404 TradingView official web URLs:
 * https://jp.tradingview.com/symbols/{SYMBOL}/
 *
 * Handles macro indices (TOPIX, Nikkei 225, S&P 500), currencies, crypto,
 * and Tokyo (TSE-XXXX) and US equities without 404 broken links.
 */
export function getTradingViewWebUrl(ticker: string, market?: string): string {
  const clean = normalizeTicker(ticker);
  if (!clean) {
    return "https://jp.tradingview.com/";
  }

  // 1. Check special web slug mappings
  if (Object.hasOwn(SPECIAL_WEB_SLUGS, clean)) {
    return `https://jp.tradingview.com/symbols/${SPECIAL_WEB_SLUGS[clean]}/`;
  }

  // 2. Colon-prefixed symbols (e.g. "TSE:7203", "INDEX:NKY", "FOREXCOM:SPXUSD") -> convert ":" to "-"
  if (clean.includes(":")) {
    const colonIdx = clean.indexOf(":");
    const exchange = clean.slice(0, colonIdx);
    const symbolPart = clean.slice(colonIdx + 1);
    if (!exchange || !symbolPart) {
      return "https://jp.tradingview.com/";
    }
    const slug = `${exchange}-${symbolPart}`;
    return `https://jp.tradingview.com/symbols/${encodeURIComponent(slug)}/`;
  }

  // 3. Tokyo Stock Exchange equities (digits like "7203", "7203.T", "130A")
  if (/^\d/.test(clean) || market === "PRIME" || market === "STANDARD" || market === "GROWTH") {
    const code = clean.replace(/\.T$/i, "").replace(/[^0-9A-Za-z]/g, "");
    if (!code) return "https://jp.tradingview.com/";
    return `https://jp.tradingview.com/symbols/TSE-${code}/`;
  }

  // 4. US equities (including class shares such as BRK.B)
  if (market === "US" || /^[A-Z]{1,6}(?:[.-][A-Z0-9]{1,2})?$/.test(clean)) {
    return `https://jp.tradingview.com/symbols/${encodeURIComponent(clean)}/`;
  }

  // 5. Fallback via symbol resolver
  const resolved = resolveTradingViewSymbol(clean, market === "US");
  if (resolved.symbol) {
    const slug = resolved.symbol.replace(":", "-");
    return `https://jp.tradingview.com/symbols/${encodeURIComponent(slug)}/`;
  }

  return `https://jp.tradingview.com/symbols/${encodeURIComponent(clean)}/`;
}
