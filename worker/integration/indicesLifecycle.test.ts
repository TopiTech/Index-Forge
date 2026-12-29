/**
 * Index CRUD lifecycle against real SQL (schema.sql on node:sqlite via the
 * D1 adapter): create → list → add/update/remove constituents → delete, with
 * double-submit idempotency, concurrent first-create and concurrent
 * last-slot contention, mid-batch failure rollback, owner-token expiry
 * boundary, weight/size boundaries and unicode/HTML payload round-trips.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../index";
import {
  BASKET_TOTAL_WEIGHT_MESSAGE,
  CANNOT_DELETE_SYSTEM_INDEX_MESSAGE,
  INDEX_ID_FORMAT_MESSAGE,
  INDEX_ID_TICKER_REQUIRED_MESSAGE,
  INDEX_NOT_FOUND_MESSAGE,
  INDEX_UPDATE_TOKEN_MISMATCH_MESSAGE,
  INDEX_UPDATE_TOKEN_REQUIRED_MESSAGE,
  INTERNAL_SERVER_ERROR_MESSAGE,
  OWNER_TOKEN_EXPIRED_MESSAGE,
  OWNER_TOKEN_MAX_AGE_SECONDS,
  OWNER_TOKEN_PATTERN,
  clearAuthCache,
  clearMemoryCache,
  clearMemoryRateLimits,
  hashPassword,
  hashToken,
  resetPasswordTableEnsured,
  setAllowMemoryCacheInTest,
  setAllowPasswordAdminFallbackForTests,
} from "../internal-impl";
import { MAX_BASKET_ITEMS } from "../../src/lib/apiContract";
import {
  adminSessionToken,
  createIntegrationEnv,
  createSqliteHarness,
  readJson,
  readJsonArray,
  seedBasketItems,
  seedIndex,
  seedUser,
  shutdownSqlite,
  workerRequest,
  type SqliteHarness,
} from "../../src/test-helpers/sqliteD1";
import type { Env } from "../internal";

const USER_ID = "user-1";
const USER_PASSWORD = "integration-user-password-2026";
const EXPLICIT_TOKEN = "T".repeat(48);

let harness: SqliteHarness;
let env: Env;
let userPasswordHash: string;
let ipCounter = 0;

/** A distinct client IP per scenario keeps the per-IP rate buckets isolated. */
function nextIp(): string {
  ipCounter += 1;
  return "203.0.113." + ipCounter;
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
  harness = await createSqliteHarness();
  env = createIntegrationEnv(harness);
  seedUser(harness, { id: USER_ID, passwordHash: userPasswordHash, role: "user" });
});

afterEach(() => {
  vi.useRealTimers();
  harness.close();
});

afterAll(() => {
  shutdownSqlite();
});

interface BasketItemBody {
  ticker: string;
  name: string;
  weight: number;
  theme?: string;
}

function item(ticker: string, weight: number, extra: Partial<BasketItemBody> = {}): BasketItemBody {
  return { ticker, name: "Stock " + ticker, weight, theme: "theme", ...extra };
}

function createBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "life-index",
    name: "Lifecycle Index",
    description: "integration",
    baseValue: 2500,
    password: USER_PASSWORD,
    basket: [item("7203", 60, { name: "Toyota" }), item("6758", 40, { name: "Sony" })],
    ...overrides,
  };
}

async function post(path: string, body: unknown, headers: Record<string, string> = {}, ip = nextIp()) {
  return worker.fetch(workerRequest(path, { method: "POST", body, headers, ip }), env);
}

function indexRows(id: string): { id: string; name: string; base_value: number; owner_token_hash: string | null; owner_token_issued_at: number | null; creator_id: string | null }[] {
  return harness.all("SELECT id, name, base_value, owner_token_hash, owner_token_issued_at, creator_id FROM indices WHERE id = ?", id);
}

function basketRows(id: string): { ticker: string; name: string; weight: number; theme: string | null }[] {
  return harness.all("SELECT ticker, name, weight, theme FROM basket_items WHERE index_id = ? ORDER BY ticker", id);
}

describe("create and persist", () => {
  it("persists the index and its basket, mints an owner token, and lists it back", async () => {
    const response = await post(
      "/api/indices",
      createBody({ name: "  Lifecycle Index  ", description: "integration", sortOrder: 5 }),
    );
    expect(response.status).toBe(200);
    const body = await readJson(response);
    expect(Object.keys(body).sort()).toEqual(["id", "message", "ok", "ownerToken", "ownerTokenIssuedAt"]);
    expect(body.ok).toBe(true);
    expect(body.id).toBe("life-index");
    expect(typeof body.ownerToken).toBe("string");
    expect(body.ownerToken).toMatch(OWNER_TOKEN_PATTERN);
    expect(typeof body.ownerTokenIssuedAt).toBe("number");

    const rows = indexRows("life-index");
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe("Lifecycle Index");
    expect(rows[0].base_value).toBe(2500);
    expect(rows[0].owner_token_hash).toBe(await hashToken(body.ownerToken as string));
    expect(rows[0].owner_token_hash).not.toBe(body.ownerToken);
    expect(rows[0].owner_token_issued_at).toBe(body.ownerTokenIssuedAt);
    expect(rows[0].creator_id).toBe(USER_ID);

    expect(basketRows("life-index")).toEqual([
      { ticker: "6758", name: "Sony", weight: 40, theme: "theme" },
      { ticker: "7203", name: "Toyota", weight: 60, theme: "theme" },
    ]);

    const list = await worker.fetch(workerRequest("/api/indices", { ip: nextIp() }), env);
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("no-cache");
    const etag = list.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]{16}"$/);
    const listBody = (await readJsonArray(list)) as Array<Record<string, unknown>>;
    expect(listBody).toEqual([
      {
        id: "life-index",
        name: "Lifecycle Index",
        description: "integration",
        baseValue: 2500,
        sortOrder: 5,
        basket: [
          { ticker: "6758", name: "Sony", weight: 40, theme: "theme" },
          { ticker: "7203", name: "Toyota", weight: 60, theme: "theme" },
        ],
      },
    ]);

    const conditional = await worker.fetch(
      workerRequest("/api/indices", { headers: { "if-none-match": etag ?? "" }, ip: nextIp() }),
      env,
    );
    expect(conditional.status).toBe(304);
    expect(await conditional.text()).toBe("");
  });
});

describe("double-submit idempotency", () => {
  it("re-posting the same index with its owner token is an update, never a duplicate", async () => {
    const first = await post(
      "/api/indices",
      createBody({ ownerToken: EXPLICIT_TOKEN, basket: [item("7203", 60), item("6758", 40)] }),
    );
    expect(first.status).toBe(200);
    const firstBody = await readJson(first);
    expect(firstBody.ownerToken).toBe(EXPLICIT_TOKEN);
    expect(basketRows("life-index")).toHaveLength(2);

    const second = await post(
      "/api/indices",
      createBody({ ownerToken: EXPLICIT_TOKEN, basket: [item("7203", 70), item("6758", 30)] }),
    );
    expect(second.status).toBe(200);
    const secondBody = await readJson(second);
    expect(secondBody.ownerToken).toBe(EXPLICIT_TOKEN);
    expect(secondBody.ownerTokenIssuedAt).toBe(firstBody.ownerTokenIssuedAt);
    expect(indexRows("life-index")).toHaveLength(1);
    expect(basketRows("life-index")).toEqual([
      { ticker: "6758", name: "Stock 6758", weight: 30, theme: "theme" },
      { ticker: "7203", name: "Stock 7203", weight: 70, theme: "theme" },
    ]);
  });

  it("re-posting without the owner token is rejected without changing persisted state", async () => {
    await post("/api/indices", createBody({ ownerToken: EXPLICIT_TOKEN }));
    const withoutToken = await post("/api/indices", createBody({ basket: [item("7203", 100)] }));
    expect(withoutToken.status).toBe(403);
    expect(await readJson(withoutToken)).toEqual({ error: INDEX_UPDATE_TOKEN_REQUIRED_MESSAGE });
    expect(basketRows("life-index")).toHaveLength(2);

    const wrongToken = await post(
      "/api/indices",
      createBody({ ownerToken: "W".repeat(48), basket: [item("7203", 100)] }),
    );
    expect(wrongToken.status).toBe(403);
    expect(await readJson(wrongToken)).toEqual({ error: INDEX_UPDATE_TOKEN_MISMATCH_MESSAGE });
    expect(basketRows("life-index")).toHaveLength(2);
  });

  it("concurrent first-create of the same id leaves exactly one index and one basket", async () => {
    const body = createBody({ ownerToken: EXPLICIT_TOKEN });
    const [a, b] = await Promise.all([post("/api/indices", body), post("/api/indices", body)]);
    const statuses = [a.status, b.status].sort((x, y) => x - y);
    // The loser of the INSERT race either observes the winner (200 update) or
    // receives the documented 409 conflict; it must never 500 or half-write.
    expect([200, 200, 409]).toContain(statuses[0]);
    expect([200, 200, 409]).toContain(statuses[1]);
    expect(statuses[0]).toBe(200);
    for (const response of [a, b]) {
      const payload = await readJson(response);
      if (response.status === 200) {
        expect(payload.ok).toBe(true);
        expect(payload.ownerToken).toBe(EXPLICIT_TOKEN);
      } else {
        expect(Object.keys(payload)).toEqual(["error"]);
        expect(typeof payload.error).toBe("string");
      }
    }
    expect(indexRows("life-index")).toHaveLength(1);
    expect(basketRows("life-index")).toHaveLength(2);

    // A retry after a losing 409 converges on the same single row set.
    const retry = await post("/api/indices", body);
    expect(retry.status).toBe(200);
    expect(indexRows("life-index")).toHaveLength(1);
    expect(basketRows("life-index")).toHaveLength(2);
  });
});

describe("constituent mutations and guard rails", () => {
  it("adds, updates in place, and removes a constituent; a missing one is 404", async () => {
    await post("/api/indices", createBody({ ownerToken: EXPLICIT_TOKEN }));
    const headers = { "x-auth-password": USER_PASSWORD, "x-owner-token": EXPLICIT_TOKEN };

    const added = await post(
      "/api/indices/stock",
      { indexId: "life-index", stock: { ticker: "9984", name: "SoftBank", weight: 15 } },
      headers,
    );
    expect(added.status).toBe(200);
    const addedBody = await readJson(added);
    expect(Object.keys(addedBody).sort()).toEqual(["message", "ok", "ticker"]);
    expect(addedBody.ticker).toBe("9984");
    expect(basketRows("life-index")).toHaveLength(3);
    const softbank = basketRows("life-index").find((row) => row.ticker === "9984");
    expect(softbank).toEqual({ ticker: "9984", name: "SoftBank", weight: 15, theme: "カスタム" });

    // Double submit of the same constituent updates the row in place.
    const updated = await post(
      "/api/indices/stock",
      { indexId: "life-index", stock: { ticker: "9984", name: "SoftBank Group", weight: 25, theme: "tech" } },
      headers,
    );
    expect(updated.status).toBe(200);
    expect(basketRows("life-index")).toHaveLength(3);
    expect(basketRows("life-index").find((row) => row.ticker === "9984")).toEqual({
      ticker: "9984",
      name: "SoftBank Group",
      weight: 25,
      theme: "tech",
    });

    const removed = await worker.fetch(
      workerRequest("/api/indices/stock?indexId=life-index&ticker=9984", {
        method: "DELETE",
        headers,
        ip: nextIp(),
      }),
      env,
    );
    expect(removed.status).toBe(200);
    expect(await readJson(removed)).toEqual({ ok: true, message: "銘柄を削除しました", ticker: "9984" });
    expect(basketRows("life-index")).toHaveLength(2);

    const removedAgain = await worker.fetch(
      workerRequest("/api/indices/stock?indexId=life-index&ticker=9984", {
        method: "DELETE",
        headers,
        ip: nextIp(),
      }),
      env,
    );
    expect(removedAgain.status).toBe(404);
    const againBody = await readJson(removedAgain);
    expect(Object.keys(againBody)).toEqual(["error"]);
    expect(typeof againBody.error).toBe("string");
  });

  it("refuses to remove the final constituent but deleting a missing ticker is 404", async () => {
    await post("/api/indices", createBody({ ownerToken: EXPLICIT_TOKEN, basket: [item("7203", 100)] }));
    const headers = { "x-auth-password": USER_PASSWORD, "x-owner-token": EXPLICIT_TOKEN };

    const last = await worker.fetch(
      workerRequest("/api/indices/stock?indexId=life-index&ticker=7203", { method: "DELETE", headers, ip: nextIp() }),
      env,
    );
    expect(last.status).toBe(400);
    const lastBody = await readJson(last);
    expect(Object.keys(lastBody)).toEqual(["error"]);
    expect(lastBody.error).toContain("1件");
    expect(basketRows("life-index")).toHaveLength(1);

    const missing = await worker.fetch(
      workerRequest("/api/indices/stock?indexId=life-index&ticker=6758", { method: "DELETE", headers, ip: nextIp() }),
      env,
    );
    expect(missing.status).toBe(404);
  });

  it("requires password and matching owner token on every constituent mutation", async () => {
    await post("/api/indices", createBody({ ownerToken: EXPLICIT_TOKEN }));
    const stock = { indexId: "life-index", stock: { ticker: "9984", name: "SoftBank", weight: 15 } };

    const noPassword = await post("/api/indices/stock", stock);
    expect(noPassword.status).toBe(401);

    const noToken = await post("/api/indices/stock", stock, { "x-auth-password": USER_PASSWORD });
    expect(noToken.status).toBe(403);
    expect(await readJson(noToken)).toEqual({ error: INDEX_UPDATE_TOKEN_REQUIRED_MESSAGE });

    const wrongToken = await post("/api/indices/stock", stock, {
      "x-auth-password": USER_PASSWORD,
      "x-owner-token": "X".repeat(48),
    });
    expect(wrongToken.status).toBe(403);
    expect(await readJson(wrongToken)).toEqual({ error: INDEX_UPDATE_TOKEN_MISMATCH_MESSAGE });
    expect(basketRows("life-index")).toHaveLength(2);

    // The query string is not an accepted credential channel (SEC-03).
    const queryToken = await worker.fetch(
      workerRequest("/api/indices/stock?indexId=life-index&ticker=7203&ownerToken=" + EXPLICIT_TOKEN, {
        method: "DELETE",
        headers: { "x-auth-password": USER_PASSWORD },
        ip: nextIp(),
      }),
      env,
    );
    expect(queryToken.status).toBe(403);
    expect(basketRows("life-index")).toHaveLength(2);
  });

  it("400s invalid single-stock payloads and accepts a numeric-string weight at the boundary", async () => {
    await post("/api/indices", createBody({ ownerToken: EXPLICIT_TOKEN }));
    const headers = { "x-auth-password": USER_PASSWORD, "x-owner-token": EXPLICIT_TOKEN };

    const invalid: Array<Record<string, unknown>> = [
      { indexId: "bad id!", stock: { ticker: "7203", name: "T", weight: 10 } },
      { indexId: "life-index", stock: { ticker: "bad ticker!", name: "T", weight: 10 } },
      { indexId: "life-index", stock: { ticker: "7203", name: "", weight: 10 } },
      { indexId: "life-index", stock: { ticker: "7203", name: "T", weight: 0 } },
      { indexId: "life-index", stock: { ticker: "7203", name: "T", weight: 101 } },
      { indexId: "life-index", stock: { ticker: "7203", name: "T", weight: "abc" } },
      { indexId: "life-index", stock: { ticker: "7203", name: "T", weight: 10, theme: "x".repeat(101) } },
    ];
    for (const body of invalid) {
      const response = await post("/api/indices/stock", body, headers);
      expect(response.status, JSON.stringify(body)).toBe(400);
      const payload = await readJson(response);
      expect(Object.keys(payload)).toEqual(["error"]);
      expect(typeof payload.error).toBe("string");
    }
    expect(basketRows("life-index")).toHaveLength(2);

    // A valid index id is required before authentication is even attempted.
    const badIndex = await post("/api/indices/stock", { indexId: "bad id!", stock: { ticker: "7203", name: "T", weight: 10 } });
    expect(badIndex.status).toBe(400);
    expect(await readJson(badIndex)).toEqual({ error: INDEX_ID_FORMAT_MESSAGE });

    const stringWeight = await post(
      "/api/indices/stock",
      { indexId: "life-index", stock: { ticker: "8035", name: "Tokyo Electron", weight: "12.5" } },
      headers,
    );
    expect(stringWeight.status).toBe(200);
    expect(basketRows("life-index").find((row) => row.ticker === "8035")?.weight).toBe(12.5);

    const missingTicker = await worker.fetch(
      workerRequest("/api/indices/stock?indexId=life-index", {
        method: "DELETE",
        headers,
        ip: nextIp(),
      }),
      env,
    );
    expect(missingTicker.status).toBe(400);
    expect(await readJson(missingTicker)).toEqual({ error: INDEX_ID_TICKER_REQUIRED_MESSAGE });
  });

  it("a constituent added against a missing index is 404, and adding to capacity holds exactly MAX", async () => {
    seedIndex(harness, { id: "full-index", ownerTokenHash: await hashToken(EXPLICIT_TOKEN), ownerTokenIssuedAt: Math.floor(Date.now() / 1000) });
    const tickers = Array.from({ length: MAX_BASKET_ITEMS - 1 }, (_, i) => "A" + String(i).padStart(3, "0"));
    seedBasketItems(harness, "full-index", tickers.map((ticker) => ({ ticker, weight: 0.1 })));
    const headers = { "x-auth-password": USER_PASSWORD, "x-owner-token": EXPLICIT_TOKEN };

    const missingIndex = await post(
      "/api/indices/stock",
      { indexId: "no-such-index", stock: { ticker: "7203", name: "Toyota", weight: 10 } },
      headers,
    );
    expect(missingIndex.status).toBe(404);
    expect(await readJson(missingIndex)).toEqual({ error: INDEX_NOT_FOUND_MESSAGE });

    // Two concurrent writers compete for the single remaining slot. The
    // guarded INSERT admits exactly one; the loser gets 409 (guard fired) or
    // 400 (its count check already saw the full basket).
    const [a, b] = await Promise.all([
      post("/api/indices/stock", { indexId: "full-index", stock: { ticker: "NEW1", name: "N1", weight: 1 } }, headers),
      post("/api/indices/stock", { indexId: "full-index", stock: { ticker: "NEW2", name: "N2", weight: 1 } }, headers),
    ]);
    const responses = [a, b];
    const okCount = responses.filter((r) => r.status === 200).length;
    expect(okCount).toBe(1);
    const loser = responses.find((r) => r.status !== 200);
    expect(loser).toBeDefined();
    expect([400, 409]).toContain(loser?.status);
    const loserBody = await readJson(loser as Response);
    expect(Object.keys(loserBody)).toEqual(["error"]);
    expect(typeof loserBody.error).toBe("string");
    expect(harness.get<{ n: number }>("SELECT COUNT(*) AS n FROM basket_items WHERE index_id = ?", "full-index")?.n).toBe(MAX_BASKET_ITEMS);

    const after = await post(
      "/api/indices/stock",
      { indexId: "full-index", stock: { ticker: "NEW3", name: "N3", weight: 1 } },
      headers,
    );
    expect(after.status).toBe(400);
    expect(harness.get<{ n: number }>("SELECT COUNT(*) AS n FROM basket_items WHERE index_id = ?", "full-index")?.n).toBe(MAX_BASKET_ITEMS);
  });
});

describe("delete lifecycle", () => {
  it("deletes the index and its basket; the second delete is 404 and guards hold", async () => {
    await post("/api/indices", createBody({ ownerToken: EXPLICIT_TOKEN }));

    const noToken = await worker.fetch(
      workerRequest("/api/indices?id=life-index", { method: "DELETE", ip: nextIp() }),
      env,
    );
    expect(noToken.status).toBe(403);
    expect(indexRows("life-index")).toHaveLength(1);

    const wrongToken = await worker.fetch(
      workerRequest("/api/indices?id=life-index", { method: "DELETE", headers: { "x-owner-token": "Y".repeat(48) }, ip: nextIp() }),
      env,
    );
    expect(wrongToken.status).toBe(403);
    expect(indexRows("life-index")).toHaveLength(1);

    const ok = await worker.fetch(
      workerRequest("/api/indices?id=life-index", { method: "DELETE", headers: { "x-owner-token": EXPLICIT_TOKEN }, ip: nextIp() }),
      env,
    );
    expect(ok.status).toBe(200);
    expect(await readJson(ok)).toEqual({ ok: true, id: "life-index", message: "Index deleted successfully" });
    expect(indexRows("life-index")).toHaveLength(0);
    expect(basketRows("life-index")).toHaveLength(0);

    const again = await worker.fetch(
      workerRequest("/api/indices?id=life-index", { method: "DELETE", headers: { "x-owner-token": EXPLICIT_TOKEN }, ip: nextIp() }),
      env,
    );
    expect(again.status).toBe(404);
    expect(await readJson(again)).toEqual({ error: INDEX_NOT_FOUND_MESSAGE });
  });

  it("never deletes a system index, even with an administrator session", async () => {
    seedIndex(harness, { id: "nikkei-175", name: "Nikkei 175" });
    const session = await adminSessionToken(env);
    const response = await worker.fetch(
      workerRequest("/api/indices?id=nikkei-175", {
        method: "DELETE",
        headers: { "x-admin-session": session },
        ip: nextIp(),
      }),
      env,
    );
    expect(response.status).toBe(403);
    expect(await readJson(response)).toEqual({ error: CANNOT_DELETE_SYSTEM_INDEX_MESSAGE });
    expect(indexRows("nikkei-175")).toHaveLength(1);
  });
});

describe("batch atomicity and boundaries", () => {
  it("rolls the whole batch back when a basket write fails mid-transaction", async () => {
    harness.sqlite.exec(
      "CREATE TRIGGER fail_boom BEFORE INSERT ON basket_items WHEN NEW.ticker = 'BOOM' BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;",
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await post(
        "/api/indices",
        createBody({
          id: "atomic-index",
          basket: [item("7203", 50), item("BOOM", 50)],
        }),
      );
      expect(response.status).toBe(500);
      expect(await readJson(response)).toEqual({ error: INTERNAL_SERVER_ERROR_MESSAGE });
      // Neither the parent row nor the first basket insert may survive.
      expect(indexRows("atomic-index")).toHaveLength(0);
      expect(basketRows("atomic-index")).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("enforces basket size and total-weight boundaries at the exact limit", async () => {
    const makeTickers = (count: number) =>
      Array.from({ length: count }, (_, i) => "B" + String(i).padStart(3, "0"));

    const tooMany = await post(
      "/api/indices",
      createBody({ id: "too-many", basket: makeTickers(MAX_BASKET_ITEMS + 1).map((t) => item(t, 1)) }),
    );
    expect(tooMany.status).toBe(400);
    const tooManyBody = await readJson(tooMany);
    expect(Object.keys(tooManyBody)).toEqual(["error"]);
    expect(tooManyBody.error).toContain(String(MAX_BASKET_ITEMS));

    const atMax = await post(
      "/api/indices",
      createBody({ id: "at-max", basket: makeTickers(MAX_BASKET_ITEMS).map((t) => item(t, 1)) }),
    );
    expect(atMax.status).toBe(200);
    expect(basketRows("at-max")).toHaveLength(MAX_BASKET_ITEMS);
    expect(harness.get<{ total: number }>("SELECT SUM(weight) AS total FROM basket_items WHERE index_id = ?", "at-max")?.total).toBe(MAX_BASKET_ITEMS * 1);

    // 101 items × weight 100 = 10,100 exceeds the 10,000 total cap accepted by
    // the contract; 100 × 100 = 10,000 is the exact accepted boundary.
    const overTotal = await post(
      "/api/indices",
      createBody({ id: "over-total", basket: makeTickers(101).map((t) => item(t, 100)) }),
    );
    expect(overTotal.status).toBe(400);
    expect(await readJson(overTotal)).toEqual({ error: BASKET_TOTAL_WEIGHT_MESSAGE });

    const atTotal = await post(
      "/api/indices",
      createBody({ id: "at-total", basket: makeTickers(100).map((t) => item(t, 100)) }),
    );
    expect(atTotal.status).toBe(200);
    expect(harness.get<{ total: number }>("SELECT SUM(weight) AS total FROM basket_items WHERE index_id = ?", "at-total")?.total).toBe(10_000);
  });

  it("orders the list by sortOrder (0, default 99, 9999) and validates sortOrder bounds", async () => {
    await post("/api/indices", createBody({ id: "late", sortOrder: 9999, basket: [item("1001", 100)] }));
    await post("/api/indices", createBody({ id: "middle", basket: [item("1002", 100)] }));
    await post("/api/indices", createBody({ id: "early", sortOrder: 0, basket: [item("1003", 100)] }));

    // JSON cannot carry NaN/Infinity (they serialize to null, which the API
    // treats as "unset"), so the rejected shapes are the numeric and string
    // boundaries below.
    for (const sortOrder of [-1, 10000, "1", { value: 1 }]) {
      const response = await post("/api/indices", createBody({ sortOrder }));
      expect(response.status, String(sortOrder)).toBe(400);
      expect(Object.keys(await readJson(response))).toEqual(["error"]);
    }
    const nullSortOrder = await post(
      "/api/indices",
      createBody({ id: "null-sort", sortOrder: null, basket: [item("1004", 100)] }),
    );
    expect(nullSortOrder.status).toBe(200);
    expect(harness.get<{ sort_order: number }>("SELECT sort_order FROM indices WHERE id = ?", "null-sort")?.sort_order).toBe(99);

    const list = await worker.fetch(workerRequest("/api/indices", { ip: nextIp() }), env);
    const rows = (await readJsonArray(list)) as Array<{ id: string; sortOrder: number }>;
    // Ties on sort_order break on name and then id (stable, deterministic).
    expect(rows.map((row) => row.id)).toEqual(["early", "middle", "null-sort", "late"]);
    expect(rows.map((row) => row.sortOrder)).toEqual([0, 99, 99, 9999]);
  });

  it("round-trips unicode and HTML-like text verbatim as JSON, never as HTML", async () => {
    const hostileName = '<script>alert("x")</script> 指数 🚀';
    const hostileDescription = '<img src=x onerror=alert(1)> & "quotes" \u2028 tail';
    const created = await post(
      "/api/indices",
      createBody({
        id: "unicode-index",
        name: hostileName,
        description: hostileDescription,
        basket: [item("7203", 100, { name: "<b>Toyota</b>", theme: "テーマ「自動車」" })],
      }),
    );
    expect(created.status).toBe(200);

    const list = await worker.fetch(workerRequest("/api/indices", { ip: nextIp() }), env);
    expect(list.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(list.headers.get("x-content-type-options")).toBe("nosniff");
    const rows = (await readJsonArray(list)) as Array<Record<string, unknown>>;
    const stored = rows.find((row) => row.id === "unicode-index");
    expect(stored?.name).toBe(hostileName);
    expect(stored?.description).toBe(hostileDescription);
    expect(stored?.basket).toEqual([
      { ticker: "7203", name: "<b>Toyota</b>", weight: 100, theme: "テーマ「自動車」" },
    ]);
  });
});

describe("owner-token expiry boundary", () => {
  it("accepts the token at exactly 90 days and rejects it one second later", async () => {
    const start = new Date("2026-01-01T00:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);

    const created = await post("/api/indices", createBody({ ownerToken: EXPLICIT_TOKEN }));
    expect(created.status).toBe(200);
    const issuedAt = Number((await readJson(created)).ownerTokenIssuedAt);
    expect(issuedAt).toBe(Math.floor(start.getTime() / 1000));

    const headers = { "x-auth-password": USER_PASSWORD, "x-owner-token": EXPLICIT_TOKEN };

    // Exactly at the limit: still valid (expiry is strictly "older than").
    vi.setSystemTime(new Date((issuedAt + OWNER_TOKEN_MAX_AGE_SECONDS) * 1000));
    const atLimit = await post("/api/indices", createBody({ ownerToken: EXPLICIT_TOKEN }), headers);
    expect(atLimit.status).toBe(200);

    // One second past the limit: the same token can no longer write or delete.
    vi.setSystemTime(new Date((issuedAt + OWNER_TOKEN_MAX_AGE_SECONDS + 1) * 1000));
    const expiredUpdate = await post("/api/indices", createBody({ ownerToken: EXPLICIT_TOKEN }), headers);
    expect(expiredUpdate.status).toBe(403);
    expect(await readJson(expiredUpdate)).toEqual({ error: OWNER_TOKEN_EXPIRED_MESSAGE });

    const expiredStock = await post(
      "/api/indices/stock",
      { indexId: "life-index", stock: { ticker: "9984", name: "SoftBank", weight: 10 } },
      headers,
    );
    expect(expiredStock.status).toBe(403);
    expect(await readJson(expiredStock)).toEqual({ error: OWNER_TOKEN_EXPIRED_MESSAGE });

    const expiredDelete = await worker.fetch(
      workerRequest("/api/indices?id=life-index", { method: "DELETE", headers: { "x-owner-token": EXPLICIT_TOKEN }, ip: nextIp() }),
      env,
    );
    expect(expiredDelete.status).toBe(403);
    expect(await readJson(expiredDelete)).toEqual({ error: OWNER_TOKEN_EXPIRED_MESSAGE });
    expect(indexRows("life-index")).toHaveLength(1);
  });
});
