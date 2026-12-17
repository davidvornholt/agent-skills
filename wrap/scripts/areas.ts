// The areas the day's screen time and threads go to. The activity summary's rules give each window and T3 project an area. Collect corrects them by what a window showed, and the wrapping agent may correct them further: compose collects the day again with its corrections, so the metrics, the figures and the timeline agree.
//
// A T3 Code window that shows a thread (shownThread) goes to that thread's project and area. A thread's area is the area of the agent's task that holds it, else the one the summary gives its project. Any other window goes to the area of the task that holds its name (windowName). The summary's area totals are then worked out again by its own rounding (apportion in nix-config's bin/activity-digest): active time stays the same.

import { compareText } from "./compare.ts";
import { type Interval, totalMs } from "./intervals.ts";
import { parseSummary, type Summary, type SummaryCategory, type TimelinePiece, type WindowPiece } from "./metrics.ts";
import type { T3Author } from "./sources.ts";

/** The areas of the wrapping agent's tasks: area ids by the name (windowName) of a window other than T3 Code's, and by thread id. */
export type Corrections = { readonly windows: ReadonlyMap<string, string>; readonly threads: ReadonlyMap<string, string> };

export const NO_CORRECTIONS: Corrections = { windows: new Map(), threads: new Map() };

// T3 Code's own windows, as nix-config's activity-summary.json matches them under t3Windows.
const T3_APP = /^(com\.t3tools\.T3Code|t3code)$/i;
const T3_TITLE = /^T3 Code( \(Beta\))?$/i;

export const isT3Window = ({ app, title }: { readonly app: string | null; readonly title: string | null }): boolean =>
  T3_APP.test(app ?? "") || T3_TITLE.test(title ?? "");

export const T3_APP_NAME = "T3 Code";

/**
 * An app as people say it: the last part of a reverse-DNS app id, a Windows program without ".exe", with a capital letter where the id has none or only capitals, such as "Mail" for org.example.Mail and "Winword" for WINWORD.EXE.
 */
export const appName = (app: string): string => {
  if (isT3Window({ app, title: null })) return T3_APP_NAME;
  const program = /\.exe$/i.test(app);
  const name = (program ? app.slice(0, -".exe".length) : (app.split(".").at(-1) ?? app)).replace(/[-_]+/g, " ").trim();
  if (name === "") return app;
  const plain = name === name.toLowerCase() || name === name.toUpperCase() ? name.toLowerCase() : name;
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};

/**
 * The name a task lists a window by: its title, or for a window without one, such as a program in the Windows VM, whose log records no titles, its app as people say it (appName). null for a window with neither.
 */
export const windowName = ({ app, title }: { readonly app: string | null; readonly title: string | null }): string | null => {
  if (title !== null && title.trim() !== "") return title;
  return app === null || app.trim() === "" ? null : appName(app);
};

/** The title of the thread a T3 Code window's title, "<project> / <thread title>", names, whether or not it is one of the day's, or null for a window titled only "T3 Code". */
export const namedThreadTitle = (window: { readonly title: string | null }): string | null => {
  if (window.title === null || T3_TITLE.test(window.title)) return null;
  const at = window.title.indexOf(" / ");
  return at === -1 ? window.title : window.title.slice(at + " / ".length);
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

/** How far from the end of a T3 Code window titled only "T3 Code" a thread's first prompt may be and still have been sent from it. T3 Code gives the window the new thread's title when the prompt is sent, and the window watcher notices within a second or so. */
const SENT_WITHIN_MS = 5_000;

/** A day thread as a T3 Code window may show it. */
type ShownThread = { readonly title: string; readonly project: string; readonly firstPromptAt: string | null; readonly startedBy: T3Author | null };

/**
 * The thread a T3 Code window shows: the one its title names (threadIn), or, for a window titled only "T3 Code", the thread the user started on the computer whose first prompt was sent as the window ended. T3 Code titles its window so while the user writes a new thread's first prompt, because the thread doesn't exist until it is sent; a thread started on the phone was written elsewhere. undefined for any other window, which keeps the area the rules gave it.
 */
export const shownThread = <T extends ShownThread>(window: WindowPiece, threads: readonly T[]): T | undefined => {
  if (!isT3Window(window)) return undefined;
  if (!T3_TITLE.test(window.title ?? "")) return threadIn(window.title, threads);
  const sent = threads.filter(
    (thread) => thread.startedBy === "user" && thread.firstPromptAt !== null && Math.abs(Date.parse(thread.firstPromptAt) - window.end) <= SENT_WITHIN_MS,
  );
  return sent.length === 1 ? sent[0] : undefined;
};

/** A thread's area: its task's, else the one the summary gives its project. */
export const threadArea = (
  thread: { readonly id: string; readonly project: string },
  categories: readonly SummaryCategory[],
  corrections: Corrections,
): string | null => corrections.threads.get(thread.id) ?? categories.find((category) => category.t3Projects.includes(thread.project))?.id ?? null;

/**
 * The raw activity summary with its windows' time moved to the areas they showed, and its timeline and area totals worked out again. It stays as it is when nothing moves, so the summary's own numbers stand. A correction to an area the summary doesn't have, as a stored day's can name after the areas change, is left out, so its window keeps the area the rules give it rather than losing its time.
 */
export const correctedSummary = (raw: unknown, day: string, threads: readonly (ShownThread & { readonly id: string })[], given: Corrections): unknown => {
  const summary: Summary = parseSummary(raw, day);
  const areas = new Set(summary.categories.map((category) => category.id));
  const known = (map: ReadonlyMap<string, string>) => new Map([...map].filter(([, area]) => areas.has(area)));
  const corrections: Corrections = { windows: known(given.windows), threads: known(given.threads) };
  const assign = (window: WindowPiece): Assignment | null => {
    if (isT3Window(window)) {
      const thread = shownThread(window, threads);
      return thread === undefined ? null : { category: threadArea(thread, summary.categories, corrections), project: thread.project };
    }
    const name = windowName(window);
    const area = name === null ? undefined : corrections.windows.get(name);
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
  const ids = summary.categories.map((category) => category.id);
  const byCategory = (category: string | null) =>
    timeline.filter((piece) => piece.category === category).reduce((sum, piece) => sum + piece.end - piece.start, 0);
  const shares = apportion(active, [...ids.map(byCategory), byCategory(null)]);
  return {
    ...(raw as Record<string, unknown>),
    timeline: timeline.map((piece) => ({ start: iso(piece.start), end: iso(piece.end), category: piece.category, project: piece.project })),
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
