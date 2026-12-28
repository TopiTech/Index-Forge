// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { StockQuoteFundamentals } from "../lib/marketDataService";

const { fetchScreenerStocksMock } = vi.hoisted(() => ({
  fetchScreenerStocksMock: vi.fn(),
}));

vi.mock("../lib/marketDataService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/marketDataService")>();
  return { ...actual, fetchScreenerStocks: fetchScreenerStocksMock };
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
    login: vi.fn(),
    adminLogin: vi.fn(),
    logout: vi.fn(),
    getHeaders: () => ({}),
    getAdminHeaders: () => ({}),
  }),
}));

import { ScreenerPage } from "./ScreenerPage";
import { Sidebar } from "./Sidebar";
import { Tutorial3DScene } from "./Tutorial3DScene";
import { ToastProvider } from "./Toast";

function quote(
  ticker: string,
  name: string,
  changePercent: number,
): StockQuoteFundamentals {
  return {
    ticker,
    name,
    theme: "自動車",
    sector: "製造",
    market: "PRIME",
    price: 2800,
    change: 0,
    changePercent,
    volume: 1000,
    previousClose: 2800,
    dayHigh: 2820,
    dayLow: 2780,
    yearHigh: 3200,
    yearLow: 2000,
    marketCap: 1000000,
    per: 12,
    pbr: 1,
    dividendYield: 2,
    roe: 8,
    equityRatio: 50,
    eps: 200,
    dps: 40,
    sparkline: [2700, 2750, 2800],
    technicalSignal: "NEUTRAL",
    historicalFinances: [],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchScreenerStocksMock.mockResolvedValue([
    quote("7203", "トヨタ自動車", 0),
    quote("6758", "ソニーグループ", 1.2),
  ]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("C6: screener sparkline tone", () => {
  it("renders a neutral sparkline with the muted color and a positive one in green", async () => {
    render(
      <ToastProvider>
        <ScreenerPage onNavigate={vi.fn()} onOpenStockDetail={vi.fn()} />
      </ToastProvider>,
    );

    await screen.findAllByText("トヨタ自動車");

    const neutralRow = screen.getAllByText("トヨタ自動車")[0].closest("tr");
    expect(neutralRow).not.toBeNull();
    const neutralLine = neutralRow?.querySelector("polyline");
    expect(neutralLine?.getAttribute("stroke")).toBe("var(--text-muted)");

    const positiveRow = screen.getAllByText("ソニーグループ")[0].closest("tr");
    expect(positiveRow).not.toBeNull();
    const positiveLine = positiveRow?.querySelector("polyline");
    expect(positiveLine?.getAttribute("stroke")).toBe("var(--color-positive)");
  });
});

describe("C7: Tutorial3DScene reduced-motion ownership", () => {
  it("does not mutate the parent-owned isAutoRotatePaused flag", () => {
    const scene = Object.create(Tutorial3DScene.prototype) as Tutorial3DScene;
    scene.isAutoRotatePaused = false;
    scene.isReducedMotion = false;
    Object.assign(scene, {
      currentLookAt: { copy: () => {} },
      targetLookAt: {},
      updateCameraPosition: () => {},
    });
    const internals = scene as unknown as {
      currentRadius: number;
      targetRadius: number;
      currentTheta: number;
      targetTheta: number;
      currentPhi: number;
      targetPhi: number;
    };
    internals.currentRadius = 14;
    internals.targetRadius = 14;
    internals.currentTheta = 0.25;
    internals.targetTheta = 0.25;
    internals.currentPhi = 0.35;
    internals.targetPhi = 0.35;

    scene.setReducedMotion(true);
    expect(scene.isReducedMotion).toBe(true);
    expect(scene.isAutoRotatePaused).toBe(false);

    scene.setReducedMotion(false);
    expect(scene.isReducedMotion).toBe(false);
    expect(scene.isAutoRotatePaused).toBe(false);
  });
});

describe("C5: mobile navigation drawer yields Tab to a modal above it", () => {
  it("does not trap Tab while a modal dialog is open", async () => {
    const onRequestClose = vi.fn();
    render(
      <Sidebar
        currentView="dashboard"
        navigateTo={vi.fn()}
        isOpen
        onRequestClose={onRequestClose}
      />,
    );

    const modal = document.createElement("div");
    modal.setAttribute("data-modal-dialog", "");
    modal.setAttribute("role", "dialog");
    const modalButton = document.createElement("button");
    modalButton.type = "button";
    modalButton.textContent = "modal-button";
    modal.appendChild(modalButton);
    document.body.appendChild(modal);

    try {
      await waitFor(() => expect(document.querySelector("[data-modal-dialog]")).not.toBeNull());
      modalButton.focus();

      const tabEvent = new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        document.dispatchEvent(tabEvent);
      });
      expect(tabEvent.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(modalButton);

      const escapeEvent = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        document.dispatchEvent(escapeEvent);
      });
      expect(onRequestClose).not.toHaveBeenCalled();
    } finally {
      modal.remove();
    }
  });
});
