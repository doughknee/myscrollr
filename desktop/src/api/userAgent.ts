/**
 * Side-effect-free client User-Agent string shared across API calls,
 * GitHub requests, and release-notes fetches (`Scrollr/1.8.0 (windows)`).
 *
 * Kept separate from `fetchOverride.ts` so pure modules and unit tests can
 * read the UA string without executing `window.fetch` monkey-patching or
 * failing when build-time `__APP_VERSION__` is unset.
 */
const UA_PLATFORM =
  typeof navigator !== "undefined"
    ? ((navigator as { userAgentData?: { platform?: string } }).userAgentData
        ?.platform ??
      navigator.platform ??
      "")
    : "";

const OS = /Mac/.test(UA_PLATFORM)
  ? "macos"
  : /Win/.test(UA_PLATFORM)
    ? "windows"
    : "linux";

const VERSION = typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "dev";

export const CLIENT_USER_AGENT = `Scrollr/${VERSION} (${OS})`;
