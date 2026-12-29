import { beforeEach, describe, expect, it } from "vitest";
import worker from "../../worker/index";
import { clearAuthCache, clearMemoryCache, resetPasswordTableEnsured } from "../../worker/internal";
import { asWorkerEnv, createStubWorkerEnv } from "../test-helpers/env";
import {
  ENDPOINT_NOT_FOUND_MESSAGE,
  INTERNAL_SERVER_ERROR_MESSAGE,
  INVALID_BASE_VALUE_MESSAGE,
  INVALID_DESCRIPTION_MESSAGE,
  INVALID_JSON_BODY_MESSAGE,
  INVALID_JSON_OBJECT_MESSAGE,
  BASKET_MIN_ITEMS_MESSAGE,
  MAX_REQUEST_BODY_SIZE,
  METHOD_NOT_ALLOWED_POST_MESSAGE,
  REQUEST_BODY_TOO_LARGE_MESSAGE,
  UNSUPPORTED_CONTENT_TYPE_MESSAGE,
} from "../../worker/internal-impl";
import {
  MAX_DESCRIPTION_LENGTH,
  isApiErrorBody,
  parseCalculateResponse,
  readJsonBody,
  validateBasketItems,
} from "./apiContract";
import { buildSaveIndexRequest } from "../hooks/useIndices";
import type { CustomIndex } from "../data/indices";

/**
 * Contract tests across the three layers the API boundary joins:
 * the Worker's runtime validators/serializers, the shared `apiContract`
 * predicates, and the client request builders/parsers that talk to them.
 *
 * Every case exercises a real `worker.fetch` Response (or the exact body the
 * client builder sends) so a change to either spelling breaks one test
 * instead of drifting silently.
 */

const ADMIN_PASSWORD = "test-admin-password-secure";

beforeEach(() => {
  clearMemoryCache();
  clearAuthCache();
  resetPasswordTableEnsured();
});

function calculateRequest(body: unknown): Request {
  return new Request("http://localhost/api/calculate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const VALID_BASKET = [
  { ticker: "7203", name: "トヨタ自動車", theme: "自動車", weight: 100 },
];

describe("API boundary: /api/calculate response contract ↔ client parser", () => {
  it("serializes the documented keys and the shared parser accepts them", async () => {
    const res = await worker.fetch(
      calculateRequest({ baseValue: 1000, basket: VALID_BASKET }),
      createStubWorkerEnv(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const body: unknown = await res.json();
    expect(body).toMatchObject({
      ok: true,
      baseValue: 1000,
      basket: VALID_BASKET,
      series: [],
      latest: null,
      syncStatus: { total: 1, found: 0 },
    });

    const parsed = parseCalculateResponse(body);
    expect(parsed).not.toBeNull();
    expect(parsed?.series).toEqual([]);
    expect(parsed?.stockUniverse).toHaveLength(1);
    expect(parsed?.stockUniverse[0]).toMatchObject({
      ticker: "7203",
      name: "トヨタ自動車",
      theme: "自動車",
      series: [],
    });
  });

  it("answers every contract violation with the { error } envelope and a JSON content type", async () => {
    const env = createStubWorkerEnv();
    const cases: { body: unknown; error: string }[] = [
      { body: { basket: "7203" }, error: BASKET_MIN_ITEMS_MESSAGE },
      { body: { basket: [] }, error: BASKET_MIN_ITEMS_MESSAGE },
      {
        body: { basket: [{ ticker: "7203", name: "トヨタ", weight: 100 }] },
        error: "Invalid basket item: theme",
      },
      { body: { basket: VALID_BASKET, baseValue: 0 }, error: INVALID_BASE_VALUE_MESSAGE },
      { body: { basket: VALID_BASKET, baseValue: "1000" }, error: INVALID_BASE_VALUE_MESSAGE },
    ];

    for (const { body, error } of cases) {
      const res = await worker.fetch(calculateRequest(body), env);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      const payload: unknown = await res.json();
      expect(isApiErrorBody(payload)).toBe(true);
      expect(payload).toEqual({ error });
    }

    const arrayRes = await worker.fetch(
      new Request("http://localhost/api/calculate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "[]",
      }),
      env,
    );
    expect(arrayRes.status).toBe(400);
    expect(await arrayRes.json()).toEqual({ error: INVALID_JSON_OBJECT_MESSAGE });

    const textRes = await worker.fetch(
      new Request("http://localhost/api/calculate", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ basket: VALID_BASKET }),
      }),
      env,
    );
    expect(textRes.status).toBe(415);
    expect(await textRes.json()).toEqual({ error: UNSUPPORTED_CONTENT_TYPE_MESSAGE });
  });

  it("rejects 200 JSON values that are not a calculate response object", () => {
    expect(parseCalculateResponse(null)).toBeNull();
    expect(parseCalculateResponse([])).toBeNull();
    expect(parseCalculateResponse(42)).toBeNull();
    expect(parseCalculateResponse("ok")).toBeNull();
    expect(parseCalculateResponse({})).toBeNull();
    expect(parseCalculateResponse({ error: "boom" })).toBeNull();
  });

  it("accepts a partial payload and drops malformed points/entries", () => {
    const parsed = parseCalculateResponse({
      series: [
        { date: "2026-01-05", close: 1000, value: 1000 },
        { date: "2026-02-30", value: 1001 },
        { date: "2026-01-06", close: -5 },
      ],
      stockUniverse: [
        { ticker: "7203", name: "トヨタ", series: [] },
        null,
        { ticker: "invalid ticker!", series: [] },
      ],
    });
    expect(parsed?.series).toEqual([{ date: "2026-01-05", close: 1000, value: 1000 }]);
    expect(parsed?.stockUniverse.map((s) => s.ticker)).toEqual(["7203"]);
  });

  it("reads a non-JSON 200 body as null instead of throwing", async () => {
    const res = new Response("<html>proxy error</html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
    const raw = await readJsonBody(res);
    expect(raw).toBeNull();
    expect(parseCalculateResponse(raw)).toBeNull();
  });
});

describe("API boundary: protocol errors, limits and the error envelope", () => {
  it("maps malformed JSON, JSON primitives and empty bodies to the 400 envelope", async () => {
    const env = createStubWorkerEnv();
    const cases: { body: string; error: string }[] = [
      { body: "{not-json", error: INVALID_JSON_BODY_MESSAGE },
      { body: "", error: INVALID_JSON_BODY_MESSAGE },
      { body: "null", error: INVALID_JSON_OBJECT_MESSAGE },
      { body: "42", error: INVALID_JSON_OBJECT_MESSAGE },
      { body: '"text"', error: INVALID_JSON_OBJECT_MESSAGE },
      { body: "true", error: INVALID_JSON_OBJECT_MESSAGE },
    ];
    for (const { body, error } of cases) {
      const res = await worker.fetch(
        new Request("http://localhost/api/calculate", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
        env,
      );
      expect(res.status, body).toBe(400);
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(await res.json()).toEqual({ error });
    }
  });

  it("caps a streamed payload without Content-Length at 413", async () => {
    const bigBody = JSON.stringify({
      basket: VALID_BASKET,
      padding: "x".repeat(MAX_REQUEST_BODY_SIZE + 16),
    });
    const request = new Request("http://localhost/api/calculate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: bigBody,
    });
    expect(request.headers.get("content-length")).toBeNull();
    const res = await worker.fetch(request, createStubWorkerEnv());
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: REQUEST_BODY_TOO_LARGE_MESSAGE });
  });

  it("rejects a wrong method with 405 and an Allow header, and unknown API paths with 404 JSON", async () => {
    const env = createStubWorkerEnv();
    const methodRes = await worker.fetch(
      new Request("http://localhost/api/calculate", { method: "GET" }),
      env,
    );
    expect(methodRes.status).toBe(405);
    expect(methodRes.headers.get("allow")).toBe("POST");
    expect(await methodRes.json()).toEqual({ error: METHOD_NOT_ALLOWED_POST_MESSAGE });

    const notFound = await worker.fetch(
      new Request("http://localhost/api/does-not-exist", { method: "GET" }),
      env,
    );
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await notFound.json()).toEqual({ error: ENDPOINT_NOT_FOUND_MESSAGE });
  });

  it("never leaks an internal error message or stack trace in a 500 body", async () => {
    const leakingEnv = asWorkerEnv({
      DB: {
        prepare: () => {
          throw new Error("SQLITE_ERROR: no such table: internal_secret_table");
        },
      },
    });
    const res = await worker.fetch(
      calculateRequest({ baseValue: 1000, basket: VALID_BASKET }),
      leakingEnv,
    );
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: INTERNAL_SERVER_ERROR_MESSAGE });
    expect(text).not.toContain("SQLITE");
    expect(text).not.toContain("internal_secret_table");
    expect(text).not.toContain("at ");
  });

  it("treats omitted baseValue as the documented default and rejects null/wrong types", async () => {
    const env = createStubWorkerEnv();
    const ok = await worker.fetch(
      calculateRequest({ basket: VALID_BASKET }),
      env,
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, baseValue: 1000 });

    for (const baseValue of [null, "1000", true, [], {}]) {
      const res = await worker.fetch(
        calculateRequest({ basket: VALID_BASKET, baseValue }),
        env,
      );
      expect(res.status, JSON.stringify(baseValue)).toBe(400);
      expect(await res.json()).toEqual({ error: INVALID_BASE_VALUE_MESSAGE });
    }

    const nullBasket = await worker.fetch(calculateRequest({ basket: null }), env);
    expect(nullBasket.status).toBe(400);
    expect(await nullBasket.json()).toEqual({ error: BASKET_MIN_ITEMS_MESSAGE });
  });

  it("returns the health contract and ignores unknown extra request fields", async () => {
    const env = createStubWorkerEnv();
    const health = await worker.fetch(new Request("http://localhost/api/health"), env);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: "indexforge-worker" });

    const res = await worker.fetch(
      calculateRequest({
        basket: VALID_BASKET,
        baseValue: 1000,
        unknownField: "ignored",
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.unknownField).toBeUndefined();
  });
});

describe("API boundary: POST /api/indices description limit uses the stored (trimmed) value", () => {
  function indexRequest(description: string): Request {
    return new Request("http://localhost/api/indices", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-auth-password": ADMIN_PASSWORD,
      },
      body: JSON.stringify({
        name: "Boundary Index",
        description,
        baseValue: 1000,
        basket: [],
      }),
    });
  }

  it("accepts a 500-character description with trailing whitespace and moves on to the basket check", async () => {
    const env = createStubWorkerEnv({ ADMIN_PASSWORD });
    const res = await worker.fetch(indexRequest("B".repeat(MAX_DESCRIPTION_LENGTH) + "   "), env);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).not.toBe(INVALID_DESCRIPTION_MESSAGE);
    expect(body.error).toBe(BASKET_MIN_ITEMS_MESSAGE);
  });

  it("still rejects a description longer than 500 characters after trimming", async () => {
    const env = createStubWorkerEnv({ ADMIN_PASSWORD });
    const res = await worker.fetch(
      indexRequest("B".repeat(MAX_DESCRIPTION_LENGTH + 1) + "   "),
      env,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: INVALID_DESCRIPTION_MESSAGE });
  });
});

describe("API boundary: client request builder satisfies the Worker validators", () => {
  it("buildSaveIndexRequest output passes validateBasketItems and the calculate endpoint", async () => {
    const index: CustomIndex = {
      id: "custom-contract-1",
      name: "Contract Index",
      description: "desc",
      baseValue: 1000,
      basket: [
        { ticker: "７２０３", name: " トヨタ自動車 ", theme: " ", weight: 0 },
        { ticker: "6758", name: "ソニーグループ", theme: "テック", weight: 120 },
      ],
    };
    const { headers, body } = buildSaveIndexRequest(index, "owner-token-abc123", {}, {
      repairMissingWeights: true,
    });
    expect(headers["Content-Type"]).toBe("application/json");
    const parsedBody = JSON.parse(body) as {
      basket: unknown[];
      baseValue: number;
      ownerToken: string;
    };

    const validation = validateBasketItems(parsedBody.basket, { requireTheme: true });
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.basket.map((b) => b.ticker)).toEqual(["7203", "6758"]);
      expect(validation.basket.every((b) => b.weight > 0 && b.weight <= 100)).toBe(true);
      expect(validation.basket.every((b) => b.theme.length > 0)).toBe(true);
    }

    // The same body accepted by the shared validator must also be accepted
    // by the real Worker endpoint (the endpoint's own rule is that validator).
    const res = await worker.fetch(
      new Request("http://localhost/api/calculate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
      createStubWorkerEnv(),
    );
    expect(res.status).toBe(200);
    const workerBody: unknown = await res.json();
    expect(parseCalculateResponse(workerBody)?.stockUniverse.map((s) => s.ticker)).toEqual([
      "7203",
      "6758",
    ]);
  });

  it("keeps the error envelope readable through the shared response reader", async () => {
    const res = await worker.fetch(
      new Request("http://localhost/api/calculate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "not-json",
      }),
      createStubWorkerEnv(),
    );
    expect(res.status).toBe(400);
    const body = await readJsonBody(res);
    expect(isApiErrorBody(body) ? body.error : "").toContain("リクエストの形式が正しくありません");
  });
});
