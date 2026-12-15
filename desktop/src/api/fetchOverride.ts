/**
 * Selective fetch override: route API calls through Tauri's plugin-http
 * (bypasses browser CORS via Rust's reqwest), but leave all other fetches
 * (Vite HMR, webview internals, local resources) on the native path.
 *
 * Import this module for its side effect in every window entry point.
 */
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { API_HOST } from "../config";
import { observeRequest } from "./fetchWithTimeout";
import { CLIENT_USER_AGENT } from "./userAgent";

const nativeFetch = window.fetch.bind(window);

window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  let url: string;
  if (typeof input === "string") {
    url = input;
  } else if (input instanceof URL) {
    url = input.toString();
  } else {
    url = input.url;
  }

  try {
    if (new URL(url).host === API_HOST) {
      // Merge rather than replace. Passing a fresh header set alongside a
      // Request would drop that Request's own Authorization, so seed from
      // whichever the caller used, then let init override it — the same
      // precedence fetch itself applies. An explicit User-Agent wins.
      const headers = new Headers(
        input instanceof Request ? input.headers : undefined,
      );
      new Headers(init?.headers).forEach((v, k) => headers.set(k, v));
      if (!headers.has("User-Agent")) {
        headers.set("User-Agent", CLIENT_USER_AGENT);
      }
      const request = input instanceof Request ? input : undefined;
      return observeRequest(
        url, init?.method ?? request?.method, init?.signal ?? request?.signal,
        () => tauriFetch(input, { ...init, headers }),
        async (response) => response,
      );
    }
  } catch {
    // Invalid URL — fall through to native fetch
  }
  return nativeFetch(input, init);
}) as typeof window.fetch;
