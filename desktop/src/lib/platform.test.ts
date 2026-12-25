import { afterEach, describe, expect, it } from "vitest";
import { ariaShortcut, currentPlatform, modKey, shortcutHint } from "./platform";

/** What each webview reports: WebView2 and WebKitGTK have no `userAgentData`; Chromium does. */
function setNavigator(platform: string, userAgentDataPlatform?: string) {
  Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
  Object.defineProperty(navigator, "userAgentData", {
    value: userAgentDataPlatform === undefined ? undefined : { platform: userAgentDataPlatform },
    configurable: true,
  });
}

afterEach(() => {
  // Drop the own properties so jsdom's prototype getters answer again.
  delete (navigator as { platform?: string }).platform;
  delete (navigator as { userAgentData?: unknown }).userAgentData;
});

describe("currentPlatform", () => {
  it.each([
    ["Win32", "windows"],
    ["Linux x86_64", "linux"],
    ["Linux aarch64", "linux"],
    ["MacIntel", "macos"],
    ["", "linux"],
  ])("navigator.platform %j is %s", (reported, expected) => {
    setNavigator(reported);
    expect(currentPlatform()).toBe(expected);
  });

  it.each([
    ["Windows", "windows"],
    ["Linux", "linux"],
    ["macOS", "macos"],
  ])("userAgentData.platform %j is %s, and wins over navigator.platform", (reported, expected) => {
    setNavigator("MacIntel", reported);
    expect(currentPlatform()).toBe(expected);
    setNavigator("Win32", reported);
    expect(currentPlatform()).toBe(expected);
  });

  it("is read at call time, so one module instance follows the navigator it is asked about", () => {
    setNavigator("Win32");
    expect(currentPlatform()).toBe("windows");
    setNavigator("MacIntel");
    expect(currentPlatform()).toBe("macos");
  });
});

describe("shortcut text (SCROLLR-486)", () => {
  it("Windows and Linux write the modifier as Ctrl, with a space before the key", () => {
    for (const platform of ["windows", "linux"] as const) {
      expect(modKey(platform)).toBe("Ctrl");
      expect(shortcutHint("F", platform)).toBe("Ctrl F");
      expect(ariaShortcut("F", platform)).toBe("Control+F");
    }
  });

  it("macOS writes it as ⌘, tight against the key", () => {
    expect(modKey("macos")).toBe("⌘");
    expect(shortcutHint("F", "macos")).toBe("⌘F");
    expect(ariaShortcut("F", "macos")).toBe("Meta+F");
  });

  it("with no platform passed, each follows the navigator", () => {
    setNavigator("Win32");
    expect([modKey(), shortcutHint("F"), ariaShortcut("F")]).toEqual(["Ctrl", "Ctrl F", "Control+F"]);
    setNavigator("Linux x86_64");
    expect([modKey(), shortcutHint("F"), ariaShortcut("F")]).toEqual(["Ctrl", "Ctrl F", "Control+F"]);
    setNavigator("MacIntel");
    expect([modKey(), shortcutHint("F"), ariaShortcut("F")]).toEqual(["⌘", "⌘F", "Meta+F"]);
  });
});
