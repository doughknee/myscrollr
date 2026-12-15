/**
 * The crash-report switch (REL-209): while off, `beforeSend` must return
 * null so no event reaches the transport, on either window.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import * as Sentry from "@sentry/react";
import { fetch } from "@tauri-apps/plugin-http";
import { invoke as nativeInvoke } from "@tauri-apps/api/core";
import type { ErrorEvent } from "@sentry/react";
import { initSentry, setCrashReports } from "./sentry";
import { authFetch, dataWidgetsApi, exportUserData, fetchHealth, request } from "./api/client";
import { invoke } from "./lib/invoke";

vi.mock("@sentry/react", () => ({
  init: vi.fn(), getClient: vi.fn(), captureException: vi.fn(), ErrorBoundary: class {},
}));
vi.mock("./auth", () => ({ getValidToken: async () => "secret-token", isSignedOut: () => false }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve()),
}));

const captured = vi.mocked(Sentry.captureException);
const options = () => vi.mocked(Sentry.init).mock.calls.at(-1)![0]!;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("__APP_VERSION__", "0.0.0-test");
  vi.stubEnv("PROD", true);
  vi.stubEnv("VITE_SENTRY_DSN", "https://key@o1.ingest.sentry.io/1");
});
afterEach(() => {
  setCrashReports(true);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("crash-report gate", () => {
  it("beforeSend drops every event while the switch is off", () => {
    initSentry("app");

    const options = vi.mocked(Sentry.init).mock.calls[0][0]!;
    const event: ErrorEvent = { type: undefined, exception: { values: [] } };

    setCrashReports(false);
    expect(options.beforeSend!(event, {})).toBeNull();

    setCrashReports(true);
    expect(options.beforeSend!(event, {})).not.toBeNull();
    expect(options.maxBreadcrumbs).toBe(0);
    expect(options.beforeBreadcrumb!({ category: "navigation" }, {})).toBeNull();
    expect(options.tracesSampleRate).toBe(0);
  });

  it("honors a saved opt-out before the first render and after toggling", async () => {
    const handlers = initSentry("ticker", false)!;
    expect(Sentry.init).not.toHaveBeenCalled();
    handlers.onUncaughtError!(new Error("secret"), {});
    vi.mocked(fetch).mockResolvedValueOnce(new Response("secret", { status: 500 }));
    await expect(request("/dashboard")).rejects.toThrow();
    expect(captured).not.toHaveBeenCalled();
    setCrashReports(true);
    expect(Sentry.init).toHaveBeenCalledTimes(1);
    handlers.onUncaughtError!(new Error("secret"), {});
    setCrashReports(false);
    expect(captured).toHaveBeenCalledTimes(1);
    expect(options().beforeSend!({ type: undefined }, { originalException: captured.mock.calls[0][0] })).toBeNull();
  });

  it("rebuilds automatic SDK reports without exception text, context or arbitrary stack URLs", async () => {
    const script = document.createElement("script");
    script.type = "module";
    script.src = "/assets/main-abcdef12.js";
    document.head.append(script);
    initSentry("app");
    script.remove();
    const sensitive: ErrorEvent = {
      type: undefined, message: "secret", transaction: "secret", fingerprint: ["secret"],
      request: { url: "/callback?code=secret#token", headers: { Authorization: "secret", Cookie: "secret" } },
      user: { email: "secret@example.org", ip_address: "192.0.2.1" },
      tags: { source: "secret" }, extra: { body: "secret" }, contexts: { react: { componentStack: "secret" } },
      breadcrumbs: [{ category: "navigation", data: { from: "/callback?code=secret" } }],
      exception: { values: [{ type: "secret", value: "secret", stacktrace: { frames: [
        { filename: "https://192.0.2.1/secret.js?secret", function: "secret", abs_path: "C:/Users/secret" },
        { filename: script.src + "?secret", lineno: 9, colno: 42, vars: { secret: true } },
      ] } }] },
    };
    const event = await options().beforeSend!(sensitive, { originalException: new Error("secret") });
    expect(JSON.stringify(event)).not.toMatch(/secret|192\.0\.2\.1|https?:|@example/);
    expect(event?.exception?.values?.[0].stacktrace?.frames).toEqual([
      { filename: "app.js" }, { filename: "main-abcdef12.js", lineno: 9, colno: 42 },
    ]);
    expect(event?.tags).toEqual({ runtime: "webview", window: "app", source: "automatic" });
  });

  it("leaves the outer boundary to the SDK and deduplicates nested and uncaught errors", () => {
    const handlers = initSentry("app")!;
    handlers.onCaughtError!(new Error("secret"), { errorBoundary: new Sentry.ErrorBoundary({}) });
    expect(captured).not.toHaveBeenCalled();
    const error = new Error("secret");
    handlers.onCaughtError!(error, { componentStack: "secret" });
    handlers.onUncaughtError!(error, {});
    expect(options().beforeSend!({ type: undefined }, { originalException: error })).toBeNull();
    handlers.onUncaughtError!(new Error("secret"), {});
    expect(captured).toHaveBeenCalledTimes(2);
    expect(captured.mock.calls[0][0]).not.toBe(error);
    expect(captured.mock.calls.map(([e]) => String(e))).toEqual([
      "Error: Desktop react-caught failure", "Error: Desktop react-uncaught failure",
    ]);
  });

  it("keeps only safe grouping in actual SDK envelopes, including automatic captures", async () => {
    const sdk = await vi.importActual<typeof Sentry>("@sentry/react");
    const envelopes: string[] = [];
    vi.mocked(Sentry.init).mockImplementationOnce(opts => sdk.init({
      ...opts,
      transport: () => ({
        send: async envelope => { envelopes.push(JSON.stringify(envelope)); return {}; },
        flush: async () => true,
      }),
    }));
    captured.mockImplementationOnce(sdk.captureException);
    initSentry("ticker");
    try {
      const error = new Error("private-canary");
      error.name = "private-canary";
      error.stack = "Error: private-canary\n    at private-canary (https://192.0.2.1/private-canary.js?secret:1:2)";
      sdk.captureException(error, { extra: { body: "private-canary" } });
      vi.mocked(fetch).mockResolvedValueOnce(new Response("private-canary", { status: 503 }));
      await expect(request("/catalog?private-canary")).rejects.toThrow();
      await sdk.flush(1000);
      const events = envelopes.filter(text => text.includes('"type":"event"'));
      expect(events).toHaveLength(2);
      expect(envelopes.join("")).not.toMatch(/private-canary|192\.0\.2\.1/);
      expect(events.join("")).toContain('["http-client","GET","/catalog","503"]');
    } finally {
      await sdk.close(1000);
    }
  });
});

describe("desktop request and IPC reporting", () => {
  beforeEach(() => { initSentry("app"); });

  it("reports an authenticated server failure once, without body, token, slug or query", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "secret-message" }, { status: 503 }));
    const error = await authFetch("/users/me/widgets/secret@example.org?code=secret", {
      method: "put", body: "secret-body", headers: { Cookie: "secret" },
    }).catch(e => e);
    expect(error).toMatchObject({ message: "secret-message" });
    expect(captured).toHaveBeenCalledTimes(1);
    const [synthetic, context] = captured.mock.calls[0];
    expect(synthetic).not.toBe(error);
    expect(context).toEqual({
      tags: { source: "http-server", endpoint: "/users/me/widgets/:id", status: "503" },
      fingerprint: ["http-client", "PUT", "/users/me/widgets/:id", "503"],
    });
    const event = await options().beforeSend!({ type: undefined, tags: { secret: "secret" } }, { originalException: synthetic });
    expect(event).toMatchObject(context!);
    expect(JSON.stringify([event, context, String(synthetic)])).not.toMatch(/secret|example/);
    expect(options().beforeSend!({ type: undefined }, { originalException: error })).toBeNull();
  });

  it.each([request, authFetch])("captures a successful HTTP response with invalid JSON (%#)", async send => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("secret text"));
    await expect(send("/dashboard?pin=secret")).rejects.toThrow();
    expect(captured).toHaveBeenCalledExactlyOnceWith(expect.any(Error), {
      tags: { source: "http-parse", endpoint: "/dashboard", status: "200" },
      fingerprint: ["http-client", "GET", "/dashboard", "200"],
    });
  });

  it("covers raw downloads, handled degraded health and the first-run starter", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response("secret", { status: 500 }))
      .mockResolvedValueOnce(Response.json({ status: "degraded" }, { status: 503 }))
      .mockResolvedValueOnce(new Response("secret", { status: 502 }));
    await expect(exportUserData()).rejects.toThrow();
    await expect(fetchHealth()).resolves.toEqual({ status: "degraded" });
    await expect(dataWidgetsApi.applyStarter()).rejects.toThrow();
    expect(captured.mock.calls.map(([, context]) => context)).toMatchObject([
      { fingerprint: ["http-client", "GET", "/users/me/export", "500"] },
      { fingerprint: ["http-client", "GET", "/health", "503"] },
      { fingerprint: ["http-client", "POST", "/users/me/widgets/starter", "502"] },
    ]);
  });

  it("groups unknown paths and methods without reflecting any network error text", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("secret 192.0.2.1"));
    await expect(request("/secret/123/token?secret", { method: "secret" })).rejects.toThrow();
    expect(captured).toHaveBeenCalledExactlyOnceWith(expect.any(Error), {
      tags: { source: "http-network", status: "0", endpoint: "/unknown" },
      fingerprint: ["http-client", "OTHER", "/unknown", "0"],
    });
  });

  it.each([
    ["/users/me/widgets/12345", "/users/me/widgets/:id"],
    ["/users/me/widgets/secret%40example.org?token=secret", "/users/me/widgets/:id"],
    ["/repos/secret/secret/actions/runs", "/repos/:owner/:repo/actions/runs"],
    ["/api/status-page/heartbeat/secret", "/api/status-page/heartbeat/:slug"],
    ["/extension/token/secret", "/unknown"],
  ])("masks dynamic route segments (%#)", async (path, route) => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("secret"));
    await expect(request(path)).rejects.toThrow();
    expect(captured.mock.calls[0][1]).toMatchObject({ fingerprint: ["http-client", "GET", route, "0"] });
    expect(JSON.stringify(captured.mock.calls)).not.toContain("secret");
  });

  it("skips expected client failures, cancellation and offline failures", async () => {
    for (const status of [400, 401, 403, 404, 429]) {
      vi.mocked(fetch).mockResolvedValueOnce(new Response("secret", { status }));
      await expect(request("/catalog")).rejects.toThrow();
    }
    vi.mocked(fetch).mockRejectedValueOnce(new DOMException("secret", "AbortError"));
    await expect(authFetch("/dashboard")).rejects.toThrow();
    const cancellation = new Error("secret");
    vi.mocked(fetch).mockRejectedValueOnce(cancellation);
    await expect(request("/catalog", { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(options().beforeSend!({ type: undefined }, { originalException: cancellation })).toBeNull();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    vi.mocked(fetch).mockRejectedValueOnce(new Error("secret"));
    await expect(request("/catalog")).rejects.toThrow();
    expect(captured).not.toHaveBeenCalled();
  });

  it("preserves IPC rejections and reports only allowlisted command names", async () => {
    for (const command of ["start_sse", "secret-command"]) {
      vi.mocked(nativeInvoke).mockRejectedValueOnce("secret rejection");
      await expect(invoke(command, { token: "secret" })).rejects.toBe("secret rejection");
    }
    expect(captured.mock.calls.map(([, context]) => context)).toMatchObject([
      { tags: { source: "ipc", command: "start_sse" } },
      { tags: { source: "ipc", command: "unknown" } },
    ]);
    expect(JSON.stringify(captured.mock.calls)).not.toContain("secret");
  });

  it("throttles repeated failures with the same fingerprint within 30 seconds", async () => {
    vi.mocked(nativeInvoke).mockRejectedValue("transient failure");
    await expect(invoke("start_sse")).rejects.toBe("transient failure");
    await expect(invoke("start_sse")).rejects.toBe("transient failure");
    expect(captured).toHaveBeenCalledTimes(1);
  });
});
