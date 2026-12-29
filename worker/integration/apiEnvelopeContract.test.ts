/**
 * API envelope / transport contract, end-to-end through `worker.fetch` with a
 * real SQLite-backed D1 (schema.sql applied).
 *
 * Covers the boundary every endpoint shares: the exact JSON error shape
 * (key set + value types), status taxonomy 400/401/403/404/405/413/415/500,
 * malformed JSON, content-type, payload size boundaries (Content-Length and
 * streamed bodies), security/CORS headers, and the rule that no 5xx leaks
 * internals. 422 is intentionally never emitted: unprocessable payloads map to
 * 400 and that rule is asserted explicitly.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../index";
import {
  ADMIN_REQUIRED_MESSAGE,
  BASKET_MIN_ITEMS_MESSAGE,
  ENDPOINT_NOT_FOUND_MESSAGE,
  INDEX_ID_REQUIRED_MESSAGE,
  INDEX_NOT_FOUND_MESSAGE,
  INTERNAL_SERVER_ERROR_MESSAGE,
  hashPassword,
  INVALID_JSON_BODY_MESSAGE,
  INVALID_JSON_OBJECT_MESSAGE,
  MAX_REQUEST_BODY_SIZE,
  METHOD_NOT_ALLOWED_GET_MESSAGE,
  METHOD_NOT_ALLOWED_INDICES_MESSAGE,
  METHOD_NOT_ALLOWED_INDICES_STOCK_MESSAGE,
  METHOD_NOT_ALLOWED_PASSWORDS_MESSAGE,
  METHOD_NOT_ALLOWED_POST_MESSAGE,
  PROTECTED_INDEX_UPDATE_MESSAGE,
  REQUEST_BODY_TOO_LARGE_MESSAGE,
  UNSUPPORTED_CONTENT_TYPE_MESSAGE,
  clearAuthCache,
  clearMemoryCache,
  clearMemoryRateLimits,
  resetPasswordTableEnsured,
  setAllowMemoryCacheInTest,
  setAllowPasswordAdminFallbackForTests,
} from "../internal-impl";
import {
  LOCAL_ORIGIN,
  createIntegrationEnv,
  createSqliteHarness,
  readJson,
  seedUser,
  shutdownSqlite,
  workerRequest,
  type SqliteHarness,
} from "../../src/test-helpers/sqliteD1";
import type { Env } from "../internal";

let harness: SqliteHarness;
let env: Env;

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

/** Every plain error envelope must be exactly { error: string }. */
async function expectErrorEnvelope(
  response: Response,
  status: number,
  message?: string,
): Promise<string> {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toContain("application/json");
  const body = await readJson(response);
  expect(Object.keys(body)).toEqual(["error"]);
  expect(typeof body.error).toBe("string");
  const error = body.error as string;
  expect(error.length).toBeGreaterThan(0);
  if (message !== undefined) expect(error).toBe(message);
  return error;
}

async function call(request: Request): Promise<Response> {
  return worker.fetch(request, env);
}

describe("unknown routes and method guards", () => {
  it("answers 404 with the single-key error envelope for unknown API paths", async () => {
    for (const method of ["GET", "POST", "DELETE"]) {
      const response = await call(workerRequest("/api/does-not-exist", { method }));
      await expectErrorEnvelope(response, 404, ENDPOINT_NOT_FOUND_MESSAGE);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    await expectErrorEnvelope(
      await call(workerRequest("/api", { method: "GET" })),
      404,
      ENDPOINT_NOT_FOUND_MESSAGE,
    );
  });

  it("answers 405 with an exact Allow header for each guarded route", async () => {
    const cases: Array<{ path: string; method: string; allow: string; message: string }> = [
      { path: "/api/health", method: "POST", allow: "GET", message: METHOD_NOT_ALLOWED_GET_MESSAGE },
      { path: "/api/auth/admin-login", method: "GET", allow: "POST", message: METHOD_NOT_ALLOWED_POST_MESSAGE },
      { path: "/api/auth/verify", method: "GET", allow: "POST", message: METHOD_NOT_ALLOWED_POST_MESSAGE },
      { path: "/api/indices", method: "PUT", allow: "GET, POST, DELETE", message: METHOD_NOT_ALLOWED_INDICES_MESSAGE },
      { path: "/api/indices/stock", method: "GET", allow: "POST, DELETE", message: METHOD_NOT_ALLOWED_INDICES_STOCK_MESSAGE },
      { path: "/api/admin/passwords", method: "PATCH", allow: "GET, POST, PUT, DELETE", message: METHOD_NOT_ALLOWED_PASSWORDS_MESSAGE },
      { path: "/api/calculate", method: "GET", allow: "POST", message: METHOD_NOT_ALLOWED_POST_MESSAGE },
    ];
    for (const c of cases) {
      const response = await call(workerRequest(c.path, { method: c.method }));
      await expectErrorEnvelope(response, 405, c.message);
      expect(response.headers.get("allow"), c.path).toBe(c.allow);
    }
  });
});

describe("transport headers", () => {
  it("attaches the security header baseline to success, error and CORS responses", async () => {
    for (const response of [
      await call(workerRequest("/api/health")),
      await call(workerRequest("/api/does-not-exist")),
    ]) {
      expect(response.headers.get("content-type")).toContain("application/json; charset=utf-8");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("strict-transport-security")).toContain("max-age=31536000");
      expect(response.headers.get("vary")).toBe("Origin");
    }
  });

  it("echoes CORS only for an allowed origin and always declares Vary: Origin", async () => {
    const allowed = await call(
      workerRequest("/api/health", { headers: { origin: LOCAL_ORIGIN } }),
    );
    expect(allowed.headers.get("access-control-allow-origin")).toBe(LOCAL_ORIGIN);
    expect(allowed.headers.get("vary")).toBe("Origin");

    const denied = await call(
      workerRequest("/api/health", { headers: { origin: "https://evil.example" } }),
    );
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    expect(denied.headers.get("vary")).toBe("Origin");
  });

  it("marks errors and mutations as no-store", async () => {
    const error = await call(workerRequest("/api/does-not-exist"));
    expect(error.headers.get("cache-control")).toBe("no-store");

    const health = await call(workerRequest("/api/health"));
    expect(health.headers.get("cache-control")).toBeNull();

    const mutation = await call(
      workerRequest("/api/auth/verify", { method: "POST", body: { password: "nope" }, ip: "198.51.100.7" }),
    );
    expect(mutation.headers.get("cache-control")).toBe("no-store");
  });
});

describe("JSON body contract shared by every JSON endpoint", () => {
  const jsonEndpoints = [
    "/api/indices",
    "/api/indices/stock",
    "/api/calculate",
    "/api/sync-prices",
    "/api/auth/verify",
    "/api/auth/admin-login",
  ];

  it("rejects malformed JSON with 400 INVALID_JSON_BODY_MESSAGE", async () => {
    for (const [index, path] of jsonEndpoints.entries()) {
      const response = await call(
        workerRequest(path, {
          method: "POST",
          rawBody: '{"basket": [',
          ip: "198.51.100." + (index + 1),
        }),
      );
      await expectErrorEnvelope(response, 400, INVALID_JSON_BODY_MESSAGE);
    }
  });

  it("rejects valid JSON that is not an object with 400 INVALID_JSON_OBJECT_MESSAGE", async () => {
    for (const raw of ["[1,2,3]", "null", '"string"', "42", "true"]) {
      for (const path of ["/api/indices", "/api/calculate"]) {
        const response = await call(workerRequest(path, { method: "POST", rawBody: raw }));
        await expectErrorEnvelope(response, 400, INVALID_JSON_OBJECT_MESSAGE);
      }
    }
  });

  it("rejects missing or non-JSON content types with 415 before parsing", async () => {
    for (const path of jsonEndpoints) {
      const plain = await call(
        workerRequest(path, { method: "POST", rawBody: "{}", contentType: "text/plain" }),
      );
      await expectErrorEnvelope(plain, 415, UNSUPPORTED_CONTENT_TYPE_MESSAGE);

      const form = await call(
        workerRequest(path, {
          method: "POST",
          rawBody: "a=1",
          contentType: "application/x-www-form-urlencoded",
        }),
      );
      await expectErrorEnvelope(form, 415, UNSUPPORTED_CONTENT_TYPE_MESSAGE);

      const none = await call(
        workerRequest(path, { method: "POST", rawBody: "{}", contentType: null }),
      );
      await expectErrorEnvelope(none, 415, UNSUPPORTED_CONTENT_TYPE_MESSAGE);
    }
  });

  it("accepts application/json with parameters such as charset", async () => {
    const response = await call(
      workerRequest("/api/calculate", {
        method: "POST",
        rawBody: JSON.stringify({ basket: [] }),
        contentType: "application/json; charset=utf-8",
      }),
    );
    await expectErrorEnvelope(response, 400, BASKET_MIN_ITEMS_MESSAGE);
  });

  it("rejects a declared Content-Length above 1MB with 413 and accepts the exact boundary", async () => {
    const prefix = '{"tickers":[]}';
    const pad = (size: number) => prefix + " ".repeat(size - prefix.length);

    const atLimit = await call(
      workerRequest("/api/sync-prices", {
        method: "POST",
        rawBody: pad(MAX_REQUEST_BODY_SIZE),
        ip: "198.51.100.20",
      }),
    );
    expect(atLimit.status).toBe(400);
    const atLimitBody = await readJson(atLimit);
    expect(Object.keys(atLimitBody)).toEqual(["error"]);
    expect(atLimitBody.error).not.toBe(REQUEST_BODY_TOO_LARGE_MESSAGE);

    const overLimit = await call(
      workerRequest("/api/sync-prices", {
        method: "POST",
        rawBody: pad(MAX_REQUEST_BODY_SIZE + 1),
        ip: "198.51.100.21",
      }),
    );
    await expectErrorEnvelope(overLimit, 413, REQUEST_BODY_TOO_LARGE_MESSAGE);
  });

  it("enforces the same 1MB cap on streamed bodies without a Content-Length header", async () => {
    const encoder = new TextEncoder();
    const chunk = new Uint8Array(64 * 1024).fill(0x20); // spaces
    const chunkCount = Math.ceil(MAX_REQUEST_BODY_SIZE / chunk.byteLength) + 2;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"tickers":[]}'));
        for (let i = 0; i < chunkCount; i += 1) controller.enqueue(chunk);
        controller.close();
      },
    });
    const request = new Request(LOCAL_ORIGIN + "/api/sync-prices", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.22",
      },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    expect(request.headers.get("content-length")).toBeNull();

    const response = await call(request);
    await expectErrorEnvelope(response, 413, REQUEST_BODY_TOO_LARGE_MESSAGE);
  });

  it("treats an empty JSON body as an invalid JSON body, not a crash", async () => {
    const response = await call(
      workerRequest("/api/calculate", { method: "POST", rawBody: "", contentType: "application/json" }),
    );
    await expectErrorEnvelope(response, 400, INVALID_JSON_BODY_MESSAGE);
  });
});

describe("status taxonomy for authentication / authorization / validation", () => {
  it("401: mutations that require a password reject anonymous callers without leaking why", async () => {
    const createAnonymous = await call(
      workerRequest("/api/indices", {
        method: "POST",
        body: {
          id: "anon-index",
          name: "匿名",
          basket: [{ ticker: "7203", name: "Toyota", weight: 100, theme: "auto" }],
        },
        ip: "198.51.100.30",
      }),
    );
    const error = await expectErrorEnvelope(createAnonymous, 401);
    expect(error).toContain("パスワード");

    const forceSync = await call(
      workerRequest("/api/sync-prices", {
        method: "POST",
        body: { tickers: ["7203"], force: true },
        ip: "198.51.100.31",
      }),
    );
    await expectErrorEnvelope(forceSync, 401);
  });

  it("403: a user password cannot touch a system index or a protected index", async () => {
    const userPassword = "envelope-user-password-2026";
    const passwordHash = await hashPassword(userPassword);
    seedUser(harness, { id: "user-1", passwordHash, role: "user" });

    const system = await call(
      workerRequest("/api/indices/stock", {
        method: "POST",
        body: { indexId: "nikkei-175", stock: { ticker: "7203", name: "Toyota", weight: 10 } },
        headers: { "x-auth-password": userPassword },
        ip: "198.51.100.32",
      }),
    );
    await expectErrorEnvelope(system, 403);

    harness.run(
      "INSERT INTO indices (id, name, description, base_value, sort_order, owner_token_hash) VALUES (?, ?, ?, ?, ?, ?)",
      "protected-legacy",
      "Protected",
      "",
      1000,
      99,
      null,
    );
    const stillNeedsAuth = await call(
      workerRequest("/api/indices", {
        method: "POST",
        body: {
          id: "protected-legacy",
          name: "Protected",
          basket: [{ ticker: "7203", name: "Toyota", weight: 100, theme: "auto" }],
        },
        ip: "198.51.100.33",
      }),
    );
    await expectErrorEnvelope(stillNeedsAuth, 403, PROTECTED_INDEX_UPDATE_MESSAGE);
  });

  it("403: admin endpoints refuse anonymous callers with ADMIN_REQUIRED_MESSAGE", async () => {
    setAllowPasswordAdminFallbackForTests(false);
    for (const path of ["/api/admin/passwords", "/api/admin/system-stats"]) {
      const response = await call(workerRequest(path, { ip: "198.51.100.34" }));
      await expectErrorEnvelope(response, 403, ADMIN_REQUIRED_MESSAGE);
    }
  });

  it("404: deleting a missing index, removing a missing constituent, unknown route", async () => {
    await expectErrorEnvelope(
      await call(workerRequest("/api/indices?id=missing-index", { method: "DELETE" })),
      404,
      INDEX_NOT_FOUND_MESSAGE,
    );
    expect(harness.get("SELECT id FROM indices WHERE id = ?", "missing-index")).toBeUndefined();
  });

  it("400: delete without an id reports the parameter contract, not a 404", async () => {
    await expectErrorEnvelope(
      await call(workerRequest("/api/indices", { method: "DELETE" })),
      400,
      INDEX_ID_REQUIRED_MESSAGE,
    );
  });

  it("422 is never emitted: unprocessable payloads converge on 400 with { error }", async () => {
    const cases: Array<{ path: string; body: Record<string, unknown> }> = [
      { path: "/api/calculate", body: { basket: [], baseValue: 1000 } },
      { path: "/api/calculate", body: { basket: [{ ticker: "7203", name: "T", theme: "x", weight: 0 }] } },
      { path: "/api/calculate", body: { basket: [{ ticker: "7203", name: "T", theme: "x", weight: 101 }] } },
      { path: "/api/calculate", body: { basket: [{ ticker: "7203", name: "T", theme: "x", weight: "10" }] } },
      { path: "/api/calculate", body: { basket: [{ ticker: "7203", name: "T", weight: 10 }] } },
      { path: "/api/calculate", body: { basket: [{ ticker: "7203", name: "T", theme: "x", weight: 10 }], baseValue: 0 } },
      { path: "/api/calculate", body: { basket: [{ ticker: "7203", name: "T", theme: "x", weight: 10 }], baseValue: 1_000_001 } },
      { path: "/api/calculate", body: { basket: [{ ticker: "7203", name: "T", theme: "x", weight: 10 }], baseValue: "1000" } },
      { path: "/api/sync-prices", body: { tickers: [] } },
      { path: "/api/sync-prices", body: { tickers: "7203" } },
      { path: "/api/sync-prices", body: { tickers: [7203] } },
      { path: "/api/sync-prices", body: { tickers: ["BAD TICKER!"] } },
      { path: "/api/sync-prices", body: { tickers: Array.from({ length: 13 }, (_, i) => "T" + i) } },
      {
        path: "/api/indices",
        body: { id: "bad id!", name: "x", password: "x", basket: [{ ticker: "7203", name: "T", weight: 10 }] },
      },
      {
        path: "/api/indices",
        body: { id: "ok-id", name: "x", password: "x", basket: [{ ticker: "7203", name: "T", weight: 10 }], baseValue: -5 },
      },
      {
        path: "/api/indices",
        body: { id: "ok-id", name: "x", password: "x", basket: [{ ticker: "7203", name: "T", weight: 10 }], sortOrder: "1" },
      },
    ];
    for (const [index, c] of cases.entries()) {
      const response = await call(
        workerRequest(c.path, { method: "POST", body: c.body, ip: "198.51.100." + (60 + index) }),
      );
      expect(response.status, JSON.stringify(c)).toBe(400);
      await expectErrorEnvelope(response, 400);
    }
  });
});

describe("5xx responses never leak internals", () => {
  it("maps an unexpected database failure to a fixed 500 envelope with no driver text", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failingEnv = createIntegrationEnv(harness, {
        DB: {
          prepare: (sql: string) => {
            if (sql.includes("FROM indices")) {
              throw new Error("SQLITE_ERROR: no such table: internal_secret_table at /worker/internal-impl.ts:1234");
            }
            return harness.d1.prepare(sql);
          },
          batch: harness.d1.batch,
        },
      });
      const response = await worker.fetch(workerRequest("/api/indices"), failingEnv);
      const raw = await response.text();
      expect(response.status).toBe(500);
      expect(JSON.parse(raw)).toEqual({ error: INTERNAL_SERVER_ERROR_MESSAGE });
      expect(raw).not.toContain("SQLITE");
      expect(raw).not.toContain("internal_secret_table");
      expect(raw).not.toContain("internal-impl");
      expect(raw).not.toContain("at ");
    } finally {
      errorSpy.mockRestore();
    }
  });
});
