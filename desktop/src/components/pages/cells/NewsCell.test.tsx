import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import NewsCell, { age, AGE_CH } from "./NewsCell";
import type { RssItem } from "../../../types";

const NOW = Date.parse("2026-10-04T18:40:00Z");

function item(over: Partial<RssItem> = {}): RssItem {
  return {
    id: 1, feed_url: "https://feeds.bbci.co.uk/news/rss.xml", guid: "g", link: "https://bbc.co.uk/x",
    title: "Central bank holds rates as inflation cools for third month", description: "",
    source_name: "BBC News", published_at: new Date(NOW - 29 * 60_000).toISOString(),
    created_at: new Date(NOW - 30 * 60_000).toISOString(), updated_at: "",
    ...over,
  };
}

describe("age", () => {
  it("minutes, then hours, then days", () => {
    expect(age(item(), NOW)).toBe("29m");
    expect(age(item({ published_at: new Date(NOW - 5 * 3_600_000).toISOString() }), NOW)).toBe("5h");
    expect(age(item({ published_at: new Date(NOW - 3 * 86_400_000).toISOString() }), NOW)).toBe("3d");
  });

  it("an undated item is as old as when we first saw it", () => {
    expect(age(item({ published_at: null }), NOW)).toBe("30m");
  });
});

describe("NewsCell", () => {
  it("decodes the headline and shows the summary beneath", () => {
    const { getByText } = render(
      <NewsCell item={item({ title: "Rates &amp; the <b>Fed</b> chair&#39;s view", description: "<p>Markets steady.</p>" })} width={420} now={NOW} />,
    );
    expect(getByText("Rates & the Fed chair's view")).toBeTruthy();
    expect(getByText("Markets steady.")).toBeTruthy();
  });

  it("no summary: the feed's name, never filler", () => {
    const { container } = render(<NewsCell item={item()} width={420} now={NOW} />);
    expect(container.querySelector('[data-part="summary"]')!.textContent).toBe("BBC News");
  });

  it("two sizes, none under 12px: the headline at 15px at every width, the meta line at 12px", () => {
    for (const w of [400, 426, 584, 900]) {
      const { container } = render(<NewsCell item={item()} width={w} now={NOW} />);
      expect(container.querySelector('[data-part="headline"]')!.classList.contains("text-[15px]")).toBe(true);
      expect(container.querySelector('[data-part="age"]')!.parentElement!.classList.contains("text-[12px]")).toBe(true);
    }
  });

  it("width-stable: the age leads the meta line in a fixed box, whatever it says", () => {
    const ageBox = (published: number) =>
      (render(<NewsCell item={item({ published_at: new Date(published).toISOString() })} width={420} now={NOW} />)
        .container.querySelector('[data-part="age"]') as HTMLElement).style.width;
    expect(ageBox(NOW - 9 * 60_000)).toBe(ageBox(NOW - 12 * 3_600_000));
    expect(ageBox(NOW)).toBe(`${AGE_CH}ch`);
    expect(age(item({ published_at: new Date(NOW - 6.9 * 86_400_000).toISOString() }), NOW).length).toBeLessThanOrEqual(AGE_CH);
  });

  it("a one-line and a two-line headline sit on the same grid: fixed rows, title on top, meta beneath", () => {
    const cell = (title: string) => render(<NewsCell item={item({ title })} width={420} now={NOW} />).container.querySelector("button")!;
    const short = cell("Rates hold");
    const long = cell("Central bank holds rates as inflation cools for a third month while markets wait on the next jobs report");
    expect(short.className).toBe(long.className);
    expect(short.className.includes("grid-rows-[38px_15px]")).toBe(true);
    // The age is in the meta line, not a column of its own beside the headline.
    expect(short.querySelector('[data-part="age"]')!.parentElement!.contains(short.querySelector('[data-part="summary"]'))).toBe(true);
  });
});

describe("NewsCell: an unbroken word wraps inside the lines reserved for it (SCROLLR-413)", () => {
  // The audit's reproducer: 80 characters with nowhere to break, and a URL of the same kind.
  const TOKEN = "UNBROKENHEADLINE".repeat(5);
  const URL = `https://example.com/${"a".repeat(60)}`;
  const PROSE = "Central bank holds rates as inflation cools for a third month while markets wait on the next jobs report";
  const WRAP = "[overflow-wrap:anywhere]";

  type Presentation = { line?: boolean; expanded?: boolean };
  const DOCKED: Presentation = {};
  const FILL: Presentation = { expanded: true };
  const PIN: Presentation = { line: true };

  function cell(title: string, description: string, as: Presentation) {
    const button = render(<NewsCell item={item({ title, description })} width={420} now={NOW} {...as} />).container.querySelector("button")!;
    return {
      button,
      headline: button.querySelector('[data-part="headline"]')!,
      summary: button.querySelector('[data-part="summary"]')!,
    };
  }
  const has = (el: Element, name: string) => el.classList.contains(name);
  const clamps = (el: Element) => [...el.classList].filter((c) => c.startsWith("line-clamp-"));

  it("it is 80 characters with no break opportunity, which is what clipped mid-glyph on one line", () => {
    expect(TOKEN).toHaveLength(80);
    expect(TOKEN).not.toMatch(/[\s\-\u00ad\u200b]/);
  });

  it("docked: the two-line headline may break anywhere, inside its two lines", () => {
    for (const title of [TOKEN, URL]) {
      const { headline } = cell(title, "", DOCKED);
      expect(clamps(headline)).toEqual(["line-clamp-2"]);
      expect(has(headline, WRAP)).toBe(true);
      expect(has(headline, "truncate")).toBe(false);
    }
  });

  it("Fill: the three-line headline and the three-line summary may both break anywhere", () => {
    for (const text of [TOKEN, URL]) {
      const { headline, summary } = cell(text, text, FILL);
      expect(clamps(headline)).toEqual(["line-clamp-3"]);
      expect(has(headline, WRAP)).toBe(true);
      expect(clamps(summary)).toEqual(["line-clamp-3"]);
      expect(has(summary, WRAP)).toBe(true);
      expect(has(headline, "truncate") || has(summary, "truncate")).toBe(false);
    }
  });

  it("a pin keeps its one line and its ellipsis: no wrapping rule, no clamp", () => {
    for (const title of [TOKEN, URL, PROSE]) {
      const { headline, summary } = cell(title, title, PIN);
      expect(has(headline, "truncate")).toBe(true);
      expect(has(headline, WRAP)).toBe(false);
      expect(clamps(headline)).toEqual([]);
      // Under a pin the meta line is the feed's name, on one line.
      expect(summary.textContent).toBe("BBC News");
      expect(has(summary, "truncate")).toBe(true);
      expect(has(summary, WRAP)).toBe(false);
    }
  });

  it("docked: the one-line meta under the headline still ends in an ellipsis", () => {
    const { summary } = cell(PROSE, TOKEN, DOCKED);
    expect(summary.textContent).toBe(TOKEN);
    expect(has(summary, "truncate")).toBe(true);
    expect(has(summary, WRAP)).toBe(false);
    expect(clamps(summary)).toEqual([]);
  });

  it("the cell's geometry is fixed: an unbroken word renders the same boxes as ordinary prose", () => {
    const rows: [Presentation, string][] = [
      [DOCKED, "grid-rows-[38px_15px]"],
      [PIN, "grid-rows-[19px_15px]"],
      [FILL, "grid-rows-[66px_minmax(0,1fr)]"],
    ];
    for (const [as, gridRows] of rows) {
      const prose = cell(PROSE, PROSE, as);
      for (const text of [TOKEN, URL]) {
        const long = cell(text, text, as);
        expect(long.button.className).toBe(prose.button.className);
        expect(long.headline.className).toBe(prose.headline.className);
        expect(long.summary.className).toBe(prose.summary.className);
        expect(long.summary.parentElement!.className).toBe(prose.summary.parentElement!.className);
      }
      expect(has(prose.button, gridRows)).toBe(true);
      // Every text box can shrink below its content, so a long word cannot widen the column.
      expect(has(prose.button, "min-w-0") && has(prose.headline, "min-w-0") && has(prose.summary, "min-w-0")).toBe(true);
    }
  });

  it("the headline's text is passed through as written: wrapping is CSS, not inserted break characters", () => {
    for (const as of [DOCKED, FILL, PIN]) {
      expect(cell(TOKEN, "", as).headline.textContent).toBe(TOKEN);
      expect(cell(URL, "", as).headline.textContent).toBe(URL);
    }
  });
});
