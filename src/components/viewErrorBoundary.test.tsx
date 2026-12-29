// @vitest-environment jsdom
/**
 * Regression tests for the view-level error boundary.
 *
 * A render error (or a lazy chunk that fails to load) in a single view used to
 * propagate to the root boundary in `main.tsx`, which replaced the whole app —
 * no header, sidebar or navigation — and could not recover from a rejected
 * dynamic import. These tests pin the two guarantees the view boundary adds:
 * the application shell survives a failing view, and leaving the broken view
 * (or retrying it) clears the boundary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import App from "../App";
import { ToastProvider } from "./Toast";
import { ViewErrorBoundary, ViewErrorFallback } from "./ErrorFallback";
import type { CustomIndex } from "../data/indices";

const { mockState } = vi.hoisted(() => {
  const indexA: CustomIndex = {
    id: "index-a",
    name: "Index A",
    description: "Real index",
    baseValue: 1000,
    basket: [{ ticker: "7203", name: "トヨタ自動車", theme: "自動車", weight: 100 }],
  };
  return {
    mockState: {
      indices: [indexA] as CustomIndex[],
      selectedIndex: indexA as CustomIndex | null,
    },
  };
});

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

vi.mock("../hooks/useIndices", () => ({
  useIndices: () => ({
    indices: mockState.indices,
    selectedIndex: mockState.selectedIndex,
    selectIndex: vi.fn(),
    loading: false,
    error: null,
    saveCustomIndex: vi.fn(async () => ({ ok: true })),
    deleteCustomIndex: vi.fn(async () => ({ ok: true })),
    addStockToIndex: vi.fn(async () => ({ ok: true })),
    removeStockFromIndex: vi.fn(async () => ({ ok: true })),
    refreshIndices: vi.fn(async () => {}),
    isOwner: () => false,
  }),
  resolveSelectedIndex: (indices: CustomIndex[]) => indices[0] ?? null,
}));

vi.mock("../hooks/useBenchmark", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/useBenchmark")>();
  return {
    ...actual,
    useBenchmark: () => ({
      selectedBenchmark: "^N225" as const,
      setSelectedBenchmark: vi.fn(),
      benchmarkData: null,
      loading: false,
      error: null,
      availableBenchmarks: actual.AVAILABLE_BENCHMARKS,
      refetch: vi.fn(),
      lastUpdatedAt: null,
    }),
  };
});

vi.mock("../hooks/useCalculation", () => ({
  useCalculation: () => ({
    customSeries: [],
    stockDetails: [],
    loading: false,
    syncing: false,
    syncProgress: 0,
    syncWarnings: [],
    error: null,
    recalculate: vi.fn(),
    lastUpdatedAt: null,
  }),
}));

vi.mock("./MarketOverviewPage", () => ({
  MarketOverviewPage: () => {
    throw new Error("市場概観の描画に失敗");
  },
}));

function installMatchMedia(): void {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  window.localStorage.clear();
  window.localStorage.setItem("indexforge_tutorial_seen_v1", "true");
  window.history.replaceState({}, "", "/");
  window.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  installMatchMedia();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ),
  );
});

afterEach(() => {
  cleanup();
  consoleErrorSpy.mockRestore();
  vi.unstubAllGlobals();
});

function Bomb({ shouldThrow }: { shouldThrow: boolean }) {
  if (shouldThrow) throw new Error("描画に失敗しました");
  return <div>復旧したビュー</div>;
}

describe("ViewErrorBoundary", () => {
  it("renders children unchanged while nothing throws", () => {
    render(
      <ViewErrorBoundary resetKey="dashboard">
        <Bomb shouldThrow={false} />
      </ViewErrorBoundary>,
    );
    expect(screen.getByText("復旧したビュー")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows an in-place fallback with retry and reload actions on a render error", () => {
    render(
      <ViewErrorBoundary resetKey="market">
        <div>
          <Bomb shouldThrow />
        </div>
      </ViewErrorBoundary>,
    );
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("描画に失敗しました");
    expect(screen.getByRole("button", { name: /再試行/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "ページを更新" })).toBeTruthy();
  });

  it("recovers when 再試行 is pressed after the cause is gone", () => {
    let shouldThrow = true;
    function Switchable() {
      return <Bomb shouldThrow={shouldThrow} />;
    }
    render(
      <ViewErrorBoundary resetKey="market">
        <Switchable />
      </ViewErrorBoundary>,
    );
    expect(screen.getByRole("alert").textContent).toContain("描画に失敗しました");

    shouldThrow = false;
    fireEvent.click(screen.getByRole("button", { name: /再試行/ }));
    expect(screen.getByText("復旧したビュー")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears a caught error when the view identity (resetKey) changes", () => {
    const { rerender } = render(
      <ViewErrorBoundary resetKey="market">
        <Bomb shouldThrow />
      </ViewErrorBoundary>,
    );
    expect(screen.getByRole("alert").textContent).toContain("描画に失敗しました");

    rerender(
      <ViewErrorBoundary resetKey="disclaimer">
        <div>免責事項のビュー</div>
      </ViewErrorBoundary>,
    );
    expect(screen.getByText("免責事項のビュー")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps showing the fallback when resetKey stays the same and the child still throws", () => {
    const { rerender } = render(
      <ViewErrorBoundary resetKey="market">
        <Bomb shouldThrow />
      </ViewErrorBoundary>,
    );
    rerender(
      <ViewErrorBoundary resetKey="market">
        <Bomb shouldThrow />
      </ViewErrorBoundary>,
    );
    expect(screen.getByRole("alert").textContent).toContain("描画に失敗しました");
  });

  it("renders the fallback message and actions as a standalone component", () => {
    const onRetry = vi.fn();
    render(<ViewErrorFallback error="何かが壊れました" onRetry={onRetry} />);
    expect(screen.getByRole("alert").textContent).toContain("何かが壊れました");
    fireEvent.click(screen.getByRole("button", { name: /再試行/ }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("App view boundary integration", () => {
  it("keeps the app shell alive when a lazy view throws and recovers after navigating away", async () => {
    window.history.replaceState({}, "", "/market");
    render(
      <ToastProvider>
        <App />
      </ToastProvider>,
    );

    // The failing view is replaced by the fallback instead of blanking the app.
    expect(await screen.findByText("市場概観の描画に失敗")).toBeTruthy();
    expect(screen.getByRole("button", { name: /再試行/ })).toBeTruthy();
    // The shell (header banner + navigation) is still interactive.
    expect(screen.getByRole("banner")).toBeTruthy();
    const disclaimerLinks = screen.getAllByRole("button", { name: "免責事項へ移動" });
    expect(disclaimerLinks.length).toBeGreaterThan(0);

    // Navigating to another view clears the boundary without a manual retry.
    fireEvent.click(disclaimerLinks[0]);
    await waitFor(() => {
      expect(screen.queryByText("市場概観の描画に失敗")).toBeNull();
    });
    expect(screen.getByRole("banner")).toBeTruthy();
  });
});
