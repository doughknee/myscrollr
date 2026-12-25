/**
 * Which OS the webview is running on, and how a shortcut is written there.
 *
 * The one platform sniff for the frontend (SCROLLR-486): the window chrome,
 * the client User-Agent and every shortcut hint read it from here, so a hint
 * can never say "⌘" on a keyboard that has no such key. Side-effect free and
 * Tauri-free on purpose: pure modules and unit tests import it.
 */
export type Platform = "macos" | "windows" | "linux";

/**
 * Read at call time, not import time: nothing about it changes while the app
 * runs, but a test sets `navigator.platform` between renders.
 */
export function currentPlatform(): Platform {
  if (typeof navigator === "undefined") return "linux";
  const ua =
    (navigator as { userAgentData?: { platform?: string } }).userAgentData
      ?.platform ??
    navigator.platform ??
    "";
  // `/mac/i`, not `/Mac/`: Chromium's userAgentData spells it "macOS", which the
  // old capital-M test missed (only web mode in Chrome on a Mac ever hit it;
  // WKWebView has no userAgentData and reports "MacIntel").
  return /mac/i.test(ua) ? "macos" : /Win/.test(ua) ? "windows" : "linux";
}

/** The modifier the app's shortcuts take: Command on a Mac, Control everywhere else. */
export function modKey(platform: Platform = currentPlatform()): "⌘" | "Ctrl" {
  return platform === "macos" ? "⌘" : "Ctrl";
}

/** A compact hint for a modifier shortcut: "⌘F" on macOS, "Ctrl F" on Windows and Linux. */
export function shortcutHint(key: string, platform: Platform = currentPlatform()): string {
  return platform === "macos" ? `⌘${key}` : `Ctrl ${key}`;
}

/** The same shortcut for `aria-keyshortcuts`: "Meta+F" or "Control+F". */
export function ariaShortcut(key: string, platform: Platform = currentPlatform()): string {
  return `${platform === "macos" ? "Meta" : "Control"}+${key}`;
}
