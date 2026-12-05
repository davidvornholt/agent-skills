// The areas the day's screen time and threads go to. The activity summary's rules give each window and T3 project an area. Collect corrects them by what a window showed, and the wrapping agent may correct them further: compose collects the day again with its corrections, so the metrics, the figures and the timeline agree.
//
// A T3 Code window whose title names a thread, "<project> / <thread title>", goes to that thread's project and area. A thread's area is the one the agent gave it, else the one the summary gives its project. Any other window goes to the area the agent gave its exact title. The summary's focus blocks and totals are then worked out again by its own rules (focus_blocks and apportion in nix-config's bin/activity-digest), which only the areas feed into: active time stays the same.

import { compareText } from "./compare.ts";
import { type Interval, totalMs } from "./intervals.ts";
import { parseSummary, type Summary, type SummaryCategory, type TimelinePiece, type WindowPiece } from "./metrics.ts";

/** What the wrapping agent corrected: area ids by the exact title of a window other than T3 Code's, and by thread id. */
export type Corrections = { readonly windows: ReadonlyMap<string, string>; readonly threads: ReadonlyMap<string, string> };

export const NO_CORRECTIONS: Corrections = { windows: new Map(), threads: new Map() };

const FOCUS_MIN_MS = 25 * 60_000;
const SWITCH_GRACE_MS = 2 * 60_000;

// T3 Code's own windows, as nix-config's activity-summary.json matches them under t3Windows.
const T3_APP = /^(com\.t3tools\.T3Code|t3code)$/i;
const T3_TITLE = /^T3 Code( \(Beta\))?$/i;

export const isT3Window = ({ app, title }: { readonly app: string | null; readonly title: string | null }): boolean =>
  T3_APP.test(app ?? "") || T3_TITLE.test(title ?? "");

export type RuleBlock = Interval & { readonly category: string; readonly activeMs: number };

/**
 * The summary's focus rule. A run starts at a piece of some category and extends to the next piece of that category that starts less than two minutes after the run's current end, taking in whatever lies between. It is a focus block if its active time, what it took in included, is at least 25 minutes; the scan then goes on after it, and otherwise at the next piece. Time in no category never starts a run.
 */
export const focusBlocks = (timeline: readonly TimelinePiece[]): RuleBlock[] => {
  const blocks: RuleBlock[] = [];
  let index = 0;
  while (index < timeline.length) {
    const first = timeline[index] as TimelinePiece;
    if (first.category === null) {
      index += 1;
      continue;
    }
    let last = index;
    let runEnd = first.end;
    for (let probe = index + 1; probe < timeline.length; probe += 1) {
      const piece = timeline[probe] as TimelinePiece;
      if (piece.start - runEnd >= SWITCH_GRACE_MS) break;
      if (piece.category === first.category) {
        last = probe;
        runEnd = piece.end;
      }
    }
    const activeMs = timeline.slice(index, last + 1).reduce((sum, piece) => sum + piece.end - piece.start, 0);
    if (activeMs >= FOCUS_MIN_MS) {
      blocks.push({ start: first.start, end: runEnd, category: first.category, activeMs });
      index = last + 1;
    } else {
      index += 1;
    }
  }
  return blocks;
};

/** Shares in milliseconds rounded to whole minutes that add up to total, by largest remainder, as the summary rounds its categories. */
export const apportion = (total: number, shares: readonly number[]): number[] => {
  const entries = shares.map((ms, index) => ({ index, whole: Math.floor(ms / 60_000), rest: ms / 60_000 - Math.floor(ms / 60_000) }));
  const missing = Math.max(0, total - entries.reduce((sum, entry) => sum + entry.whole, 0));
  const raised = new Set(
    entries
      .toSorted((a, b) => b.rest - a.rest || a.index - b.index)
      .slice(0, missing)
      .map((entry) => entry.index),
  );
  return entries.map((entry) => entry.whole + (raised.has(entry.index) ? 1 : 0));
};

type Assignment = { readonly category: string | null; readonly project?: string };

/** The time of each assigned window within each piece goes to the window's assignment, and touching pieces that end up alike join. */
const reassigned = (pieces: readonly TimelinePiece[], windows: readonly (WindowPiece & { readonly to: Assignment })[]): TimelinePiece[] => {
  const result: TimelinePiece[] = [];
  const push = (piece: TimelinePiece) => {
    const last = result.at(-1);
    if (last && last.end === piece.start && last.category === piece.category && last.project === piece.project)
      result[result.length - 1] = { ...last, end: piece.end };
    else if (piece.end > piece.start) result.push(piece);
  };
  for (const piece of pieces) {
    let cursor = piece.start;
    for (const window of windows) {
      if (window.end <= cursor || window.start >= piece.end) continue;
      const start = Math.max(window.start, cursor);
      const end = Math.min(window.end, piece.end);
      push({ ...piece, start: cursor, end: start });
      push({ start, end, category: window.to.category, project: window.to.project ?? piece.project });
      cursor = end;
    }
    push({ ...piece, start: cursor });
  }
  return result;
};

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * The thread a T3 Code window's title, "<project> / <thread title>", names: the day thread with the longest title that ends it, and of several with that title the one in the project the title begins with. undefined when that still leaves more than one, so the window keeps the area the rules gave it.
 */
const threadIn = <T extends { readonly title: string; readonly project: string }>(title: string | null, threads: readonly T[]): T | undefined => {
  if (title === null) return undefined;
  const named = threads.filter((thread) => thread.title !== "" && title.endsWith(` / ${thread.title}`));
  const longest = named.filter((thread) => thread.title.length === Math.max(...named.map((other) => other.title.length)));
  const inProject = (thread: T) => {
    const project = title.slice(0, -` / ${thread.title}`.length);
    return thread.project === project || thread.project.endsWith(`/${project}`);
  };
  const found = longest.length > 1 ? longest.filter(inProject) : longest;
  return found.length === 1 ? found[0] : undefined;
};

/** A thread's area: the one the agent gave it, else the one the summary gives its project. */
export const threadArea = (
  thread: { readonly id: string; readonly project: string },
  categories: readonly SummaryCategory[],
  corrections: Corrections,
): string | null => corrections.threads.get(thread.id) ?? categories.find((category) => category.t3Projects.includes(thread.project))?.id ?? null;

/**
 * The raw activity summary with its windows' time moved to the areas they showed, and its timeline, focus blocks and totals worked out again. It stays as it is when nothing moves, so the summary's own numbers stand.
 */
export const correctedSummary = (
  raw: unknown,
  day: string,
  threads: readonly { readonly id: string; readonly title: string; readonly project: string }[],
  corrections: Corrections,
): unknown => {
  const summary: Summary = parseSummary(raw, day);
  const assign = (window: WindowPiece): Assignment | null => {
    if (isT3Window(window)) {
      const thread = threadIn(window.title, threads);
      return thread === undefined ? null : { category: threadArea(thread, summary.categories, corrections), project: thread.project };
    }
    const area = window.title === null ? undefined : corrections.windows.get(window.title);
    return area === undefined ? null : { category: area };
  };
  const assigned = summary.windows.flatMap((window) => {
    const to = assign(window);
    return to === null ? [] : [{ ...window, to }];
  });
  const timeline = reassigned(summary.timeline, assigned);
  const same = (a: TimelinePiece, b: TimelinePiece | undefined) =>
    b !== undefined && a.start === b.start && a.end === b.end && a.category === b.category && a.project === b.project;
  if (timeline.length === summary.timeline.length && timeline.every((piece, index) => same(piece, summary.timeline[index]))) return raw;
  const active = summary.activeMinutes ?? Math.round(totalMs(timeline) / 60_000);
  const blocks = focusBlocks(timeline);
  const focus = Math.min(Math.round(blocks.reduce((sum, block) => sum + block.activeMs, 0) / 60_000), active);
  const ids = summary.categories.map((category) => category.id);
  const byCategory = (category: string | null) =>
    timeline.filter((piece) => piece.category === category).reduce((sum, piece) => sum + piece.end - piece.start, 0);
  const shares = apportion(active, [...ids.map(byCategory), byCategory(null)]);
  return {
    ...(raw as Record<string, unknown>),
    timeline: timeline.map((piece) => ({ start: iso(piece.start), end: iso(piece.end), category: piece.category, project: piece.project })),
    focusBlocks: blocks.map((block) => ({ start: iso(block.start), end: iso(block.end), category: block.category })),
    focusMinutes: focus,
    scatteredMinutes: active - focus,
    categories: summary.categories.map((category, index) => ({ ...category, minutes: shares[index] })),
    unattributedMinutes: shares.at(-1),
  };
};

/** The category with the most time within the intervals, or null for time in none. */
export const areaWithin = (pieces: readonly TimelinePiece[], within: readonly Interval[]): string | null => {
  const byCategory = new Map<string | null, number>();
  for (const piece of pieces)
    for (const interval of within) {
      const ms = Math.min(piece.end, interval.end) - Math.max(piece.start, interval.start);
      if (ms > 0) byCategory.set(piece.category, (byCategory.get(piece.category) ?? 0) + ms);
    }
  return [...byCategory].toSorted(([a, left], [b, right]) => right - left || compareText(a ?? "", b ?? ""))[0]?.[0] ?? null;
};
