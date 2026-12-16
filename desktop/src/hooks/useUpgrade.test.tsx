import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { ShellContext } from "../shell-context";
import type { ShellState } from "../shell-context";

const m = vi.hoisted(() => ({ openCheckout: vi.fn(async () => "checkout" as const), startTrial: vi.fn() }));
vi.mock("../lib/upgrade", () => ({ openCheckout: m.openCheckout, startTrial: m.startTrial }));
vi.mock("sonner", () => ({ toast: vi.fn() }));

import { useUpgrade } from "./useUpgrade";

const wrap = (shell: Partial<ShellState>) =>
  ({ children }: { children: ReactNode }) => (
    <ShellContext.Provider value={shell as ShellState}>{children}</ShellContext.Provider>
  );

describe("useUpgrade", () => {
  it("with the trial used, Upgrade opens the Uplink page instead of a blind annual checkout", async () => {
    const onNavigateToUplink = vi.fn();
    const { result } = renderHook(() => useUpgrade(), {
      wrapper: wrap({
        authenticated: true,
        tier: "free",
        subscriptionInfo: { plan: "free", status: "canceled", lifetime: false, had_prior_sub: true, trial_eligible: false },
        onNavigateToUplink,
      }),
    });
    expect(result.current.label).toBe("Upgrade");
    await result.current.upgrade();
    expect(onNavigateToUplink).toHaveBeenCalledOnce();
    expect(m.openCheckout).not.toHaveBeenCalled();
    expect(m.startTrial).not.toHaveBeenCalled();
  });
});
