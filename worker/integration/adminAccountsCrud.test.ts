/**
 * Admin account management (/api/admin/passwords) end-to-end against real SQL:
 * 201 create contract (no plaintext echo), validation boundaries, collision
 * rules, 404 on missing accounts, 403 protections for the master account,
 * session revocation on role/active/password change, and the cascading
 * cleanup that deletes an account's admin sessions and owner-token material.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../index";
import {
  ACCOUNT_NOT_FOUND_MESSAGE,
  ADMIN_REQUIRED_MESSAGE,
  INVALID_PASSWORD_ID_MESSAGE,
  INVALID_PASSWORD_LENGTH_MESSAGE,
  INVALID_USER_LABEL_MESSAGE,
  MAX_INDICES_RANGE_MESSAGE,
  MAX_STOCKS_RANGE_MESSAGE,
  MISSING_PASSWORD_ID_MESSAGE,
  PROTECTED_INDEX_UPDATE_MESSAGE,
  clearAuthCache,
  clearMemoryCache,
  clearMemoryRateLimits,
  hashPassword,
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

const EXPLICIT_TOKEN = "K".repeat(48);

let harness: SqliteHarness;
let env: Env;
let ipCounter = 0;

function nextIp(): string {
  ipCounter += 1;
  return "203.0.113." + (100 + ipCounter);
}

beforeEach(async () => {
  clearAuthCache();
  clearMemoryCache();
  clearMemoryRateLimits();
  resetPasswordTableEnsured();
  setAllowPasswordAdminFallbackForTests(null);
  setAllowMemoryCacheInTest(false);
  harness = await createSqliteHarness();
  env = createIntegrationEnv(harness);
});

afterEach(() => {
  harness.close();
});

afterAll(() => {
  shutdownSqlite();
});

async function adminRequest(
  path: string,
  init: { method?: string; body?: unknown; session?: string } = {},
): Promise<Response> {
  const session = init.session ?? (await adminSessionToken(env));
  return worker.fetch(
    workerRequest(path, {
      method: init.method ?? "GET",
      body: init.body,
      headers: { "x-admin-session": session },
      ip: nextIp(),
    }),
    env,
  );
}

async function createAccount(
  body: Record<string, unknown>,
): Promise<{ response: Response; payload: Record<string, unknown> }> {
  const response = await adminRequest("/api/admin/passwords", { method: "POST", body });
  return { response, payload: await readJson(response) };
}

describe("create account (201) contract", () => {
  it("creates a user account with an exact response shape, hashes the password and never echoes it", async () => {
    const password = "alice-account-password-2026";
    const response = await adminRequest("/api/admin/passwords", {
      method: "POST",
      body: { name: "  Alice  ", password, maxStocks: 5, maxIndices: 3, role: "user" },
    });
    expect(response.status).toBe(201);
    const raw = await response.clone().text();
    expect(raw).not.toContain(password);
    const body = await readJson(response);
    expect(Object.keys(body).sort()).toEqual(["ok", "password"]);
    expect(body.ok).toBe(true);
    const account = body.password as Record<string, unknown>;
    expect(Object.keys(account).sort()).toEqual([
      "created_at",
      "id",
      "is_active",
      "max_indices",
      "max_stocks",
      "name",
      "role",
    ]);
    expect(account).toMatchObject({ name: "Alice", role: "user", max_stocks: 5, max_indices: 3, is_active: 1 });
    expect(typeof account.id).toBe("string");
    expect(account.id).toMatch(/^pwd-/);
    const id = account.id as string;

    const row = harness.get<{ password_hash: string; role: string; is_active: number; max_stocks: number; max_indices: number }>(
      "SELECT password_hash, role, is_active, max_stocks, max_indices FROM access_passwords WHERE id = ?",
      id,
    );
    expect(row?.password_hash).not.toBe(password);
    expect(row?.password_hash).toMatch(/^pbkdf2-sha256\$/);
    expect(row).toMatchObject({ role: "user", is_active: 1, max_stocks: 5, max_indices: 3 });

    const verify = await worker.fetch(
      workerRequest("/api/auth/verify", { method: "POST", body: { password }, ip: nextIp() }),
      env,
    );
    expect(verify.status).toBe(200);
    expect(await readJson(verify)).toEqual({
      ok: true,
      role: "user",
      name: "Alice",
      maxStocks: 5,
      maxIndices: 3,
      id,
    });
  });

  it("rejects every validation boundary with 400 and a single-key error envelope", async () => {
    const cases: Array<{ body: Record<string, unknown>; message?: string }> = [
      { body: { name: "", password: "long-enough-password" }, message: INVALID_USER_LABEL_MESSAGE },
      { body: { name: "x".repeat(101), password: "long-enough-password" }, message: INVALID_USER_LABEL_MESSAGE },
      { body: { password: "long-enough-password" }, message: INVALID_USER_LABEL_MESSAGE },
      { body: { name: "Bob", password: "1234567" }, message: INVALID_PASSWORD_LENGTH_MESSAGE },
      { body: { name: "Bob", password: "x".repeat(101) }, message: INVALID_PASSWORD_LENGTH_MESSAGE },
      { body: { name: "Bob", password: "long-enough-password", maxStocks: 501 }, message: MAX_STOCKS_RANGE_MESSAGE },
      { body: { name: "Bob", password: "long-enough-password", maxStocks: 1.5 }, message: MAX_STOCKS_RANGE_MESSAGE },
      { body: { name: "Bob", password: "long-enough-password", maxStocks: -1 }, message: MAX_STOCKS_RANGE_MESSAGE },
      { body: { name: "Bob", password: "long-enough-password", maxStocks: "abc" }, message: MAX_STOCKS_RANGE_MESSAGE },
      { body: { name: "Bob", password: "long-enough-password", maxStocks: true }, message: MAX_STOCKS_RANGE_MESSAGE },
      { body: { name: "Bob", password: "long-enough-password", maxIndices: 101 }, message: MAX_INDICES_RANGE_MESSAGE },
      { body: { name: "Bob", password: "long-enough-password", maxIndices: -1 }, message: MAX_INDICES_RANGE_MESSAGE },
      { body: { name: "Bob", password: "long-enough-password", maxIndices: "abc" }, message: MAX_INDICES_RANGE_MESSAGE },
    ];
    for (const c of cases) {
      const { response, payload } = await createAccount(c.body);
      expect(response.status, JSON.stringify(c.body)).toBe(400);
      expect(Object.keys(payload)).toEqual(["error"]);
      expect(typeof payload.error).toBe("string");
      if (c.message !== undefined) expect(payload.error).toBe(c.message);
    }
    // Only the accounts that existed before this test remain.
    expect(harness.all("SELECT id FROM access_passwords")).toEqual([]);
  });

  it("treats 0 / \"0\" limits as unlimited (null) and accepts numeric-string limits", async () => {
    const { response, payload } = await createAccount({
      name: "Unlimited",
      password: "unlimited-account-password-2026",
      maxStocks: 0,
      maxIndices: "0",
    });
    expect(response.status).toBe(201);
    expect(payload.password).toMatchObject({ max_stocks: null, max_indices: null });

    const strings = await createAccount({
      name: "String Limits",
      password: "string-limits-password-2026",
      maxStocks: "7",
      maxIndices: "2",
    });
    expect(strings.response.status).toBe(201);
    expect(strings.payload.password).toMatchObject({ max_stocks: 7, max_indices: 2 });
  });

  it("rejects passwords that collide with the master admin or another admin account", async () => {
    const withMasterPassword = await createAccount({ name: "Collides", password: ADMIN_PASSWORD });
    expect(withMasterPassword.response.status).toBe(400);
    expect(Object.keys(withMasterPassword.payload)).toEqual(["error"]);

    const createdAdmin = await createAccount({
      name: "Second Admin",
      password: "second-admin-password-2026",
      role: "admin",
    });
    expect(createdAdmin.response.status).toBe(201);

    const collidesWithAdmin = await createAccount({
      name: "User With Admin Password",
      password: "second-admin-password-2026",
    });
    expect(collidesWithAdmin.response.status).toBe(400);
    expect(Object.keys(collidesWithAdmin.payload)).toEqual(["error"]);
    expect((collidesWithAdmin.payload as { error: string }).error).toContain("パスワード");
  });
});

describe("update account (PUT)", () => {
  it("400s contract violations, 404s a missing account, and applies name/password/limit updates", async () => {
    const created = await createAccount({ name: "Bob", password: "bob-initial-password-2026", maxStocks: 10 });
    const id = ((created.payload.password as Record<string, unknown>).id) as string;

    const missingId = await adminRequest("/api/admin/passwords", {
      method: "PUT",
      body: { name: "No Id" },
    });
    expect(missingId.status).toBe(400);
    expect(await readJson(missingId)).toEqual({ error: INVALID_PASSWORD_ID_MESSAGE });

    const nothingToUpdate = await adminRequest("/api/admin/passwords", {
      method: "PUT",
      body: { id },
    });
    expect(nothingToUpdate.status).toBe(400);
    expect(Object.keys(await readJson(nothingToUpdate))).toEqual(["error"]);

    const unknown = await adminRequest("/api/admin/passwords", {
      method: "PUT",
      body: { id: "pwd-does-not-exist", name: "Ghost" },
    });
    expect(unknown.status).toBe(404);
    expect(await readJson(unknown)).toEqual({ error: ACCOUNT_NOT_FOUND_MESSAGE });

    const invalidRole = await adminRequest("/api/admin/passwords", {
      method: "PUT",
      body: { id, role: "superuser" },
    });
    expect(invalidRole.status).toBe(400);
    expect(Object.keys(await readJson(invalidRole))).toEqual(["error"]);

    const invalidFlag = await adminRequest("/api/admin/passwords", {
      method: "PUT",
      body: { id, isActive: {} },
    });
    expect(invalidFlag.status).toBe(400);
    expect(Object.keys(await readJson(invalidFlag))).toEqual(["error"]);

    const updated = await adminRequest("/api/admin/passwords", {
      method: "PUT",
      body: { id, name: "Robert", password: "bob-rotated-password-2026", maxStocks: null, isActive: true },
    });
    expect(updated.status).toBe(200);
    expect(await readJson(updated)).toEqual({ ok: true });

    const oldPassword = await worker.fetch(
      workerRequest("/api/auth/verify", { method: "POST", body: { password: "bob-initial-password-2026" }, ip: nextIp() }),
      env,
    );
    expect(oldPassword.status).toBe(401);
    const newPassword = await worker.fetch(
      workerRequest("/api/auth/verify", { method: "POST", body: { password: "bob-rotated-password-2026" }, ip: nextIp() }),
      env,
    );
    expect(newPassword.status).toBe(200);
    expect((await readJson(newPassword)).name).toBe("Robert");
    expect(harness.get<{ max_stocks: number | null }>("SELECT max_stocks FROM access_passwords WHERE id = ?", id)?.max_stocks).toBeNull();
  });

  it("deactivation via the snake_case alias blocks login and an admin session is revoked on role change", async () => {
    const adminHash = await hashPassword("admin2-password-2026");
    seedUser(harness, { id: "admin-2", name: "Admin Two", passwordHash: adminHash, role: "admin" });
    const session = await adminSessionToken(env, "admin-2");
    const usable = await worker.fetch(
      workerRequest("/api/admin/passwords", { headers: { "x-admin-session": session }, ip: nextIp() }),
      env,
    );
    expect(usable.status).toBe(200);

    const demoted = await adminRequest("/api/admin/passwords", {
      method: "PUT",
      body: { id: "admin-2", role: "user" },
    });
    expect(demoted.status).toBe(200);
    const afterDemotion = await worker.fetch(
      workerRequest("/api/admin/passwords", { headers: { "x-admin-session": session }, ip: nextIp() }),
      env,
    );
    expect(afterDemotion.status).toBe(403);
    expect(await readJson(afterDemotion)).toEqual({ error: ADMIN_REQUIRED_MESSAGE });

    const userHash = await hashPassword("carol-password-2026");
    seedUser(harness, { id: "user-carol", name: "Carol", passwordHash: userHash, role: "user" });
    const deactivated = await adminRequest("/api/admin/passwords", {
      method: "PUT",
      body: { id: "user-carol", is_active: false },
    });
    expect(deactivated.status).toBe(200);
    const login = await worker.fetch(
      workerRequest("/api/auth/verify", { method: "POST", body: { password: "carol-password-2026" }, ip: nextIp() }),
      env,
    );
    expect(login.status).toBe(401);
  });

  it("protects the master administrator from demotion and deactivation", async () => {
    for (const body of [
      { id: "admin-master", role: "user" },
      { id: "admin-master", isActive: false },
      { id: "admin-master", name: "Renamed" },
    ]) {
      const response = await adminRequest("/api/admin/passwords", { method: "PUT", body });
      expect(response.status, JSON.stringify(body)).toBe(403);
      expect(Object.keys(await readJson(response))).toEqual(["error"]);
    }
  });
});

describe("delete account and cascading cleanup", () => {
  it("400/403/404 guards for the delete contract", async () => {
    const noId = await adminRequest("/api/admin/passwords", { method: "DELETE" });
    expect(noId.status).toBe(400);
    expect(await readJson(noId)).toEqual({ error: MISSING_PASSWORD_ID_MESSAGE });

    const master = await adminRequest("/api/admin/passwords?id=admin-master", { method: "DELETE" });
    expect(master.status).toBe(403);
    expect(Object.keys(await readJson(master))).toEqual(["error"]);

    const missing = await adminRequest("/api/admin/passwords?id=pwd-no-such-account", { method: "DELETE" });
    expect(missing.status).toBe(404);
    expect(await readJson(missing)).toEqual({ error: ACCOUNT_NOT_FOUND_MESSAGE });
  });

  it("deleting an account removes its admin session and clears owner tokens on its indices atomically", async () => {
    const carolPassword = "carol-admin-password-2026";
    const carolHash = await hashPassword(carolPassword);
    seedUser(harness, { id: "admin-carol", name: "Carol", passwordHash: carolHash, role: "admin" });

    // Carol logs in through the real 2FA flow (Turnstile stubbed to success).
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("siteverify")
        ? new Response(JSON.stringify({ success: true }), { status: 200 })
        : new Response("unexpected", { status: 500 }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const login = await worker.fetch(
        workerRequest("/api/auth/admin-login", {
          method: "POST",
          body: { password: carolPassword, secretCode: ADMIN_SECRET_CODE, turnstileToken: TURNSTILE_MOCK_TOKEN },
          ip: nextIp(),
        }),
        env,
      );
      expect(login.status).toBe(200);
      const carolSession = (await readJson(login)).adminToken as string;

      // Carol creates an index with her password: creator_id = admin-carol, hash stored.
      const createdIndex = await worker.fetch(
        workerRequest("/api/indices", {
          method: "POST",
          body: {
            id: "carol-index",
            name: "Carol Index",
            password: carolPassword,
            ownerToken: EXPLICIT_TOKEN,
            basket: [{ ticker: "7203", name: "Toyota", weight: 100, theme: "auto" }],
          },
          ip: nextIp(),
        }),
        env,
      );
      expect(createdIndex.status).toBe(200);
      expect(harness.get("SELECT token_hash FROM admin_sessions WHERE account_id = ?", "admin-carol")).toBeDefined();

      const deleted = await adminRequest("/api/admin/passwords?id=admin-carol", { method: "DELETE" });
      expect(deleted.status).toBe(200);
      expect(await readJson(deleted)).toEqual({ ok: true });

      expect(harness.get("SELECT id FROM access_passwords WHERE id = ?", "admin-carol")).toBeUndefined();
      expect(harness.get("SELECT token_hash FROM admin_sessions WHERE account_id = ?", "admin-carol")).toBeUndefined();
      expect(
        harness.get<{ owner_token_hash: string | null; owner_token_issued_at: number | null; creator_id: string | null }>(
          "SELECT owner_token_hash, owner_token_issued_at, creator_id FROM indices WHERE id = ?",
          "carol-index",
        ),
      ).toEqual({ owner_token_hash: null, owner_token_issued_at: null, creator_id: null });

      // The revoked session and the deleted credentials no longer work.
      const sessionAfter = await worker.fetch(
        workerRequest("/api/admin/passwords", { headers: { "x-admin-session": carolSession }, ip: nextIp() }),
        env,
      );
      expect(sessionAfter.status).toBe(403);
      const verifyAfter = await worker.fetch(
        workerRequest("/api/auth/verify", { method: "POST", body: { password: carolPassword }, ip: nextIp() }),
        env,
      );
      expect(verifyAfter.status).toBe(401);

      // With the owner hash cleared the index is protected: a plain user write
      // is refused instead of silently becoming editable by anyone.
      await createAccount({ name: "Dave", password: "dave-password-2026" });
      const daveWrite = await worker.fetch(
        workerRequest("/api/indices", {
          method: "POST",
          body: {
            id: "carol-index",
            name: "Hijack",
            password: "dave-password-2026",
            basket: [{ ticker: "7203", name: "Toyota", weight: 100, theme: "auto" }],
          },
          ip: nextIp(),
        }),
        env,
      );
      expect(daveWrite.status).toBe(403);
      expect(await readJson(daveWrite)).toEqual({ error: PROTECTED_INDEX_UPDATE_MESSAGE });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("listing accounts", () => {
  it("lists accounts without the master row and without any password material", async () => {
    await createAccount({ name: "Eve", password: "eve-account-password-2026" });
    const response = await adminRequest("/api/admin/passwords");
    expect(response.status).toBe(200);
    const raw = await response.clone().text();
    expect(raw).not.toContain("password_hash");
    expect(raw).not.toContain("eve-account-password-2026");
    const rows = (await readJsonArray(response)) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]).sort()).toEqual([
      "created_at",
      "id",
      "is_active",
      "max_indices",
      "max_stocks",
      "name",
      "role",
      "updated_at",
    ]);
    expect(rows[0].name).toBe("Eve");
  });
});
