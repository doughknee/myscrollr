/**
 * One deadline for a whole request: headers AND body (RC-7).
 *
 * Shared by `api/client.ts` and the token calls in `auth.ts` (which
 * `client.ts` imports, hence its own module). Uses `@tauri-apps/plugin-http`,
 * which has no timeout of its own.
 */
import { fetch } from "@tauri-apps/plugin-http";
import { markHandled, reportHttpFailure } from "../lib/failureReports";

/** Observe the whole read once, including callers that consume a 5xx as data. */
export async function observeRequest<T>(
  url: string,
  method: string | undefined,
  signal: AbortSignal | null | undefined,
  send: () => Promise<Response>,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  let status = 0;
  try {
    const response = await send();
    status = response.status;
    const result = await read(response);
    if (status >= 500 && !signal?.aborted) reportHttpFailure(undefined, url, method, status);
    return result;
  } catch (error) {
    // A broken body stream is a network failure. A malformed JSON
    // response keeps its actual HTTP status, even on a successful 200.
    if (signal?.aborted) {
      markHandled(error);
    } else {
      const network = status < 400 && !(error instanceof SyntaxError);
      reportHttpFailure(error, url, method, network ? 0 : status);
    }
    throw error;
  }
}

/** Default hard timeout for all outbound requests (ms). */
export const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Fetch `url` and run `read` on the response, all under one
 * AbortController-driven timeout. Prevents a hung request (slow backend,
 * dropped connection, a proxy that sends headers and then nothing) from
 * stalling the UI indefinitely: aborting after the headers arrived errors
 * the body stream, so `read` rejects too. Callers may still pass their own
 * `signal`; if both are set, whichever fires first wins.
 */
export async function fetchWithTimeout<T>(
  url: string,
  options: RequestInit,
  read: (response: Response) => Promise<T>,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  // Honor any caller-provided signal by aborting the controller when it fires.
  const callerSignal = options.signal ?? undefined;
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  try {
    return await observeRequest(
      url, options.method, controller.signal,
      () => fetch(url, { ...options, signal: controller.signal }),
      read,
    );
  } finally {
    clearTimeout(timeoutId);
    if (callerSignal) callerSignal.removeEventListener("abort", onCallerAbort);
  }
}
