import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { isCrashReportsEnabled, onStoreLoadFailure, registerCrashReportSink, setCrashReports } from "./crashReports";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => {}) }));

it("does not treat fallback preferences as consent when the store failed", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onStoreLoadFailure(new Error("unavailable"));
  log.mockRestore();
  const sink = vi.fn();
  registerCrashReportSink(sink);
  setCrashReports(true);
  expect(isCrashReportsEnabled()).toBe(false);
  expect(sink.mock.calls).toEqual([[false]]);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("set_crash_reports", { enabled: false });
});
