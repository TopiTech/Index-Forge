/**
 * Test-facing surface for the Worker implementation.
 *
 * The Workers runtime treats every named export of the *entry* module
 * (`worker/index.ts`) as an `ExportedHandler` map entry and refuses to start
 * when a name is not a handler:
 *
 *   Uncaught TypeError: Incorrect type for map entry 'NAME':
 *   the provided value is not of type 'function or ExportedHandler'.
 *
 * The implementation therefore lives in `./internal-impl` and the entry point
 * exports a default handler only. This module re-exports the helpers the unit
 * tests need from that non-entry module; importing it has no effect on the
 * deployed Worker.
 */
export {
  // Schema-introspection helpers
  isMissingColumnError,
  isMissingTableError,
  // Index metadata
  SYSTEM_INDICES,
  TICKER_MAPPINGS,
  // Password hashing / authentication
  hashPassword,
  hashToken,
  timingSafeEqual,
  verifyPasswordHash,
  isModernPasswordHash,
  upgradeLegacyPasswordHash,
  authenticatePassword,
  findPasswordCollision,
  MAX_PASSWORD_COLLISION_VERIFICATIONS,
  MAX_AUTH_ROW_VERIFICATIONS,
  ensurePasswordTable,
  resetPasswordTableEnsured,
  PROVISION_RETRY_INTERVAL_MS,
  getPasswordTableProvisionFailedAt,
  clearAuthCache,
  negativeAuthCache,
  setNegativeAuthCache,
  NEGATIVE_AUTH_CACHE_TTL_MS,
  // Admin login security & Turnstile
  ADMIN_LOGIN_MAX_ATTEMPTS,
  ADMIN_LOGIN_LOCKOUT_SECONDS,
  TURNSTILE_DEFAULT_SITE_KEY,
  TURNSTILE_DEFAULT_SECRET_KEY,
  DEFAULT_DEV_ADMIN_SECRET_CODE,
  isAllowedOrigin,
  isLocalHostname,
  isLocalOrTestHost,
  verifyTurnstileToken,
  verifyAdminSecretCode,
  verifyAdminSecretCodeDetailed,
  AUTH_SERVICE_UNAVAILABLE_MESSAGE,
  ENDPOINT_NOT_FOUND_MESSAGE,
  checkAdminLoginLockout,
  recordAdminLoginFailure,
  resetAdminLoginAttempts,
  ADMIN_LOGIN_SLOT_ENDPOINT,
  reserveAdminLoginAttemptSlot,
  releaseAdminLoginAttemptSlot,
  clearAdminLoginAttemptSlots,
  // Administrator sessions (SEC-01) — the only gate for privileged paths
  ADMIN_SESSION_HEADER,
  ADMIN_SESSION_TTL_SECONDS,
  ADMIN_SESSION_RATE_LIMIT_ENDPOINT,
  ADMIN_SESSION_RATE_LIMIT_MAX,
  getAdminSessionToken,
  createAdminSession,
  authenticateAdminSession,
  authenticateAdmin,
  isAdminPasswordFallbackAllowed,
  setAllowPasswordAdminFallbackForTests,
  revokeAdminSession,
  revokeAdminSessionsForAccount,
  revokeAllAdminSessions,
  rotateAdminSessionsAfterCredentialChange,
  // Price synchronisation limits (SEC-11)
  MAX_SYNC_TICKERS_PER_REQUEST,
  SYNC_DAILY_TICKER_BUDGET,
  SYNC_FAILURE_RETRY_SECONDS,
  // Index owner tokens (SEC-03 / SEC-04 / SEC-08)
  OWNER_TOKEN_PATTERN,
  OWNER_TOKEN_MAX_AGE_SECONDS,
  OWNER_TOKEN_EXPIRED_MESSAGE,
  OWNER_TOKEN_FORMAT_MESSAGE,
  generateOwnerToken,
  isValidOwnerTokenFormat,
  isOwnerTokenExpired,
  lookupIndexOwnership,
  ACCOUNT_CLEANUP_SQL,
  dropUnsupportedAccountCleanupStep,
  // In-memory caches
  setAllowMemoryCacheInTest,
  getMemoryCache,
  getMemoryCacheEntry,
  setMemoryCache,
  clearMemoryCache,
  getMemoryCacheStats,
  approxMemoryCacheBytes,
  MAX_CALC_CACHE_BYTES,
  MAX_GENERAL_CACHE_BYTES,
  MAX_MEMORY_CACHE_ENTRY_BYTES,
  MAX_CALC_CACHE_SIZE,
  MAX_GENERAL_CACHE_SIZE,
  cacheHits,
  cacheMisses,
  resetCacheMetrics,
  // Cache / ETag helpers
  budgetedTimeoutMs,
  getMarketAwareCacheDuration,
  isPriceCacheFresh,
  generateETag,
  releaseWorkerResponse,
  matchesIfNoneMatch,
  requestsFreshCalculation,
  // Ticker formatting and fetching
  isTseStockIdentifier,
  formatTickerChange,
  formatTickerChangePercent,
  formatTickerPrice,
  fetchYahooQuote,
  fetchAllTickerQuotes,
  resetLastKnownTickerQuotes,
  // Live market overview and stock fundamentals
  fetchLiveMarketOverview,
  fetchLiveStockFundamentals,
  STOCK_FUNDAMENTALS_TIMEOUT_BUDGET_MS,
  fetchLiveScreenerUniverse,
  fetchLiveMarketCalendar,
  fetchLiveMarketCalendarAsync,
  fetchLiveMacroEventsFromApiAsync,
  lastKnownCalendarEvents,
  getLastKnownCalendarEvents,
  resetLastKnownCalendarEvents,
  resetLastKnownScreenerUniverse,
  getYahooCrumb,
  resetYahooCrumbCache,
  YAHOO_CRUMB_NEGATIVE_CACHE_MS,
  getYahooCrumbNegativeCacheUntil,
  resetLastKnownMarketOverview,
  lastKnownMarketOverview,
  OVERVIEW_ASSET_DEFS,
  SECTOR_SAMPLE_DEFINITIONS,
  // In-memory rate limiting and client IP
  HIGH_FREQUENCY_RATE_LIMIT_ENDPOINTS,
  MAX_MEMORY_RATE_LIMIT_ENTRIES,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW,
  checkMemoryRateLimit,
  checkRateLimit,
  clearMemoryRateLimits,
  resetSyncFailureState,
  memoryCache,
  memoryRateLimits,
  json,
  notModified,
  requestEnvScope,
  getClientIp,
  REQUIRED_SCHEMA_STEPS,
  purgeExpiredSecurityRows,
  SYNC_QUOTA_RETENTION_DAYS,
  fetchSecEdgarFinancials,
  US_CIK_LOOKUP,
} from "./internal-impl";

export type {
  AdminSecretCodeCheckResult,
  AssetsBinding,
  AuthResult,
  Env,
  IndexOwnershipLookup,
  MemoryCacheLookup,
  PasswordCollisionCheckResult,
  SchemaStep,
  TickerMappingItem,
  TickerPriceQuote,
  WorkerExecutionContext,
  YahooQuoteSummary,
} from "./internal-impl";

// The D1 runtime types are imported explicitly by the implementation instead
// of being taken from ambient globals, so a test project can compile the
// Worker without pulling in the generated ambient declaration file.
export type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";

// toYahooSymbol and normalizeTicker live canonically in src/lib/yahooSymbol
// and the Worker exports them for tests and consumers here.
export { normalizeTicker, toYahooSymbol } from "../src/lib/yahooSymbol";
