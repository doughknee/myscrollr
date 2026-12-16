import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { reportFailure } from "./failureReports";

/** Preserve the native rejection for callers. Never report IPC arguments. */
export async function invoke<T>(...args: Parameters<typeof tauriInvoke>): Promise<T> {
  try {
    return await tauriInvoke<T>(...args);
  } catch (error) {
    const [command] = args;
    reportFailure(error, command === "auth_refresh_tokens" ? "auth-refresh" : "ipc", command);
    throw error;
  }
}
