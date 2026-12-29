/**
 * Authentication / authorization boundary against real SQL:
 * admin-login lockout (counting races, exact lockout-window boundary),
 * admin sessions (issue, TTL boundary, revocation, role change), the
 * non-oracle /api/auth/verify contract, 503-on-outage envelopes, and the
 * per-IP request rate limiter at its exact 60th/61st boundary.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../index";
import {
  ADMIN_LOGIN_LOCKOUT_SECONDS,
  ADMIN_LOGIN_MAX_ATTEMPTS,
  ADMIN_REQUIRED_MESSAGE,
  ADMIN_SESSION_TTL_SECONDS,
  AUTH_RATE_LIMIT_ERROR_MESSAGE,
  AUTH_SERVICE_UNAVAILABLE_MESSAGE,
  INCORRECT_PASSWORD_MESSAGE,
  RATE_LIMIT_ERROR_MESSAGE,
  clearAuthCache,
  clearMemoryCache,
  clearMemoryRateLimits,
  hashPassword,
  hashToken,
  resetPasswordTableEnsured,
  setAllowMemoryCacheInTest,
  setAllowPasswordAdminFallbackForTests,
} from "../internal-impl";
import {
  ADMIN_PASSWORD,
  ADMIN_SECRET_CODE,
  TURNSTILE_MOCK_TOKEN,
  adminSessionToken,
  createIntegrationEnv,
  createSqliteHarness,
  readJson,
  readJsonArray,
  seedUser,
  shutdownSqlite,
  workerRequest,
  type SqliteHarness,
} from "../../src/test-helpers/sqliteD1";
import type { Env } from "../internal";

const USER_ID = "user-1";
const USER_PASSWORD = "integration-verify-password-2026";

let harness: SqliteHarness;
let env: Env;
let userPasswordHash: string;
let ipCounter = 0;

function nextIp(): string {
  ipCounter += 1;
  return "192.0.2." + ipCounter;
}

beforeAll(async () => {
  userPasswordHash = await hashPassword(USER_PASSWORD);
});

beforeEach(async () => {
  clearAuthCache();
  clearMemoryCache();
  clearMemoryRateLimits();
  resetPasswordTableEnsured();
  setAllowPasswordAdminFallbackForTests(null);
  setAllowMemoryCacheInTest(false);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })),
  );
  harness = await createSqliteHarness();
  env = createIntegrationEnv(harness);
  seedUser(harness, { id: USER_ID, passwordHash: userPasswordHash, role: "user" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  harness.close();
});

afterAll(() => {
  shutdownSqlite();
});

function loginBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    password: ADMIN_PASSWORD,
    secretCode: ADMIN_SECRET_CODE,
    turnstileToken: TURNSTILE_MOCK_TOKEN,
    ...overrides,
  };
}

async function adminLogin(overrides: Record<string, unknown> = {}, ip = nextIp()): Promise<Response> {
  return worker.fetch(workerRequest("/api/auth/admin-login", { method: "POST", body: loginBody(overrides), ip }), env);
}

async function verify(password: unknown, ip = nextIp()): Promise<Response> {
  return worker.fetch(workerRequest("/api/auth/verify", { method: "POST", body: { password }, ip }), env);
}

describe("admin login: validation, 2FA failures and lockout window", () => {
  it("400s each missing field with the {ok:false,error} envelope", async () => {
    const cases: Array<Record<string, unknown>> = [
      { password: "" },
      { secretCode: "" },
      { turnstileToken: "" },
    ];
    for (const override of cases) {
      const response = await adminLogin(override);
      expect(response.status).toBe(400);
      const body = await readJson(response);
      expect(Object.keys(body).sort()).toEqual(["error", "ok"]);
      expect(body.ok).toBe(false);
      expect(typeof body.error).toBe("string");
      expect((body.error as string).length).toBeGreaterThan(0);
    }
  });

  it("401s a wrong secret or wrong password with remainingAttempts accounting", async () => {
    const ip = "192.0.2.210";
    const wrongSecret = await adminLogin({ secretCode: "wrong-secret" }, ip);
    expect(wrongSecret.status).toBe(401);
    const wrongSecretBody = await readJson(wrongSecret);
    expect(Object.keys(wrongSecretBody).sort()).toEqual(["error", "ok", "remainingAttempts"]);
    expect(wrongSecretBody.ok).toBe(false);
    expect(wrongSecretBody.remainingAttempts).toBe(ADMIN_LOGIN_MAX_ATTEMPTS - 1);

    const wrongPassword = await adminLogin({ password: "wrong-password" }, ip);
    expect(wrongPassword.status).toBe(401);
    const wrongPasswordBody = await readJson(wrongPassword);
    expect(Object.keys(wrongPasswordBody).sort()).toEqual(["error", "ok", "remainingAttempts"]);
    expect(wrongPasswordBody.remainingAttempts).toBe(ADMIN_LOGIN_MAX_ATTEMPTS - 2);
  });

  it("locks at exactly 5 failures and re-opens the instant the 15-minute window elapses", async () => {
    const start = new Date("2026-03-01T00:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    const ip = "192.0.2.200";

    for (let attempt = 1; attempt < ADMIN_LOGIN_MAX_ATTEMPTS; attempt += 1) {
      const response = await adminLogin({ secretCode: "wrong-" + attempt }, ip);
      expect(response.status).toBe(401);
      expect((await readJson(response)).remainingAttempts).toBe(ADMIN_LOGIN_MAX_ATTEMPTS - attempt);
    }

    const locking = await adminLogin({ secretCode: "wrong-final" }, ip);
    expect(locking.status).toBe(429);
    const lockingBody = await readJson(locking);
    expect(lockingBody.ok).toBe(false);
    expect(lockingBody.locked).toBe(true);
    expect(lockingBody.remainingAttempts).toBe(0);
    expect(lockingBody.remainingSeconds).toBe(ADMIN_LOGIN_LOCKOUT_SECONDS);
    expect(Object.keys(lockingBody).sort()).toEqual([
      "error",
      "locked",
      "ok",
      "remainingAttempts",
      "remainingSeconds",
    ]);

    // Even the correct credential is refused while locked.
    const stillLocked = await adminLogin({}, ip);
    expect(stillLocked.status).toBe(429);
    expect((await readJson(stillLocked)).locked).toBe(true);

    // One second before expiry: still locked.
    vi.setSystemTime(new Date(start.getTime() + (ADMIN_LOGIN_LOCKOUT_SECONDS - 1) * 1000));
    const justBefore = await adminLogin({}, ip);
    expect(justBefore.status).toBe(429);
    expect((await readJson(justBefore)).remainingSeconds).toBe(1);

    // Exactly at expiry (locked_until <= now): the counter is reset and login succeeds.
    vi.setSystemTime(new Date(start.getTime() + ADMIN_LOGIN_LOCKOUT_SECONDS * 1000));
    const reopened = await adminLogin({}, ip);
    expect(reopened.status).toBe(200);
    const reopenedBody = await readJson(reopened);
    expect(reopenedBody.ok).toBe(true);
    expect(harness.get("SELECT * FROM admin_login_attempts WHERE ip = ?", ip)).toBeUndefined();
  });

  it("a successful login resets the failure counter", async () => {
    const ip = "192.0.2.201";
    await adminLogin({ secretCode: "wrong" }, ip);
    await adminLogin({ secretCode: "wrong" }, ip);
    expect(harness.get<{ failed_count: number }>("SELECT failed_count FROM admin_login_attempts WHERE ip = ?", ip)?.failed_count).toBe(2);

    const success = await adminLogin({}, ip);
    expect(success.status).toBe(200);
    expect(harness.get("SELECT * FROM admin_login_attempts WHERE ip = ?", ip)).toBeUndefined();
  });

  it("concurrent wrong guesses are all counted (atomic increment), then lock", async () => {
    const ip = "192.0.2.202";
    const responses = await Promise.all(
      Array.from({ length: ADMIN_LOGIN_MAX_ATTEMPTS }, (_, i) => adminLogin({ secretCode: "parallel-" + i }, ip)),
    );
    for (const response of responses) {
      expect([401, 429]).toContain(response.status);
      const body = await readJson(response);
      expect(body.ok).toBe(false);
      expect(typeof body.error).toBe("string");
    }
    const row = harness.get<{ failed_count: number; locked_until: number }>(
      "SELECT failed_count, locked_until FROM admin_login_attempts WHERE ip = ?",
      ip,
    );
    expect(row?.failed_count).toBeGreaterThanOrEqual(ADMIN_LOGIN_MAX_ATTEMPTS);
    expect(row?.locked_until).toBeGreaterThan(0);

    const after = await adminLogin({}, ip);
    expect(after.status).toBe(429);
    expect((await readJson(after)).locked).toBe(true);
  });
});

describe("admin session lifecycle", () => {
  it("issues a session on 2FA success, stores only its hash, and authorises privileged routes", async () => {
    const login = await adminLogin();
    const debugText = await login.clone().text();
    expect(login.status, debugText).toBe(200);
    const body = await readJson(login);
    expect(Object.keys(body).sort()).toEqual([
      "adminToken",
      "id",
      "maxIndices",
      "maxStocks",
      "name",
      "ok",
      "role",
    ]);
    expect(body).toMatchObject({ ok: true, role: "admin", id: "admin-master", maxStocks: null, maxIndices: null });
    const token = body.adminToken as string;
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    const sessionRow = harness.get<{ token_hash: string; account_id: string; expires_at: number }>(
      "SELECT token_hash, account_id, expires_at FROM admin_sessions WHERE account_id = ?",
      "admin-master",
    );
    expect(sessionRow?.token_hash).toBe(await hashToken(token));
    expect(sessionRow?.token_hash).not.toBe(token);
    expect(sessionRow?.expires_at).toBe(sessionRow!.expires_at); // number persisted
    expect(typeof sessionRow?.expires_at).toBe("number");

    const authorised = await worker.fetch(
      workerRequest("/api/admin/passwords", { headers: { "x-admin-session": token }, ip: nextIp() }),
      env,
    );
    expect(authorised.status).toBe(200);
    const rows = await readJsonArray(authorised);
    expect(rows.map((row) => (row as { id: string }).id)).toEqual([USER_ID]);
  });

  it("403s missing/malformed/unknown sessions and 403s the password-only admin path when the test fallback is off", async () => {
    setAllowPasswordAdminFallbackForTests(false);
    const missing = await worker.fetch(workerRequest("/api/admin/passwords", { ip: nextIp() }), env);
    expect(missing.status).toBe(403);
    expect(await readJson(missing)).toEqual({ error: ADMIN_REQUIRED_MESSAGE });

    for (const token of ["abc", "Z".repeat(64)]) {
      const response = await worker.fetch(
        workerRequest("/api/admin/passwords", { headers: { "x-admin-session": token }, ip: nextIp() }),
        env,
      );
      expect(response.status).toBe(403);
      expect(await readJson(response)).toEqual({ error: ADMIN_REQUIRED_MESSAGE });
    }

    const passwordOnly = await worker.fetch(
      workerRequest("/api/admin/passwords", { headers: { "x-auth-password": ADMIN_PASSWORD }, ip: nextIp() }),
      env,
    );
    expect(passwordOnly.status).toBe(403);
    expect(await readJson(passwordOnly)).toEqual({ error: ADMIN_REQUIRED_MESSAGE });
  });

  it("accepts a session until expires_at (exclusive) and rejects it at the exact second of expiry", async () => {
    const start = new Date("2026-04-01T00:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);

    const login = await adminLogin();
    expect(login.status).toBe(200);
    const token = (await readJson(login)).adminToken as string;
    const expiresAt = Math.floor(start.getTime() / 1000) + ADMIN_SESSION_TTL_SECONDS;
    expect(
      harness.get<{ expires_at: number }>("SELECT expires_at FROM admin_sessions WHERE account_id = ?", "admin-master")?.expires_at,
    ).toBe(expiresAt);

    vi.setSystemTime(new Date((expiresAt - 1) * 1000));
    const valid = await worker.fetch(
      workerRequest("/api/admin/system-stats", { headers: { "x-admin-session": token }, ip: nextIp() }),
      env,
    );
    expect(valid.status).toBe(200);

    // The lookup is "expires_at > now", so the expiry second itself is invalid.
    vi.setSystemTime(new Date(expiresAt * 1000));
    const expired = await worker.fetch(
      workerRequest("/api/admin/system-stats", { headers: { "x-admin-session": token }, ip: nextIp() }),
      env,
    );
    expect(expired.status).toBe(403);
    expect(await readJson(expired)).toEqual({ error: ADMIN_REQUIRED_MESSAGE });
  });

  it("logout revokes the session idempotently and is anonymous-safe", async () => {
    const token = await adminSessionToken(env);
    const logout = await worker.fetch(
      workerRequest("/api/auth/logout", { method: "POST", headers: { "x-admin-session": token }, ip: nextIp() }),
      env,
    );
    expect(logout.status).toBe(200);
    expect(await readJson(logout)).toEqual({ ok: true });

    const afterLogout = await worker.fetch(
      workerRequest("/api/admin/passwords", { headers: { "x-admin-session": token }, ip: nextIp() }),
      env,
    );
    expect(afterLogout.status).toBe(403);

    const again = await worker.fetch(
      workerRequest("/api/auth/logout", { method: "POST", headers: { "x-admin-session": token }, ip: nextIp() }),
      env,
    );
    expect(again.status).toBe(200);
    expect(await readJson(again)).toEqual({ ok: true });

    const anonymous = await worker.fetch(
      workerRequest("/api/auth/logout", { method: "POST", ip: nextIp() }),
      env,
    );
    expect(anonymous.status).toBe(200);
  });

  it("deactivating the administrator account invalidates the live session and the master credential", async () => {
    const adminHash = await hashPassword("second-admin-password-2026");
    seedUser(harness, { id: "admin-2", passwordHash: adminHash, role: "admin" });
    const token = await adminSessionToken(env, "admin-2");
    const ok = await worker.fetch(
      workerRequest("/api/admin/passwords", { headers: { "x-admin-session": token }, ip: nextIp() }),
      env,
    );
    expect(ok.status).toBe(200);

    harness.run("UPDATE access_passwords SET is_active = 0 WHERE id = ?", "admin-2");
    const revoked = await worker.fetch(
      workerRequest("/api/admin/passwords", { headers: { "x-admin-session": token }, ip: nextIp() }),
      env,
    );
    expect(revoked.status).toBe(403);
    expect(await readJson(revoked)).toEqual({ error: ADMIN_REQUIRED_MESSAGE });
  });
});

describe("/api/auth/verify: generic answers, never a password oracle", () => {
  it("returns the exact user payload for a valid user password", async () => {
    const response = await verify(USER_PASSWORD);
    expect(response.status).toBe(200);
    const body = await readJson(response);
    expect(Object.keys(body).sort()).toEqual(["id", "maxIndices", "maxStocks", "name", "ok", "role"]);
    expect(body).toMatchObject({ ok: true, role: "user", id: USER_ID, maxStocks: null, maxIndices: null });
  });

  it("gives the identical 401 envelope for wrong, empty, inactive and administrator passwords", async () => {
    const inactiveHash = await hashPassword("inactive-user-password-2026");
    seedUser(harness, { id: "user-inactive", passwordHash: inactiveHash, role: "user", isActive: false });

    for (const password of ["wrong-password", "", ADMIN_PASSWORD, "inactive-user-password-2026"]) {
      const response = await verify(password);
      expect(response.status, JSON.stringify(password)).toBe(401);
      const body = await readJson(response);
      expect(Object.keys(body).sort()).toEqual(["error", "ok"]);
      expect(body).toEqual({ ok: false, error: INCORRECT_PASSWORD_MESSAGE });
    }
  });

  it("rate limits the verify endpoint per IP and keeps the {ok:false,error} envelope on 429", async () => {
    const ip = "192.0.2.240";
    for (let i = 0; i < 10; i += 1) {
      const response = await verify("wrong-" + i, ip);
      expect(response.status).toBe(401);
    }
    const limited = await verify("wrong-final", ip);
    expect(limited.status).toBe(429);
    const body = await readJson(limited);
    expect(Object.keys(body).sort()).toEqual(["error", "ok"]);
    expect(body).toEqual({ ok: false, error: AUTH_RATE_LIMIT_ERROR_MESSAGE });

    // Another client's bucket is untouched.
    const other = await verify(USER_PASSWORD, "192.0.2.241");
    expect(other.status).toBe(200);
  });
});

describe("outage handling", () => {
  it("answers 503 (not 401/403) when the credential store cannot be read", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const brokenEnv = createIntegrationEnv(harness, {
        DB: {
          prepare: (sql: string) => {
            if (sql.includes("FROM access_passwords") || sql.includes("FROM admin_sessions")) {
              throw new Error("D1_ERROR: database unavailable");
            }
            return harness.d1.prepare(sql);
          },
          batch: harness.d1.batch,
        },
      });

      const verifyResponse = await worker.fetch(
        workerRequest("/api/auth/verify", { method: "POST", body: { password: USER_PASSWORD }, ip: nextIp() }),
        brokenEnv,
      );
      expect(verifyResponse.status).toBe(503);
      const verifyBody = await readJson(verifyResponse);
      expect(Object.keys(verifyBody).sort()).toEqual(["error", "ok"]);
      expect(verifyBody).toEqual({ ok: false, error: AUTH_SERVICE_UNAVAILABLE_MESSAGE });

      const session = await adminSessionToken(env);
      const adminResponse = await worker.fetch(
        workerRequest("/api/admin/passwords", { headers: { "x-admin-session": session }, ip: nextIp() }),
        brokenEnv,
      );
      const adminRaw = await adminResponse.text();
      expect(adminResponse.status).toBe(503);
      expect(JSON.parse(adminRaw)).toEqual({ error: AUTH_SERVICE_UNAVAILABLE_MESSAGE });
      expect(adminRaw).not.toContain("D1_ERROR");
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("per-IP request limiter boundary", () => {
  it("admits exactly 60 requests per window per IP+endpoint and 429s the 61st", async () => {
    const ip = "192.0.2.250";
    // Validate-before-write cheap payload: valid JSON object with an invalid id.
    const body = { id: "bad id!", basket: [] };
    for (let i = 0; i < 60; i += 1) {
      const response = await worker.fetch(
        workerRequest("/api/indices", { method: "POST", body, ip }),
        env,
      );
      expect(response.status, "request " + (i + 1)).toBe(400);
    }
    const limited = await worker.fetch(workerRequest("/api/indices", { method: "POST", body, ip }), env);
    expect(limited.status).toBe(429);
    expect(await readJson(limited)).toEqual({ error: RATE_LIMIT_ERROR_MESSAGE });

    const row = harness.get<{ request_count: number }>(
      "SELECT request_count FROM rate_limits WHERE ip = ? AND endpoint = ?",
      ip,
      "indices",
    );
    expect(row?.request_count).toBe(60);

    const otherIp = await worker.fetch(
      workerRequest("/api/indices", { method: "POST", body, ip: "192.0.2.251" }),
      env,
    );
    expect(otherIp.status).toBe(400);
  });
});
