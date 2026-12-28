// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

vi.mock("../hooks/useAuth", () => ({
  useAuth: () => ({
    session: null,
    isAuthenticated: false,
    isAdmin: false,
    isUser: false,
    maxStocks: null,
    maxIndices: null,
    loading: false,
    login: vi.fn(async () => ({ ok: false })),
    adminLogin: vi.fn(async () => ({ ok: false })),
    logout: vi.fn(),
    getHeaders: () => ({}),
    getAdminHeaders: () => ({}),
  }),
}));

vi.mock("../hooks/useTurnstileConfig", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    useTurnstileConfig: ({
      onLockout,
    }: {
      onLockout?: (lockout: {
        locked: boolean;
        remainingSeconds: number;
        remainingAttempts: number;
      }) => void;
    }) => {
      const notified = React.useRef(false);
      React.useEffect(() => {
        if (notified.current) return;
        notified.current = true;
        onLockout?.({ locked: true, remainingSeconds: 1, remainingAttempts: 0 });
      }, [onLockout]);
      return { siteKey: "test-site-key", loading: false };
    },
  };
});

vi.mock("./TurnstileWidget", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const TurnstileWidget = React.forwardRef(
    (_props: { siteKey: string; onVerify?: (token: string) => void }, ref) => {
      React.useImperativeHandle(ref, () => ({ reset: vi.fn() }));
      return React.createElement("div", { "data-testid": "mock-turnstile" });
    },
  );
  TurnstileWidget.displayName = "TurnstileWidget";
  return { TurnstileWidget };
});

import { AuthModal } from "./AuthModal";
import { AdminDashboard } from "./AdminDashboard";
import { PortfolioManagerPage } from "./PortfolioManagerPage";
import { ToastProvider } from "./Toast";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("C8: lockout expiry clears the stale remaining-attempts state", () => {
  it("AuthModal stops showing the exhausted attempt counter after expiry", async () => {
    render(
      <ToastProvider>
        <AuthModal isOpen onClose={vi.fn()} />
      </ToastProvider>,
    );

    expect(screen.getByText(/管理者ログインのセキュリティロック発動中/)).toBeTruthy();
    expect(screen.getByText(/残り試行可能回数: 0回/)).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(screen.queryByText(/管理者ログインのセキュリティロック発動中/)).toBeNull();
    expect(screen.queryByText(/残り試行可能回数/)).toBeNull();
  });

  it("AdminDashboard clears the failed-attempt banner after expiry", async () => {
    render(
      <ToastProvider>
        <AdminDashboard
          indices={[]}
          onBackToApp={vi.fn()}
          onRefreshIndices={vi.fn(async () => {})}
          saveCustomIndex={vi.fn(async () => ({ ok: true }))}
          deleteCustomIndex={vi.fn(async () => ({ ok: true }))}
        />
      </ToastProvider>,
    );

    expect(screen.getByText(/セキュリティロック発動中/)).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.queryByText(/セキュリティロック発動中/)).toBeNull();
    expect(screen.queryByText(/残り試行可能回数/)).toBeNull();
  });

  it("PortfolioManagerPage clears the exhausted attempt counter after expiry", async () => {
    render(
      <ToastProvider>
        <PortfolioManagerPage onNavigate={vi.fn()} onOpenStockDetail={vi.fn()} />
      </ToastProvider>,
    );

    expect(screen.getByText(/セキュリティロック発動中/)).toBeTruthy();
    expect(screen.getByText(/残り試行可能回数: 0回/)).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(screen.queryByText(/セキュリティロック発動中/)).toBeNull();
    expect(screen.queryByText(/残り試行可能回数/)).toBeNull();
  });
});
