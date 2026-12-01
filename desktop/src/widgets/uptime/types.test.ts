import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const invokeMock = vi.fn();
const fetchMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/plugin-http", () => ({
  fetch: (...args: unknown[]) => fetchMock(...args),
}));

vi.mock("../../lib/store", () => ({
  getStore: (_k: string, fallback: unknown) => fallback,
  setStore: () => {},
}));

import { parseStatusPageUrl, fetchKumaStatus } from "./types";

beforeEach(() => {
  invokeMock.mockReset();
  fetchMock.mockReset();
  delete (globalThis as { isTauri?: boolean }).isTauri;
});

afterEach(() => {
  delete (globalThis as { isTauri?: boolean }).isTauri;
});

describe("parseStatusPageUrl (SEC-6.1)", () => {
  it("accepts clean https status page URLs with valid slugs", () => {
    expect(
      parseStatusPageUrl("https://status.example.com/status/my-page_1", false),
    ).toEqual({
      base: "https://status.example.com",
      slug: "my-page_1",
    });

    expect(
      parseStatusPageUrl("https://status.example.com:8443/status/prod/", false),
    ).toEqual({
      base: "https://status.example.com:8443",
      slug: "prod",
    });
  });

  it("rejects http:// in production, traversal/encoded slugs, userinfo, and query/fragment", () => {
    for (const bad of [
      "http://status.example.com/status/prod",
      "http://localhost:3001/status/prod",
      "http://127.0.0.1:3001/status/prod",
      "https://status.example.com/status/../../admin",
      "https://status.example.com/status/a/b",
      "https://status.example.com/status/a%2fb",
      "https://status.example.com/status/prod?x=1",
      "https://status.example.com/status/prod#frag",
      "https://user:pass@status.example.com/status/prod",
      "https://status.example.com/status/",
      "https://status.example.com/other/prod",
      "javascript:alert(1)",
    ]) {
      expect(parseStatusPageUrl(bad, false), `expected null for ${bad}`).toBeNull();
    }

    // Local http is allowed only when explicitly enabled in dev mode
    expect(
      parseStatusPageUrl("http://localhost:3001/status/dev-page", true),
    ).toEqual({
      base: "http://localhost:3001",
      slug: "dev-page",
    });
    expect(
      parseStatusPageUrl("http://remote.example.com/status/dev-page", true),
    ).toBeNull();
  });
});

describe("fetchKumaStatus", () => {
  it("routes through the validated Rust command when running inside Tauri", async () => {
    (globalThis as { isTauri?: boolean }).isTauri = true;
    invokeMock.mockResolvedValueOnce({
      page: {
        publicGroupList: [
          {
            id: 1,
            name: "Core",
            monitorList: [{ id: 10, name: "API", type: "http" }],
          },
        ],
      },
      heartbeat: {
        heartbeatList: {
          "10": [{ status: 1, time: "2026-11-30 12:00:00", msg: "OK", ping: 24 }],
        },
        uptimeList: { "10_24": 0.9995 },
      },
    });

    const monitors = await fetchKumaStatus(
      "https://status.example.com/status/main-page",
    );

    expect(invokeMock).toHaveBeenCalledWith("fetch_uptime_kuma", {
      baseUrl: "https://status.example.com",
      slug: "main-page",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(monitors).toEqual([
      {
        id: 10,
        name: "API",
        status: "up",
        uptimePercent: 99.95,
        responseTime: 24,
        lastChecked: "2026-11-30 12:00:00",
        recentHeartbeats: [1],
        downSince: null,
      },
    ]);
  });

  it("rejects malicious URLs before calling IPC or fetch", async () => {
    (globalThis as { isTauri?: boolean }).isTauri = true;
    await expect(
      fetchKumaStatus("http://localhost:8080/status/../../admin"),
    ).rejects.toThrow(/Invalid status page URL/);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
