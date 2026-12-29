// @vitest-environment jsdom
/**
 * Behavioural regressions for C1 (stale Turnstile token after lockout),
 * C4 (rejected async submit must release the busy state) and C5 (the stock
 * limit follows the same `isUser` rule as the parent).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AuthModal } from "./AuthModal";
import { AddStockModal } from "./AddStockModal";

const { authMock } = vi.hoisted(() => ({
  authMock: {
    login: vi.fn(),
    adminLogin: vi.fn(),
    loading: false,
    isUser: true,
  },
}));

vi.mock("../hooks/useAuth", () => ({ useAuth: () => authMock }));

type TurnstileParams = {
  sitekey?: string;
  callback?: (token: string) => void;
  "expired-callback"?: () => void;
};

const { turnstileMock } = vi.hoisted(() => ({
  turnstileMock: {
    params: [] as TurnstileParams[],
    reset: vi.fn(),
    remove: vi.fn(),
  },
}));

function installTurnstile(): void {
  turnstileMock.params.length = 0;
  turnstileMock.reset.mockClear();
  turnstileMock.remove.mockClear();
  Object.defineProperty(window, "turnstile", {
    configurable: true,
    value: {
      render: vi.fn((_container: unknown, params: TurnstileParams) => {
        turnstileMock.params.push(params);
        return `widget-${turnstileMock.params.length}`;
      }),
      reset: turnstileMock.reset,
      remove: turnstileMock.remove,
    },
  });
}

function stubConfigFetch(lockout?: { locked: boolean; remainingSeconds: number; remainingAttempts: number }): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify({ siteKey: "test-site-key", lockout }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ),
  );
}

function getSubmitButton(): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>(
    '#auth-modal-form button[type="submit"]',
  ) as HTMLButtonElement;
}

// These tests run under a fully parallel suite; the default 1s waitFor budget
// was occasionally exhausted before React committed a single mocked update.
const WAIT = { timeout: 5000 };

/**
 * Wait for the Turnstile widget rendered with the *configured* site key.
 *
 * AuthModal renders immediately with the local fallback key, then re-renders
 * the widget once `/api/auth/turnstile-config` resolves with `test-site-key`.
 * The widget's effect marks the previous render's callback `isMounted = false`,
 * so invoking the stale callback silently dropped the token and the later
 * submit failed validation instead of calling adminLogin. Waiting for the
 * configured key makes the callback under test the live one.
 */
async function waitForConfiguredTurnstile(): Promise<void> {
  await waitFor(() => {
    const latest = turnstileMock.params[turnstileMock.params.length - 1];
    expect(latest?.sitekey).toBe("test-site-key");
  }, WAIT);
}

beforeEach(() => {
  authMock.login.mockReset();
  authMock.adminLogin.mockReset();
  authMock.loading = false;
  authMock.isUser = true;
  stubConfigFetch();
  installTurnstile();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "turnstile");
  localStorage.clear();
});

/**
 * Expire the running lockout without depending on real elapsed time.
 *
 * The lockout countdown derives the remaining seconds from `Date.now()` and
 * re-checks synchronously when `visibilitychange` fires, so pinning the clock
 * to a fixed base and then jumping past the deadline expires the lockout in
 * the same tick. A real 3-second wait raced the parallel test runner: when the
 * event loop stalled past the deadline the first interval tick already saw 0
 * and the lockout banner never painted.
 */
function jumpPastLockout(nowMock: { mockReturnValue: (value: number) => unknown }, baseNow: number, seconds: number): void {
  nowMock.mockReturnValue(baseNow + (seconds + 1) * 1000);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

describe("C1: admin lockout discards the solved Turnstile token", () => {
  it("requires a fresh token after the lockout expires", async () => {
    // A long lockout cannot expire on its own while the assertion runs; the
    // test expires it explicitly through jumpPastLockout instead of racing a
    // real-time window.
    const LOCKOUT_SECONDS = 30;
    const baseNow = Date.now();
    const nowMock = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    authMock.adminLogin.mockResolvedValue({
      ok: false,
      locked: true,
      remainingSeconds: LOCKOUT_SECONDS,
      remainingAttempts: 0,
    });
    const onClose = vi.fn();
    render(<AuthModal isOpen onClose={onClose} />);

    await waitForConfiguredTurnstile();
    fireEvent.change(screen.getByLabelText(/管理者パスワード/), { target: { value: "secret" } });
    fireEvent.change(document.getElementById("auth-modal-secret-code-input") as HTMLInputElement, {
      target: { value: "code" },
    });
    act(() => {
      turnstileMock.params[turnstileMock.params.length - 1].callback?.("stale-token");
    });
    fireEvent.submit(document.getElementById("auth-modal-form") as HTMLFormElement);
    await waitFor(
      () => expect(authMock.adminLogin).toHaveBeenCalledWith("secret", "code", "stale-token"),
      WAIT,
    );

    // The lockout warning replaces the widget while the countdown runs.
    await waitFor(
      () => expect(screen.getByText("管理者ログインのセキュリティロック発動中")).toBeTruthy(),
      WAIT,
    );
    expect(document.querySelector(".turnstile-wrapper")).toBeNull();

    // The widget remounts after expiry, but the old token must not come back.
    jumpPastLockout(nowMock, baseNow, LOCKOUT_SECONDS);
    await waitFor(() => expect(document.querySelector(".turnstile-wrapper")).not.toBeNull(), WAIT);
    expect(getSubmitButton().disabled).toBe(true);
    expect(authMock.adminLogin).toHaveBeenCalledTimes(1);

    act(() => {
      turnstileMock.params[turnstileMock.params.length - 1].callback?.("fresh-token");
    });
    fireEvent.submit(document.getElementById("auth-modal-form") as HTMLFormElement);
    await waitFor(() => expect(authMock.adminLogin).toHaveBeenCalledTimes(2), WAIT);
    expect(authMock.adminLogin).toHaveBeenLastCalledWith("secret", "code", "fresh-token");
  });
});

describe("C4: rejected submissions release the busy state", () => {
  it("lets the user retry and cancel after onAddStock rejects", async () => {
    const onAddStock = vi.fn().mockRejectedValue(new Error("通信に失敗しました"));
    const onClose = vi.fn();
    render(
      <AddStockModal
        isOpen
        onClose={onClose}
        indexName="テスト指数"
        currentCount={1}
        maxStocks={null}
        onAddStock={onAddStock}
      />,
    );

    fireEvent.change(screen.getByLabelText(/銘柄コード/), { target: { value: "7203" } });
    fireEvent.change(screen.getByLabelText(/銘柄名/), { target: { value: "トヨタ" } });
    fireEvent.submit(document.getElementById("add-stock-form") as HTMLFormElement);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("通信に失敗しました"));
    expect((screen.getByRole("button", { name: "キャンセル" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "銘柄を追加" }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("lets the user retry and cancel after user login rejects", async () => {
    authMock.login.mockRejectedValue(new Error("認証サービスに接続できません"));
    const onClose = vi.fn();
    render(<AuthModal isOpen onClose={onClose} />);

    fireEvent.click(screen.getByRole("button", { name: "一般ユーザー" }));
    fireEvent.change(screen.getByLabelText(/アクセスパスワード/), { target: { value: "pw" } });
    fireEvent.submit(document.getElementById("auth-modal-form") as HTMLFormElement);

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("認証サービスに接続できません"),
    );
    expect((screen.getByRole("button", { name: "キャンセル" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("C5: the stock limit applies only to general users", () => {
  it("ignores maxStocks for admins and uses permission/plan wording for users", () => {
    authMock.isUser = false;
    const props = {
      isOpen: true,
      onClose: () => {},
      indexName: "テスト指数",
      currentCount: 5,
      maxStocks: 2,
      onAddStock: vi.fn(async () => ({ ok: true })),
    };
    const { rerender } = render(<AddStockModal {...props} />);

    expect(screen.queryByText(/に達しているため/)).toBeNull();
    fireEvent.change(screen.getByLabelText(/銘柄コード/), { target: { value: "7203" } });
    fireEvent.change(screen.getByLabelText(/銘柄名/), { target: { value: "トヨタ" } });
    expect((screen.getByRole("button", { name: "銘柄を追加" }) as HTMLButtonElement).disabled).toBe(false);

    authMock.isUser = true;
    rerender(<AddStockModal {...props} />);
    expect(screen.getByText(/現在の権限\/プランで許可されている銘柄数上限/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "銘柄を追加" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(document.getElementById("add-stock-form") as HTMLFormElement);
    expect(screen.getByRole("alert").textContent).toContain("この権限/プランの上限（最大2銘柄）");
  });
});

describe("AuthModal lockout & reset isolation", () => {
  it("preserves general-user login errors when a background admin lockout countdown expires", async () => {
    const LOCKOUT_SECONDS = 30;
    const baseNow = Date.now();
    const nowMock = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    authMock.adminLogin.mockResolvedValue({
      ok: false,
      locked: true,
      remainingSeconds: LOCKOUT_SECONDS,
      remainingAttempts: 0,
    });
    authMock.login.mockResolvedValue({
      ok: false,
      error: "ユーザーパスワードが誤っています",
    });

    render(<AuthModal isOpen onClose={vi.fn()} />);

    await waitForConfiguredTurnstile();
    fireEvent.change(screen.getByLabelText(/管理者パスワード/), { target: { value: "secret" } });
    fireEvent.change(document.getElementById("auth-modal-secret-code-input") as HTMLInputElement, {
      target: { value: "code" },
    });
    act(() => {
      turnstileMock.params[turnstileMock.params.length - 1].callback?.("tok");
    });
    fireEvent.submit(document.getElementById("auth-modal-form") as HTMLFormElement);
    await waitFor(
      () => expect(screen.getByText("管理者ログインのセキュリティロック発動中")).toBeTruthy(),
      WAIT,
    );

    // Switch to user mode and submit an invalid password while admin lockout countdown finishes.
    fireEvent.click(screen.getByRole("button", { name: "一般ユーザー" }));
    fireEvent.change(screen.getByLabelText(/アクセスパスワード/), { target: { value: "wrong" } });
    fireEvent.submit(document.getElementById("auth-modal-form") as HTMLFormElement);
    await waitFor(
      () => expect(screen.getByRole("alert").textContent).toContain("ユーザーパスワードが誤っています"),
      WAIT,
    );

    // Expire the background admin lockout while the general-user error is shown.
    jumpPastLockout(nowMock, baseNow, LOCKOUT_SECONDS);
    expect(screen.getByRole("alert").textContent).toContain("ユーザーパスワードが誤っています");

    // The lockout really expired: the admin form is unlocked and the widget is back.
    // (Switching modes clears the error, so this check comes after the assertion above.)
    fireEvent.click(screen.getByRole("button", { name: "管理者ログイン" }));
    await waitFor(
      () => expect(screen.queryByText("管理者ログインのセキュリティロック発動中")).toBeNull(),
      WAIT,
    );
    expect(document.querySelector(".turnstile-wrapper")).not.toBeNull();
  });

  it("clears transient password input and error state when closed externally via isOpen=false", async () => {
    authMock.login.mockResolvedValue({ ok: false, error: "テスト用エラー" });
    const { rerender } = render(<AuthModal isOpen onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "一般ユーザー" }));
    const input = screen.getByLabelText(/アクセスパスワード/) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "my-secret" } });
    fireEvent.submit(document.getElementById("auth-modal-form") as HTMLFormElement);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("テスト用エラー"));

    rerender(<AuthModal isOpen={false} onClose={vi.fn()} />);
    rerender(<AuthModal isOpen onClose={vi.fn()} />);

    expect((screen.getByLabelText(/アクセスパスワード/) as HTMLInputElement).value).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("mode selector stays locked while a submission is in flight", () => {
  it("disables both mode buttons until a pending admin login settles", async () => {
    let resolveAdminLogin: (value: { ok: boolean; error?: string }) => void = () => {};
    authMock.adminLogin.mockImplementation(
      () =>
        new Promise<{ ok: boolean; error?: string }>((resolve) => {
          resolveAdminLogin = resolve;
        }),
    );

    render(<AuthModal isOpen onClose={vi.fn()} />);
    await waitForConfiguredTurnstile();
    fireEvent.change(screen.getByLabelText(/管理者パスワード/), { target: { value: "secret" } });
    fireEvent.change(document.getElementById("auth-modal-secret-code-input") as HTMLInputElement, {
      target: { value: "code" },
    });
    act(() => {
      turnstileMock.params[turnstileMock.params.length - 1].callback?.("tok");
    });
    fireEvent.submit(document.getElementById("auth-modal-form") as HTMLFormElement);

    const adminModeButton = document.getElementById("auth-modal-mode-admin") as HTMLButtonElement;
    const userModeButton = document.getElementById("auth-modal-mode-user") as HTMLButtonElement;
    await waitFor(() => expect(authMock.adminLogin).toHaveBeenCalledTimes(1), WAIT);
    expect(adminModeButton.disabled).toBe(true);
    expect(userModeButton.disabled).toBe(true);

    // A click on the other mode must not switch the form while the request is pending.
    fireEvent.click(userModeButton);
    expect(userModeButton.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByLabelText(/管理者パスワード/)).toBeTruthy();

    await act(async () => {
      resolveAdminLogin({ ok: false, error: "管理者認証に失敗しました" });
    });
    await waitFor(
      () => expect(screen.getByRole("alert").textContent).toContain("管理者認証に失敗しました"),
      WAIT,
    );
    expect(adminModeButton.disabled).toBe(false);
    expect(userModeButton.disabled).toBe(false);

    fireEvent.click(userModeButton);
    expect(userModeButton.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByLabelText(/アクセスパスワード/)).toBeTruthy();
  });
});
