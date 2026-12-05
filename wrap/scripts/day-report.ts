import { type Corrections, correctedSummary, NO_CORRECTIONS } from "./areas.ts";
import { buildConversations, type Conversation } from "./conversations.ts";
import type { DayWindow } from "./day.ts";
import { clip, type Interval, subtract } from "./intervals.ts";
import { computeDayMetrics, type DayMetrics, parseSummary } from "./metrics.ts";
import { buildReportInputs, type List, type ReportInputs } from "./report-inputs.ts";
import type { Sources, T3Run } from "./sources.ts";
import { buildTimeline, partBounds, type Timeline } from "./timeline.ts";

export type Collected = {
  readonly day: string;
  readonly window: { readonly start: string; readonly end: string };
  readonly dayMetrics: DayMetrics;
  readonly reportInputs: ReportInputs;
  /** The day's T3 Code threads in full, for the agent to read; never stored. */
  readonly conversations: List<Conversation>;
  /** What the report's timeline draws, for compose only. */
  readonly timeline: Timeline;
  /** Why a source is missing or partial, for the agent; never stored. */
  readonly problems: readonly string[];
  /** What collect read, without the paused time and the nightly threads, so compose can collect the day again with the agent's corrections without reading anything twice, and the file holds nothing the user kept out of the log. */
  readonly sources: Sources;
};

/**
 * Threads the user never wants in the report: the life repository's curator and its consolidation, which a timer starts every night whether or not they find anything. Their runs before dawn would also stretch the timeline's axis.
 */
const IGNORED_THREAD = /^Life (curator|consolidation) \d{4}-\d{2}-\d{2}$/;

/** The sources without the threads the user never wants in the report, and their runs, prompts and messages. */
export const withoutIgnored = (sources: Sources): Sources => {
  if (!sources.t3.ok) return sources;
  const t3 = sources.t3.value;
  const ignored = new Set(t3.dayThreads.filter((thread) => IGNORED_THREAD.test(thread.title)).map((thread) => thread.id));
  const kept = ({ threadId }: { readonly threadId: string }) => !ignored.has(threadId);
  return {
    ...sources,
    t3: {
      ok: true,
      value: {
        threads: t3.threads.filter((thread) => !IGNORED_THREAD.test(thread.title)),
        dayThreads: t3.dayThreads.filter((thread) => !ignored.has(thread.id)),
        runs: t3.runs.filter(kept),
        prompts: t3.prompts.filter(kept),
        messages: t3.messages.filter(kept),
      },
    },
  };
};

/** The sources with the summary's window time moved to the areas the windows showed (see areas.ts). A summary that can't be read stays as it is, for metrics.ts to report. */
const corrected = (window: DayWindow, sources: Sources, corrections: Corrections): Sources => {
  if (!sources.summary.ok) return sources;
  const threads = sources.t3.ok ? sources.t3.value.dayThreads : [];
  try {
    return { ...sources, summary: { ok: true, value: correctedSummary(sources.summary.value, window.day, threads, corrections) } };
  } catch {
    return sources;
  }
};

/** The journal day's pauses of the activity log, which hold even when no host could be read, or null when the summary can't be read. */
const pauses = (window: DayWindow, sources: Sources): Interval[] | null => {
  if (!sources.summary.ok) return null;
  try {
    return clip(parseSummary(sources.summary.value, window.day).pausedIntervals, { start: window.startMs, end: window.endMs });
  } catch {
    return null;
  }
};

/** The parts of the run outside the pauses: the run itself when no pause overlaps it, so the times keep their spelling and collecting the day again gives the same sources. */
const withoutPauses = (run: T3Run, paused: readonly Interval[]): T3Run[] => {
  const start = Date.parse(run.start);
  const end = Date.parse(run.end);
  const pieces = subtract([{ start, end }], paused);
  const [only] = pieces;
  if (pieces.length === 1 && only?.start === start && only.end === end) return [run];
  return pieces.map((piece) => ({ threadId: run.threadId, start: new Date(piece.start).toISOString(), end: new Date(piece.end).toISOString() }));
};

/**
 * The sources without what happened in T3 Code while the user paused the activity log: the agent run time, prompts and messages in a pause, whoever wrote them, the threads settled in one, a first prompt in one, and the day threads with no prompt or run in the journal day outside the pauses. Without the pauses, T3 Code is left out.
 */
export const withoutPaused = (window: DayWindow, sources: Sources): Sources => {
  if (!sources.t3.ok) return sources;
  const paused = pauses(window, sources);
  if (paused === null) {
    return { ...sources, t3: { ok: false, error: "left out, because the activity summary, which says when the activity log was paused, couldn't be read" } };
  }
  if (paused.length === 0) return sources;
  const inPause = (at: string | null) => {
    const ms = at === null ? Number.NaN : Date.parse(at);
    return paused.some((pause) => ms >= pause.start && ms < pause.end);
  };
  const t3 = sources.t3.value;
  const prompts = t3.prompts.filter((prompt) => !inPause(prompt.at));
  const runs = t3.runs.flatMap((run) => withoutPauses(run, paused));
  const day = { start: window.startMs, end: window.endMs };
  const outside = new Set([
    ...prompts.map((prompt) => prompt.threadId),
    ...runs.filter((run) => clip([{ start: Date.parse(run.start), end: Date.parse(run.end) }], day).length > 0).map((run) => run.threadId),
  ]);
  const kept = ({ threadId }: { readonly threadId: string }) => outside.has(threadId);
  return {
    ...sources,
    t3: {
      ok: true,
      value: {
        threads: t3.threads.filter((thread) => !inPause(thread.settledAt)),
        dayThreads: t3.dayThreads
          .filter((thread) => outside.has(thread.id))
          .map((thread) => (inPause(thread.firstPromptAt) ? { ...thread, firstPromptAt: null } : thread)),
        runs: runs.filter(kept),
        prompts: prompts.filter(kept),
        messages: t3.messages.filter((message) => kept(message) && !inPause(message.at)),
      },
    },
  };
};

/** The collected day. corrections holds the wrapping agent's corrections of areas, which compose passes when it collects the day again. */
export const buildCollected = (window: DayWindow, read: Sources, corrections: Corrections = NO_CORRECTIONS): Collected => {
  const kept = withoutIgnored(withoutPaused(window, read));
  const sources = corrected(window, kept, corrections);
  const { dayMetrics, problems } = computeDayMetrics(window, sources);
  const timeline = buildTimeline(window, sources, corrections);
  const reportInputs = buildReportInputs(window, sources, timeline);
  const listProblems = [
    ...(sources.closedPrs.ok ? [] : [`Pull requests closed without merging unavailable: ${sources.closedPrs.error}`]),
    ...(sources.closedPrs.ok && sources.closedPrs.value.incomplete
      ? ["GitHub reported incomplete search results, so closed pull requests may be missing."]
      : []),
    ...(sources.t3.ok ? [] : [`T3 Code unavailable: ${sources.t3.error}`]),
    ...(sources.kontor.ok ? [] : [`Kontor status unavailable: ${sources.kontor.error}`]),
    ...(sources.kontor.ok && reportInputs.kontor.status === "missing" ? ["Kontor status has no approvalNeeded or lastSyncOutcome field."] : []),
  ];
  return {
    day: window.day,
    window: { start: window.start, end: window.end },
    dayMetrics,
    reportInputs,
    conversations: buildConversations(window, sources.t3, partBounds(window, timeline)),
    timeline,
    problems: [...problems, ...listProblems],
    sources: kept,
  };
};
