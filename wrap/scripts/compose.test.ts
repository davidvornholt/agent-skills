import { describe, expect, test } from "bun:test";
import { agentAreaPayload, composeDocument, DATA_BLOCKS, modelDisplayName } from "./compose.ts";
import { buildCollected } from "./day-report.ts";
import type { Block, SectionBlock } from "./report-document.ts";
import { COMPOSITION, PARTS } from "./testing/composition.ts";
import { sources, type summary, WINDOW } from "./testing/fixtures.ts";

const collected = buildCollected(WINDOW, sources);
const documentOf = (report: object, day = collected) => composeDocument(JSON.stringify(report), day).reportDocument;
const compose = (blocks: unknown[], extra: object = {}) => documentOf({ blocks, ...extra }).blocks;
// Compose collects the day again from what collect read, so a different day is made from different sources.
const noParts = buildCollected(WINDOW, { ...sources, summary: { ok: false, error: "activity-digest failed" } });
const parts = { kind: "parts", parts: PARTS };
// The day has parts, so every report needs its parts block; the tests that are about other blocks put it first.
const withParts = (blocks: unknown[]) => compose([parts, ...blocks]).slice(1);
const fails = (blocks: unknown[], message: RegExp | string) => expect(() => compose(blocks)).toThrow(message);
const headings = (blocks: readonly Block[]): string[] =>
  blocks.flatMap((block) =>
    block.kind === "section" ? [block.heading, ...headings(block.blocks).map((heading) => `  ${heading}`)] : block.kind === "timeline" ? [block.heading] : [],
  );

describe("the default composition", () => {
  const document = documentOf(COMPOSITION);

  test("gives a versioned document of the agent's blocks and the data blocks in its order", () => {
    expect(document.version).toBe(1);
    expect(document.blocks.map((block) => block.kind)).toEqual([
      "paragraph",
      "paragraph",
      "tiles",
      "section",
      "timeline",
      "section",
      "section",
      "section",
      "section",
      "section",
      "section",
    ]);
    expect(headings(document.blocks)).toEqual([
      "The day in parts",
      "Timeline",
      "How the day went",
      "  Lead times",
      "Appointments",
      "Pull requests landed",
      "Threads open for several days",
      "Tracked in Super Productivity",
      "Sources",
    ]);
  });

  test("gives the parts their times, and the timeline their titles and the agent's names for threads", () => {
    const section = document.blocks[3] as SectionBlock;
    expect(section.blocks).toEqual([
      {
        kind: "parts",
        parts: collected.reportInputs.parts.map((part, index) => ({
          title: PARTS[index]?.title ?? "",
          start: part.start,
          end: part.end,
          text:
            index === 0
              ? [["You read the review on the parser."], ["Then you wrote its tests."]]
              : [["You asked the agent to ", { emphasis: "tidy the tests" }, " and merged ", { code: "sp-cli" }, "."]],
        })),
      },
    ]);
    const timeline = document.blocks.find((block) => block.kind === "timeline");
    const marks = timeline?.groups[0]?.rows[0]?.marks ?? [];
    expect(marks.map((mark) => (mark.kind === "part" ? mark.title : null))).toEqual(["A slow start", "Tidying up"]);
    const rows = timeline?.groups.flatMap((group) => group.rows) ?? [];
    expect(rows.find((row) => row.label === "Parser review")?.note).toMatch(/ · /);
  });

  test("carries a data block's note and folding over to the section its heading makes", () => {
    const pullRequests = document.blocks.find((block) => block.kind === "section" && block.heading === "Pull requests landed");
    expect(pullRequests).toMatchObject({ note: "postlude 1 · sp-cli 1", collapsed: true, blocks: [{ kind: "list" }] });
  });
});

describe("the agent's blocks", () => {
  test("tidy white space, and split a paragraph's text at its blank lines", () => {
    expect(withParts([{ kind: "paragraph", text: "  One\n line.  \n \nTwo.  " }])).toEqual([
      { kind: "paragraph", text: ["One line."] },
      { kind: "paragraph", text: ["Two."] },
    ]);
    expect(withParts([{ kind: "paragraph", text: ["Keep ", { link: "this", href: "https://example.com/a" }, " link."] }])).toEqual([
      { kind: "paragraph", text: ["Keep ", { link: "this", href: "https://example.com/a" }, " link."] },
    ]);
  });

  test("take facts, lists, callouts and tables", () => {
    expect(
      withParts([
        { kind: "facts", items: [{ term: "Weather", details: "Rain.\n\nThen sun." }] },
        {
          kind: "list",
          items: [
            { text: "Call the bank", time: { at: "2026-10-29T09:00+01:00" }, meta: "Phone" },
            { text: "All day", time: { allDay: true } },
          ],
        },
        { kind: "callout", tone: "warning", text: "Check the backup." },
        { kind: "table", caption: "Rooms", columns: ["Room", "Note"], rows: [["Kitchen", ""]] },
      ]),
    ).toEqual([
      { kind: "facts", items: [{ term: "Weather", details: [["Rain."], ["Then sun."]] }] },
      {
        kind: "list",
        items: [
          { text: ["Call the bank"], time: { at: "2026-10-29T09:00+01:00" }, meta: "Phone" },
          { text: ["All day"], time: { allDay: true } },
        ],
      },
      { kind: "callout", tone: "warning", text: ["Check the backup."] },
      { kind: "table", caption: "Rooms", columns: ["Room", "Note"], rows: [[["Kitchen"], []]] },
    ]);
  });

  test("refuse what Postlude couldn't draw, naming where it is", () => {
    fails([parts, { kind: "paragraph", text: [{ link: "x", href: "javascript:alert(1)" }] }], "blocks[1].text[0].href: is not an http(s) URL.");
    fails([parts, { kind: "paragraph", text: [{ html: "<b>x</b>" }] }], /blocks\[1\]\.text\[0\]: is not a span/);
    fails([parts, { kind: "paragraph", text: "x", style: "bold" }], 'blocks[1]: has "style", which it doesn\'t take; it takes kind, text.');
    fails([parts, { kind: "chart" }], /has kind "chart", which is no block; the kinds are section, paragraph/);
    fails([parts, { kind: "tiles", tiles: [] }], 'write {"use": "tiles"} instead');
    fails([parts, { kind: "timeline" }], 'write {"use": "timeline"} instead');
    fails([parts, { kind: "table", columns: ["A", "B"], rows: [["x"]] }], "blocks[1].rows[0]: is not a row of 2 cells, one for each column.");
    fails([parts, { kind: "callout", tone: "loud", text: "x" }], 'blocks[1].tone: is not "note" or "warning".');
    fails([parts, { kind: "list", items: [{ text: "x", time: { at: 9 } }] }], /blocks\[1\]\.items\[0\]\.time: is not a time/);
    fails([parts, { kind: "section", heading: " ", blocks: [] }], "blocks[1].heading: is empty.");
  });

  test("leave out a section whose blocks all come out empty", () => {
    const calendar = sources.calendar.ok ? sources.calendar.value : { limitReached: false, accounts: [] };
    const quiet = buildCollected(WINDOW, {
      ...sources,
      calendar: { ok: true, value: { ...calendar, accounts: calendar.accounts.map((account) => ({ ...account, events: [] })) } },
    });
    const blocks = documentOf(
      { blocks: [parts, { kind: "section", heading: "Elsewhere", blocks: [{ use: "appointments" }] }, { use: "appointments", heading: "Appointments" }] },
      quiet,
    ).blocks;
    expect(blocks.map((block) => block.kind)).toEqual(["parts"]);
  });

  test("refuse an empty report and text that is not JSON", () => {
    expect(() => composeDocument("summary: a calm day", collected)).toThrow("The report is not JSON.");
    expect(() => composeDocument(JSON.stringify({ blocks: [], summary: "x" }), collected)).toThrow('report: has "summary"');
    expect(() => documentOf({ blocks: [] }, noParts)).toThrow("blocks: make an empty report.");
  });
});

describe("data blocks", () => {
  test("are placed by name, inline without a heading and in a section of their own with one", () => {
    expect(withParts([{ use: "tiles" }]).map((block) => block.kind)).toEqual(["tiles"]);
    expect(withParts([{ use: "trackedTasks", heading: "Tracked", collapsed: false }])).toMatchObject([
      { kind: "section", heading: "Tracked", collapsed: false, blocks: [{ kind: "list" }] },
    ]);
    expect(withParts([{ use: "timeline", heading: "The day on a line" }])).toMatchObject([{ kind: "timeline", heading: "The day on a line" }]);
    expect(DATA_BLOCKS).toContain("figures");
  });

  test("refuse an unknown name, folding without a heading, and a folded timeline", () => {
    fails([parts, { use: "weather" }], /blocks\[1\]\.use: names no data block; the data blocks are timeline, tiles, figures/);
    fails([parts, { use: "trackedTasks", collapsed: true }], "blocks[1].collapsed: needs a heading");
    fails([parts, { use: "timeline", collapsed: true }], "blocks[1].collapsed: is not for the timeline");
    fails([parts, { use: "tiles", note: "x" }], 'blocks[1]: has "note"');
  });
});

describe("parts", () => {
  const part = PARTS[0];

  test("need one parts block with an entry per part of the day, in order, wherever it sits", () => {
    fails([{ kind: "paragraph", text: "x" }], "blocks: hold no parts block, but the day has 2 parts.");
    fails([{ kind: "parts", parts: [part] }], "blocks[0].parts: has 1 parts, but the day has 2. Write one entry per entry of reportInputs.parts, in order.");
    fails([parts, { kind: "section", heading: "Again", blocks: [parts] }], "blocks[1].blocks[0]: is a second parts block");
    expect(compose([{ kind: "section", heading: "Parts", blocks: [parts] }, { use: "timeline" }])[1]).toMatchObject({ kind: "timeline" });
    expect(() => documentOf({ blocks: [parts] }, noParts)).toThrow("blocks[0]: is a parts block, but the day has no parts.");
  });

  test("keep their titles short, because the timeline names the parts by them", () => {
    fails([{ kind: "parts", parts: [{ ...part, title: "A".repeat(61) }, part] }], "blocks[0].parts[0].title: has 61 characters; the limit is 60.");
    fails([{ kind: "parts", parts: [{ text: "x" }, part] }], "blocks[0].parts[0].title: is not a string.");
  });
});

describe("the agent's tasks and moments", () => {
  const corrected = (extra: object) => composeDocument(JSON.stringify({ blocks: [parts, { use: "timeline" }], ...extra }), collected);
  const groupsOf = (extra: object) => {
    const timeline = corrected(extra).reportDocument.blocks[1];
    return timeline?.kind === "timeline" ? timeline.groups.map((group) => [group.title, group.rows.map((row) => row.label)]) : [];
  };

  test("move a window's time to the area of the task that holds its title, after which the metrics, parts and rows follow", () => {
    const { collected: day, reportDocument } = corrected({ tasks: [{ name: "Garden plan", area: "admin", windows: ["Garden plan - Writer"] }] });
    expect(day.dayMetrics).toMatchObject({
      activeMinutes: 569,
      categories: [
        { id: "code", minutes: 389 },
        { id: "admin", minutes: 137 },
        { id: "mail", minutes: 23 },
      ],
    });
    expect(day.reportInputs.parts[1]?.windows[0]).toMatchObject({ title: "Garden plan - Writer", area: "admin" });
    const timeline = reportDocument.blocks[1];
    const admin = timeline?.kind === "timeline" ? timeline.groups.find((group) => group.title === "Admin") : undefined;
    // The accounts program, which has no title, is the admin time no task takes.
    expect(admin?.rows.map((row) => [row.label, row.total])).toEqual([
      ["Garden plan", { minutes: 70 }],
      ["Other", { minutes: 67 }],
    ]);
  });

  test("move a window without a title, such as a program in the Windows VM, by its app, as reportInputs.windows names it", () => {
    const { collected: day, reportDocument } = corrected({ tasks: [{ name: "Accounts", area: "mail", windows: ["Accounts"] }] });
    expect(day.dayMetrics.categories).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "admin", minutes: 7 }), expect.objectContaining({ id: "mail", minutes: 83 })]),
    );
    const timeline = reportDocument.blocks[1];
    const mail = timeline?.kind === "timeline" ? timeline.groups.find((group) => group.title === "Mail") : undefined;
    expect(mail?.rows.find((row) => row.label === "Accounts")?.total).toEqual({ minutes: 60 });
  });

  test("give a task's threads the task's area", () => {
    const { collected: day } = corrected({ tasks: [{ name: "Release", area: "admin", threads: ["t-night", "t-deploy"] }] });
    expect(day.timeline.threads.items.map((thread) => [thread.id, thread.category])).toEqual([
      ["t-night", "admin"],
      ["t-parser", "code"],
      ["t-tidy", "code"],
      ["t-docs", "code"],
      ["t-deploy", "admin"],
    ]);
    // The night build and the deploy watch ran only outside the user's day, which the timeline leaves out, so the task starts with the tidy thread.
    expect(groupsOf({ tasks: [{ name: "Builds and tests", area: "code", threads: ["t-night", "t-tidy"] }] }).slice(2)).toEqual([
      ["Mail", ["Other"]],
      ["Code", ["Fix the parser", "Builds and tests", "Write docs", "Other"]],
      ["Admin", ["Other"]],
    ]);
  });

  test("take an empty list of threads or windows beside the other, as SKILL.md's shape writes both", () => {
    const tasks = [
      { name: "Garden plan", area: "admin", threads: [], windows: ["Garden plan - Writer"] },
      { name: "Docs", area: "code", threads: ["t-docs"], windows: [] },
    ];
    expect(groupsOf({ tasks }).slice(2)).toEqual([
      ["Mail", ["Other"]],
      ["Code", ["Fix the parser", "Tidy tests", "Docs", "Other"]],
      ["Admin", ["Garden plan", "Other"]],
    ]);
  });

  test("draw no row for a wrap the agent put in a task, and keep the time the user looked at it in the task's area", () => {
    if (!sources.summary.ok || !sources.t3.ok) throw new Error("The fixture has a summary and T3 Code.");
    const raw = sources.summary.value as typeof summary;
    // The user read yesterday's wrap in the window that showed the parser thread.
    const day = buildCollected(WINDOW, {
      ...sources,
      summary: {
        ok: true,
        value: { ...raw, windows: raw.windows.map((window, index) => (index === 1 ? { ...window, title: "postlude / Wrap up yesterday" } : window)) },
      },
      t3: {
        ok: true,
        value: {
          ...sources.t3.value,
          dayThreads: sources.t3.value.dayThreads.map((thread) => (thread.id === "t-parser" ? { ...thread, title: "Wrap up yesterday", wraps: true } : thread)),
        },
      },
    });
    const { collected: wrapped, reportDocument } = composeDocument(
      JSON.stringify({ blocks: [parts, { use: "timeline" }], tasks: [{ name: "Wrap up yesterday", area: "admin", threads: ["t-parser"] }] }),
      day,
    );
    const timeline = reportDocument.blocks[1];
    const admin = timeline?.kind === "timeline" ? timeline.groups.find((group) => group.title === "Admin") : undefined;
    expect(admin?.rows.map((row) => [row.label, row.total])).toEqual([["Other", undefined]]);
    expect(wrapped.dayMetrics.categories.find((category) => category.id === "admin")?.minutes).toBe(176);
  });

  test("move a window of an app the summary couldn't name, as the parts list it", () => {
    if (!sources.summary.ok) throw new Error("The fixture has a summary.");
    const raw = sources.summary.value as typeof summary;
    const day = buildCollected(WINDOW, {
      ...sources,
      summary: { ok: true, value: { ...raw, windows: raw.windows.map((window) => (window.app === null ? { ...window, title: "Seed list" } : window)) } },
    });
    expect(day.reportInputs.parts[1]?.windows).toContainEqual({ app: null, title: "Seed list", area: null, minutes: 10 });
    const moved = composeDocument(
      JSON.stringify({ blocks: [parts, { use: "timeline" }], tasks: [{ name: "Seeds", area: "admin", windows: ["Seed list"] }] }),
      day,
    );
    expect(moved.collected.dayMetrics.categories.find((category) => category.id === "admin")?.minutes).toBe(77);
    const timeline = moved.reportDocument.blocks[1];
    const admin = timeline?.kind === "timeline" ? timeline.groups.find((group) => group.title === "Admin") : undefined;
    expect(admin?.rows.map((row) => [row.label, row.total])).toEqual([
      ["Seeds", { minutes: 10 }],
      ["Other", { minutes: 67 }],
    ]);
  });

  test("mark the moments in the order they happened", () => {
    const { reportDocument } = corrected({
      moments: [
        { at: "2026-10-29T16:00+01:00", label: "Second" },
        { at: "2026-10-29T09:30:00+01:00", label: "First" },
      ],
    });
    const timeline = reportDocument.blocks[1];
    expect(timeline?.kind === "timeline" ? timeline.groups[0]?.rows[1] : undefined).toEqual({
      label: "Moments",
      marks: [
        { kind: "moment", at: "2026-10-29T09:30:00+01:00", label: "First" },
        { kind: "moment", at: "2026-10-29T16:00:00+01:00", label: "Second" },
      ],
    });
  });

  test("refuse a thread or window that isn't the day's, one in two tasks, a task without either or without an area, and moments outside the day or too many", () => {
    const refuses = (extra: object, message: RegExp | string) => expect(() => corrected(extra)).toThrow(message);
    refuses({ tasks: [{ name: "X", area: "code", threads: ["t-elsewhere"] }] }, "tasks[0].threads[0]: is not the id of one of the day's threads.");
    refuses(
      {
        tasks: [
          { name: "X", area: "code", threads: ["t-docs"] },
          { name: "Y", area: "code", threads: ["t-docs"] },
        ],
      },
      "tasks[1].threads[0]: is already in tasks[0]; it belongs to one task.",
    );
    refuses(
      {
        tasks: [
          { name: "X", area: "mail", windows: ["Inbox - Mail"] },
          { name: "Y", area: "admin", windows: ["Inbox - Mail"] },
        ],
      },
      "tasks[1].windows[0]: is already in tasks[0]; it belongs to one task.",
    );
    refuses({ tasks: [{ name: "X".repeat(61), area: "code", threads: ["t-docs"] }] }, "tasks[0].name: has 61 characters; the limit is 60.");
    refuses({ tasks: [{ name: "X", area: "garden", threads: ["t-docs"] }] }, "tasks[0].area: is not an area id; the areas are mail, code, admin.");
    refuses({ tasks: [{ name: "X", threads: ["t-docs"] }] }, "tasks[0].area: is not an area id");
    refuses({ tasks: [{ name: "X", area: "code" }] }, "tasks[0]: has no threads and no windows; a task needs at least one.");
    refuses({ tasks: [{ name: "X", area: "code", threads: [], windows: [] }] }, "tasks[0]: has no threads and no windows; a task needs at least one.");
    refuses({ tasks: [{ name: "X", area: "code", threads: "t-docs" }] }, "tasks[0].threads: is not a list.");
    refuses({ tasks: [{ name: "X", area: "admin", windows: ["Garden plan"] }] }, "tasks[0].windows[0]: is not the name of one of the day's windows");
    refuses({ tasks: [{ name: "X", area: "code", windows: ["T3 Code (Beta)"] }] }, "T3 Code's windows follow their threads.");
    refuses({ moments: [{ at: "2026-10-30T04:00+01:00", label: "Late" }] }, "moments[0].at: is not an instant within the journal day");
    refuses({ moments: [{ at: "09:30", label: "Early" }] }, "moments[0].at: is not an instant within the journal day");
    refuses({ moments: [{ at: "2026-10-29T09:30+01:00", label: "X".repeat(41) }] }, "moments[0].label: has 41 characters; the limit is 40.");
    refuses({ moments: Array.from({ length: 13 }, () => ({ at: "2026-10-29T09:30+01:00", label: "X" })) }, "moments: has 13 moments; the most is 12.");
  });
});

test("thread names are only for the day's threads", () => {
  expect(() => compose([parts], { threads: { "t-elsewhere": "Elsewhere" } })).toThrow("threads.t-elsewhere: is not one of the day's threads.");
  expect(() => compose([parts], { threads: { "t-parser": "" } })).toThrow("threads.t-parser: is empty.");
});

test("modelDisplayName writes model IDs as people say them", () => {
  expect(modelDisplayName("claude-opus-5-5")).toBe("Claude Opus 5.5");
  expect(modelDisplayName("claude-opus-5-5[1m]")).toBe("Claude Opus 5.5");
  expect(modelDisplayName("claude-sonnet-4-5-20250929")).toBe("Claude Sonnet 4.5");
  expect(modelDisplayName("claude-sonnet-4-20250514")).toBe("Claude Sonnet 4");
  expect(modelDisplayName("gpt-6-astra")).toBe("GPT-6 Astra");
  expect(modelDisplayName("gpt-5.1-codex-max")).toBe("GPT-5.1 Codex Max");
  expect(modelDisplayName("gpt-5")).toBe("GPT-5");
  expect(modelDisplayName("claude-3-5-sonnet-20241022")).toBe("claude-3-5-sonnet-20241022");
  expect(modelDisplayName("local-model")).toBe("local-model");
});

test("the payload is what postlude agent-area check and put take, with the tasks' areas for measuring the day again", () => {
  const composed = composeDocument(
    JSON.stringify({ ...COMPOSITION, tasks: [{ name: "Release", area: "admin", threads: ["t-night"], windows: ["Garden plan - Writer"] }] }),
    collected,
  );
  const payload = agentAreaPayload(composed.collected, composed.reportDocument, composed.corrections, "gpt-5");
  expect(Object.keys(payload).toSorted()).toEqual(["areaCorrections", "dayMetrics", "metricsVersion", "reportDocument", "reportModel"]);
  expect(payload).toMatchObject({
    metricsVersion: collected.dayMetrics.metricsVersion,
    reportModel: "GPT-5",
    reportDocument: composed.reportDocument,
    areaCorrections: { threads: { "t-night": "admin" }, windows: { "Garden plan - Writer": "admin" } },
  });
  const long = agentAreaPayload(
    collected,
    composed.reportDocument,
    {
      threads: new Map(),
      windows: new Map([
        ["x".repeat(1000), "admin"],
        ["y".repeat(1001), "admin"],
      ]),
    },
    "gpt-5",
  );
  expect(Object.keys(long.areaCorrections.windows)).toEqual(["x".repeat(1000)]);
});
