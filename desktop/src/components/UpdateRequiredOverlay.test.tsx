import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const mockController = {
  cancelRecovery: vi.fn(async () => {
    calls.push("cancelRecovery");
  }),
  check: vi.fn(async () => {
    calls.push("check");
  }),
  install: vi.fn(async () => {
    calls.push("install");
  }),
  restart: vi.fn(async () => {
    calls.push("restart");
  }),
};

vi.mock("../lib/updateController", () => ({
  updateController: mockController,
  useUpdateController: () => ({
    phase: "recovery",
    channel: "beta",
    currentVersion: "1.8.0-beta.1",
    version: "1.7.3",
    downloaded: 0,
    total: 0,
    error: null,
  }),
}));

vi.mock("../lib/openExternal", () => ({
  openExternal: vi.fn(async () => {}),
}));

const { UpdateRequiredOverlay } = await import("./UpdateRequiredOverlay");

afterEach(() => {
  cleanup();
  calls.length = 0;
  vi.clearAllMocks();
});

describe("UpdateRequiredOverlay (M-P1-36 / RES-M20)", () => {
  it("exposes dialog ARIA semantics and cancels recovery before checking/installing", async () => {
    render(<UpdateRequiredOverlay appVersion="1.7.0" minVersion="1.8.0" />);

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleName("Update required");

    fireEvent.click(screen.getByRole("button", { name: /update now/i }));

    await waitFor(() => {
      expect(calls).toEqual(["cancelRecovery", "check", "install"]);
    });
  });
});
