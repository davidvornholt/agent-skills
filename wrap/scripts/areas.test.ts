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
const tidy = { id: "t-tidy", title: "Tidy tests", project: "~/dev/sp-cli", firstPromptAt: null, startedBy: "user" as const };

describe("correctedSummary", () => {
  test("leaves the summary as it is when nothing moves, so its own numbers stand", () => {
    expect(correctedSummary(summary, DAY, [tidy], NO_CORRECTIONS)).toBe(summary);
    // The mail window is already in Mail, and the afternoon's thread already in the area of its project.
    expect(correctedSummary(named("Tidy tests"), DAY, [tidy], corrections({ "Inbox - Mail": "mail" }))).toEqual(named("Tidy tests"));
  });

  test("moves a window's time to the area the agent gave its title, and works out the totals again", () => {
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
      categories: [
        ["mail", 23],
        ["code", 389],
        ["admin", 137],
      ],
      unattributedMinutes: 20,
    });
  });

  test("leaves out a correction to an area the summary doesn't have, as a stored day's can name after the areas change", () => {
    expect(correctedSummary(summary, DAY, [], corrections({ "Garden plan - Writer": "garden" }))).toBe(summary);
    expect(correctedSummary(named("Tidy tests"), DAY, [tidy], corrections({}, { "t-tidy": "garden" }))).toEqual(named("Tidy tests"));
  });

  test("gives a T3 Code window that names a thread the area the agent gave the thread, and the thread's project", () => {
    const moved = read(correctedSummary(named("Tidy tests"), DAY, [tidy], corrections({}, { "t-tidy": "admin" })));
    expect(moved.timeline.slice(5, 7)).toEqual([
      ["13:00", "14:00", "admin", null],
      ["14:00", "17:00", "admin", "~/dev/sp-cli"],
    ]);
    expect(moved.categories).toEqual([
      ["mail", 23],
      ["code", 209],
      ["admin", 247],
    ]);
  });

  test("gives a T3 Code window the area of its thread's project, by the longest thread title that ends the window's title", () => {
    const night = { ...tidy, id: "t-night", title: "Night / Tidy tests", project: "~/dev/nix-config" };
    const moved = read(correctedSummary(named("Night / Tidy tests"), DAY, [tidy, night], NO_CORRECTIONS));
    // nix-config is in no area.
    expect(moved.timeline[6]).toEqual(["14:00", "17:00", null, "~/dev/nix-config"]);
    expect(moved.unattributedMinutes).toBe(270);
  });

  test('gives a T3 Code window titled only "T3 Code" the thread whose first prompt was sent as it ended, as T3 Code names a new thread\'s window then', () => {
    // The afternoon's window, 14:00 to 17:00, is titled "T3 Code (Beta)".
    const sent = (clock: string) => ({ ...tidy, project: "~/dev/nix-config", firstPromptAt: `2026-10-29T${clock}+01:00` });
    const moved = read(correctedSummary(summary, DAY, [sent("17:00:03")], NO_CORRECTIONS));
    // nix-config is in no area.
    expect(moved.timeline[6]).toEqual(["14:00", "17:00", null, "~/dev/nix-config"]);
    // A first prompt sent while the window stayed so was sent from elsewhere, and two sent as it ended leave it unknown.
    expect(correctedSummary(summary, DAY, [sent("15:00:00")], NO_CORRECTIONS)).toBe(summary);
    expect(correctedSummary(summary, DAY, [sent("17:00:00"), { ...sent("16:59:59"), id: "t-other" }], NO_CORRECTIONS)).toBe(summary);
  });

  test('gives a T3 Code window titled only "T3 Code" only to a thread the user started on the computer, not to one started on the phone', () => {
    const sent = { ...tidy, project: "~/dev/nix-config", firstPromptAt: "2026-10-29T17:00:00+01:00" };
    expect(read(correctedSummary(summary, DAY, [sent], NO_CORRECTIONS)).timeline[6]).toEqual(["14:00", "17:00", null, "~/dev/nix-config"]);
    expect(correctedSummary(summary, DAY, [{ ...sent, startedBy: "phone" }], NO_CORRECTIONS)).toBe(summary);
  });

  test("tells threads of the same title apart by the project the window's title begins with, and leaves a window it can't tell alone", () => {
    const twin = { ...tidy, id: "t-twin", project: "~/dev/nix-config" };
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
