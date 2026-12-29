/**
 * W6 (security) regression suite.
 *
 * 1. Admin-login brute-force resistance under concurrency.
 *    The lockout counter is written only after a failed guess, and every
 *    request reads the lockout state first. A parallel burst therefore passed
 *    the pre-check together and had every candidate secret code / password
 *    evaluated — the 5-attempt cap counted failures, it did not bound the
 *    guesses tried. The endpoint now charges an atomic D1 evaluation slot
 *    (rate_limits, 15-minute window = lockout window, cap = max attempts)
 *    before any credential is compared, gives the slot back for non-guess
 *    outcomes (infrastructure failure / limiter refusal) and clears it on a
 *    successful login.
 *
 * 2. Prototype-chain lookups from syntactically valid tickers.
 *    Tickers such as "CONSTRUCTOR" / "TOSTRING" / "VALUEOF" satisfy
 *    isValidTicker, and an unguarded `MAP[ticker]` on an object literal
 *    resolves to an Object.prototype member (a function) instead of the
 *    declared string / number / anchor value. Every ticker-keyed lookup is
 *    now an own-property lookup.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../worker/index";
import {
  ADMIN_LOGIN_LOCKOUT_SECONDS,
  ADMIN_LOGIN_MAX_ATTEMPTS,
  ADMIN_LOGIN_SLOT_ENDPOINT,
  AUTH_SERVICE_UNAVAILABLE_MESSAGE,
  TURNSTILE_DEFAULT_SECRET_KEY,
  clearAuthCache,
  clearMemoryRateLimits,
  fetchSecEdgarFinancials,
  hashPassword,
  resetPasswordTableEnsured,
  setAllowPasswordAdminFallbackForTests,
} from "../../worker/internal";
import {
  ADMIN_REQUIRED_MESSAGE,
  INTERNAL_SERVER_ERROR_MESSAGE,
} from "../../worker/internal-impl";
import { getStockFundamentals } from "./marketDataService";
import { getTradingViewWebUrl, resolveTradingViewSymbol } from "./tradingView";
import { getTickerBasePrice } from "../hooks/useSimulation";

const TEST_ADMIN_PASSWORD = "test-master-admin-pwd-2026";
const TEST_SECRET_CODE = "burst-guard-secret-2026";
const CLIENT_IP = "198.51.100.24";

interface AttemptRow {
  ip: string;
  failed_count: number;
  last_failed_at: number;
  locked_until: number;
}

interface RateLimitRow {
  request_count: number;
  window_start: number;
}

/**
 * D1 emulation for the statements admin-login issues. Every statement yields
 * to the event loop first, so concurrent requests interleave exactly the way
 * parallel invocations do: all of them observe the same pre-check result
 * before any write lands.
 */
async function createEmulatedEnv(options: {
  failSecretLookup?: boolean;
  failSlotReservation?: boolean;
} = {}) {
  const attempts = new Map<string, AttemptRow>();
  const rateLimits = new Map<string, RateLimitRow>();
  const secretHash = await hashPassword(TEST_SECRET_CODE);
  let secretCodeLookups = 0;

  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  const executeAll = async (sql: string, params: unknown[]) => {
    await tick();
    if (sql.includes("FROM admin_login_attempts WHERE ip = ?")) {
      const row = attempts.get(params[0] as string);
      return { results: row ? [row] : [] };
    }
    if (sql.includes("SELECT secret_code_hash")) {
      secretCodeLookups += 1;
      if (options.failSecretLookup) throw new Error("D1_STORAGE_UNAVAILABLE");
      return { results: [{ secret_code_hash: secretHash }] };
    }
    if (sql.includes("FROM access_passwords WHERE id = 'admin-master'")) {
      return { results: [] };
    }
    if (sql.includes("FROM access_passwords WHERE is_active = 1")) {
      return { results: [] };
    }
    return { results: [] };
  };

  const executeRun = async (sql: string, params: unknown[]) => {
    await tick();
    if (sql.startsWith("INSERT INTO rate_limits")) {
      const [ip, endpoint, now, windowStart, , , maxRequests] = params as [
        string,
        string,
        number,
        number,
        number,
        number,
        number,
      ];
      if (endpoint === ADMIN_LOGIN_SLOT_ENDPOINT && options.failSlotReservation) {
        throw new Error("D1_STORAGE_UNAVAILABLE");
      }
      const key = `${ip}::${endpoint}`;
      const existing = rateLimits.get(key);
      if (existing && existing.window_start > windowStart) {
        if (!(existing.request_count < maxRequests)) return { meta: { changes: 0 } };
        existing.request_count += 1;
      } else {
        rateLimits.set(key, { request_count: 1, window_start: now });
      }
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE rate_limits SET request_count = CASE")) {
      const [ip, endpoint] = params as [string, string];
      const row = rateLimits.get(`${ip}::${endpoint}`);
      if (row && row.request_count > 0) row.request_count -= 1;
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("DELETE FROM rate_limits WHERE ip = ? AND endpoint = ?")) {
      const [ip, endpoint] = params as [string, string];
      rateLimits.delete(`${ip}::${endpoint}`);
      return { meta: { changes: 1 } };
    }
    if (sql.includes("INSERT INTO admin_login_attempts")) {
      const [ip, now, windowStart, , maxAttempts, lockedUntil] = params as [
        string,
        number,
        number,
        number,
        number,
        number,
      ];
      const existing = attempts.get(ip);
      const withinWindow = existing ? existing.last_failed_at >= windowStart : false;
      const failedCount = existing && withinWindow ? existing.failed_count + 1 : 1;
      attempts.set(ip, {
        ip,
        failed_count: failedCount,
        last_failed_at: now,
        locked_until: failedCount >= maxAttempts ? lockedUntil : 0,
      });
      return { meta: { changes: 1 } };
    }
    if (sql.includes("DELETE FROM admin_login_attempts WHERE ip = ?")) {
      attempts.delete(params[0] as string);
      return { meta: { changes: 1 } };
    }
    return { meta: { changes: 1 } };
  };

  const env = {
    ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
    ADMIN_SECRET_CODE: TEST_SECRET_CODE,
    TURNSTILE_SECRET_KEY: TURNSTILE_DEFAULT_SECRET_KEY,
    DB: {
      prepare: (sql: string) => ({
        bind: (...params: unknown[]) => ({
          all: () => executeAll(sql, params),
          run: () => executeRun(sql, params),
        }),
        all: () => executeAll(sql, []),
        run: () => executeRun(sql, []),
      }),
    },
  };

  return {
    env,
    attempts,
    rateLimits,
    get secretCodeLookups() {
      return secretCodeLookups;
    },
  };
}

function adminLoginRequest(secretCode: string, password = TEST_ADMIN_PASSWORD): Request {
  return new Request("http://localhost/api/auth/admin-login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-real-ip": CLIENT_IP },
    body: JSON.stringify({
      password,
      secretCode,
      turnstileToken: "dummy-turnstile-token",
    }),
  });
}

beforeEach(() => {
  clearAuthCache();
  resetPasswordTableEnsured();
  clearMemoryRateLimits();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("challenges.cloudflare.com/turnstile/v0/siteverify")) {
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("", { status: 503 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("admin-login: concurrent burst cannot evaluate more guesses than the lockout budget", () => {
  it("evaluates at most ADMIN_LOGIN_MAX_ATTEMPTS secret codes and rejects the rest with 429", async () => {
    const emulated = await createEmulatedEnv();
    const burstSize = ADMIN_LOGIN_MAX_ATTEMPTS + 4;

    const responses = await Promise.all(
      Array.from({ length: burstSize }, () =>
        worker.fetch(adminLoginRequest("wrong-secret"), emulated.env as never),
      ),
    );
    const statuses = responses.map((res) => res.status);

    // The regression: every parallel request used to pass the read-only
    // lockout pre-check and run its own secret-code verification.
    expect(emulated.secretCodeLookups).toBe(ADMIN_LOGIN_MAX_ATTEMPTS);
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThanOrEqual(
      burstSize - ADMIN_LOGIN_MAX_ATTEMPTS,
    );
    expect(statuses.every((status) => status === 401 || status === 429)).toBe(true);
    expect(statuses).not.toContain(200);

    // The authoritative failure counter also stops at the cap.
    const row = emulated.attempts.get(CLIENT_IP);
    expect(row?.failed_count).toBe(ADMIN_LOGIN_MAX_ATTEMPTS);
    expect((row?.locked_until ?? 0) > Math.floor(Date.now() / 1000)).toBe(true);
  });

  it("answers 429 with the lockout envelope when the evaluation slots are exhausted", async () => {
    const emulated = await createEmulatedEnv();
    // Charge every slot through a non-failing unavailable path would release
    // them, so drive the reservations directly: the endpoint's own burst test
    // above proves the slot cap; here the response shape of the cap is pinned.
    for (let i = 0; i < ADMIN_LOGIN_MAX_ATTEMPTS; i += 1) {
      const res = await worker.fetch(adminLoginRequest("wrong-secret"), emulated.env as never);
      expect([401, 429]).toContain(res.status);
    }
    // A 6th sequential attempt is already locked out by the failure counter.
    const sixth = await worker.fetch(adminLoginRequest("wrong-secret"), emulated.env as never);
    expect(sixth.status).toBe(429);
    const body = (await sixth.json()) as {
      ok: boolean;
      locked: boolean;
      remainingSeconds: number;
      remainingAttempts: number;
      error: string;
    };
    expect(body.ok).toBe(false);
    expect(body.locked).toBe(true);
    expect(body.remainingAttempts).toBe(0);
    expect(body.remainingSeconds).toBeGreaterThan(0);
    expect(body.remainingSeconds).toBeLessThanOrEqual(ADMIN_LOGIN_LOCKOUT_SECONDS);
    expect(body.error).toContain("ロック");
  });

  it("gives the slot back when the secret-code lookup is unavailable (503 consumes no evaluation budget)", async () => {
    const emulated = await createEmulatedEnv({ failSecretLookup: true });
    const attemptsIncludingCap = ADMIN_LOGIN_MAX_ATTEMPTS + 3;

    for (let i = 0; i < attemptsIncludingCap; i += 1) {
      const res = await worker.fetch(adminLoginRequest("wrong-secret"), emulated.env as never);
      // Without the release, the 6th request would be answered 429 (slot cap)
      // instead of surfacing the infrastructure failure.
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe(AUTH_SERVICE_UNAVAILABLE_MESSAGE);
    }
    expect(emulated.secretCodeLookups).toBe(attemptsIncludingCap);
    expect(emulated.attempts.size).toBe(0);
  });

  it("fails closed with 503 without evaluating a guess when the evaluation slot cannot be charged", async () => {
    const emulated = await createEmulatedEnv({ failSlotReservation: true });
    const res = await worker.fetch(adminLoginRequest(TEST_SECRET_CODE), emulated.env as never);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe(AUTH_SERVICE_UNAVAILABLE_MESSAGE);
    expect(emulated.secretCodeLookups).toBe(0);
  });

  it("clears the slot budget on a successful login so the next window starts fresh", async () => {
    const emulated = await createEmulatedEnv();

    for (let i = 0; i < ADMIN_LOGIN_MAX_ATTEMPTS - 1; i += 1) {
      const res = await worker.fetch(adminLoginRequest("wrong-secret"), emulated.env as never);
      expect(res.status).toBe(401);
    }

    const success = await worker.fetch(
      adminLoginRequest(TEST_SECRET_CODE),
      emulated.env as never,
    );
    expect(success.status).toBe(200);
    const successBody = (await success.json()) as { ok: boolean; adminToken?: string };
    expect(successBody.ok).toBe(true);
    expect(typeof successBody.adminToken).toBe("string");

    // A stale slot budget would answer the next wrong guess with 429 instead
    // of the normal 401 + remaining-attempts envelope.
    for (let i = 0; i < ADMIN_LOGIN_MAX_ATTEMPTS - 1; i += 1) {
      const res = await worker.fetch(adminLoginRequest("wrong-secret"), emulated.env as never);
      expect(res.status).toBe(401);
      const body = (await res.json()) as { remainingAttempts: number; error: string };
      expect(body.error).toContain("秘密の暗号が正しくありません");
      expect(body.remainingAttempts).toBe(ADMIN_LOGIN_MAX_ATTEMPTS - 1 - i);
    }
  });
});

describe("ticker-keyed lookups use own properties only (no Object.prototype members)", () => {
  const prototypeKeyTickers = ["CONSTRUCTOR", "TOSTRING", "VALUEOF", "HASOWNPROPERTY"];

  it("resolveTradingViewSymbol never returns a prototype member as the symbol", () => {
    for (const ticker of prototypeKeyTickers) {
      const resolved = resolveTradingViewSymbol(ticker);
      expect(resolved).toEqual({ symbol: null, isSupported: false });
    }
    // A plain US ticker still flows through untouched.
    for (const ticker of prototypeKeyTickers) {
      expect(resolveTradingViewSymbol(ticker, true)).toEqual({ symbol: ticker, isSupported: true });
    }
  });

  it("getTradingViewWebUrl encodes a prototype-key ticker as a plain symbol path", () => {
    for (const ticker of prototypeKeyTickers) {
      const url = getTradingViewWebUrl(ticker);
      expect(url).toBe(`https://jp.tradingview.com/symbols/${ticker}/`);
      expect(url).not.toMatch(/function|native code/i);
    }
  });

  it("getStockFundamentals keeps a finite fallback price for prototype-key tickers", () => {
    for (const ticker of ["CONSTRUCTOR", "__PROTO__", "TOSTRING"]) {
      const fundamentals = getStockFundamentals(ticker);
      expect(Number.isFinite(fundamentals.price)).toBe(true);
      expect(fundamentals.price).toBeGreaterThan(0);
      // Not anchored: the data must be disclosed as generated demo data.
      expect(fundamentals.isDemoData).toBe(true);
    }
  });

  it("getTickerBasePrice returns the hashed fallback price, never a function", () => {
    for (const ticker of prototypeKeyTickers) {
      const price = getTickerBasePrice(ticker);
      expect(typeof price).toBe("number");
      expect(Number.isFinite(price)).toBe(true);
      expect(price).toBeGreaterThanOrEqual(1000);
      expect(price).toBeLessThan(5000);
    }
  });

  it("fetchSecEdgarFinancials ignores prototype-key tickers without calling the network", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    for (const ticker of prototypeKeyTickers) {
      await expect(fetchSecEdgarFinancials(ticker)).resolves.toEqual([]);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("privileged routes refuse password-only / session-less callers and mask internals", () => {
  afterEach(() => {
    setAllowPasswordAdminFallbackForTests(null);
  });

  it("answers a uniform 403 envelope for every /api/admin route without an admin session", async () => {
    setAllowPasswordAdminFallbackForTests(false);
    const emulated = await createEmulatedEnv();
    const cases: Array<{ method: string; path: string; body?: string }> = [
      { method: "GET", path: "/api/admin/passwords" },
      { method: "POST", path: "/api/admin/passwords", body: "{}" },
      { method: "PUT", path: "/api/admin/passwords", body: "{}" },
      { method: "DELETE", path: "/api/admin/passwords?id=pwd-1" },
      { method: "PUT", path: "/api/admin/admin-password", body: "{}" },
      { method: "PUT", path: "/api/admin/admin-secret-code", body: "{}" },
      { method: "GET", path: "/api/admin/system-stats" },
    ];

    for (const entry of cases) {
      const res = await worker.fetch(
        new Request(`http://localhost${entry.path}`, {
          method: entry.method,
          headers: {
            "Content-Type": "application/json",
            // Deprecated aliases and the master password alone must not authorize.
            "x-auth-password": TEST_ADMIN_PASSWORD,
            "x-admin-key": TEST_ADMIN_PASSWORD,
          },
          ...(entry.body ? { body: entry.body } : {}),
        }),
        emulated.env as never,
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({ error: ADMIN_REQUIRED_MESSAGE });
      expect(JSON.stringify(body)).not.toMatch(/stack|sqlite|SELECT|Error:/i);
    }
  });

  it("rejects a malformed or unknown x-admin-session token with the same 403 envelope", async () => {
    setAllowPasswordAdminFallbackForTests(false);
    const emulated = await createEmulatedEnv();
    for (const token of ["short", "a".repeat(64)]) {
      const res = await worker.fetch(
        new Request("http://localhost/api/admin/passwords", {
          method: "GET",
          headers: { "x-admin-session": token },
        }),
        emulated.env as never,
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: ADMIN_REQUIRED_MESSAGE });
    }
  });

  it("masks an internal storage failure behind the generic 500 message", async () => {
    const secretDetail = "boom-secret-sql-detail";
    const env = {
      DB: {
        prepare: () => {
          throw new Error(secretDetail);
        },
      },
    };
    const res = await worker.fetch(new Request("http://localhost/api/snapshot?symbol=^N225"), env as never);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: INTERNAL_SERVER_ERROR_MESSAGE });
    expect(text).not.toContain(secretDetail);
    expect(text).not.toMatch(/at .*\(.*:\d+:\d+\)/);
  });
});
