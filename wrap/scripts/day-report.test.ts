import { expect, test } from "bun:test";
import { buildCollected } from "./day-report.ts";
import { sources, summary, WINDOW } from "./testing/fixtures.ts";

const pausedAt = (...pausedIntervals: { readonly start: string; readonly end: string }[]) =>
  buildCollected(WINDOW, { ...sources, summary: { ok: true, value: { ...summary, pausedIntervals } } });

const full = buildCollected(WINDOW, sources);
const threadIds = (collected: typeof full) => collected.timeline.threads.items.map((thread) => thread.id);
const tidyMessages = (collected: typeof full) => collected.conversations.items.find((conversation) => conversation.id === "t-tidy")?.messages ?? [];

test("leaves out the life curator's and consolidation's threads, which run every night whether or not they find anything", () => {
  if (!sources.t3.ok) throw new Error("The fixture has T3 Code.");
  const t3 = sources.t3.value;
  const nightly = buildCollected(WINDOW, {
    ...sources,
    t3: {
      ok: true,
      value: {
        ...t3,
        dayThreads: t3.dayThreads.map((thread) =>
          thread.id === "t-night"
            ? { ...thread, title: "Life curator 2026-10-29" }
            : thread.id === "t-deploy"
              ? { ...thread, title: "Life consolidation 2026-10-29" }
              : thread,
        ),
      },
    },
  });
  expect(threadIds(nightly)).toEqual(["t-parser", "t-tidy", "t-docs"]);
  expect(JSON.stringify({ ...nightly, sources: null })).not.toContain("Life c");
});

test("leaves out the T3 Code messages in a pause, whoever wrote them, and the threads settled in one", () => {
  // Over the docs thread's only run and a report in the tidy thread, and over a thread being settled.
  const paused = pausedAt(
    { start: "2026-10-29T15:15:00.000+01:00", end: "2026-10-29T15:35:00.000+01:00" },
    { start: "2026-10-29T16:55:00.000+01:00", end: "2026-10-29T17:05:00.000+01:00" },
  );

  expect(threadIds(full)).toEqual(["t-night", "t-parser", "t-tidy", "t-docs", "t-deploy"]);
  expect(threadIds(paused)).toEqual(["t-night", "t-parser", "t-tidy", "t-deploy"]);
  expect(tidyMessages(full).map((message) => message.slice(0, 6))).toEqual(["14:50 ", "15:30 ", "15:40 "]);
  expect(tidyMessages(paused).map((message) => message.slice(0, 6))).toEqual(["14:50 ", "15:40 "]);
  expect(full.reportInputs.settledThreads.items.map((thread) => thread.title)).toEqual(["Settled today"]);
  expect(paused.reportInputs.settledThreads.items).toEqual([]);
  // Nor does the collected file keep them for compose, which collects the day again from what it keeps, to the same result.
  expect(JSON.stringify(full)).toContain("one file per command");
  expect(JSON.stringify(paused)).not.toContain("one file per command");
  expect(buildCollected(WINDOW, paused.sources)).toEqual(paused);
});

test("leaves out the agent run time in a pause, and keeps the rest of a run that crosses one", () => {
  // Over the middle of the tidy thread's first run, from 14:00 to 14:40 UTC, and over the docs thread's only run.
  const paused = pausedAt({ start: "2026-10-29T15:15:00.000+01:00", end: "2026-10-29T15:35:00.000+01:00" });
  const pause = { start: Date.parse("2026-10-29T14:15:00.000Z"), end: Date.parse("2026-10-29T14:35:00.000Z") };
  const overlapsPause = (run: { readonly start: number; readonly end: number }) => run.start < pause.end && run.end > pause.start;

  if (!paused.sources.t3.ok) throw new Error("The fixture has T3 Code.");
  expect(paused.sources.t3.value.runs.filter((run) => run.threadId === "t-tidy")).toEqual([
    { threadId: "t-tidy", start: "2026-10-29T14:00:00.000Z", end: "2026-10-29T14:15:00.000Z" },
    { threadId: "t-tidy", start: "2026-10-29T14:35:00.000Z", end: "2026-10-29T14:40:00.000Z" },
    { threadId: "t-tidy", start: "2026-10-29T14:45:00.000Z", end: "2026-10-29T15:00:00.000Z" },
  ]);
  expect(paused.timeline.threads.items.flatMap((thread) => thread.runs).filter(overlapsPause)).toEqual([]);
  const tidyAgentMinutes = (collected: typeof full) =>
    collected.reportInputs.parts.flatMap((part) => part.threads).find((thread) => thread.id === "t-tidy")?.agentMinutes;
  expect(tidyAgentMinutes(full)).toBe(55);
  expect(tidyAgentMinutes(paused)).toBe(35);
  expect(buildCollected(WINDOW, paused.sources)).toEqual(paused);
});

test("leaves out the prompts in a pause, and a thread with no prompt or run outside one", () => {
  // Over the prompts and runs of the tidy and docs threads.
  const paused = pausedAt({ start: "2026-10-29T14:45:00.000+01:00", end: "2026-10-29T16:05:00.000+01:00" });

  expect(threadIds(paused)).toEqual(["t-night", "t-parser", "t-deploy"]);
  expect(paused.conversations.items.map((conversation) => conversation.id)).toEqual(["t-parser", "t-deploy"]);
  expect(full.reportInputs.facts.prompts).toEqual({ count: 4, fromPhone: 1, threads: 2 });
  expect(paused.reportInputs.facts.prompts).toEqual({ count: 2, fromPhone: 1, threads: 1 });
});

test("leaves out a first prompt in a pause, and with it the thread's lead time", () => {
  // Over the tidy thread's first prompt only.
  const paused = pausedAt({ start: "2026-10-29T14:45:00.000+01:00", end: "2026-10-29T14:55:00.000+01:00" });

  expect(full.reportInputs.facts.leadTimes.items.map((item) => item.thread)).toEqual(["Tidy tests"]);
  expect(threadIds(paused)).toContain("t-tidy");
  expect(paused.reportInputs.facts.leadTimes.items).toEqual([]);
});

test("leaves out T3 Code when the summary, which holds the pauses, can't be read", () => {
  const unread = buildCollected(WINDOW, { ...sources, summary: { ok: false, error: "digest failed" } });

  expect(unread.conversations.status).toBe("missing");
  expect(unread.timeline.threads.status).toBe("missing");
  expect(unread.problems).toContain(
    "T3 Code unavailable: left out, because the activity summary, which says when the activity log was paused, couldn't be read",
  );
});

test("counts no reply after a run that a pause cut short, because the agent may have finished inside the pause", () => {
  // Over the end of the tidy thread's run, which finished at 14:40 UTC, five minutes before the user's next prompt in it.
  const paused = pausedAt({ start: "2026-10-29T15:15:00.000+01:00", end: "2026-10-29T15:42:00.000+01:00" });

  // Five minutes in the tidy thread and ten in the parser thread.
  expect(full.reportInputs.facts.followUp).toEqual({ medianSeconds: 450, count: 2 });
  expect(paused.reportInputs.facts.followUp).toEqual({ medianSeconds: 600, count: 1 });
});
