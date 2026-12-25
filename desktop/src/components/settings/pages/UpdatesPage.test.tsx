import { act, fireEvent, render, screen, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UpdateController } from "../../../lib/updateState";
import UpdatesPage from "./UpdatesPage";
import type { UpdateCandidate, UpdateDependencies } from "../../../lib/updateState";

const shared = vi.hoisted(() => ({ controller: null as UpdateController | null }));
vi.mock("../../../lib/updateController", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    updateController: new Proxy({}, { get: (_, key) => shared.controller![key as keyof UpdateController] }),
    useUpdateController: () => useSyncExternalStore(shared.controller!.subscribe, shared.controller!.getSnapshot),
  };
});
vi.mock("../ReleaseNotes", () => ({ default: () => <div>Release history</div> }));
vi.mock("../../../lib/openExternal", () => ({ openExternal: vi.fn(async () => {}) }));

describe("Updates settings", () => {
  let candidate: UpdateCandidate;
  let deps: UpdateDependencies;
  beforeEach(() => {
    candidate = { version: "1.8.0-beta.1", body: "Beta release notes", download: vi.fn(async () => {}), install: vi.fn(async () => {}), close: vi.fn(async () => {}) };
    deps = { load: vi.fn(async () => ({ version: "1.7.2", channel: "stable", fresh: false })), saveChannel: vi.fn(async () => {}), check: vi.fn(async () => ({ feedVersion: candidate.version, update: candidate })), restart: vi.fn(async () => {}) };
    shared.controller = new UpdateController(deps);
  });
  afterEach(cleanup);
  it("explains opt-in, persists choice, and installs only after explicit action", async () => {
    await act(async () => { render(<UpdatesPage />); });
    expect(screen.getByText(/Switching channels does not install/)).toBeVisible();
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "Beta" })));
    expect(deps.saveChannel).toHaveBeenCalledWith("beta");
    expect(deps.check).not.toHaveBeenCalled(); expect(candidate.download).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check now" })));
    expect(screen.getByText("Beta release notes")).toBeVisible();
    expect(candidate.download).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Download & install" })));
    expect(screen.getByRole("button", { name: "Restart now" })).toBeVisible();
  });
  it("retains download progress and pending restart across page navigation", async () => {
    let finish!: () => void;
    vi.mocked(candidate.download).mockImplementation(async progress => {
      progress({ event: "Progress", data: { chunkLength: 1_048_576 } });
      await new Promise<void>(resolve => { finish = resolve; });
    });
    await shared.controller!.initialize(); await shared.controller!.selectChannel("beta"); await shared.controller!.check();
    const first = render(<UpdatesPage />);
    let pending!: Promise<void>;
    await act(async () => { pending = shared.controller!.install(); });
    first.unmount(); render(<UpdatesPage />);
    expect(screen.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
    expect(screen.getByText("1.0 MB downloaded")).toBeVisible();
    expect(screen.getByRole("radio", { name: "Stable" })).toBeDisabled();
    await act(async () => { finish(); await pending; });
    cleanup(); render(<UpdatesPage />);
    expect(screen.getByRole("button", { name: "Restart now" })).toBeVisible();
    expect(screen.getByRole("radio", { name: "Stable" })).toBeDisabled();
    vi.mocked(deps.restart).mockRejectedValue(new Error("Restart failed"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Restart now" })));
    expect(screen.getByRole("alert")).toHaveTextContent("already installed");
    expect(screen.getByRole("button", { name: "Restart now" })).toBeVisible();
    expect(candidate.download).toHaveBeenCalledTimes(1);
  });
  it("distinguishes unavailable feeds from being current", async () => {
    vi.mocked(deps.check).mockRejectedValue(new Error("Feed unavailable. Please retry later."));
    await act(async () => { render(<UpdatesPage />); });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check now" })));
    expect(screen.getByRole("alert")).toHaveTextContent("Feed unavailable");
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    expect(screen.queryByText(/You have the latest/)).toBeNull();
  });
});

describe("Updates settings errors", () => {
  afterEach(cleanup);
  it("a failed check shows a plain sentence with the native text behind Technical details", async () => {
    const raw = "error sending request for url (https://github.com/x/latest.json): dns error";
    shared.controller = new UpdateController({
      load: async () => ({ version: "1.7.2", channel: "stable", fresh: false }),
      saveChannel: async () => {},
      check: async () => { throw new Error(raw); },
      restart: async () => {},
    });
    await act(async () => { render(<UpdatesPage />); });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check now" })));
    expect(screen.getByRole("alert")).toHaveTextContent("Scrollr could not check for updates.");
    expect(screen.getByText(raw).closest("details")).not.toHaveAttribute("open");
  });
});

describe("Return to Stable copy follows the build, not the channel (SCROLLR-488)", () => {
  afterEach(cleanup);

  /** A device as the updater sees it: what is installed, which channel it is on, what the feed offers. */
  async function page(installed: string, channel: "stable" | "beta", feed: { feedVersion: string; recoveryVersion?: string }) {
    shared.controller = new UpdateController({
      load: async () => ({ version: installed, channel, fresh: false }),
      saveChannel: async () => {},
      check: async () => ({ update: null, ...feed }),
      restart: async () => {},
    });
    await act(async () => { render(<UpdatesPage />); });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check now" })));
    return screen.getByText(/Beta includes early releases/).textContent!;
  }
  const returnButton = () => screen.queryByRole("button", { name: /^Return to Stable/ });

  it("Beta channel on a final build: no Return to Stable sentence, because there is no button to use", async () => {
    const copy = await page("1.8.0", "beta", { feedVersion: "1.8.0" });
    expect(copy).toContain("Choose Stable to stop receiving beta updates.");
    expect(copy).not.toContain("Return to Stable");
    expect(copy).not.toContain("installed beta");
    expect(returnButton()).toBeNull();
    expect(screen.queryByText("Beta build")).toBeNull();
  });

  it("Beta channel on a prerelease build: the sentence stays", async () => {
    const copy = await page("1.8.0-beta.4", "beta", { feedVersion: "1.8.0-beta.4" });
    expect(copy).toContain("Choose Stable to stop receiving beta updates.");
    expect(copy).toContain("To replace an installed beta, use Return to Stable when a verified recovery is available.");
    expect(screen.getByText("Beta build")).toBeVisible();
  });

  it("the sentence and the button share one condition: same feed, the build alone decides both", async () => {
    // A verified recovery to 1.7.3 is on offer to both devices. Only the beta build can take it.
    const feed = { feedVersion: "1.7.3", recoveryVersion: "1.7.3" };

    await page("1.8.0-beta.4", "stable", feed);
    expect(returnButton()).toHaveTextContent("Return to Stable 1.7.3…");
    cleanup();
    expect(await page("1.8.0-beta.4", "beta", { feedVersion: "1.8.0-beta.4" })).toContain("use Return to Stable");
    cleanup();

    await page("1.8.0", "stable", feed);
    expect(returnButton()).toBeNull();
    cleanup();
    expect(await page("1.8.0", "beta", { feedVersion: "1.8.0" })).not.toContain("Return to Stable");
  });

  it("Stable channel never shows the Beta-channel sentences, on either build", async () => {
    for (const installed of ["1.8.0", "1.8.0-beta.4"]) {
      const copy = await page(installed, "stable", { feedVersion: "1.7.3" });
      expect(copy).not.toContain("Choose Stable");
      expect(copy).not.toContain("use Return to Stable");
      cleanup();
    }
  });
});
