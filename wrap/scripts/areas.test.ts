import { describe, expect, test } from "bun:test";
import { apportion, type Corrections, correctedSummary, NO_CORRECTIONS } from "./areas.ts";
import { parseSummary } from "./metrics.ts";
import { DAY, summary } from "./testing/fixtures.ts";

const corrections = (windows: Record<string, string> = {}, threads: Record<string, string> = {}): Corrections => ({
  windows: new Map(Object.entries(windows)),
  threads: new Map(Object.entries(threads)),
});
const clock = (ms: number) => new Date(ms).toLocaleTimeString("de-DE", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit" });
const read = (raw: unknown) => {
  const parsed = parseSummary(raw, DAY);
  return {
    timeline: parsed.timeline.map((piece) => [clock(piece.start), clock(piece.end), piece.category, piece.project]),
    focusBlocks: parsed.focusBlocks.map((block) => [clock(block.start), clock(block.end), block.category]),
    focusMinutes: parsed.focusMinutes,
    scatteredMinutes: parsed.scatteredMinutes,
    categories: parsed.categories.map((category) => [category.id, category.minutes]),
    // Wrap reads no total of time in no area, but the corrected summary keeps its shape.
    unattributedMinutes: (raw as { readonly unattributedMinutes?: number }).unattributedMinutes,
  };
};
// The afternoon's T3 Code window named its thread, as T3 Code titles its windows.
const named = (title: string) => ({
  ...summary,
  windows: summary.windows.map((window) => (window.title === "T3 Code (Beta)" ? { ...window, title: `sp-cli / ${title}` } : window)),
});
const tidy = { id: "t-tidy", title: "Tidy tests", project: "~/dev/sp-cli" };

describe("correctedSummary", () => {
  test("leaves the summary as it is when nothing moves, so its own numbers stand", () => {
    expect(correctedSummary(summary, DAY, [tidy], NO_CORRECTIONS)).toBe(summary);
    // The mail window is already in Mail, and the afternoon's thread already in the area of its project.
    expect(correctedSummary(named("Tidy tests"), DAY, [tidy], corrections({ "Inbox - Mail": "mail" }))).toEqual(named("Tidy tests"));
  });

  test("moves a window's time to the area the agent gave its title, and works out the focus blocks and totals again", () => {
    expect(read(correctedSummary(summary, DAY, [], corrections({ "Garden plan - Writer": "admin" })))).toEqual({
      timeline: [
        ["08:00", "09:40", "code", "~/dev/postlude"],
        ["09:41", "11:30", "code", "~/dev/postlude"],
        ["11:30", "11:48", "mail", null],
        ["11:48", "11:55", "admin", null],
        ["11:55", "12:00", "mail", null],
        ["13:00", "14:00", "admin", null],
        ["14:00", "17:00", "code", "~/dev/sp-cli"],
        ["17:00", "17:40", "admin", null],
        ["17:40", "18:00", null, null],
        ["18:00", "18:30", "admin", null],
      ],
      // Twenty minutes apart, the two stretches of writing are two blocks.
      focusBlocks: [
        ["08:00", "11:30", "code"],
        ["13:00", "14:00", "admin"],
        ["14:00", "17:00", "code"],
        ["17:00", "17:40", "admin"],
        ["18:00", "18:30", "admin"],
      ],
      focusMinutes: 519,
      scatteredMinutes: 50,
      categories: [
        ["mail", 23],
        ["code", 389],
        ["admin", 137],
      ],
      unattributedMinutes: 20,
    });
  });

  test("gives a T3 Code window that names a thread the area the agent gave the thread, and the thread's project", () => {
    const moved = read(correctedSummary(named("Tidy tests"), DAY, [tidy], corrections({}, { "t-tidy": "admin" })));
    expect(moved.timeline.slice(5, 7)).toEqual([
      ["13:00", "14:00", "admin", null],
      ["14:00", "17:00", "admin", "~/dev/sp-cli"],
    ]);
    // The admin before it and the thread now make one block.
    expect(moved.focusBlocks).toEqual([
      ["08:00", "11:30", "code"],
      ["13:00", "17:00", "admin"],
    ]);
    expect(moved.categories).toEqual([
      ["mail", 23],
      ["code", 209],
      ["admin", 247],
    ]);
  });

  test("gives a T3 Code window the area of its thread's project, by the longest thread title that ends the window's title", () => {
    const night = { id: "t-night", title: "Night / Tidy tests", project: "~/dev/nix-config" };
    const moved = read(correctedSummary(named("Night / Tidy tests"), DAY, [tidy, night], NO_CORRECTIONS));
    // nix-config is in no area.
    expect(moved.timeline[6]).toEqual(["14:00", "17:00", null, "~/dev/nix-config"]);
    expect(moved.unattributedMinutes).toBe(270);
  });

  test("tells threads of the same title apart by the project the window's title begins with, and leaves a window it can't tell alone", () => {
    const twin = { id: "t-twin", title: "Tidy tests", project: "~/dev/nix-config" };
    for (const threads of [
      [twin, tidy],
      [tidy, twin],
    ])
      expect(read(correctedSummary(named("Tidy tests"), DAY, threads, corrections({}, { "t-twin": "admin" }))).timeline[6]).toEqual([
        "14:00",
        "17:00",
        "code",
        "~/dev/sp-cli",
      ]);
    const elsewhere = [
      { ...twin, id: "t-a", project: "~/dev/a" },
      { ...twin, id: "t-b", project: "~/dev/b" },
    ];
    expect(correctedSummary(named("Tidy tests"), DAY, elsewhere, corrections({}, { "t-a": "admin" }))).toEqual(named("Tidy tests"));
  });
});

test("apportion rounds shares to whole minutes that add up to the total, the largest remainders first", () => {
  const minutes = (values: readonly number[]) => values.map((value) => value * 60_000);
  expect(apportion(10, minutes([3.4, 3.4, 3.2]))).toEqual([4, 3, 3]);
  expect(apportion(10, minutes([3.2, 3.4, 3.4]))).toEqual([3, 4, 3]);
  expect(apportion(9, minutes([3, 3, 3]))).toEqual([3, 3, 3]);
});
