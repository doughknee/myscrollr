/**
 * The website host (boot.ts) answers every native command the shared ticker
 * invokes at boot; an unanswered one resolves to null and used to crash the
 * bar (SCROLLR-451).
 *
 * The contract scan below enforces that every Tauri `invoke("...")` anywhere
 * in `src/` (outside dev/test files) is either explicitly handled in
 * `boot.ts` or documented in `DESKTOP_ONLY_COMMANDS`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it, expect, vi } from "vitest";

const TICKER_COMMANDS = [
  "ticker_display",
  "set_ticker_visible",
  "pin_window",
  "position_ticker",
  "set_hide_on_fullscreen",
  "sync_tray_ticker",
  "report_screen_state",
  "set_crash_reports",
  "start_sse",
  "stop_sse",
  "get_system_info",
];

/**
 * Tauri commands that are only invoked by the native desktop app (gated behind
 * `isTauriRuntime()` or reachable only from main-window routes/modals never
 * mounted in the embed iframe).
 */
const DESKTOP_ONLY_COMMANDS: Record<string, string> = {
  // OS-keyring auth commands: gated behind `isTauriRuntime()` (globalThis.isTauri), unset in embed.
  auth_get_session: "auth.ts (isTauriRuntime only)",
  auth_save_tokens: "auth.ts (isTauriRuntime only)",
  auth_clear_tokens: "auth.ts (isTauriRuntime only)",
  auth_refresh_tokens: "auth.ts (isTauriRuntime only)",
  // Localhost PKCE OAuth server: main-window sign-in flow only.
  start_auth_server: "auth.ts (main-window login flow only)",
  stop_auth_server: "auth.ts (main-window login flow only)",
  // Multi-monitor settings UI: main-window Settings route only.
  list_monitors: "components/settings/MonitorMap.tsx (main-window settings only)",
  identify_monitors: "components/settings/MonitorMap.tsx (main-window settings only)",
  // Native diagnostics bundle: main-window Support contact form only.
  collect_diagnostics: "components/support/ContactForm.tsx (main-window support form only)",
  // Native updater commands: main-window updater controller only.
  check_update_channel: "lib/updateController.ts (main-window updater only)",
  prepare_stable_recovery: "lib/updateController.ts (main-window updater only)",
  // Native Uptime Kuma HTTP proxy: gated behind `isTauriRuntime()` in widgets/uptime/types.ts.
  fetch_uptime_kuma: "widgets/uptime/types.ts (isTauriRuntime only)",
};

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      const rel = relative("src", full).replace(/\\/g, "/");
      if (rel === "dev" || rel.startsWith("dev/")) continue;
      out.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry) && !entry.includes(".test.")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Extract every command literal from `invoke("cmd")` or `invoke<Type>("cmd")`
 * calls importing Tauri directly or via lib/invoke. Handles multiline generic
 * type arguments cleanly without fragile regex backtracking.
 */
function extractInvokedCommands(source: string): string[] {
  if (!source.includes("@tauri-apps/api/core") && !/from\s+["'][^"']*\/invoke["']/.test(source)) return [];
  const cmds: string[] = [];
  const pattern = /\binvoke\b/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    let i = match.index + match[0].length;
    while (i < source.length && /\s/.test(source[i])) i++;
    // Skip optional generic type parameters: `invoke<...>(...)`
    if (source[i] === "<") {
      let depth = 0;
      while (i < source.length) {
        const ch = source[i++];
        if (ch === "<") depth++;
        else if (ch === ">") {
          depth--;
          if (depth === 0) break;
        }
      }
      while (i < source.length && /\s/.test(source[i])) i++;
    }
    if (source[i] !== "(") continue;
    i++;
    while (i < source.length && /\s/.test(source[i])) i++;
    const quote = source[i];
    if (quote !== '"' && quote !== "'") continue;
    const end = source.indexOf(quote, i + 1);
    if (end === -1) continue;
    const cmd = source.slice(i + 1, end);
    if (/^[a-z0-9_:|.-]+$/i.test(cmd)) cmds.push(cmd);
  }
  return cmds;
}

describe("embed host", () => {
  it("boots Studio with the fixture and never schedules a feed request", async () => {
    vi.useFakeTimers();
    const parent = { postMessage: vi.fn() };
    const origin = "https://studio.test";
    const fetch = vi.fn();
    const channel = { postMessage: vi.fn(), onmessage: vi.fn() };
    const host = { parent, fetch, addEventListener: vi.fn(), location: { search: "?custom=1&channel=test", origin } };
    vi.stubGlobal("window", host);
    vi.stubGlobal("fetch", fetch);
    // jsdom borrows Node's TextEncoder, whose byte arrays belong to another realm.
    vi.stubGlobal("Uint8Array", new TextEncoder().encode("").constructor);
    vi.stubGlobal("location", host.location);
    vi.stubGlobal("document", { documentElement: { dataset: {} }, getElementById: () => ({ childElementCount: 1 }) });
    vi.stubGlobal("BroadcastChannel", class {
      constructor(name: string) {
        expect(name).toBe("scrollr-studio:test");
        return channel;
      }
    });
    vi.doMock("./main", () => ({}));
    try {
      await import("./boot");
      await vi.dynamicImportSettled();
      expect(parent.postMessage).toHaveBeenCalledWith({ scrollrBar: "studio-ready" }, origin);
      expect(channel.postMessage).toHaveBeenCalledWith({ type: "scrollr-studio:ready" });
      const { invoke, transformCallback } = (window as unknown as {
        __TAURI_INTERNALS__: {
          invoke: typeof import("@tauri-apps/api/core").invoke;
          transformCallback: (cb: (event: unknown) => void) => number;
        };
      }).__TAURI_INTERNALS__;
      const read = async () => {
        const rid = await invoke("plugin:http|fetch", { clientConfig: { url: "/dashboard" } });
        await invoke("plugin:http|fetch_send", { rid });
        const bytes = await invoke<Uint8Array>("plugin:http|fetch_read_body", { rid });
        return JSON.parse(new TextDecoder().decode(bytes.slice(0, -1)));
      };
      expect((await read()).widgets.length).toBeGreaterThan(0);
      const dashboard = { widgets: [], data: {}, preferences: {} };
      channel.onmessage({ data: { type: "scrollr-studio:sync", dashboard, clockTimezones: ["Asia/Tokyo"] } });
      await vi.advanceTimersByTimeAsync(90_000);
      expect(await read()).toEqual(dashboard);
      const lateListener = vi.fn();
      await invoke("plugin:event|listen", { event: "store://change", handler: transformCallback(lateListener) });
      expect(lateListener).toHaveBeenCalledWith(expect.objectContaining({
        payload: { resourceId: 1, key: "scrollr:widget:clock:timezones", value: ["Asia/Tokyo"], exists: true },
      }));
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("./main");
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  const boot = readFileSync("src/embed/boot.ts", "utf8");

  it.each(TICKER_COMMANDS)("answers %s explicitly", (cmd) => {
    expect(boot).toContain(`case "${cmd}":`);
  });

  it("accounts for every Tauri invoke() command across desktop/src", () => {
    const handledInBoot = new Set(
      Array.from(boot.matchAll(/case\s+"([^"]+)":/g), (m) => m[1]),
    );
    const invoked = new Map<string, string[]>();
    for (const file of collectSourceFiles("src")) {
      const cmds = extractInvokedCommands(readFileSync(file, "utf8"));
      for (const cmd of cmds) {
        const list = invoked.get(cmd) ?? [];
        list.push(relative("src", file).replace(/\\/g, "/"));
        invoked.set(cmd, list);
      }
    }

    expect(invoked.size).toBeGreaterThan(0);

    const unaccounted: string[] = [];
    for (const [cmd, files] of invoked) {
      if (!handledInBoot.has(cmd) && !(cmd in DESKTOP_ONLY_COMMANDS)) {
        unaccounted.push(`${cmd} (${files.join(", ")})`);
      }
    }
    expect(
      unaccounted,
      "Add new ticker commands to boot.ts or document desktop-only commands in DESKTOP_ONLY_COMMANDS",
    ).toEqual([]);

    // Keep the exclusion list accurate when commands are removed or added to boot.ts.
    const staleExclusions = Object.keys(DESKTOP_ONLY_COMMANDS).filter(
      (cmd) => !invoked.has(cmd) || handledInBoot.has(cmd),
    );
    expect(staleExclusions).toEqual([]);
  });

  it("warns in dev when an unknown command reaches invoke()", () => {
    expect(boot).toContain("if (import.meta.env.DEV)");
    expect(boot).toContain("Unhandled Tauri command");
  });
});
