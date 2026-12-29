import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_LOG_TEXT_LENGTH,
  REDACTED_VALUE,
  logError,
  logInfo,
  logWarn,
  redactLogText,
  registerEnvLogSecrets,
  registerLogSecret,
  resetLogSecretsForTests,
  sanitizeLogValue,
} from "./logger";

afterEach(() => {
  resetLogSecretsForTests();
  vi.restoreAllMocks();
});

describe("redactLogText", () => {
  it("masks key/value credentials without touching unrelated text", () => {
    const out = redactLogText("login failed: password=hunter2 token: abc123 user=mibu");
    expect(out).toContain("password=" + REDACTED_VALUE);
    expect(out).toContain("token: " + REDACTED_VALUE);
    expect(out).toContain("user=mibu");
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("abc123");
  });

  it("masks quoted JSON-style credentials and header names", () => {
    const raw = JSON.stringify({
      password: "s3cr3t-value",
      Authorization: "Bearer abc.def.ghi",
      "x-owner-token": "tok-1234567890abcdef",
      "set-cookie": "sid=raw-session-cookie",
    });
    const out = redactLogText(raw);
    for (const leaked of ["s3cr3t-value", "abc.def.ghi", "tok-1234567890abcdef", "raw-session-cookie"]) {
      expect(out).not.toContain(leaked);
    }
    expect(out).toContain(REDACTED_VALUE);
  });

  it("masks bearer tokens, query-string tokens and URL userinfo", () => {
    const out = redactLogText(
      "GET https://user:url-pass@api.example.com/x?token=query-secret&ok=1 Authorization: Bearer standalone-token",
    );
    expect(out).not.toContain("url-pass");
    expect(out).not.toContain("query-secret");
    expect(out).not.toContain("standalone-token");
    expect(out).toContain("[REDACTED]@api.example.com");
    expect(out).toContain("ok=1");
  });

  it("masks registered literals even with regex metacharacters and overlapping values", () => {
    registerLogSecret("p@ss(word)|[1]");
    registerLogSecret("super-secret");
    registerLogSecret("secret");
    const out = redactLogText("x p@ss(word)|[1] y super-secret z");
    expect(out).not.toContain("p@ss(word)|[1]");
    expect(out).not.toContain("super-secret");
    expect(out).not.toContain("secret");
    expect(out).toContain(REDACTED_VALUE);
  });

  it("ignores short or blank registered secrets so ordinary words are not mangled", () => {
    registerLogSecret("");
    registerLogSecret("   ");
    registerLogSecret("abc");
    registerLogSecret(REDACTED_VALUE);
    expect(redactLogText("abc still readable")).toBe("abc still readable");
  });

  it("masks extra per-call secrets and truncates oversized text after redaction", () => {
    const secret = "per-call-secret-value";
    const long = secret + "x".repeat(MAX_LOG_TEXT_LENGTH * 2);
    const out = redactLogText(long, { secrets: [secret], maxLength: 100 });
    expect(out).not.toContain(secret);
    expect(out.length).toBeLessThan(200);
    expect(out).toContain("truncated:");
  });

  it("coerces non-string input and tolerates invalid length options", () => {
    expect(redactLogText(null)).toBe("");
    expect(redactLogText(undefined)).toBe("");
    expect(redactLogText(12345)).toBe("12345");
    expect(redactLogText("password=abc", { maxLength: Number.NaN })).toBe("password=" + REDACTED_VALUE);
    expect(redactLogText("password=abc", { maxLength: -5 })).toBe("password=" + REDACTED_VALUE);
  });
});

describe("registerEnvLogSecrets", () => {
  it("registers the three Worker secrets and is idempotent per env object", () => {
    const env = {
      ADMIN_PASSWORD: "admin-pass-123",
      ADMIN_SECRET_CODE: "second-factor-456",
      TURNSTILE_SECRET_KEY: "turnstile-secret-789",
    };
    registerEnvLogSecrets(env);
    registerEnvLogSecrets(env);
    const out = redactLogText("admin-pass-123 | second-factor-456 | turnstile-secret-789");
    expect(out).not.toContain("admin-pass-123");
    expect(out).not.toContain("second-factor-456");
    expect(out).not.toContain("turnstile-secret-789");
  });

  it("accepts null/undefined env without throwing", () => {
    expect(() => registerEnvLogSecrets(null)).not.toThrow();
    expect(() => registerEnvLogSecrets(undefined)).not.toThrow();
  });
});

describe("sanitizeLogValue", () => {
  it("redacts sensitive object keys recursively while preserving safe fields", () => {
    const value = {
      route: "/api/auth/login",
      password: "plain-password",
      nested: { ownerToken: "owner-token-1", token: "nested-token-2", count: 3 },
      headers: { authorization: "Bearer header-token", accept: "application/json" },
      "set-cookie": "sid=cookie-value",
    };
    const out = sanitizeLogValue(value) as Record<string, unknown>;
    const serialized = JSON.stringify(out);
    for (const leaked of ["plain-password", "owner-token-1", "nested-token-2", "header-token", "cookie-value"]) {
      expect(serialized).not.toContain(leaked);
    }
    expect(out.route).toBe("/api/auth/login");
    expect((out.nested as Record<string, unknown>).count).toBe(3);
    expect((out.headers as Record<string, unknown>).accept).toBe("application/json");
  });

  it("sanitizes Error message, stack and cause", () => {
    const cause = new Error("inner failure password=cause-secret");
    const error = Object.assign(new Error("D1 failed token=error-secret"), { cause });
    const out = sanitizeLogValue(error) as { name: string; message: string; stack?: string; cause?: unknown };
    expect(out.name).toBe("Error");
    expect(out.message).not.toContain("error-secret");
    expect(out.message).toContain(REDACTED_VALUE);
    expect(out.stack ?? "").not.toContain("error-secret");
    expect(JSON.stringify(out.cause)).not.toContain("cause-secret");
  });

  it("handles circular references, deep nesting, huge arrays and huge strings", () => {
    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    expect(sanitizeLogValue(circular)).toEqual({ ok: true, self: "[Circular]" });

    let deep: Record<string, unknown> = { leaf: "value" };
    for (let i = 0; i < 8; i++) deep = { next: deep };
    expect(JSON.stringify(sanitizeLogValue(deep))).toContain("[MaxDepth]");

    const many = Array.from({ length: 75 }, (_, i) => i);
    const sanitizedArray = sanitizeLogValue(many) as unknown[];
    expect(sanitizedArray.length).toBe(51);
    expect(String(sanitizedArray[50])).toContain("more items");

    const huge = sanitizeLogValue("a".repeat(MAX_LOG_TEXT_LENGTH + 100)) as string;
    expect(huge).toContain("truncated:");
    expect(huge.length).toBeLessThan(MAX_LOG_TEXT_LENGTH + 100);
  });

  it("passes primitives through and stringifies bigint/symbol safely", () => {
    expect(sanitizeLogValue(null)).toBeNull();
    expect(sanitizeLogValue(undefined)).toBeUndefined();
    expect(sanitizeLogValue(12)).toBe(12);
    expect(sanitizeLogValue(false)).toBe(false);
    expect(sanitizeLogValue(123n)).toBe("123");
    expect(sanitizeLogValue(Symbol("s"))).toBe("Symbol(s)");
  });
});

describe("logError/logWarn/logInfo", () => {
  it("writes redacted arguments to the matching console method", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    logError("request failed", new Error("password=console-secret"), { token: "obj-secret" });
    logWarn("warn Bearer warn-token");
    logInfo("upgraded user-1 to PBKDF2");

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const errorArgs = JSON.stringify(errorSpy.mock.calls[0]);
    expect(errorArgs).not.toContain("console-secret");
    expect(errorArgs).not.toContain("obj-secret");
    expect(errorArgs).toContain("request failed");
    expect(JSON.stringify(warnSpy.mock.calls[0])).not.toContain("warn-token");
    expect(JSON.stringify(infoSpy.mock.calls[0])).toContain("upgraded user-1 to PBKDF2");
  });
});
