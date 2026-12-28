// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  GlobalSearchModal,
  RECENT_SEARCHES_STORAGE_KEY,
  type RecentSearchItem,
} from "./GlobalSearchModal";
import type { CustomIndex } from "../data/indices";

const customIndex: CustomIndex = {
  id: "7203",
  name: "7203カスタム指数",
  description: "custom",
  baseValue: 1000,
  basket: [{ ticker: "7203", name: "トヨタ自動車", theme: "自動車", weight: 100 }],
};

beforeEach(() => {
  window.localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("C1: MACRO category filters out stocks and custom indices", () => {
  it("returns no stock/index results for a stock-like query", () => {
    render(
      <GlobalSearchModal
        isOpen
        onClose={vi.fn()}
        onNavigate={vi.fn()}
        availableIndices={[customIndex]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "主要指数・為替" }));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "7203" } });

    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText("一致する銘柄または指数が見つかりませんでした。")).toBeTruthy();
  });
});

describe("C3: selecting a recent search does not stack the 最近閲覧 suffix", () => {
  it("stores the original subtitle when a recent result is selected again", () => {
    const recent: RecentSearchItem = {
      id: "7203",
      title: "トヨタ自動車",
      subtitle: "7203 · プライム · 自動車",
      type: "stock",
      market: "PRIME",
      timestamp: Date.now(),
    };
    window.localStorage.setItem(RECENT_SEARCHES_STORAGE_KEY, JSON.stringify([recent]));

    render(
      <GlobalSearchModal isOpen onClose={vi.fn()} onNavigate={vi.fn()} availableIndices={[]} />,
    );

    const option = screen.getAllByRole("option")[0];
    expect(option.textContent).toContain("7203 · プライム · 自動車 · 最近閲覧");

    fireEvent.click(option);

    const stored = JSON.parse(
      window.localStorage.getItem(RECENT_SEARCHES_STORAGE_KEY) as string,
    ) as RecentSearchItem[];
    expect(stored[0].subtitle).toBe("7203 · プライム · 自動車");
  });

  it("shows a single suffix when legacy stored subtitle already has one", () => {
    const recent: RecentSearchItem = {
      id: "7203",
      title: "トヨタ自動車",
      subtitle: "7203 · プライム · 自動車 · 最近閲覧",
      type: "stock",
      market: "PRIME",
      timestamp: Date.now(),
    };
    window.localStorage.setItem(RECENT_SEARCHES_STORAGE_KEY, JSON.stringify([recent]));

    render(
      <GlobalSearchModal isOpen onClose={vi.fn()} onNavigate={vi.fn()} availableIndices={[]} />,
    );

    const option = screen.getAllByRole("option")[0];
    expect(option.textContent).toContain("7203 · プライム · 自動車 · 最近閲覧");
    expect(option.textContent).not.toContain("最近閲覧 · 最近閲覧");
  });
});
