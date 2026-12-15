/**
 * SEC-4.1 & RES-M04: Native Tauri keyring token storage, Rust-serialized
 * refresh IPC, token-free `scrollr:auth` metadata, and jittered exponential
 * backoff in `scheduleRefresh()`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const HOUR = 3_600_000;

function b64url(obj: unknown): string {
  return btoa(JSON.stringify(obj))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function makeJwt(payload: Record<string, unknown>): string {
  return `${b64url({ alg: "none" })}.${b64url(payload)}.sig`;
}

interface MockSession {
  accessToken: string;
  expiresAt: number;
  userSub: string | null;
  refreshedAt?: number | null;
  hasRefreshToken: boolean;
}

type MockRefreshResult =
  | { status: "ok"; session: MockSession }
  | { status: "invalid_grant" }
  | { status: "transient_error"; message: string }
  | { status: "signed_out" };

const h = vi.hoisted(() => ({
  disk: new Map<string, unknown>(),
  invokes: [] as [string, unknown][],
  listeners: new Set<(e: { payload: unknown }) => void>(),
  opened: [] as string[],
  rustSession: null as MockSession | null,
  refreshResult: { status: "signed_out" } as MockRefreshResult,
}));

vi.mock("./config", () => ({
  AUTH_ENDPOINT: "https://auth.myscrollr.com",
  LOGTO_APP_ID: "app",
  API_BASE: "https://api.myscrollr.com",
  LOGTO_RESOURCE: "https://api.myscrollr.com",
  REDIRECT_URI: "http://127.0.0.1:19284/callback",
  REFRESH_BUFFER_MS: 60_000,
}));

vi.mock("./lib/store", () => ({
  getStore: <T>(key: string, fallback: T): T =>
    (h.disk.has(key) ? (h.disk.get(key) as T) : fallback),
  onStoreChange: () => () => {},
  readStoreShared: async <T>(key: string): Promise<T | undefined> =>
    h.disk.get(key) as T | undefined,
  setStorePersisted: async (key: string, value: unknown) => {
    h.disk.set(key, structuredClone(value));
  },
  removeStorePersisted: async (key: string) => {
    h.disk.delete(key);
  },
}));

vi.mock("./lib/windowRole", () => ({ ownsSharedConnection: async () => true }));
vi.mock("./lib/openExternal", () => ({
  openExternal: async (url: string) => {
    h.opened.push(url);
  },
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args?: unknown) => {
    h.invokes.push([cmd, args]);
    if (cmd === "auth_get_session") return h.rustSession;
    if (cmd === "auth_save_tokens") {
      const { tokens } = args as {
        tokens: {
          accessToken: string;
          refreshToken: string | null;
          expiresAt: number;
          userSub: string | null;
          refreshedAt?: number | null;
        };
      };
      h.rustSession = {
        accessToken: tokens.accessToken,
        expiresAt: tokens.expiresAt,
        userSub: tokens.userSub,
        refreshedAt: tokens.refreshedAt ?? null,
        hasRefreshToken: Boolean(tokens.refreshToken),
      };
      return;
    }
    if (cmd === "auth_clear_tokens") {
      h.rustSession = null;
      return;
    }
    if (cmd === "auth_refresh_tokens") {
      if (h.refreshResult.status === "ok") {
        h.rustSession = h.refreshResult.session;
      } else if (h.refreshResult.status === "invalid_grant") {
        h.rustSession = null;
      }
      return h.refreshResult;
    }
    return undefined;
  },
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_event: string, cb: (e: { payload: unknown }) => void) => {
    h.listeners.add(cb);
    return () => h.listeners.delete(cb);
  },
}));

vi.mock("@tauri-apps/plugin-http", () => ({
  fetch: async () => {
    const access = makeJwt({
      sub: "user-42",
      roles: ["uplink_ultimate"],
      exp: Math.floor((Date.now() + HOUR) / 1000),
    });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        access_token: access,
        refresh_token: "secret-rt-0",
        expires_in: 3600,
        token_type: "Bearer",
      }),
    };
  },
}));

beforeEach(() => {
  (globalThis as { isTauri?: boolean }).isTauri = true;
  h.disk.clear();
  h.invokes = [];
  h.listeners.clear();
  h.opened = [];
  h.rustSession = null;
  h.refreshResult = { status: "signed_out" };
  vi.resetModules();
});

afterEach(() => {
  delete (globalThis as { isTauri?: boolean }).isTauri;
  vi.useRealTimers();
});

describe("auth.ts native Tauri keyring & mutex integration", () => {
  it("persists secrets only via auth_save_tokens and writes token-free metadata to scrollr:auth", async () => {
    const auth = await import("./auth");
    const loginPromise = auth.login();
    await vi.waitFor(() => expect(h.opened).toHaveLength(1));
    const state = new URL(h.opened[0]).searchParams.get("state");
    for (const cb of [...h.listeners]) cb({ payload: { state, code: "auth-code" } });

    const result = await loginPromise;
    expect(result).not.toBeNull();

    // Rust received the full token bundle.
    const saveCall = h.invokes.find(([cmd]) => cmd === "auth_save_tokens");
    expect(saveCall).toBeDefined();

    // scrollr.json metadata has NO accessToken and NO refreshToken!
    const stored = h.disk.get("scrollr:auth") as Record<string, unknown>;
    expect(stored).toBeDefined();
    expect(stored.accessToken).toBeUndefined();
    expect(stored.refreshToken).toBeUndefined();
    expect(stored.userSub).toBe("user-42");
    expect(stored.signedIn).toBe(true);
    expect(stored.hasRefreshToken).toBe(true);
    expect(stored.tier).toBe("uplink_ultimate");

    expect(auth.isAuthenticated()).toBe(true);
    expect(auth.hasRefreshToken()).toBe(true);
    expect(auth.getTier()).toBe("uplink_ultimate");
    expect(auth.currentUserSub()).toBe("user-42");
  });

  it("routes forced/expired refreshes through auth_refresh_tokens and clears on invalid_grant only", async () => {
    const oldToken = makeJwt({
      sub: "user-42",
      roles: ["uplink"],
      exp: Math.floor((Date.now() - 10_000) / 1000),
    });
    const newToken = makeJwt({
      sub: "user-42",
      roles: ["uplink_pro"],
      exp: Math.floor((Date.now() + HOUR) / 1000),
    });

    h.rustSession = {
      accessToken: oldToken,
      expiresAt: Date.now() - 10_000,
      userSub: "user-42",
      refreshedAt: null,
      hasRefreshToken: true,
    };
    h.disk.set("scrollr:auth", {
      userSub: "user-42",
      expiresAt: Date.now() - 10_000,
      signedIn: true,
      hasRefreshToken: true,
      tier: "uplink",
    });

    const auth = await import("./auth");

    // 1. Transient error keeps session intact.
    const report = vi.fn();
    const { registerFailureSink } = await import("./lib/failureReports");
    registerFailureSink(report);
    h.refreshResult = { status: "transient_error", message: "429" };
    expect(await auth.getValidToken(true, oldToken)).toBeNull();
    expect(report).not.toHaveBeenCalled();
    h.refreshResult = { status: "transient_error", message: "Token refresh failed: 503 secret" };
    expect(await auth.getValidToken(true, oldToken)).toBeNull();
    expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      fingerprint: ["http-client", "POST", "/extension/token/refresh", "503"],
    }));
    expect(JSON.stringify(report.mock.calls)).not.toContain("secret");
    expect(h.disk.get("scrollr:auth")).toBeDefined();
    expect(auth.isSignedOut()).toBe(false);

    // 2. Successful refresh updates memory + token-free metadata.
    h.refreshResult = {
      status: "ok",
      session: {
        accessToken: newToken,
        expiresAt: Date.now() + HOUR,
        userSub: "user-42",
        refreshedAt: Date.now(),
        hasRefreshToken: true,
      },
    };
    expect(await auth.getValidToken(true, oldToken)).toBe(newToken);
    const metaAfter = h.disk.get("scrollr:auth") as Record<string, unknown>;
    expect(metaAfter.accessToken).toBeUndefined();
    expect(metaAfter.refreshToken).toBeUndefined();
    expect(metaAfter.tier).toBe("uplink_pro");

    // 3. Definitive invalid_grant clears keyring + store metadata.
    h.refreshResult = { status: "invalid_grant" };
    expect(await auth.getValidToken(true)).toBeNull();
    expect(h.invokes.map(([c]) => c)).toContain("auth_clear_tokens");
    expect(h.disk.get("scrollr:auth")).toBeUndefined();
    expect(auth.isSignedOut()).toBe(true);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("computes jittered exponential backoff for scheduleRefresh retries (15s..300s ±25%)", async () => {
    const { nextRefreshRetryDelayMs } = await import("./auth");

    // Midpoint (rand = 0.5 -> factor = 1.0)
    expect(nextRefreshRetryDelayMs(0, 0.5)).toBe(15_000);
    expect(nextRefreshRetryDelayMs(1, 0.5)).toBe(30_000);
    expect(nextRefreshRetryDelayMs(2, 0.5)).toBe(60_000);
    expect(nextRefreshRetryDelayMs(3, 0.5)).toBe(120_000);
    expect(nextRefreshRetryDelayMs(4, 0.5)).toBe(300_000);
    expect(nextRefreshRetryDelayMs(10, 0.5)).toBe(300_000);

    // Jitter bounds (-25% at rand=0, +25% at rand=1)
    expect(nextRefreshRetryDelayMs(0, 0)).toBe(11_250);
    expect(nextRefreshRetryDelayMs(0, 1)).toBe(18_750);
    expect(nextRefreshRetryDelayMs(4, 0)).toBe(225_000);
    expect(nextRefreshRetryDelayMs(4, 1)).toBe(375_000);
  });
});
