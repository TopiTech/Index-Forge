// @vitest-environment jsdom
/**
 * Regression tests for the JST account-creation date column in the admin console.
 *
 * The list rendered `toLocaleDateString("ja-JP")` without a time zone, so an
 * account created late in the JST evening showed the previous day to viewers
 * west of Japan, even though every other timestamp in the app is labelled JST.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("../hooks/useAuth", () => ({
  useAuth: () => ({
    session: {
      id: "admin-master",
      name: "管理者",
      role: "admin",
      password: "",
      adminToken: "admin-token",
    },
    isAdmin: true,
    adminLogin: vi.fn(),
    logout: vi.fn(),
    getAdminHeaders: () => ({ "x-admin-session": "admin-token" }),
  }),
}));

vi.mock("./Toast", () => ({
  useToast: () => ({
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));

import { AdminDashboard, formatAdminCreatedDate } from "./AdminDashboard";

describe("formatAdminCreatedDate", () => {
  it("formats epoch seconds as a JST calendar date even when UTC is the previous day", () => {
    // 2026-12-28T16:30:00Z == 2026-12-29 01:30 JST
    const createdAt = Date.UTC(2026, 11, 28, 16, 30) / 1000;
    expect(formatAdminCreatedDate(createdAt)).toBe("2026/12/29");
  });

  it("formats a midday JST timestamp without shifting it", () => {
    // 2026-01-05T03:00:00Z == 2026-01-05 12:00 JST
    const createdAt = Date.UTC(2026, 0, 5, 3, 0) / 1000;
    expect(formatAdminCreatedDate(createdAt)).toBe("2026/01/05");
  });

  it("returns the placeholder for unusable values instead of Invalid Date", () => {
    expect(formatAdminCreatedDate(Number.NaN)).toBe("--");
    expect(formatAdminCreatedDate(Number.POSITIVE_INFINITY)).toBe("--");
    expect(formatAdminCreatedDate(0)).toBe("--");
    expect(formatAdminCreatedDate(-5)).toBe("--");
    expect(formatAdminCreatedDate(8_640_000_000_001)).toBe("--");
    expect(formatAdminCreatedDate("1767000000")).toBe("--");
    expect(formatAdminCreatedDate(null)).toBe("--");
    expect(formatAdminCreatedDate(undefined)).toBe("--");
  });
});

describe("AdminDashboard password list creation date", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows the JST creation date of a listed account", async () => {
    const createdAt = Date.UTC(2026, 11, 28, 16, 30) / 1000;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/admin/passwords")) {
          return new Response(
            JSON.stringify([
              {
                id: "pwd-1",
                name: "テストユーザー",
                role: "user",
                max_stocks: 10,
                max_indices: 5,
                is_active: 1,
                created_at: createdAt,
              },
            ]),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    render(
      <AdminDashboard
        indices={[]}
        onBackToApp={() => {}}
        onRefreshIndices={async () => {}}
        saveCustomIndex={async () => ({ ok: true })}
        deleteCustomIndex={async () => ({ ok: true })}
      />,
    );

    expect(await screen.findByText("テストユーザー")).toBeTruthy();
    expect(screen.getByText("2026/12/29")).toBeTruthy();
  });
});
