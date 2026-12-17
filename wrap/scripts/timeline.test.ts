import { describe, expect, test } from "bun:test";
import { appName } from "./areas.ts";
import type { WindowPiece } from "./metrics.ts";
import type { T3DayThread } from "./sources.ts";
import { sources, summary, WINDOW } from "./testing/fixtures.ts";
import {
  buildParts,
  buildTimeline,
  DAY_WINDOW_MIN_MINUTES,
  DAY_WINDOWS,
  dayWindows,
  listedWindows,
  PART_GAP_MINUTES,
  PART_MIN_MINUTES,
  PART_WINDOW_MIN_MINUTES,
  PART_WINDOWS,
  partAt,
  partBounds,
  type Timeline,
} from "./timeline.ts";

const at = (clock: string): number => Date.parse(`2026-10-29T${clock}:00+01:00`);
const piece = (start: string, end: string) => ({ start: at(start), end: at(end), category: "code", project: null });
const timeline = (pieces: Timeline["pieces"]): Timeline => ({
  status: "complete",
  pieces,
  paused: [],
  categoryLabels: { code: "Code" },
  windows: [],
  threads: { status: "complete", items: [] },
  sentMail: { status: "complete", items: [] },
  userDay: pieces.length === 0 ? null : { start: Math.min(...pieces.map((entry) => entry.start)), end: Math.max(...pieces.map((entry) => entry.end)) },
});
const clocks = (pieces: Timeline["pieces"]) => {
  const built = timeline(pieces);
  return buildParts(built, partBounds(WINDOW, built), [], []).map((part) => part.clock);
};

describe("parts", () => {
  test(`join screen time across gaps shorter than ${PART_GAP_MINUTES} minutes`, () => {
    expect(clocks([piece("09:00", "10:00"), piece("10:29", "11:00"), piece("11:30", "12:00")])).toEqual(["09:00–11:00", "11:30–12:00"]);
  });

  test(`fold a stretch with less than ${PART_MIN_MINUTES} minutes of screen time into the one before it`, () => {
    expect(clocks([piece("09:00", "10:00"), piece("22:00", "22:05")])).toEqual(["09:00–22:05"]);
  });

  test("compare a stretch's screen time with the minimum before rounding it", () => {
    const almostTen = { start: at("22:00"), end: at("22:00") + (PART_MIN_MINUTES - 1) * 60_000 + 31_000, category: "code", project: null };
    expect(clocks([piece("09:00", "10:00"), almostTen])).toEqual(["09:00–22:09"]);
  });

  test("fold a short first stretch into the one after it", () => {
    expect(clocks([piece("05:00", "05:05"), piece("09:00", "10:00"), piece("14:00", "15:00")])).toEqual(["05:00–10:00", "14:00–15:00"]);
  });

  test("don't exist without screen time", () => {
    expect(partBounds(WINDOW, timeline([]))).toEqual([]);
    expect(buildParts(timeline([]), [], [], [])).toEqual([]);
  });

  test("place an instant in the part whose stretch it follows, from the start to the end of the journal day", () => {
    const bounds = partBounds(WINDOW, timeline([piece("09:00", "10:00"), piece("14:00", "15:00")]));
    expect(partAt(bounds, WINDOW.startMs)).toBe(0);
    expect(partAt(bounds, at("12:00"))).toBe(0);
    expect(partAt(bounds, at("14:00"))).toBe(1);
    expect(partAt(bounds, WINDOW.endMs - 1)).toBe(1);
    expect(partAt(bounds, WINDOW.endMs)).toBeNull();
    expect(partAt([], at("12:00"))).toBeNull();
  });
});

describe("listed windows", () => {
  const window = (start: string, end: string, app: string | null, title: string | null): WindowPiece => ({ start: at(start), end: at(end), app, title });
  const pieces = [{ ...piece("09:00", "10:00"), category: null }, piece("10:00", "11:00")];

  test("add up the time each of the user's own windows was in front by its name, with the area most of it went to, and leave out T3 Code's and redacted ones", () => {
    expect(
      listedWindows(
        [
          window("09:00", "09:10", "org.example.Notes", "Seed list"),
          window("09:10", "09:20", "t3code", "postlude / Fix the parser"),
          window("09:20", "09:30", "org.example.Browser", "<redacted>"),
          // A program in the Windows VM, whose log records no titles, goes by its app.
          window("09:30", "09:40", "accounts.exe", null),
          // Ten minutes in no area and thirty in an area.
          window("09:50", "10:30", "org.example.Notes", "Seed list"),
          window("09:40", "09:49", "org.example.Browser", "Shop"),
          // A glance too short to list.
          { start: at("09:49"), end: at("09:49") + 30_000, app: "org.example.Browser", title: "Glance" },
        ],
        pieces,
      ),
    ).toEqual([
      { app: "org.example.Notes", name: "Seed list", area: "code", minutes: 50 },
      { app: "accounts.exe", name: "Accounts", area: null, minutes: 10 },
      { app: "org.example.Browser", name: "Shop", area: null, minutes: 9 },
    ]);
  });

  test(`list at most ${DAY_WINDOWS}, with at least ${DAY_WINDOW_MIN_MINUTES} minute each, the most time first`, () => {
    const many = Array.from({ length: DAY_WINDOWS + 2 }, (_, index) => {
      const start = at("09:00") + index * 100_000;
      return { start, end: start + 59_000 + index * 1000, app: "org.example.Notes", title: `Page ${index}` };
    });
    const listed = listedWindows(many, pieces);
    expect(listed).toHaveLength(DAY_WINDOWS);
    expect(listed[0]?.name).toBe(`Page ${DAY_WINDOWS + 1}`);
    // The first was in front for less than a minute.
    expect(listed.map((entry) => entry.name)).not.toContain("Page 0");
  });
});

describe("part windows", () => {
  const window = (start: string, end: string, app: string | null, title: string | null): WindowPiece => ({ start: at(start), end: at(end), app, title });
  const windows = (pieces: readonly WindowPiece[]) => {
    const built = timeline([piece("09:00", "10:00"), piece("14:00", "15:00")]);
    return buildParts(built, partBounds(WINDOW, built), [], pieces).map((part) => part.windows);
  };

  test("add up each window's time within the part, splitting a window that crosses into the next one", () => {
    expect(
      windows([
        window("09:00", "09:20", "org.example.Notes", "Seed list"),
        window("09:40", "09:50", "org.example.Notes", "Seed list"),
        window("13:50", "14:20", "org.example.Notes", "Seed list"),
      ]),
    ).toEqual([
      [{ app: "org.example.Notes", title: "Seed list", area: "code", minutes: 40 }],
      [{ app: "org.example.Notes", title: "Seed list", area: "code", minutes: 20 }],
    ]);
  });

  test(`list the ${PART_WINDOWS} windows in front longest`, () => {
    const many = Array.from({ length: PART_WINDOWS + 2 }, (_, index) => {
      const start = at("09:00") + index * 4 * 60_000;
      return { start, end: start + (index + 1) * 10_000 + 2 * 60_000, app: "org.example.Notes", title: `Page ${String.fromCharCode(65 + index)}` };
    });
    const [listed] = windows(many);
    expect(listed?.map((entry) => entry.title)).toEqual(
      many
        .toReversed()
        .slice(0, PART_WINDOWS)
        .map((entry) => entry.title),
    );
  });

  test(`need at least ${PART_WINDOW_MIN_MINUTES} minutes in a part before rounding`, () => {
    const lasting = (start: string, seconds: number, title: string): WindowPiece => ({
      start: at(start),
      end: at(start) + seconds * 1_000,
      app: "org.example.Notes",
      title,
    });
    // One second short of the minimum rounds up to it, so only a comparison before rounding leaves it out.
    const [listed] = windows([lasting("09:00", PART_WINDOW_MIN_MINUTES * 60 - 1, "Short note"), lasting("09:10", PART_WINDOW_MIN_MINUTES * 60, "Long note")]);
    expect(listed).toEqual([{ app: "org.example.Notes", title: "Long note", area: "code", minutes: PART_WINDOW_MIN_MINUTES }]);
  });

  test("leave out T3 Code's and redacted windows, and moments with no window in front, but keep a known app without a title", () => {
    const [listed] = windows([
      window("09:00", "09:10", "com.t3tools.T3Code", "T3 Code"),
      window("09:10", "09:20", "t3code", "Some thread"),
      window("09:20", "09:30", "org.example.Browser", "T3 Code (Beta)"),
      window("09:30", "09:40", "<redacted>", "<redacted>"),
      window("09:40", "09:45", "org.example.Browser", "<redacted>"),
      window("09:45", "09:50", null, null),
      window("09:50", "09:55", "accounts.exe", null),
      window("09:55", "10:00", null, "Untitled"),
    ]);
    expect(listed).toEqual([
      { app: null, title: "Untitled", area: "code", minutes: 5 },
      { app: "accounts.exe", title: null, area: "code", minutes: 5 },
    ]);
  });

  test("come only from a usable summary, clipped to the journal day", () => {
    const late = { start: "2026-10-30T03:50:00.000+01:00", end: "2026-10-30T04:10:00.000+01:00", app: "org.example.Notes", title: "Seed list" };
    expect(dayWindows(WINDOW, { ...sources, summary: { ok: true, value: { ...summary, windows: [late] } } })).toEqual([
      { start: Date.parse(late.start), end: WINDOW.endMs, app: late.app, title: late.title },
    ]);
    expect(dayWindows(WINDOW, { ...sources, summary: { ok: true, value: { ...summary, summaryVersion: 8 } } })).toEqual([]);
  });
});

describe("buildTimeline", () => {
  const utc = (iso: string): number => Date.parse(`2026-10-29T${iso}:00.000Z`);

  test("is partial when an activity host wasn't fully read", () => {
    const built = buildTimeline(WINDOW, sources);
    expect(built.status).toBe("partial");
    expect(built.categoryLabels).toEqual({ mail: "Mail", code: "Code", admin: "Admin" });
  });

  test("files each thread under the area of its project, with its runs clipped to the journal day and its prompts", () => {
    const { items } = buildTimeline(WINDOW, sources).threads;
    expect(items.map((thread) => [thread.id, thread.category])).toEqual([
      ["t-night", null],
      ["t-parser", "code"],
      ["t-tidy", "code"],
      ["t-docs", "code"],
      ["t-deploy", null],
    ]);
    expect(items[0]?.runs).toEqual([{ start: WINDOW.startMs, end: utc("03:30") }]);
    expect(items[4]?.runs).toEqual([{ start: Date.parse("2026-10-30T02:00:00.000Z"), end: WINDOW.endMs }]);
    expect(items[1]?.prompts).toEqual([
      { at: utc("08:20"), fromPhone: false },
      { at: utc("09:25"), fromPhone: true },
    ]);
  });

  test("spans the user's day from their first screen time, prompt or sent mail to their last", () => {
    if (!sources.t3.ok) throw new Error("The fixture has T3 Code data.");
    const t3 = sources.t3.value;
    expect(buildTimeline(WINDOW, sources).userDay).toEqual({ start: Date.parse("2026-10-29T08:00:00+01:00"), end: Date.parse("2026-10-30T02:00:00+01:00") });
    const early = { threadId: "t-parser", at: "2026-10-29T05:30:00.000Z", fromPhone: true };
    const late = { threadId: "t-parser", at: "2026-10-30T01:30:00.000Z", fromPhone: true };
    const withPhone = { ...sources, t3: { ok: true as const, value: { ...t3, prompts: [early, ...t3.prompts, late] } } };
    expect(buildTimeline(WINDOW, withPhone).userDay).toEqual({ start: Date.parse(early.at), end: Date.parse(late.at) });
    const quiet = {
      ...sources,
      summary: { ok: false as const, error: "unreadable" },
      mail: { ok: false as const, error: "unreadable" },
      t3: { ok: true as const, value: { ...t3, prompts: [] } },
    };
    expect(buildTimeline(WINDOW, quiet).userDay).toBeNull();
    // A prompt in a thread the timeline leaves out, such as a wrap, still bounds the user's day.
    const wraps = t3.dayThreads.map((thread) => ({ ...thread, wraps: thread.id === "t-parser" }));
    const onlyWrap = { ...quiet, t3: { ok: true as const, value: { ...t3, dayThreads: wraps, prompts: [early] } } };
    expect(buildTimeline(WINDOW, onlyWrap).userDay).toEqual({ start: Date.parse(early.at), end: Date.parse(early.at) });
  });

  test("leaves out a thread with neither a run nor a prompt within the day", () => {
    const t3 = sources.t3.ok ? sources.t3.value : null;
    if (t3 === null) throw new Error("The fixture has T3 Code data.");
    const runs = t3.runs.filter((run) => run.threadId !== "t-docs");
    expect(buildTimeline(WINDOW, { ...sources, t3: { ok: true, value: { ...t3, runs } } }).threads.items.map((thread) => thread.id)).not.toContain("t-docs");
  });

  test("leaves out a thread a repeating scheduled task started unless the user prompted in it, and a thread that wraps a day", () => {
    if (!sources.t3.ok) throw new Error("The fixture has T3 Code data.");
    const t3 = sources.t3.value;
    const ids = (change: (id: string) => Partial<T3DayThread>) => {
      const dayThreads = t3.dayThreads.map((thread) => ({ ...thread, ...change(thread.id) }));
      return buildTimeline(WINDOW, { ...sources, t3: { ok: true, value: { ...t3, dayThreads } } }).threads.items.map((thread) => thread.id);
    };
    // t-deploy only ran, while the user prompted in t-parser.
    const repeating = ids((id) => ({ startedByRepeatingTask: id === "t-deploy" || id === "t-parser" }));
    expect(repeating).not.toContain("t-deploy");
    expect(repeating).toContain("t-parser");
    expect(ids((id) => ({ wraps: id === "t-parser" }))).not.toContain("t-parser");
  });

  test("keeps the send time, mailbox and subject of the mail from the mailboxes it could read, within the day, and is partial when one failed or hit its limit", () => {
    const { sentMail } = buildTimeline(WINDOW, sources);
    expect(sentMail.status).toBe("partial");
    expect(sentMail.items.map(({ at, mailbox, subject }) => [new Date(at).toISOString(), mailbox, subject])).toEqual([
      ["2026-10-29T08:00:00.000Z", "b@example.com", "Garden plan for Saturday"],
      ["2026-10-29T18:00:00.000Z", "c@example.com", "Invoice for October"],
      ["2026-10-29T19:00:00.000Z", "c@example.com", "Re: Invoice for October"],
      ["2026-10-30T01:00:00.000Z", "b@example.com", "Late reply"],
    ]);
    // Nothing of a mail but when, from where, and its subject.
    expect(sentMail.items.every((item) => Object.keys(item).sort().join() === "at,mailbox,subject")).toBe(true);
  });

  test("names the apps in front, keeps the titles of the user's own windows, and leaves out a window whose app or title was redacted", () => {
    const { windows } = buildTimeline(WINDOW, sources);
    expect([...new Set(windows.map((piece) => piece.app))].sort()).toEqual(["Accounts", "Calculator", "Mail", "T3 Code", "Writer"]);
    // T3 Code's windows lose their title, and a Windows program has none.
    expect([...new Set(windows.map((piece) => `${piece.app}: ${piece.title}`))].sort()).toEqual([
      "Accounts: null",
      "Calculator: Split the bill - Calculator",
      "Mail: Inbox - Mail",
      "T3 Code: null",
      "Writer: Garden plan - Writer",
    ]);
  });

  test("give a T3 Code window the thread it shows: the one its title names, or the new thread whose first prompt was sent as it ended", () => {
    const threadOf = (built: Timeline) => built.windows.flatMap((piece) => (piece.thread === null ? [] : [[piece.start, piece.end, piece.thread.id]]));
    expect(threadOf(buildTimeline(WINDOW, sources))).toEqual([]);
    if (!sources.t3.ok) throw new Error("The fixture reads T3 Code.");
    const t3 = sources.t3.value;
    // The afternoon's window, titled "T3 Code (Beta)", ended as Tidy tests' first prompt was sent.
    const sent = {
      ...t3,
      dayThreads: t3.dayThreads.map((thread) => (thread.id === "t-tidy" ? { ...thread, firstPromptAt: "2026-10-29T16:00:00.150Z" } : thread)),
    };
    expect(threadOf(buildTimeline(WINDOW, { ...sources, t3: { ok: true, value: sent } }))).toEqual([[at("14:00"), at("17:00"), "t-tidy"]]);
    const named = {
      ...summary,
      windows: summary.windows.map((window) => (window.title === "T3 Code (Beta)" ? { ...window, title: "sp-cli / Tidy tests" } : window)),
    };
    expect(threadOf(buildTimeline(WINDOW, { ...sources, summary: { ok: true, value: named } }))).toEqual([[at("14:00"), at("17:00"), "t-tidy"]]);
    // A window whose title names a thread that isn't one of the day's keeps the title it names, so a card can say what was open.
    const older = {
      ...summary,
      windows: summary.windows.map((window) => (window.title === "T3 Code (Beta)" ? { ...window, title: "sp-cli / Plan the release" } : window)),
    };
    const shown = buildTimeline(WINDOW, { ...sources, summary: { ok: true, value: older } }).windows.flatMap((piece) =>
      piece.thread === null ? [] : [piece.thread],
    );
    expect(shown).toEqual([{ id: null, title: "Plan the release" }]);
  });

  test("takes an app or a title of only white space for none, and a window with neither for no window", () => {
    const blank = {
      ...summary,
      windows: summary.windows.map((window) => {
        if (window.title === "Inbox - Mail") return { ...window, app: "   " };
        return window.title === "Garden plan - Writer" ? { ...window, app: " ", title: " " } : window;
      }),
    };
    const windows = buildTimeline(WINDOW, { ...sources, summary: { ok: true, value: blank } }).windows;
    expect(windows.filter((window) => window.title === "Inbox - Mail").map((window) => window.app)).toEqual([null, null]);
    const apps = windows.flatMap((window) => (window.app === null ? [] : [window.app]));
    expect(apps).not.toContain("Writer");
    expect(apps.every((app) => app.trim() !== "")).toBe(true);
  });

  test("names an app as people say it", () => {
    expect(
      ["com.t3tools.T3Code", "t3code", "org.example.Mail", "WINWORD.EXE", "accounts.exe", "firefox", "org.gnome.TextEditor", "google-chrome"].map(appName),
    ).toEqual(["T3 Code", "T3 Code", "Mail", "Winword", "Accounts", "Firefox", "TextEditor", "Google chrome"]);
  });

  test("keeps the pull requests a thread landed within the day", () => {
    const { threads } = buildTimeline(WINDOW, sources);
    expect(
      threads.items.flatMap((thread) => thread.pullRequests.map((pr) => [thread.id, `${pr.repository}#${pr.number}`, new Date(pr.mergedAt).toISOString()])),
    ).toEqual([["t-tidy", "davidvornholt/sp-cli#7", "2026-10-29T15:00:00.000Z"]]);
  });

  test("is missing without a usable summary, but keeps the threads", () => {
    const built = buildTimeline(WINDOW, { ...sources, summary: { ok: true, value: { ...summary, summaryVersion: 8 } } });
    expect(built).toMatchObject({ status: "missing", pieces: [] });
    // Without the summary's categories no thread has an area.
    expect(built.threads.items.map((thread) => thread.category)).toEqual([null, null, null, null, null]);
    expect(buildTimeline(WINDOW, { ...sources, t3: { ok: false, error: "unreachable" } }).threads).toEqual({ status: "missing", items: [] });
  });
});

describe("part threads", () => {
  test("list each thread's prompts and agent time within the part, the most prompts first", () => {
    const built = buildTimeline(WINDOW, sources);
    const [first, second] = buildParts(built, partBounds(WINDOW, built), [], []).map((part) => part.threads);
    expect(first).toEqual([
      { id: "t-parser", title: "Fix the parser", project: "postlude", area: "code", prompts: 2, agentMinutes: 80 },
      { id: "t-night", title: "Night build", project: "nix-config", area: null, prompts: 0, agentMinutes: 30 },
    ]);
    expect(second).toEqual([
      { id: "t-tidy", title: "Tidy tests", project: "sp-cli", area: "code", prompts: 2, agentMinutes: 55 },
      { id: "t-deploy", title: "Watch the deploy", project: "nix-config", area: null, prompts: 0, agentMinutes: 60 },
      { id: "t-docs", title: "Write docs", project: "sp-cli", area: "code", prompts: 0, agentMinutes: 10 },
    ]);
  });

  test("count the screen time with T3 Code in front, and the time agents ran while the user had no screen time", () => {
    const built = buildTimeline(WINDOW, sources);
    const parts = buildParts(built, partBounds(WINDOW, built), [], dayWindows(WINDOW, sources));
    expect(parts.map(({ screenMinutes, t3Minutes, agentsAloneMinutes }) => ({ screenMinutes, t3Minutes, agentsAloneMinutes }))).toEqual([
      // The minute away at 09:40 is screen time neither of the user nor in T3 Code, while an agent ran.
      { screenMinutes: 239, t3Minutes: 209, agentsAloneMinutes: 31 },
      { screenMinutes: 330, t3Minutes: 180, agentsAloneMinutes: 60 },
    ]);
  });

  test("leave paused time out of the time agents ran alone, and count it in its part", () => {
    // Half of the deploy's last hour in the journal day.
    const pausedIntervals = [{ start: "2026-10-30T03:00:00.000+01:00", end: "2026-10-30T03:30:00.000+01:00" }];
    const paused = { ...sources, summary: { ok: true as const, value: { ...summary, pausedMinutes: 30, pausedIntervals } } };
    const built = buildTimeline(WINDOW, paused);
    const parts = buildParts(built, partBounds(WINDOW, built), [], dayWindows(WINDOW, paused));
    expect(parts.map(({ agentsAloneMinutes, pausedMinutes }) => ({ agentsAloneMinutes, pausedMinutes }))).toEqual([
      { agentsAloneMinutes: 31, pausedMinutes: 0 },
      { agentsAloneMinutes: 30, pausedMinutes: 30 },
    ]);
  });
});
