import { afterEach, describe, expect, it, vi } from "vitest";
import {
  logEnvConfigWarningsOnce,
  normalizeOrigin,
  parseAllowedOrigins,
  resetEnvConfigWarningStateForTests,
  resolveWorkerEnvConfig,
  type WorkerEnvShape,
} from "./envConfig";
import { resetLogSecretsForTests } from "./logger";
import {
  formatTickerChange,
  formatTickerPrice,
  isAllowedOrigin,
  type Env,
} from "../../worker/internal-impl";

afterEach(() => {
  resetEnvConfigWarningStateForTests();
  resetLogSecretsForTests();
  vi.restoreAllMocks();
});

function toEnv(shape: WorkerEnvShape): Env {
  return shape as unknown as Env;
}

describe("normalizeOrigin", () => {
  it("canonicalises http(s) origins and strips paths/default ports", () => {
    expect(normalizeOrigin("https://Example.COM/")).toBe("https://example.com");
    expect(normalizeOrigin(" https://app.example.com:443/path?q=1 ")).toBe("https://app.example.com");
    expect(normalizeOrigin("http://localhost:5173/")).toBe("http://localhost:5173");
  });

  it("rejects wildcards, non-http schemes, credentials and non-URLs", () => {
    expect(normalizeOrigin("*")).toBeNull();
    expect(normalizeOrigin("https://*.example.com")).toBeNull();
    expect(normalizeOrigin("javascript:alert(1)")).toBeNull();
    expect(normalizeOrigin("ftp://files.example.com")).toBeNull();
    expect(normalizeOrigin("https://user:pass@example.com")).toBeNull();
    expect(normalizeOrigin("not-a-url")).toBeNull();
    expect(normalizeOrigin("")).toBeNull();
    expect(normalizeOrigin(null)).toBeNull();
    expect(normalizeOrigin(123)).toBeNull();
  });
});

describe("parseAllowedOrigins", () => {
  it("splits, trims, normalises, dedupes and reports invalid entries", () => {
    const parsed = parseAllowedOrigins(
      " https://a.example.com/ , https://b.example.com:443, https://a.example.com, *, not-a-url, , ",
    );
    expect(parsed.origins).toEqual(["https://a.example.com", "https://b.example.com"]);
    expect(parsed.invalid).toEqual(["*", "not-a-url"]);
  });

  it("returns empty results for non-string/empty input", () => {
    expect(parseAllowedOrigins(undefined)).toEqual({ origins: [], invalid: [] });
    expect(parseAllowedOrigins("")).toEqual({ origins: [], invalid: [] });
    expect(parseAllowedOrigins(42)).toEqual({ origins: [], invalid: [] });
  });

  it("caps the invalid entries echoed in the validation warning", () => {
    const invalid = Array.from({ length: 9 }, (_, i) => `bad-${i}`).join(",");
    const config = resolveWorkerEnvConfig({ DB: {}, ASSETS: {}, ALLOWED_ORIGINS: invalid });
    expect(config.invalidAllowedOrigins).toHaveLength(9);
    const warning = config.warnings.find((w) => w.includes("ALLOWED_ORIGINS"));
    expect(warning).toContain("bad-0");
    expect(warning).not.toContain("bad-8");
    expect(warning).toContain("and 4 more");
  });
});

describe("resolveWorkerEnvConfig", () => {
  it("reports missing bindings, blank secrets and non-string configuration", () => {
    const config = resolveWorkerEnvConfig({
      ADMIN_PASSWORD: "   ",
      ADMIN_SECRET_CODE: 123 as unknown as string,
      ALLOWED_ORIGINS: 42 as unknown as string,
    });
    expect(config.missingBindings).toEqual(["DB", "ASSETS"]);
    expect(config.adminPassword).toBeNull();
    expect(config.adminSecretCode).toBeNull();
    expect(config.allowedOrigins).toEqual([]);
    expect(config.warnings.join(" | ")).toContain('Worker binding "DB" is not configured');
    expect(config.warnings.join(" | ")).toContain('Worker binding "ASSETS" is not configured');
    expect(config.warnings.join(" | ")).toContain("ADMIN_PASSWORD is set but blank after trimming");
    expect(config.warnings.join(" | ")).toContain("ADMIN_SECRET_CODE must be a string");
    expect(config.warnings.join(" | ")).toContain("ALLOWED_ORIGINS must be a comma-separated string");
  });

  it("trims configured values and treats null/undefined env as an empty binding", () => {
    const config = resolveWorkerEnvConfig({
      DB: {},
      ASSETS: {},
      ADMIN_PASSWORD: "  pass-1234  ",
      TURNSTILE_SITE_KEY: " site-key ",
      TURNSTILE_SECRET_KEY: " secret-key ",
      ALLOWED_ORIGINS: "https://app.example.com/",
    });
    expect(config.missingBindings).toEqual([]);
    expect(config.warnings).toEqual([]);
    expect(config.adminPassword).toBe("pass-1234");
    expect(config.turnstileSiteKey).toBe("site-key");
    expect(config.turnstileSecretKey).toBe("secret-key");
    expect(config.allowedOrigins).toEqual(["https://app.example.com"]);

    const empty = resolveWorkerEnvConfig(null);
    expect(empty.missingBindings).toEqual(["DB", "ASSETS"]);
    expect(empty.allowedOrigins).toEqual([]);
  });

  it("logs each env warning once per env object and redacts credentials in invalid entries", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env = {
      DB: {},
      ASSETS: {},
      ALLOWED_ORIGINS: "https://user:top-secret-pass@example.com, *",
      ADMIN_PASSWORD: "   ",
    };
    logEnvConfigWarningsOnce(env);
    logEnvConfigWarningsOnce(env);
    const calls = warnSpy.mock.calls.map((args) => args.join(" "));
    expect(calls.some((line) => line.includes("invalid"))).toBe(true);
    expect(calls.some((line) => line.includes("ADMIN_PASSWORD is set but blank"))).toBe(true);
    expect(calls.join(" ")).not.toContain("top-secret-pass");
    expect(calls.filter((line) => line.includes("ADMIN_PASSWORD is set but blank"))).toHaveLength(1);
  });
});

describe("worker integration: isAllowedOrigin uses the validated allow-list", () => {
  it("allows canonical allowed origins and rejects wildcard/invalid configurations", () => {
    const env = toEnv({
      DB: {},
      ASSETS: {},
      ALLOWED_ORIGINS: "https://app.example.com/, https://UPPER.example.com:443, *, https://user:pw@x.example.com",
    });
    expect(isAllowedOrigin("https://app.example.com", env)).toBe(true);
    expect(isAllowedOrigin("https://upper.example.com", env)).toBe(true);
    expect(isAllowedOrigin("https://evil.example.com", env)).toBe(false);
    expect(isAllowedOrigin("https://x.example.com", env)).toBe(false);
  });

  it("keeps local development origins and rejects malformed origin headers", () => {
    expect(isAllowedOrigin("http://localhost:5173")).toBe(true);
    expect(isAllowedOrigin("http://[::1]:8787")).toBe(true);
    expect(isAllowedOrigin("not a url")).toBe(false);
    expect(isAllowedOrigin("https://evil.com", toEnv({ DB: {}, ASSETS: {}, ALLOWED_ORIGINS: "" }))).toBe(false);
  });
});

describe("worker integration: ticker formatters tolerate boundary precision", () => {
  it("clamps out-of-range/NaN decimals instead of throwing RangeError", () => {
    expect(formatTickerPrice(1234.5678, 25)).toBe((1234.5678).toLocaleString("en-US", {
      minimumFractionDigits: 20,
      maximumFractionDigits: 20,
    }));
    expect(formatTickerPrice(10, -1)).toBe("10");
    expect(formatTickerPrice(10, Number.NaN)).toBe("10.00");
    expect(formatTickerChange(1.2344, 3)).toBe("+1.234");
    expect(formatTickerChange(-0.0004, 3)).toBe("0.000");
    expect(formatTickerChange(0.4, 0)).toBe("0");
    expect(formatTickerChange(0.6, 0)).toBe("+1");
    expect(formatTickerChange(Number.POSITIVE_INFINITY, 2)).toBe("0.00");
  });

  it("keeps the historical 2- and 4-decimal output unchanged", () => {
    expect(formatTickerPrice(2850.5)).toBe("2,850.50");
    expect(formatTickerPrice(1.0845, 4)).toBe("1.0845");
    expect(formatTickerChange(-12.3456)).toBe("-12.35");
    expect(formatTickerChange(-0.00001, 4)).toBe("0.0000");
  });
});
