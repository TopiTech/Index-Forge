// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import App from "../App";
import { ToastProvider } from "./Toast";
import type { CustomIndex } from "../data/indices";

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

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
      syncWarnings: [] as string[],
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
    canEditSelectedIndex: false,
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
    syncWarnings: mockState.syncWarnings,
    error: null,
    recalculate: vi.fn(),
    lastUpdatedAt: null,
  }),
}));

vi.mock("./MarketOverviewPage", async () => {
  const { useRegisterFreshness } = await import("../contexts/FreshnessContext");
  return {
    MarketOverviewPage: () => {
      useRegisterFreshness("market", { updatedAt: 1700000000000 });
      return <div>MarketMock</div>;
    },
  };
});

function installMatchMedia(mobile: boolean): void {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: mobile && query.includes("max-width: 1080px"),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem("indexforge_tutorial_seen_v1", "true");
  window.history.replaceState({}, "", "/");
  window.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  window.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;
  mockState.syncWarnings = [];
  mockState.indices = [mockState.indices[0]];
  installMatchMedia(false);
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
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("H1: mobile dashboard drawer yields Escape and Tab to a modal above it", () => {
  it("keeps the drawer open when Escape closes the search modal", async () => {
    installMatchMedia(true);
    render(
      <ToastProvider>
        <App />
      </ToastProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /指数を選択/ }));
    const drawer = document.getElementById("index-sidebar");
    expect(drawer?.classList.contains("is-open")).toBe(true);

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await screen.findByRole("dialog", { name: "銘柄・指数の統合検索" }, { timeout: 5000 });

    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "銘柄・指数の統合検索" })).toBeNull(),
    );
    expect(document.getElementById("index-sidebar")?.classList.contains("is-open")).toBe(true);
  });
});

describe("H2: dashboard calculation sync warnings do not leak to other views", () => {
  it("does not show the partial-sync note on the market page", async () => {
    mockState.syncWarnings = ["一部銘柄の価格データが取得できませんでした: 7203"];
    window.history.replaceState({}, "", "/market");

    render(
      <ToastProvider>
        <App />
      </ToastProvider>,
    );

    await screen.findByText("MarketMock");
    await waitFor(() => expect(screen.getAllByText(/最終更新/).length).toBeGreaterThan(0));
    expect(screen.queryAllByText(/一部銘柄の取得に失敗/)).toHaveLength(0);
  });
});

describe("H3: an ephemeral preview index is not written to the URL", () => {
  it("omits a selected index id that is not part of the persisted list", async () => {
    mockState.selectedIndex = {
      id: "temp-123-abcdef",
      name: "一時プレビュー",
      description: "preview",
      baseValue: 1000,
      basket: [{ ticker: "7203", name: "トヨタ自動車", theme: "自動車", weight: 100 }],
    };

    render(
      <ToastProvider>
        <App />
      </ToastProvider>,
    );

    await waitFor(() => {
      expect(window.location.search).toContain("bm=%5EN225");
    });
    expect(window.location.search).not.toContain("index=");
    expect(window.location.search).not.toContain("temp-123");
  });
});
