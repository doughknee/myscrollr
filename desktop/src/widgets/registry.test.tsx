/**
 * The ticker window reads the registry for names, colours and icons only
 * (SCROLLR-408): feed screens are fetched when a widget's page opens.
 *
 * Every utility is guarded, not one. A manifest that imports its `./FeedTab`
 * directly puts that screen, and everything the screen imports, back in the
 * chunk both windows load: with all six eager the chunk is 724 kB instead of
 * 540 kB (v1.9.2 tree).
 */
import { Suspense } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const { loaded, screenFor } = vi.hoisted(() => {
  const loaded: string[] = [];
  /** A stand-in feed screen that records the moment its module is loaded. */
  const screenFor = (id: string) => {
    loaded.push(id);
    return { default: () => `${id} screen` };
  };
  return { loaded, screenFor };
});
vi.mock("./clock/FeedTab", () => screenFor("clock"));
vi.mock("./timer/FeedTab", () => screenFor("timer"));
vi.mock("./weather/FeedTab", () => screenFor("weather"));
vi.mock("./sysmon/FeedTab", () => screenFor("sysmon"));
vi.mock("./uptime/FeedTab", () => screenFor("uptime"));
vi.mock("./github/FeedTab", () => screenFor("github"));

import { getAllWidgets, getWidget } from "./registry";

const GUARDED = ["clock", "timer", "weather", "sysmon", "uptime", "github"];

describe("widget registry", () => {
  it("lists every utility, with its name, colour and icon, without loading a feed screen", () => {
    const widgets = getAllWidgets();
    expect(widgets.map((w) => w.id)).toEqual(GUARDED);
    expect(getWidget("clock")).toMatchObject({ name: "Clock", tabLabel: "Clock" });
    for (const w of widgets) {
      expect(w.name).toBeTruthy();
      expect(w.hex).toMatch(/^#[0-9a-f]{6}$/i);
      expect(w.icon).toBeTruthy();
    }
    expect(loaded).toEqual([]);
  });

  // A utility added later has to be added to the mocks above, or its screen is unguarded.
  it("guards every folder that has a feed screen", () => {
    const folders = Object.keys(import.meta.glob("./*/FeedTab.tsx")).map((path) => path.split("/")[1]);
    expect(folders.sort()).toEqual([...GUARDED].sort());
    expect(loaded).toEqual([]);
  });

  it("loads one screen at a time, when it is rendered, behind Suspense", async () => {
    for (const [i, id] of GUARDED.entries()) {
      const { FeedTab } = getWidget(id)!;
      const view = render(
        <Suspense fallback={<p>loading</p>}>
          <FeedTab mode="comfort" feedContext={{}} />
        </Suspense>,
      );
      expect(await screen.findByText(`${id} screen`)).toBeTruthy();
      expect(loaded).toEqual(GUARDED.slice(0, i + 1));
      view.unmount();
    }
  });
});
