// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { GlobalSearchModal } from "./GlobalSearchModal";
import { AddStockModal } from "./AddStockModal";
import { EditPasswordModal } from "./EditPasswordModal";
import { buildSimulationChartData } from "./SimulationPreview";
import { getWebGL2Context } from "./Tutorial3DScene";
import { TurnstileWidget, type TurnstileWidgetRef } from "./TurnstileWidget";
import { ADMIN_SESSION_EXPIRED_MESSAGE, getStoredAuth, storeAuth } from "../lib/auth";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
  document
    .querySelectorAll('script[src*="challenges.cloudflare.com/turnstile"]')
    .forEach((el) => el.remove());
  delete window.turnstile;
  delete window.onloadTurnstileCallback;
});

describe("2026-12-29 UI Review Fixes", () => {
  it("deduplicates macro symbols in GlobalSearchModal and exposes aria-pressed on category buttons", () => {
    render(
      <GlobalSearchModal
        isOpen={true}
        onClose={() => {}}
        onNavigate={() => {}}
        availableIndices={[]}
      />,
    );

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "^N225" } });

    const options = screen.getAllByRole("option");
    const n225Matches = options.filter((opt) => opt.textContent?.includes("^N225"));
    expect(n225Matches).toHaveLength(1);

    const allBtn = screen.getByRole("button", { name: /すべて/ });
    expect(allBtn.getAttribute("aria-pressed")).toBe("true");
  });

  it("blocks duplicate submissions and disables inputs while AddStockModal is submitting", async () => {
    let resolveAdd: ((v: { ok: boolean }) => void) | null = null;
    const onAddStock = vi.fn(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          resolveAdd = resolve;
        }),
    );

    render(
      <AddStockModal
        isOpen={true}
        indexName="テスト指数"
        onClose={() => {}}
        onAddStock={onAddStock}
        currentCount={3}
        maxStocks={10}
      />,
    );

    const tickerInput = screen.getByLabelText(/銘柄コード/) as HTMLInputElement;
    const nameInput = screen.getByLabelText(/銘柄名/) as HTMLInputElement;
    fireEvent.change(tickerInput, { target: { value: "7203" } });
    fireEvent.change(nameInput, { target: { value: "トヨタ自動車" } });

    const form = tickerInput.closest("form")!;
    fireEvent.submit(form);
    await waitFor(() => expect(onAddStock).toHaveBeenCalledTimes(1));
    expect(tickerInput.disabled).toBe(true);

    // Submitting again while loading must be ignored.
    fireEvent.submit(form);
    expect(onAddStock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveAdd?.({ ok: true });
    });
  });

  it("clears admin session on 403 and sets autoComplete=new-password in EditPasswordModal", async () => {
    storeAuth({
      password: "admin-password",
      role: "admin",
      id: "admin-master",
      name: "管理者",
      maxStocks: null,
      maxIndices: null,
      adminToken: "expired-admin-token-123456",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "Forbidden" }), {
            status: 403,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    render(
      <EditPasswordModal
        isOpen={true}
        onClose={() => {}}
        onSuccess={() => {}}
        getHeaders={() => ({ "x-admin-session": "expired-admin-token-123456" })}
        item={{
          id: "user-1",
          name: "テストユーザー",
          role: "user",
          max_stocks: 10,
          max_indices: 5,
          is_active: 1,
          created_at: 1700000000,
        }}
      />,
    );

    const secretInput = document.getElementById("edit-pw-secret") as HTMLInputElement;
    expect(secretInput.getAttribute("autocomplete")).toBe("new-password");

    const form = secretInput.closest("form")!;
    fireEvent.submit(form);

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(ADMIN_SESSION_EXPIRED_MESSAGE);
    });
    expect(getStoredAuth()?.adminToken).toBeUndefined();
  });

  it("falls back to baseValue in buildSimulationChartData when first series point is 0 or NaN", () => {
    const points = buildSimulationChartData(
      [
        { date: "2025-01-01", value: 0, close: 0 },
        { date: "2025-01-02", value: 1100, close: 1100 },
      ],
      [],
      1000,
    );
    expect(points).toHaveLength(2);
    expect(points[1].customReturnPct).toBe(10);
  });

  it("returns null from getWebGL2Context when the WebGL2 context is already lost", () => {
    const canvas = document.createElement("canvas");
    vi.spyOn(canvas, "getContext").mockReturnValue({
      isContextLost: () => true,
    } as unknown as WebGL2RenderingContext);

    expect(getWebGL2Context(canvas)).toBeNull();
  });

  it("does not tear down an in-flight Turnstile script when reset() is called before load completes", () => {
    const ref = React.createRef<TurnstileWidgetRef>();
    render(<TurnstileWidget ref={ref} siteKey="test-site-key" onVerify={() => {}} />);

    const scriptBefore = document.querySelector(
      'script[src*="challenges.cloudflare.com/turnstile"]',
    );
    expect(scriptBefore).not.toBeNull();

    act(() => {
      ref.current?.reset();
    });

    const scriptAfter = document.querySelector(
      'script[src*="challenges.cloudflare.com/turnstile"]',
    );
    expect(scriptAfter).toBe(scriptBefore);
  });
});
