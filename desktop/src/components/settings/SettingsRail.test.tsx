import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import SettingsRail from "./SettingsRail";
import ShortcutsPage from "./pages/ShortcutsPage";

function setPlatform(platform: string) {
  Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
}

afterEach(() => {
  cleanup();
  delete (navigator as { platform?: string }).platform;
});

function renderRail() {
  return render(
    <SettingsRail
      active="ticker"
      onSelect={vi.fn()}
      query=""
      onQueryChange={vi.fn()}
      appVersion="1.9.2"
      onWhatsNew={vi.fn()}
    />,
  );
}

const hint = (container: HTMLElement) => container.querySelector("kbd")!.textContent;

describe("Settings search shortcut hint (SCROLLR-486)", () => {
  it.each([
    ["Windows", "Win32"],
    ["Linux", "Linux x86_64"],
  ])("%s reads Ctrl F, never the Mac glyph", (_name, platform) => {
    setPlatform(platform);
    const { container } = renderRail();
    expect(hint(container)).toBe("Ctrl F");
    expect(container.textContent).not.toContain("⌘");
    expect(screen.getByRole("searchbox", { name: "Search settings" })).toHaveAttribute("aria-keyshortcuts", "Control+F");
  });

  it("macOS reads ⌘F", () => {
    setPlatform("MacIntel");
    const { container } = renderRail();
    expect(hint(container)).toBe("⌘F");
    expect(container.textContent).not.toContain("Ctrl");
    expect(screen.getByRole("searchbox", { name: "Search settings" })).toHaveAttribute("aria-keyshortcuts", "Meta+F");
  });

  it("the box reserves room for the wider hint, so a query never runs under it", () => {
    setPlatform("Win32");
    const wide = renderRail().container.querySelector("input")!;
    expect(wide.classList.contains("pr-16")).toBe(true);
    cleanup();
    setPlatform("MacIntel");
    const narrow = renderRail().container.querySelector("input")!;
    expect(narrow.classList.contains("pr-9")).toBe(true);
    expect(narrow.classList.contains("pr-16")).toBe(false);
  });
});

describe("Shortcuts page modifier (SCROLLR-486)", () => {
  const keysFor = (label: string) =>
    [...screen.getByText(label).parentElement!.querySelectorAll("kbd")].map((k) => k.textContent);

  it.each([
    ["Windows", "Win32"],
    ["Linux", "Linux x86_64"],
  ])("%s lists one modifier, Ctrl", (_name, platform) => {
    setPlatform(platform);
    const { container } = render(<ShortcutsPage />);
    expect(keysFor("Search settings")).toEqual(["Ctrl", "F"]);
    expect(keysFor("Open Settings")).toEqual(["Ctrl", ","]);
    expect(keysFor("Cycle color mode (light → dark → auto)")).toEqual(["Ctrl", "Shift", "T"]);
    expect(keysFor("Back / close current view")).toEqual(["Esc"]);
    expect(container.textContent).not.toContain("⌘");
  });

  it("macOS lists ⌘", () => {
    setPlatform("MacIntel");
    const { container } = render(<ShortcutsPage />);
    expect(keysFor("Search settings")).toEqual(["⌘", "F"]);
    expect(keysFor("Show/hide the ticker")).toEqual(["⌘", "T"]);
    expect(container.textContent).not.toContain("Ctrl");
  });

  it("matches the rail: the same shortcut is written with the same modifier in both places", () => {
    for (const platform of ["Win32", "Linux x86_64", "MacIntel"]) {
      setPlatform(platform);
      const rail = hint(renderRail().container)!;
      render(<ShortcutsPage />);
      const [mod, key] = keysFor("Search settings");
      expect(rail.replace(" ", "")).toBe(`${mod}${key}`);
      cleanup();
    }
  });
});
