/**
 * Ownership election re-arms the owner-only proactive token refresh
 * (SCROLLR-257): a window that becomes owner later (ticker destroyed on a
 * monitor change) still holds a spent non-owner timer, so `elect` must call
 * `rearmRefresh`. A window that never owns must not.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

const h = vi.hoisted(() => ({
  owns: false,
  token: "tok" as string | null,
  signedOut: false,
  gen: 0,
  handlers: new Map<string, (e?: unknown) => unknown>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => {}) }));
vi.mock("./useTauriListener", () => ({
  useTauriListener: (event: string, handler: (e?: unknown) => unknown) => {
    h.handlers.set(event, handler);
  },
}));
vi.mock("../lib/windowRole", () => ({ ownsSharedConnection: async () => h.owns }));
vi.mock("../auth", () => ({
  getValidToken: vi.fn(async () => h.token),
  isSignedOut: () => h.signedOut,
  rearmRefresh: vi.fn(),
  signOutGeneration: () => h.gen,
}));
vi.mock("../preferences", () => ({ loadPref: (_k: string, d: unknown) => d }));
vi.mock("../config", () => ({ API_BASE: "http://x", DEMO: false }));

import { useSharedSSE } from "./useSharedSSE";
import { getValidToken, rearmRefresh } from "../auth";
import { invoke } from "@tauri-apps/api/core";

describe("useSharedSSE election", () => {
  beforeEach(() => {
    h.owns = false;
    vi.mocked(rearmRefresh).mockClear();
  });

  it("re-arms the refresh timer only when this window becomes the owner", async () => {
    renderHook(() => useSharedSSE({ tickerShown: true }));
    await act(async () => {});
    expect(rearmRefresh).not.toHaveBeenCalled(); // non-owner: no timer work

    h.owns = true; // the ticker was destroyed; this window takes over
    await act(async () => {
      h.handlers.get("ticker-windows-changed")!();
    });
    expect(rearmRefresh).toHaveBeenCalledTimes(1);

    await act(async () => {
      h.handlers.get("ticker-windows-changed")!(); // still owner: no re-arm
    });
    expect(rearmRefresh).toHaveBeenCalledTimes(1);
  });
});

const status = (payload: object) => act(async () => { await h.handlers.get("sse-status")!({ payload }); });
const startCalls = () => vi.mocked(invoke).mock.calls.filter(([c]) => c === "start_sse").length;

describe("useSharedSSE keeps the stream alive (RC-4)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(invoke).mockClear();
    h.owns = true;
    h.token = null; // the refresh failed
    h.signedOut = false;
  });
  afterEach(() => vi.useRealTimers());

  it("retries with backoff while signed in, and starts once a token comes back", async () => {
    renderHook(() => useSharedSSE({ tickerShown: true }));
    await act(async () => {});
    expect(startCalls()).toBe(0); // no token: nothing started, a retry is waiting

    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(startCalls()).toBe(0); // second failure, next wait is 4 s
    h.token = "tok";
    await act(async () => { await vi.advanceTimersByTimeAsync(3_999); });
    expect(startCalls()).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(startCalls()).toBe(1);
  });

  it("stops retrying when the session is really over", async () => {
    h.signedOut = true;
    renderHook(() => useSharedSSE({ tickerShown: true }));
    await act(async () => {});
    h.token = "tok";
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(startCalls()).toBe(0);
  });

  it("reopens the stream after Rust gives up on a 401, retrying if the token is not ready", async () => {
    h.token = "tok";
    renderHook(() => useSharedSSE({ tickerShown: true }));
    await act(async () => {});
    expect(startCalls()).toBe(1);

    h.token = null;
    await status({ status: "auth-expired" });
    h.token = "fresh";
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(startCalls()).toBe(2);
  });

  it("refetches once per reconnect, not on the first connection", async () => {
    h.token = "tok";
    const onReconnect = vi.fn();
    renderHook(() => useSharedSSE({ tickerShown: true, onReconnect }));
    await act(async () => {});
    await status({ status: "connected" });
    expect(onReconnect).not.toHaveBeenCalled();
    await status({ status: "connected" }); // still up: nothing missed
    expect(onReconnect).not.toHaveBeenCalled();

    await status({ status: "reconnecting" });
    await status({ status: "connected" });
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });
});

// SCROLLR-470 (D2-2): a server that keeps answering 401 used to get a new
// connection the moment it refused the last one, with no delay at all.
describe("useSharedSSE backs off a refused stream", () => {
  const rustReplies = (payloads: object[]) => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd !== "start_sse") return;
      for (const payload of payloads) {
        queueMicrotask(() => void h.handlers.get("sse-status")!({ payload }));
      }
    });
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(invoke).mockClear();
    vi.mocked(getValidToken).mockClear();
    h.owns = true;
    h.token = "tok";
    h.signedOut = false;
  });
  afterEach(() => {
    vi.mocked(invoke).mockImplementation(async () => {});
    vi.useRealTimers();
  });

  it("bounds the starts when every attempt is refused, refreshing the token each time", async () => {
    rustReplies([{ status: "auth-expired" }]);
    renderHook(() => useSharedSSE({ tickerShown: true }));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    // 0 s, the one quick retry, then 2, 4, 8, 16 and 32 s apart.
    expect(startCalls()).toBe(6);
    expect(vi.mocked(getValidToken).mock.calls.filter(([force]) => force === true).length).toBe(5);
  });

  it("reconnects at once with a refreshed token after a single 401", async () => {
    renderHook(() => useSharedSSE({ tickerShown: true }));
    await act(async () => {});
    await status({ status: "connected" });
    expect(startCalls()).toBe(1);
    await status({ status: "auth-expired" });
    expect(startCalls()).toBe(2);
    // With the token the server refused, so a refresh is spent only if needed (D3-6).
    expect(getValidToken).toHaveBeenLastCalledWith(true, "tok");
  });

  it("waits longer after each oversized-data abort", async () => {
    rustReplies([{ status: "connected" }, { status: "error", message: "Connection aborted: server sending oversized data" }]);
    renderHook(() => useSharedSSE({ tickerShown: true }));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    // Starts at 0, 4, 12, 28 and 60 s (the gaps double).
    expect(startCalls()).toBe(5);
  });
});

// SCROLLR-472 (D2-6): a sign-out while the token was being fetched used to
// be followed by a stream start anyway.
describe("useSharedSSE after a sign-out mid-start", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockClear();
    h.owns = true;
    h.signedOut = false;
  });
  afterEach(() => vi.mocked(getValidToken).mockImplementation(async () => h.token));

  it("does not start the stream when the user signed out during the token await", async () => {
    vi.mocked(getValidToken).mockImplementation(async () => {
      h.gen++; // signed out while the refresh was in flight
      h.signedOut = true;
      return "tok";
    });
    renderHook(() => useSharedSSE({ tickerShown: true }));
    await act(async () => {});
    expect(startCalls()).toBe(0);
  });
});

describe("useSharedSSE stopSSE during pending startSSE", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(invoke).mockClear();
    vi.mocked(getValidToken).mockClear();
    h.owns = true;
    h.token = "tok";
    h.signedOut = false;
  });
  afterEach(() => {
    vi.mocked(getValidToken).mockImplementation(async () => h.token);
    vi.useRealTimers();
  });

  it("cancels an in-flight startSSE when stopSSE is called before getValidToken resolves", async () => {
    let resolveToken!: (value: string | null) => void;
    vi.mocked(getValidToken).mockImplementation(
      () => new Promise<string | null>((res) => { resolveToken = res; }),
    );

    const { result } = renderHook(() => useSharedSSE({ tickerShown: true }));
    // Flush elect() up to the pending getValidToken() await.
    await act(async () => {});
    expect(startCalls()).toBe(0);

    // Stop while startSSE is still awaiting getValidToken().
    await act(async () => {
      await result.current.stopSSE();
    });

    // Late token resolution must NOT call start_sse or schedule any retry.
    await act(async () => {
      resolveToken("late-tok");
      await Promise.resolve();
    });
    expect(startCalls()).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(startCalls()).toBe(0);
  });

  it("does not schedule a retry when a stopped in-flight startSSE resolves to null", async () => {
    let resolveToken!: (value: string | null) => void;
    vi.mocked(getValidToken).mockImplementationOnce(
      () => new Promise<string | null>((res) => { resolveToken = res; }),
    );

    const { result } = renderHook(() => useSharedSSE({ tickerShown: true }));
    await act(async () => {});

    await act(async () => {
      await result.current.stopSSE();
    });

    await act(async () => {
      resolveToken(null);
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(startCalls()).toBe(0);
  });

  it("ignores a stale startSSE resolution after stopSSE + fresh startSSE", async () => {
    const resolvers: Array<(value: string | null) => void> = [];
    vi.mocked(getValidToken).mockImplementation(
      () => new Promise<string | null>((res) => { resolvers.push(res); }),
    );

    const { result } = renderHook(() => useSharedSSE({ tickerShown: true }));
    await act(async () => {});
    expect(resolvers).toHaveLength(1);

    await act(async () => {
      await result.current.stopSSE();
      void result.current.startSSE();
    });
    expect(resolvers).toHaveLength(2);

    // First (stale) start finishes first with a token — must be ignored.
    await act(async () => {
      resolvers[0]("stale-tok");
      await Promise.resolve();
    });
    expect(startCalls()).toBe(0);

    // Second (current) start finishes — starts once with fresh-tok.
    await act(async () => {
      resolvers[1]("fresh-tok");
      await Promise.resolve();
    });
    expect(startCalls()).toBe(1);
    expect(invoke).toHaveBeenLastCalledWith("start_sse", {
      token: "fresh-tok",
      apiBase: "http://x",
    });
  });
});
