import { describe, expect, test } from "bun:test";
import { toBerlinIso } from "./day.ts";
import { buildCollected, type Collected } from "./day-report.ts";
import { IN_FRONT_PER_LIST, LABEL_MAX_LENGTH, PULL_REQUESTS_PER_RUN, type TimelineBlock, type TimelineMark } from "./report-document.ts";
import { timelineBlock, type Written } from "./report-timeline.ts";
import { SWITCH_GRACE_MINUTES, THREADS_PER_MARK, titleBesideApp } from "./screen-marks.ts";
import { OTHER_ROW, THREADS_PER_AREA } from "./task-rows.ts";
import { sources, WINDOW } from "./testing/fixtures.ts";
import type { ScreenWindow, TimelineThread } from "./timeline.ts";

const collected = buildCollected(WINDOW, sources);
const TITLES = ["The parser", "Tidying tests"];
const NAMES = new Map([["t-tidy", "Task tool tests"]]);
const NO_NAMES = new Map<string, string>();
const written = (fields: Partial<Written> = {}): Written => ({ titles: [], names: NO_NAMES, tasks: [], moments: [], ...fields });
const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => toBerlinIso(ms);

// The fixture's night build, deploy watch and first pull request fall outside the user's day, which the drawn timeline leaves out, so most tests draw the whole journal day.
const whole: Collected = { ...collected, timeline: { ...collected.timeline, userDay: null } };
const block = timelineBlock(whole, "Timeline", written({ titles: TITLES, names: NAMES }));

const withTimeline = (changes: Partial<Collected["timeline"]>, inputs: Partial<Collected["reportInputs"]> = {}): Collected => ({
  ...collected,
  timeline: { ...collected.timeline, ...changes },
  reportInputs: { ...collected.reportInputs, ...inputs },
});
const none = { status: "complete" as const, items: [] };
const quiet = { appointments: none, landedPrs: none, parts: [] };
const bare = { status: "complete" as const, pieces: [], windows: [], threads: none, sentMail: { status: "complete" as const, items: [] }, userDay: null };
const thread = (fields: Partial<TimelineThread> & Pick<TimelineThread, "id" | "title">): TimelineThread => ({
  project: "~/dev/postlude",
  category: "code",
  runs: [],
  prompts: [],
  pullRequests: [],
  ...fields,
});

const rowsOf = (drawn: TimelineBlock) => drawn.groups.flatMap((group) => group.rows);
const row = (drawn: TimelineBlock, label: string) => {
  const found = rowsOf(drawn).find((entry) => entry.label === label);
  if (found === undefined) throw new Error(`No row ${label}.`);
  return found;
};
const marksOf = (drawn: TimelineBlock, kind: TimelineMark["kind"]) => rowsOf(drawn).flatMap((entry) => entry.marks.filter((mark) => mark.kind === kind));

describe("timelineBlock", () => {
  test("has the day's rows, the appointments, pull requests and mail, and a group of tasks per area", () => {
    expect(block.heading).toBe("Timeline");
    expect(block.groups.map((group) => [group.title, group.rows.map((entry) => entry.label)])).toEqual([
      ["The day", ["Parts", "Screen time"]],
      ["Appointments, pull requests and mail", ["Appointments", "Pull requests", "Sent mail"]],
      // Every area with screen time has a group, and time no row takes goes to its last row.
      ["Mail", [OTHER_ROW]],
      ["Code", ["Fix the parser", "Task tool tests", "Write docs", OTHER_ROW]],
      ["Admin", [OTHER_ROW]],
      ["Not categorised", ["Night build", "Watch the deploy"]],
    ]);
    // A thread the agent named keeps its T3 title in the note, so it can still be found in T3 Code.
    expect(row(block, "Task tool tests").note).toBe("Tidy tests · sp-cli");
    expect(row(block, "Fix the parser").note).toBe("postlude");
    // Every area, in the summary's order, so each keeps its colour; a thread row takes its area's, and threads in no area none.
    expect(block.areas).toEqual(["Mail", "Code", "Admin"]);
    expect(row(block, "Fix the parser").area).toBe("Code");
    expect(row(block, "Night build").area).toBeUndefined();
  });

  test("numbers the parts, with the agent's titles and the parts' times", () => {
    expect(row(block, "Parts").marks).toEqual(
      collected.reportInputs.parts.map((part, index) => ({ kind: "part", start: part.start, end: part.end, number: index + 1, title: TITLES[index] ?? "" })),
    );
    // The first part starts with the user's screen time, not with the pull request agents landed at 04:00.
    expect(row(block, "Parts").marks[0]).toMatchObject({ start: "2026-10-29T08:00:00+01:00", end: "2026-10-29T13:00:00+01:00" });
  });

  test("leaves out what agents did outside the user's day, from their first screen time, prompt or sent mail to their last", () => {
    const drawn = timelineBlock(collected, "Timeline", written({ names: NAMES }));
    // The night build ran only before the user's first screen time, and the deploy watch only after their last mail.
    expect(
      drawn.groups.flatMap((group) => group.rows.map((entry) => entry.label)).filter((label) => label === "Night build" || label === "Watch the deploy"),
    ).toEqual([]);
    expect(row(drawn, "Pull requests").marks.map((mark) => ("at" in mark ? mark.at : mark.start))).toEqual(["2026-10-29T16:00:00+01:00"]);
    expect(row(drawn, "Sent mail").marks).toHaveLength(4);
  });

  test("draws the screen time in one row of stretches, each in one area, with its minutes, what was in front, projects and prompted threads", () => {
    expect(row(block, "Screen time").total).toEqual({ minutes: 569 });
    expect(row(block, "Screen time").marks).toEqual([
      // A minute away at 09:40 lies inside the stretch, so it has a minute less on screen than its span. The T3 Code window's title names no thread.
      {
        kind: "screen",
        start: "2026-10-29T08:00:00+01:00",
        end: "2026-10-29T11:30:00+01:00",
        area: "Code",
        minutes: 209,
        inFront: [{ kind: "thread", seconds: 209 * 60 }],
        projects: ["postlude"],
        threads: ["Fix the parser"],
      },
      // The calculator was in front for exactly a minute.
      {
        kind: "screen",
        start: "2026-10-29T11:30:00+01:00",
        end: "2026-10-29T11:48:00+01:00",
        area: "Mail",
        minutes: 18,
        inFront: [
          { kind: "window", app: "Mail", title: "Inbox", seconds: 17 * 60 },
          { kind: "window", app: "Calculator", title: "Split the bill", seconds: 60 },
        ],
      },
      // Seven minutes of admin are too long to pass over, so they keep a stretch of their own. The only window in it is redacted, so its card lists nothing.
      { kind: "screen", start: "2026-10-29T11:48:00+01:00", end: "2026-10-29T11:55:00+01:00", area: "Admin", minutes: 7 },
      {
        kind: "screen",
        start: "2026-10-29T11:55:00+01:00",
        end: "2026-10-29T12:00:00+01:00",
        area: "Mail",
        minutes: 5,
        inFront: [{ kind: "window", app: "Mail", title: "Inbox", seconds: 5 * 60 }],
      },
      // A window without a title is named by its app alone.
      {
        kind: "screen",
        start: "2026-10-29T13:00:00+01:00",
        end: "2026-10-29T14:00:00+01:00",
        area: "Admin",
        minutes: 60,
        inFront: [{ kind: "window", app: "Accounts", seconds: 60 * 60 }],
      },
      {
        kind: "screen",
        start: "2026-10-29T14:00:00+01:00",
        end: "2026-10-29T17:00:00+01:00",
        area: "Code",
        minutes: 180,
        inFront: [{ kind: "thread", seconds: 180 * 60 }],
        projects: ["sp-cli"],
        threads: ["Task tool tests"],
      },
      // Time in no area has no area; a window with a redacted title and one with neither app nor title count as time no window was recorded for.
      {
        kind: "screen",
        start: "2026-10-29T17:00:00+01:00",
        end: "2026-10-29T18:30:00+01:00",
        minutes: 90,
        inFront: [
          { kind: "window", app: "Writer", title: "Garden plan", seconds: 70 * 60 },
          { kind: "unrecorded", seconds: 20 * 60 },
        ],
      },
    ]);
    const text = JSON.stringify(block);
    for (const hidden of ["T3 Code (Beta)", "org.example.Mail", "accounts.exe", "<redacted>"]) expect(text).not.toContain(hidden);
  });

  test(`names what was in front to the second, the longest first, and gives what doesn't fit in a list of ${IN_FRONT_PER_LIST} as one`, () => {
    const nine = at("2026-10-29T09:00:00+01:00");
    const span = (from: number, to: number) => ({ start: nine + from * 1000, end: nine + to * 1000 });
    const windows: ScreenWindow[] = [
      // The agent's name for a day's thread wins over its T3 title.
      { ...span(0, 240), app: "T3 Code", title: null, thread: { id: "a", title: "Parser work" } },
      { ...span(240, 360), app: "Mail", title: "Inbox - Mail", thread: null },
      { ...span(360, 380), app: "Browser", title: "Docs - Browser", thread: null },
      // A thread that isn't one of the day's keeps the title its window names.
      { ...span(380, 420), app: "T3 Code", title: null, thread: { id: null, title: "Plan the release" } },
      { ...span(420, 510), app: "T3 Code", title: null, thread: null },
      // No window was recorded from 09:08:30 to 09:09:30.
      { ...span(570, 580), app: "Calculator", title: "Tip - Calculator", thread: null },
      { ...span(580, 600), app: "Mail", title: "Inbox - Mail", thread: null },
    ];
    const pieces = [{ start: nine, end: nine + 600_000, category: "code", project: null }];
    const drawn = timelineBlock(withTimeline({ ...bare, pieces, windows }, quiet), "Timeline", written({ names: new Map([["a", "Parser"]]) }));
    expect(row(drawn, "Screen time").marks).toEqual([
      {
        kind: "screen",
        start: "2026-10-29T09:00:00+01:00",
        end: "2026-10-29T09:10:00+01:00",
        area: "Code",
        minutes: 10,
        inFront: [
          { kind: "thread", name: "Parser", seconds: 240 },
          { kind: "window", app: "Mail", title: "Inbox", seconds: 140 },
          { kind: "thread", seconds: 90 },
          { kind: "unrecorded", seconds: 60 },
          { kind: "thread", name: "Plan the release", seconds: 40 },
          { kind: "more", count: 2, seconds: 30 },
        ],
      },
    ]);
  });

  test("names a window by its title without the end that repeats its app, which the card names beside it", () => {
    expect(titleBesideApp("finance@example.com - Mozilla Thunderbird", "Thunderbird")).toBe("finance@example.com");
    expect(titleBesideApp("Pull requests · example/repo — Helium", "Helium")).toBe("Pull requests · example/repo");
    // An end that names something else, and a title that is only the app's name, stay whole.
    expect(titleBesideApp("Garden plan - Draft", "Writer")).toBe("Garden plan - Draft");
    expect(titleBesideApp("Invoice - Email settings", "Mail")).toBe("Invoice - Email settings");
    expect(titleBesideApp("Mozilla Thunderbird", "Thunderbird")).toBe("Mozilla Thunderbird");
    expect(titleBesideApp("Inbox - Mail", null)).toBe("Inbox - Mail");
  });

  test(`names all of a list of exactly ${IN_FRONT_PER_LIST}, which Postlude takes whole`, () => {
    const nine = at("2026-10-29T09:00:00+01:00");
    const windows: ScreenWindow[] = Array.from({ length: IN_FRONT_PER_LIST }, (_, index) => ({
      start: nine + index * 60_000,
      end: nine + (index + 1) * 60_000,
      app: "Browser",
      title: `Page ${index + 1}`,
      thread: null,
    }));
    const pieces = [{ start: nine, end: nine + IN_FRONT_PER_LIST * 60_000, category: "code", project: null }];
    const drawn = timelineBlock(withTimeline({ ...bare, pieces, windows }, quiet), "Timeline", written());
    const [mark] = row(drawn, "Screen time").marks;
    expect(mark?.kind === "screen" ? mark.inFront?.map((entry) => entry.kind) : undefined).toEqual(Array(IN_FRONT_PER_LIST).fill("window"));
  });

  test("calls a thread whose title is only white space an untitled thread, in its row, its prompts and what was in front", () => {
    const nine = at("2026-10-29T09:00:00+01:00");
    const items = [thread({ id: "a", title: "   ", prompts: [{ at: nine + 60_000, fromPhone: false }] })];
    const windows: ScreenWindow[] = [{ start: nine, end: nine + 600_000, app: "T3 Code", title: null, thread: { id: "a", title: "   " } }];
    const pieces = [{ start: nine, end: nine + 600_000, category: "code", project: "~/dev/postlude" }];
    const drawn = timelineBlock(withTimeline({ ...bare, pieces, windows, threads: { status: "complete", items } }, quiet), "Timeline", written());
    expect(row(drawn, "Untitled thread").marks[0]).toMatchObject({ inFront: [{ kind: "thread", name: "Untitled thread", seconds: 600 }] });
    expect(row(drawn, "Screen time").marks[0]).toMatchObject({ threads: ["Untitled thread"] });
  });

  test(`joins an area's screen time across switches shorter than ${SWITCH_GRACE_MINUTES} minutes, and counts only its own time`, () => {
    const nine = at("2026-10-29T09:00:00+01:00");
    // Forty pieces of half a minute, one minute apart, every second gap filled with half a minute of mail.
    const short = Array.from({ length: 40 }, (_, index) => ({ start: nine + index * 90_000, end: nine + index * 90_000 + 30_000, category: "code" }));
    const mail = Array.from({ length: 20 }, (_, index) => ({ start: nine + index * 180_000 + 30_000, end: nine + index * 180_000 + 60_000, category: "mail" }));
    // Begins exactly that gap after the last short piece ends, so it stays a mark of its own.
    const apart = { start: at("2026-10-29T09:59:00+01:00") + SWITCH_GRACE_MINUTES * 60_000, end: at("2026-10-29T10:05:00+01:00"), category: "code" };
    const pieces = [...short, ...mail, apart].map((piece) => ({ ...piece, project: "~/dev/postlude" })).toSorted((a, b) => a.start - b.start);
    const drawn = timelineBlock(withTimeline({ ...bare, pieces }, quiet), "Timeline", written());
    expect(row(drawn, "Screen time").marks).toEqual([
      { kind: "screen", start: "2026-10-29T09:00:00+01:00", end: "2026-10-29T09:59:00+01:00", area: "Code", minutes: 20, projects: ["postlude"] },
      { kind: "screen", start: "2026-10-29T10:01:00+01:00", end: "2026-10-29T10:05:00+01:00", area: "Code", minutes: 4, projects: ["postlude"] },
    ]);
  });

  test(`draws a switch to another area of ${SWITCH_GRACE_MINUTES} minutes or more as a stretch of its own`, () => {
    const piece = (start: string, end: string, category: string | null) => ({
      start: at(`2026-10-29T${start}:00+01:00`),
      end: at(`2026-10-29T${end}:00+01:00`),
      category,
      project: null,
    });
    const pieces = [
      piece("09:00", "09:30", "code"),
      piece("09:30", "09:32", "mail"),
      piece("09:32", "10:00", "code"),
      piece("10:00", "10:01", null),
      piece("10:01", "10:30", "code"),
    ];
    const drawn = timelineBlock(withTimeline({ ...bare, pieces }, quiet), "Timeline", written());
    expect(
      row(drawn, "Screen time").marks.map((mark) =>
        mark.kind === "screen" ? [mark.start.slice(11, 16), mark.end.slice(11, 16), mark.area, mark.minutes] : [],
      ),
    ).toEqual([
      ["09:00", "09:30", "Code", 30],
      ["09:30", "09:32", "Mail", 2],
      // The minute in no area is passed over.
      ["09:32", "10:30", "Code", 57],
    ]);
  });

  test(`names the threads of the stretch's area prompted in it, at most ${THREADS_PER_MARK}, and counts the rest`, () => {
    const nine = at("2026-10-29T09:00:00+01:00");
    const pieces = [{ start: nine, end: nine + 3_600_000, category: "code", project: null }];
    const items = [
      ...Array.from({ length: THREADS_PER_MARK + 2 }, (_, index) =>
        thread({ id: `t-${index}`, title: `Thread ${index + 1}`, prompts: [{ at: nine + index * 60_000, fromPhone: false }] }),
      ),
      thread({ id: "t-home", title: "Garden", category: "home", prompts: [{ at: nine, fromPhone: false }] }),
      thread({ id: "t-later", title: "Later", prompts: [{ at: nine + 7_200_000, fromPhone: false }] }),
    ];
    const drawn = timelineBlock(
      withTimeline({ ...bare, pieces, threads: { status: "complete", items } }, quiet),
      "Timeline",
      written({ names: new Map([["t-0", "First"]]) }),
    );
    expect(row(drawn, "Screen time").marks[0]).toMatchObject({ threads: ["First", "Thread 2", "Thread 3", "Thread 4", "Thread 5"], moreThreads: 2 });
  });

  test("gives a thread's runs, joined where they overlap, with the pull requests they landed, and its prompts", () => {
    expect(row(block, "Task tool tests").marks).toEqual([
      { kind: "run", start: "2026-10-29T15:00:00+01:00", end: "2026-10-29T15:40:00+01:00" },
      // sp-cli#7 merged at 16:00, so it goes to the last run that had started by then.
      {
        kind: "run",
        start: "2026-10-29T15:45:00+01:00",
        end: "2026-10-29T16:00:00+01:00",
        pullRequests: [{ repository: "sp-cli", number: 7, title: "Afternoon" }],
      },
      { kind: "prompt", at: "2026-10-29T14:50:00+01:00" },
      { kind: "prompt", at: "2026-10-29T15:45:00+01:00" },
    ]);
    expect(row(block, "Fix the parser").marks).toContainEqual({ kind: "prompt", at: "2026-10-29T10:25:00+01:00", fromPhone: true });

    const runs = [
      { start: at("2026-10-29T09:00:00+01:00"), end: at("2026-10-29T09:40:00+01:00") },
      { start: at("2026-10-29T09:30:00+01:00"), end: at("2026-10-29T10:00:00+01:00") },
    ];
    const landed = { repository: "davidvornholt/postlude", number: 12, mergedAt: at("2026-10-29T08:00:00+01:00") };
    const drawn = timelineBlock(
      withTimeline(
        { ...bare, threads: { status: "complete", items: [thread({ id: "a", title: "", runs, pullRequests: [landed] })] } },
        {
          ...quiet,
          landedPrs: collected.reportInputs.landedPrs,
        },
      ),
      "Timeline",
      written(),
    );
    expect(row(drawn, "Untitled thread").note).toBe("postlude");
    // Merged before any run had started, so it goes to the first.
    expect(marksOf(drawn, "run")).toEqual([
      {
        kind: "run",
        start: "2026-10-29T09:00:00+01:00",
        end: "2026-10-29T10:00:00+01:00",
        pullRequests: [{ repository: "postlude", number: 12, title: "Start of day" }],
      },
    ]);
  });

  describe("a run that landed more pull requests than Postlude takes on one run", () => {
    // Postlude's pullRequestsPerRun, written out here so that a wrong mirror in the code is caught.
    const POSTLUDE_LIMIT = 40;
    const start = at("2026-10-29T21:34:00+01:00");
    const end = at("2026-10-30T03:26:00+01:00");
    const drawRuns = (mergedAts: readonly number[], run = { start, end }) => {
      const landed = mergedAts.map((mergedAt, index) => ({ repository: "davidvornholt/postlude", number: index + 1, mergedAt }));
      const landedPrs = {
        status: "complete" as const,
        items: landed.map((pr) => ({
          repository: pr.repository,
          number: pr.number,
          ref: `${pr.repository}#${pr.number}`,
          part: null,
          title: `PR ${pr.number}`,
          summary: null,
          mergedAt: new Date(pr.mergedAt).toISOString(),
        })),
      };
      const drawn = timelineBlock(
        withTimeline(
          { ...bare, threads: { status: "complete", items: [thread({ id: "a", title: "Upkeep: keepsake", runs: [run], pullRequests: landed })] } },
          { ...quiet, landedPrs },
        ),
        "Timeline",
        written(),
      );
      return row(drawn, "Upkeep: keepsake").marks.flatMap((mark) => (mark.kind === "run" ? [mark] : []));
    };
    const numbersOf = (marks: ReturnType<typeof drawRuns>) => marks.flatMap((mark) => (mark.pullRequests ?? []).map((pr) => pr.number));

    test("splits the run at merge times, so that no run holds more than Postlude takes and none is dropped", () => {
      // 63 pull requests, one every five minutes from 21:40.
      const mergedAts = Array.from({ length: 63 }, (_, index) => start + (6 + index * 5) * 60_000);
      const runs = drawRuns(mergedAts);
      expect(runs.map((mark) => mark.pullRequests?.length)).toEqual([POSTLUDE_LIMIT, 23]);
      expect(numbersOf(runs)).toEqual(Array.from({ length: 63 }, (_, index) => index + 1));
      // Together the runs still cover the stretch, without a gap or an overlap, and each pull request sits in the run it merged in.
      expect(runs[0]?.start).toBe("2026-10-29T21:34:00+01:00");
      expect(runs.at(-1)?.end).toBe("2026-10-30T03:26:00+01:00");
      expect(runs[0]?.end).toBe(runs[1]?.start);
      expect(runs[1]?.start).toBe(iso(mergedAts[POSTLUDE_LIMIT] ?? 0));
    });

    test("leaves a run of exactly the limit whole", () => {
      const runs = drawRuns(Array.from({ length: POSTLUDE_LIMIT }, (_, index) => start + (index + 1) * 60_000));
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ start: "2026-10-29T21:34:00+01:00", end: "2026-10-30T03:26:00+01:00" });
      expect(runs[0]?.pullRequests).toHaveLength(POSTLUDE_LIMIT);
    });

    test("keeps the runs in order and gapless when the pull requests merged in the same second or after the run ended", () => {
      const sameSecond = drawRuns(Array.from({ length: 2 * POSTLUDE_LIMIT + 1 }, () => start + 60_000));
      expect(sameSecond.map((mark) => mark.pullRequests?.length)).toEqual([POSTLUDE_LIMIT, POSTLUDE_LIMIT, 1]);
      const afterwards = drawRuns(Array.from({ length: POSTLUDE_LIMIT + 5 }, (_, index) => end + (index + 1) * 60_000));
      expect(afterwards.map((mark) => mark.pullRequests?.length)).toEqual([POSTLUDE_LIMIT, 5]);
      for (const marks of [sameSecond, afterwards]) {
        expect(marks[0]?.start).toBe("2026-10-29T21:34:00+01:00");
        expect(marks.at(-1)?.end).toBe("2026-10-30T03:26:00+01:00");
        for (const [index, mark] of marks.entries()) {
          expect(Date.parse(mark.end)).toBeGreaterThanOrEqual(Date.parse(mark.start));
          const before = marks[index - 1];
          if (before !== undefined) expect(mark.start).toBe(before.end);
        }
      }
    });

    test("splits a run that lasted a second, as Postlude allows a run with no length", () => {
      const short = { start, end: start + 1000 };
      const mergedAts = Array.from({ length: POSTLUDE_LIMIT + 1 }, (_, index) => short.end + (index + 1) * 60_000);
      const runs = drawRuns(mergedAts, short);
      expect(runs.map((mark) => mark.pullRequests?.length)).toEqual([POSTLUDE_LIMIT, 1]);
      expect(runs[0]?.start).toBe("2026-10-29T21:34:00+01:00");
      expect(runs[0]?.end).toBe("2026-10-29T21:34:01+01:00");
      expect(runs[1]).toMatchObject({ start: "2026-10-29T21:34:01+01:00", end: "2026-10-29T21:34:01+01:00" });
    });
  });

  describe("a row with more marks than Postlude takes on one row", () => {
    // Postlude's marksPerRow, written out here so that a wrong mirror in the code is caught.
    const POSTLUDE_LIMIT = 2000;
    const nine = at("2026-10-29T09:00:00+01:00");
    const run = { start: nine, end: nine + 3_600_000 };
    const prompts = (count: number) => Array.from({ length: count }, (_, index) => ({ at: nine + index * 1000, fromPhone: false }));
    const busy = (count: number, fields: Partial<TimelineThread> = {}) =>
      thread({ id: "busy", title: "Busy thread", runs: [run], prompts: prompts(count), ...fields });
    const draw = (items: readonly TimelineThread[], inputs: Partial<Collected["reportInputs"]> = quiet) =>
      rowsOf(timelineBlock(withTimeline({ ...bare, threads: { status: "complete", items } }, inputs), "Timeline", written()));

    test("draws it as consecutive rows of at most that many, the earliest marks first, and drops none", () => {
      const rows = draw([busy(POSTLUDE_LIMIT + 1)]);
      expect(rows.map((entry) => [entry.label, entry.note, entry.marks.length])).toEqual([
        ["Busy thread (1 of 2)", "postlude", POSTLUDE_LIMIT],
        ["Busy thread (2 of 2)", "postlude", 2],
      ]);
      expect(rows.flatMap((entry) => entry.marks)).toEqual([
        { kind: "run", start: "2026-10-29T09:00:00+01:00", end: "2026-10-29T10:00:00+01:00" },
        ...prompts(POSTLUDE_LIMIT + 1).map((prompt) => ({ kind: "prompt" as const, at: iso(prompt.at) })),
      ]);
    });

    test("leaves a row of exactly the limit whole", () => {
      const rows = draw([busy(POSTLUDE_LIMIT - 1)]);
      expect(rows.map((entry) => [entry.label, entry.marks.length])).toEqual([["Busy thread", POSTLUDE_LIMIT]]);
    });

    test("splits a row that a run split for its pull requests pushed over the limit", () => {
      // 1,999 prompts and a run that landed 41 pull requests, which becomes two runs: 2,001 marks.
      const landed = Array.from({ length: PULL_REQUESTS_PER_RUN + 1 }, (_, index) => ({
        repository: "davidvornholt/postlude",
        number: index + 1,
        mergedAt: nine + (index + 1) * 60_000,
      }));
      const landedPrs = {
        status: "complete" as const,
        items: landed.map((pr) => ({
          repository: pr.repository,
          number: pr.number,
          ref: `postlude#${pr.number}`,
          part: null,
          title: `PR ${pr.number}`,
          summary: null,
          mergedAt: new Date(pr.mergedAt).toISOString(),
        })),
      };
      const rows = draw([busy(POSTLUDE_LIMIT - 1, { pullRequests: landed })], { ...quiet, landedPrs }).filter((entry) => entry.label.startsWith("Busy thread"));
      expect(rows.map((entry) => entry.marks.length)).toEqual([POSTLUDE_LIMIT, 1]);
      const runs = rows.flatMap((entry) => entry.marks.flatMap((mark) => (mark.kind === "run" ? [mark] : [])));
      expect(runs.flatMap((mark) => (mark.pullRequests ?? []).map((pr) => pr.number))).toEqual(landed.map((pr) => pr.number));
      expect(rows.flatMap((entry) => entry.marks).filter((mark) => mark.kind === "prompt")).toHaveLength(POSTLUDE_LIMIT - 1);
    });

    test("cuts a long label so that its number still fits", () => {
      const rows = draw([busy(POSTLUDE_LIMIT + 1, { title: "x".repeat(LABEL_MAX_LENGTH) })]);
      for (const [index, entry] of rows.entries()) {
        expect(entry.label.length).toBeLessThanOrEqual(LABEL_MAX_LENGTH);
        expect(entry.label).toEndWith(`… (${index + 1} of 2)`);
      }
    });

    test("shows a row's total only on its first row, because it is the whole row's", () => {
      // No day has room for this many stretches of one area, a minute each and three apart, but the rule holds for every row.
      const pieces = Array.from({ length: POSTLUDE_LIMIT + 1 }, (_, index) => ({
        start: nine + index * 240_000,
        end: nine + index * 240_000 + 60_000,
        category: "code",
        project: null,
      }));
      const rows = rowsOf(timelineBlock(withTimeline({ ...bare, pieces }, quiet), "Timeline", written()));
      // The area's last row, alone in its group, has no total, because the group's heading gives it.
      expect(rows.map((entry) => [entry.label, entry.total, entry.marks.length])).toEqual([
        ["Screen time (1 of 2)", { minutes: POSTLUDE_LIMIT + 1 }, POSTLUDE_LIMIT],
        ["Screen time (2 of 2)", undefined, 1],
        [`${OTHER_ROW} (1 of 2)`, undefined, POSTLUDE_LIMIT],
        [`${OTHER_ROW} (2 of 2)`, undefined, 1],
      ]);
    });
  });

  test("draws each task as one row under its area, with all its threads' marks and their names in its note", () => {
    const drawn = timelineBlock(
      whole,
      "Timeline",
      written({
        names: NAMES,
        tasks: [
          { name: "Release", area: "admin", threads: ["t-night", "t-deploy"], windows: [] },
          { name: "Tests", area: "code", threads: ["t-tidy", "t-docs"], windows: [] },
        ],
      }),
    );
    expect(drawn.groups.slice(2).map((group) => [group.title, group.rows.map((entry) => entry.label)])).toEqual([
      ["Mail", [OTHER_ROW]],
      ["Code", ["Fix the parser", "Tests", OTHER_ROW]],
      ["Admin", ["Release", OTHER_ROW]],
    ]);
    expect(row(drawn, "Release")).toMatchObject({ note: "Night build; Watch the deploy", area: "Admin" });
    expect(row(drawn, "Tests").note).toBe("Task tool tests; Write docs");
    // The docs thread's run lies within the first run of the tidy thread, so the row joins them.
    expect(row(drawn, "Tests").marks).toEqual([
      { kind: "run", start: "2026-10-29T15:00:00+01:00", end: "2026-10-29T15:40:00+01:00" },
      {
        kind: "run",
        start: "2026-10-29T15:45:00+01:00",
        end: "2026-10-29T16:00:00+01:00",
        pullRequests: [{ repository: "sp-cli", number: 7, title: "Afternoon" }],
      },
      { kind: "prompt", at: "2026-10-29T14:50:00+01:00" },
      { kind: "prompt", at: "2026-10-29T15:45:00+01:00" },
    ]);
  });

  describe("a task's screen time", () => {
    const piece = (start: string, end: string, category: string | null) => ({
      start: at(`2026-10-29T${start}:00+01:00`),
      end: at(`2026-10-29T${end}:00+01:00`),
      category,
      project: null,
    });
    const window = (start: string, end: string, app: string, title: string | null, threadId: string | null = null): ScreenWindow => ({
      start: at(`2026-10-29T${start}:00+01:00`),
      end: at(`2026-10-29T${end}:00+01:00`),
      app,
      title,
      thread: threadId === null ? null : { id: threadId, title: threadId === "a" ? "Parser" : "Docs" },
    });
    const pieces = [piece("09:00", "10:00", "code"), piece("10:00", "10:20", "mail"), piece("10:20", "11:00", "code"), piece("11:00", "11:10", null)];
    const windows = [
      window("09:00", "09:30", "T3 Code", null, "a"),
      window("09:30", "09:45", "Browser", "Parser docs - Browser"),
      window("09:45", "09:50", "T3 Code", null, "b"),
      // T3 Code with no thread open, which no row takes.
      window("09:50", "10:00", "T3 Code", null),
      window("10:00", "10:20", "Mail", "Inbox - Mail"),
      window("10:20", "10:59", "T3 Code", null, "b"),
      window("10:59", "11:10", "Browser", "Shop - Browser"),
    ];
    const items = [
      thread({ id: "a", title: "Parser", prompts: [{ at: at("2026-10-29T09:05:00+01:00"), fromPhone: false }] }),
      thread({ id: "b", title: "Docs", runs: [{ start: at("2026-10-29T09:46:00+01:00"), end: at("2026-10-29T10:40:00+01:00") }] }),
    ];
    const day: Collected = {
      ...withTimeline({ ...bare, pieces, windows, threads: { status: "complete", items } }, quiet),
      dayMetrics: {
        ...collected.dayMetrics,
        categories: [
          { id: "code", label: "Code", minutes: 100 },
          { id: "mail", label: "Mail", minutes: 20 },
        ],
      },
    };
    const drawn = timelineBlock(day, "Timeline", written({ tasks: [{ name: "Parser", area: "code", threads: ["a"], windows: ["Parser docs - Browser"] }] }));

    test("goes to the row of the task that holds its thread or its window's title, and to the thread's own row", () => {
      expect(row(drawn, "Parser").marks).toEqual([
        {
          kind: "screen",
          start: "2026-10-29T09:00:00+01:00",
          end: "2026-10-29T09:45:00+01:00",
          minutes: 45,
          inFront: [
            { kind: "thread", name: "Parser", seconds: 30 * 60 },
            { kind: "window", app: "Browser", title: "Parser docs", seconds: 15 * 60 },
          ],
        },
        { kind: "prompt", at: "2026-10-29T09:05:00+01:00" },
      ]);
      // The thread's window time is apart from its agent's run, which ran on while the user read mail.
      expect(row(drawn, "Docs").marks).toEqual([
        {
          kind: "screen",
          start: "2026-10-29T09:45:00+01:00",
          end: "2026-10-29T09:50:00+01:00",
          minutes: 5,
          inFront: [{ kind: "thread", name: "Docs", seconds: 5 * 60 }],
        },
        {
          kind: "screen",
          start: "2026-10-29T10:20:00+01:00",
          end: "2026-10-29T10:59:00+01:00",
          minutes: 39,
          inFront: [{ kind: "thread", name: "Docs", seconds: 39 * 60 }],
        },
        { kind: "run", start: "2026-10-29T09:46:00+01:00", end: "2026-10-29T10:40:00+01:00" },
      ]);
    });

    test("that no row takes goes to the area's last row, so the rows add up to the area's minutes", () => {
      const code = drawn.groups.find((group) => group.title === "Code");
      expect(code?.rows.map((entry) => [entry.label, entry.total?.minutes])).toEqual([
        ["Parser", 45],
        ["Docs", 44],
        [OTHER_ROW, 11],
      ]);
      expect(code?.rows.at(-1)?.marks).toEqual([
        { kind: "screen", start: "2026-10-29T09:50:00+01:00", end: "2026-10-29T10:00:00+01:00", minutes: 10, inFront: [{ kind: "thread", seconds: 10 * 60 }] },
        // The minute before the shop's window is in Code, and the rest of it in no area.
        {
          kind: "screen",
          start: "2026-10-29T10:59:00+01:00",
          end: "2026-10-29T11:00:00+01:00",
          minutes: 1,
          inFront: [{ kind: "window", app: "Browser", title: "Shop", seconds: 60 }],
        },
      ]);
      // An area's only row has no total, because its group's heading gives it; time in no area has no row. The day has no appointments, pull requests or mail.
      expect(drawn.groups.slice(1).map((group) => [group.title, group.rows.map((entry) => [entry.label, entry.total])])).toEqual([
        ["Mail", [[OTHER_ROW, undefined]]],
        [
          "Code",
          [
            ["Parser", { minutes: 45 }],
            ["Docs", { minutes: 44 }],
            [OTHER_ROW, { minutes: 11 }],
          ],
        ],
      ]);
    });

    test("is listed on each row by what was in front over the whole day, and the area's last row is marked as the one that takes what no other does", () => {
      expect(rowsOf(drawn).flatMap((entry) => (entry.marks.some((mark) => mark.kind === "screen") ? [[entry.label, entry.rest, entry.inFront]] : []))).toEqual([
        ["Screen time", undefined, undefined],
        [OTHER_ROW, true, [{ kind: "window", app: "Mail", title: "Inbox", seconds: 20 * 60 }]],
        [
          "Parser",
          undefined,
          [
            { kind: "thread", name: "Parser", seconds: 30 * 60 },
            { kind: "window", app: "Browser", title: "Parser docs", seconds: 15 * 60 },
          ],
        ],
        ["Docs", undefined, [{ kind: "thread", name: "Docs", seconds: 44 * 60 }]],
        [
          OTHER_ROW,
          true,
          [
            { kind: "thread", seconds: 10 * 60 },
            { kind: "window", app: "Browser", title: "Shop", seconds: 60 },
          ],
        ],
      ]);
    });

    test("goes to the area's last row where the task that holds its window is in another area", () => {
      const moved = timelineBlock(day, "Timeline", written({ tasks: [{ name: "Reading", area: "mail", threads: [], windows: ["Parser docs - Browser"] }] }));
      // Compose moves a task's windows to its area first, so this happens only to time the move left behind.
      expect(rowsOf(moved).map((entry) => entry.label)).not.toContain("Reading");
      // T3 Code with no thread open, the docs and the minute of shopping.
      expect(moved.groups.find((group) => group.title === "Code")?.rows.at(-1)?.total).toEqual({ minutes: 26 });
    });

    test("is every row's total in an area of several rows, also a task's that is only agents' work", () => {
      const agents = thread({ id: "c", title: "Agents", runs: [{ start: at("2026-10-29T09:10:00+01:00"), end: at("2026-10-29T09:20:00+01:00") }] });
      const withAgents: Collected = { ...day, timeline: { ...day.timeline, threads: { status: "complete", items: [...items, agents] } } };
      const tasks = [
        { name: "Parser", area: "code", threads: ["a"], windows: ["Parser docs - Browser"] },
        { name: "Agents", area: "code", threads: ["c"], windows: [] },
      ];
      const drawnAgents = timelineBlock(withAgents, "Timeline", written({ tasks }));
      expect(drawnAgents.groups.find((group) => group.title === "Code")?.rows.map((entry) => [entry.label, entry.total])).toEqual([
        ["Parser", { minutes: 45 }],
        ["Agents", { minutes: 0 }],
        ["Docs", { minutes: 44 }],
        [OTHER_ROW, { minutes: 11 }],
      ]);
    });

    test("is left out on an area's only row, whose heading gives it, but shown on the only row of threads in no area, which has no heading total", () => {
      const elsewhere = thread({ id: "c", title: "Elsewhere", category: null, prompts: [{ at: at("2026-10-29T11:05:00+01:00"), fromPhone: false }] });
      const shown: Collected = {
        ...day,
        timeline: {
          ...day.timeline,
          windows: [...windows.slice(0, -1), window("10:59", "11:00", "Browser", "Shop - Browser"), window("11:00", "11:10", "T3 Code", null, "c")],
          threads: { status: "complete", items: [...items, elsewhere] },
        },
      };
      const groups = timelineBlock(shown, "Timeline", written()).groups;
      expect(groups.filter((group) => group.title !== "Code").map((group) => [group.title, group.rows.map((entry) => [entry.label, entry.total])])).toEqual([
        ["The day", [["Screen time", { minutes: 130 }]]],
        ["Mail", [[OTHER_ROW, undefined]]],
        ["Not categorised", [["Elsewhere", { minutes: 10 }]]],
      ]);
    });

    test("is left out on every row when the day's screen time couldn't be read", () => {
      const unread: Collected = {
        ...day,
        timeline: {
          ...day.timeline,
          status: "missing",
          pieces: [],
          windows: [],
          categoryLabels: {},
          threads: { status: "complete", items: items.map((entry) => ({ ...entry, category: null })) },
        },
      };
      expect(rowsOf(timelineBlock(unread, "Timeline", written())).map((entry) => [entry.label, entry.total])).toEqual([
        ["Parser", undefined],
        ["Docs", undefined],
      ]);
    });
  });

  test("leaves a pull request whose run lies outside the user's day off the thread's later runs", () => {
    const landed = { repository: "davidvornholt/postlude", number: 12, mergedAt: at("2026-10-29T10:00:00+01:00") };
    const runs = [
      { start: at("2026-10-29T07:00:00+01:00"), end: at("2026-10-29T08:00:00+01:00") },
      { start: at("2026-10-29T14:00:00+01:00"), end: at("2026-10-29T15:00:00+01:00") },
    ];
    const userDay = { start: at("2026-10-29T09:00:00+01:00"), end: at("2026-10-29T17:00:00+01:00") };
    const drawn = timelineBlock(
      withTimeline(
        { ...bare, userDay, threads: { status: "complete", items: [thread({ id: "a", title: "A", runs, pullRequests: [landed] })] } },
        { ...quiet, landedPrs: collected.reportInputs.landedPrs },
      ),
      "Timeline",
      written(),
    );
    expect(row(drawn, "A").marks).toEqual([{ kind: "run", start: "2026-10-29T14:00:00+01:00", end: "2026-10-29T15:00:00+01:00" }]);
  });

  test("puts a pull request on its own thread's run, also when a line draws another thread's run between that run and the merge", () => {
    const landed = { repository: "davidvornholt/postlude", number: 12, mergedAt: at("2026-10-29T09:30:00+01:00") };
    const items = [
      thread({ id: "a", title: "A", runs: [{ start: at("2026-10-29T09:00:00+01:00"), end: at("2026-10-29T09:10:00+01:00") }], pullRequests: [landed] }),
      thread({ id: "b", title: "B", runs: [{ start: at("2026-10-29T09:20:00+01:00"), end: at("2026-10-29T09:25:00+01:00") }] }),
    ];
    const drawn = timelineBlock(
      withTimeline({ ...bare, threads: { status: "complete", items } }, { ...quiet, landedPrs: collected.reportInputs.landedPrs }),
      "Timeline",
      written({ tasks: [{ name: "Both", area: "code", threads: ["a", "b"], windows: [] }] }),
    );
    expect(row(drawn, "Both").marks).toEqual([
      {
        kind: "run",
        start: "2026-10-29T09:00:00+01:00",
        end: "2026-10-29T09:10:00+01:00",
        pullRequests: [{ repository: "postlude", number: 12, title: "Start of day" }],
      },
      { kind: "run", start: "2026-10-29T09:20:00+01:00", end: "2026-10-29T09:25:00+01:00" },
    ]);
    // A thread that only got a prompt puts its pull request on no run, but the row of pull requests still has it.
    const prompted = [
      thread({ id: "a", title: "A", prompts: [{ at: at("2026-10-29T09:05:00+01:00"), fromPhone: false }], pullRequests: [landed] }),
      thread({ id: "b", title: "B", runs: [{ start: at("2026-10-29T09:20:00+01:00"), end: at("2026-10-29T09:25:00+01:00") }] }),
    ];
    const unrun = timelineBlock(
      withTimeline({ ...bare, threads: { status: "complete", items: prompted } }, { ...quiet, landedPrs: collected.reportInputs.landedPrs }),
      "Timeline",
      written({ tasks: [{ name: "Both", area: "code", threads: ["a", "b"], windows: [] }] }),
    );
    expect(marksOf(unrun, "run")).toEqual([{ kind: "run", start: "2026-10-29T09:20:00+01:00", end: "2026-10-29T09:25:00+01:00" }]);
    expect(row(unrun, "Pull requests").marks).toHaveLength(2);
  });

  test("marks the agent's moments in their own row of the day, after the parts", () => {
    const drawn = timelineBlock(collected, "Timeline", written({ moments: [{ at: at("2026-10-29T14:05:00+01:00"), label: "The parser ships" }] }));
    expect(drawn.groups[0]?.rows.map((entry) => entry.label)).toEqual(["Parts", "Moments", "Screen time"]);
    expect(row(drawn, "Moments").marks).toEqual([{ kind: "moment", at: "2026-10-29T14:05:00+01:00", label: "The parser ships" }]);
  });

  test(`draws the ${THREADS_PER_AREA} threads of an area in no task with the most prompts, in order of their first activity, and the rest in the area's last row, named by its threads`, () => {
    const nine = at("2026-10-29T09:00:00+01:00");
    const items = Array.from({ length: THREADS_PER_AREA + 2 }, (_, index) =>
      thread({
        id: `t-${index}`,
        title: `Thread ${String.fromCharCode(65 + index)}`,
        // Thread A starts last and has the most prompts; the last two have the fewest.
        prompts: Array.from({ length: THREADS_PER_AREA + 2 - index }, (_, prompt) => ({ at: nine - index * 600_000 + prompt * 60_000, fromPhone: false })),
      }),
    );
    const drawn = timelineBlock(
      withTimeline({ ...bare, threads: { status: "complete", items } }, quiet),
      "Timeline",
      written({ names: new Map([["t-6", "Garden"]]) }),
    );
    expect(rowsOf(drawn).map((entry) => entry.label)).toEqual(["Thread E", "Thread D", "Thread C", "Thread B", "Thread A", OTHER_ROW]);
    expect(row(drawn, OTHER_ROW).note).toBe("Thread F; Garden");
  });

  test("gives the last row of threads in no area the screen time of the threads it holds", () => {
    const nine = at("2026-10-29T09:00:00+01:00");
    const items = Array.from({ length: THREADS_PER_AREA + 1 }, (_, index) =>
      thread({
        id: `t-${index}`,
        title: `Thread ${String.fromCharCode(65 + index)}`,
        category: null,
        // The last thread has the fewest prompts, so it goes to the last row.
        prompts: Array.from({ length: THREADS_PER_AREA + 1 - index }, (_, prompt) => ({ at: nine + prompt * 60_000, fromPhone: false })),
      }),
    );
    const hundred = { start: nine, end: nine + 100 * 60_000 };
    const drawn = timelineBlock(
      withTimeline(
        {
          ...bare,
          pieces: [{ ...hundred, category: null, project: null }],
          windows: [{ ...hundred, app: "T3 Code", title: null, thread: { id: `t-${THREADS_PER_AREA}`, title: "Thread title" } }],
          threads: { status: "complete", items },
        },
        quiet,
      ),
      "Timeline",
      written(),
    );
    expect(row(drawn, "One other thread")).toMatchObject({
      note: `Thread ${String.fromCharCode(65 + THREADS_PER_AREA)}`,
      total: { minutes: 100 },
      marks: [
        {
          kind: "screen",
          start: "2026-10-29T09:00:00+01:00",
          end: "2026-10-29T10:40:00+01:00",
          minutes: 100,
          inFront: [{ kind: "thread", name: "Thread title", seconds: 100 * 60 }],
        },
        { kind: "prompt", at: "2026-10-29T09:00:00+01:00" },
      ],
    });
  });

  test("names as many of the other threads as fit in a note, and counts the rest", () => {
    const items = Array.from({ length: THREADS_PER_AREA + 20 }, (_, index) =>
      thread({
        id: `t-${index}`,
        title: `A thread with a rather long title, number ${index}`,
        prompts: [{ at: at("2026-10-29T09:00:00+01:00"), fromPhone: false }],
      }),
    );
    const drawn = timelineBlock(withTimeline({ ...bare, threads: { status: "complete", items } }, quiet), "Timeline", written());
    const note = row(drawn, OTHER_ROW).note ?? "";
    expect(note.length).toBeLessThanOrEqual(LABEL_MAX_LENGTH);
    expect(note).toMatch(/^A thread with a rather long title, number \d+; .*; and \d+ more$/);
  });

  test("gives mail its time, mailbox and subject, and pull requests their repository as the report names it and their summary", () => {
    expect(row(block, "Sent mail").marks).toEqual([
      { kind: "mail", at: "2026-10-29T09:00:00+01:00", mailbox: "b@example.com", subject: "Garden plan for Saturday" },
      { kind: "mail", at: "2026-10-29T19:00:00+01:00", mailbox: "c@example.com", subject: "Invoice for October" },
      { kind: "mail", at: "2026-10-29T20:00:00+01:00", mailbox: "c@example.com", subject: "Re: Invoice for October" },
      { kind: "mail", at: "2026-10-30T02:00:00+01:00", mailbox: "b@example.com", subject: "Late reply" },
    ]);
    expect(row(block, "Pull requests").marks).toEqual([
      {
        kind: "pullRequest",
        at: "2026-10-29T04:00:00+01:00",
        repository: "postlude",
        number: 12,
        title: "Start of day",
        summary: "The morning page now opens with the weather.",
      },
      { kind: "pullRequest", at: "2026-10-29T16:00:00+01:00", repository: "sp-cli", number: 7, title: "Afternoon" },
    ]);
    // No word of a prompt or a conversation reaches the timeline.
    for (const message of sources.t3.ok ? sources.t3.value.messages : []) expect(JSON.stringify(block)).not.toContain(message.text.slice(0, 30));
    // An all-day appointment has no place on the timeline.
    expect(row(block, "Appointments").marks.map((mark) => (mark.kind === "appointment" ? mark.title : ""))).toEqual([
      "Standup",
      "Review",
      "Lunch",
      "Night train",
    ]);
  });

  test("says what is missing, also on a day with nothing to draw", () => {
    expect(block.notes).toEqual([
      "Some computers' activity wasn't fully read, so some screen time may be missing.",
      "Some mailboxes could not be read in full, so some sent mail may be missing.",
    ]);
    const missing = timelineBlock(withTimeline({ ...bare, status: "missing", threads: { status: "missing", items: [] } }, quiet), "On the clock", written());
    expect(missing).toEqual({
      kind: "timeline",
      heading: "On the clock",
      groups: [],
      notes: ["Screen activity was not available.", "T3 Code was not available, so its threads are missing."],
    });
    expect(timelineBlock(withTimeline(bare, quiet), "Timeline", written())).toEqual({ kind: "timeline", heading: "Timeline", groups: [] });
  });
});
