// @vitest-environment jsdom
/**
 * Regression tests for the conditional-request handling of the index list.
 *
 * The ETag and the response body form one conditional-request pair. The ETag
 * used to be written before the body was validated and outside the request
 * generation guard, so a failed body parse left the stored ETag paired with
 * the previous body: the next request legitimately answered 304 and the UI
 * silently kept the stale list.
 *
 * The list request also used to survive unmount, writing to state that no
 * longer had a consumer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { useIndices } from "./useIndices";

const CACHE_KEY = "osi_indices_cache";
const ETAG_KEY = "osi_indices_etag";

function indexPayload() {
  return [
    {
      id: "custom-1",
      name: "テスト指数",
      description: "",
      baseValue: 1000,
      basket: [{ ticker: "7203", name: "トヨタ", theme: "自動車", weight: 100 }],
    },
  ];
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useIndices conditional requests", () => {
  it("does not store an ETag when the response body cannot be parsed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("not json", {
            status: 200,
            headers: { "content-type": "application/json", etag: '"fresh-etag"' },
          }),
      ),
    );

    function Harness() {
      const { error } = useIndices();
      return <span data-testid="error">{error ?? ""}</span>;
    }

    const { getByTestId } = render(<Harness />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getByTestId("error").textContent).not.toBe("");
    // The ETag must not be stored without a matching body, otherwise the next
    // request answers 304 and the UI keeps the stale list.
    expect(window.localStorage.getItem(ETAG_KEY)).toBeNull();
  });

  it("stores the ETag together with the validated body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify(indexPayload()), {
            status: 200,
            headers: { "content-type": "application/json", etag: '"fresh-etag"' },
          }),
      ),
    );

    function Harness() {
      const { indices } = useIndices();
      return <span data-testid="count">{indices.length}</span>;
    }

    const { getByTestId } = render(<Harness />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getByTestId("count").textContent).toBe("1");
    expect(window.localStorage.getItem(ETAG_KEY)).toBe('"fresh-etag"');
    expect(window.localStorage.getItem(CACHE_KEY)).toContain("custom-1");
  });

  it("aborts the in-flight request when the consumer unmounts", async () => {
    let capturedSignal: AbortSignal | null = null;
    // The signal is assigned from inside the fetch mock, so it is read through
    // a getter: a direct read would keep the narrowed `null` type of the
    // initializer.
    const getCapturedSignal = (): AbortSignal | null => capturedSignal;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedSignal = init?.signal ?? null;
        return new Promise<Response>(() => {
          // Never resolves: the request must be cancelled by the unmount.
        });
      }),
    );

    function Harness() {
      useIndices();
      return <span data-testid="mounted">mounted</span>;
    }

    const { unmount } = render(<Harness />);

    await act(async () => {
      await Promise.resolve();
    });

    expect(getCapturedSignal()).not.toBeNull();
    expect(getCapturedSignal()?.aborted).toBe(false);

    unmount();

    expect(getCapturedSignal()?.aborted).toBe(true);
  });

  it("keeps the request abortable while the response body is still being read", async () => {
    let capturedSignal: AbortSignal | null = null;
    const bodyControl: { resolve: ((value: string) => void) | null } = { resolve: null };
    const pendingBody = new Promise<string>((resolve) => {
      bodyControl.resolve = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedSignal = init?.signal ?? null;
        const response = new Response("[]", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
        // jsdom's Response exposes a null body; a real network response has a
        // readable body, which is what keeps fetchWithNetworkMark's lifecycle
        // installed through body consumption.
        Object.defineProperty(response, "body", { value: {} });
        Object.defineProperty(response, "text", {
          value: () => pendingBody,
          configurable: true,
        });
        return response;
      }),
    );
    const getSignal = (): AbortSignal | null => capturedSignal;

    function Harness() {
      useIndices();
      return <span data-testid="mounted">mounted</span>;
    }

    const { unmount } = render(<Harness />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getSignal()).not.toBeNull();
    expect(getSignal()?.aborted).toBe(false);

    unmount();
    expect(getSignal()?.aborted).toBe(true);
    bodyControl.resolve?.("[]");
  });

  it("aborts the superseded list request instead of leaving it running", async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>(() => {
          // Never resolves: only the lifecycle owner can stop it.
        });
      }),
    );

    let refreshFn: (() => Promise<void>) | null = null;
    function Harness() {
      const { refreshIndices } = useIndices();
      refreshFn = refreshIndices;
      return <span data-testid="mounted">mounted</span>;
    }

    const { unmount } = render(<Harness />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(signals).toHaveLength(1);

    act(() => {
      void refreshFn?.();
    });
    expect(signals).toHaveLength(2);
    // The first request can no longer write, so it must also not keep its
    // transport/deadline alive after the newer request took over.
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);

    act(() => {
      void refreshFn?.();
    });
    expect(signals).toHaveLength(3);
    expect(signals[1].aborted).toBe(true);
    expect(signals[2].aborted).toBe(false);

    unmount();
    expect(signals[2].aborted).toBe(true);
  });

  it("handles 304 Not Modified without breaking state and keeps cached indices", async () => {
    // Prime cache
    const initialList = indexPayload();
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(initialList));
    window.localStorage.setItem(ETAG_KEY, '"cached-etag"');

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(null, {
            status: 304,
            headers: { etag: '"cached-etag"' },
          }),
      ),
    );

    let refreshFn: (() => Promise<void>) | null = null;
    function Harness() {
      const { indices, refreshIndices } = useIndices();
      refreshFn = refreshIndices;
      return <span data-testid="count">{indices.length}</span>;
    }

    const { getByTestId } = render(<Harness />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getByTestId("count").textContent).toBe("1");

    // Explicit refresh on 304 must resolve cleanly without throw or undefined
    await act(async () => {
      await expect(refreshFn?.()).resolves.toBeUndefined();
    });

    expect(getByTestId("count").textContent).toBe("1");
  });
});
