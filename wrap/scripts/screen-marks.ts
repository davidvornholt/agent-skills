// The user's screen time as the timeline draws it: the screen row, which draws the whole day's as stretches, each in one area and coloured by it, and the screen time of each task's row (task-rows.ts), with what each stretch's card says. A card lists what was in front in its stretch, window by window, so it can say what the time went to.
//
// A stretch starts at a piece of the timeline and takes in each later piece of the same area that starts less than SWITCH_GRACE_MINUTES after the stretch's current end, with whatever lies between: switches too short to draw. Time in no area makes stretches the same way, so the stretches never overlap and show the day in the order it went.

import { compareText } from "./compare.ts";
import { toBerlinIso } from "./day.ts";
import { clip, type Interval, joinGaps, subtract, totalMs } from "./intervals.ts";
import type { TimelinePiece } from "./metrics.ts";
import { type Front, IN_FRONT_PER_LIST, type InFront, label, type ScreenMark, type TimelineRow } from "./report-document.ts";
import { projectLabel, type ScreenWindow, T3_APP_NAME, type Timeline, threadTitle } from "./timeline.ts";

/** A stretch passes over a switch away shorter than this. */
export const SWITCH_GRACE_MINUTES = 2;
/** How many projects, those with the most time first, and prompted threads a stretch's card names, and the least time a project needs in the stretch to be named. */
export const PROJECTS_PER_MARK = 5;
export const THREADS_PER_MARK = 5;
export const NAMED_MIN_MINUTES = 1;

const MINUTE_MS = 60_000;

const roundMinutes = (ms: number): number => Math.round(ms / MINUTE_MS);
const overlaps = (a: Interval, b: Interval): boolean => a.start < b.end && a.end > b.start;

/** The time each key had within screen, the most first, without keys under NAMED_MIN_MINUTES. */
const ranked = <T extends Interval>(pieces: readonly T[], screen: readonly Interval[], keyOf: (piece: T) => string | null) => {
  const byKey = new Map<string, number>();
  for (const piece of pieces) {
    const key = keyOf(piece);
    if (key === null) continue;
    const ms = totalMs(clip(screen, piece));
    if (ms > 0) byKey.set(key, (byKey.get(key) ?? 0) + ms);
  }
  return [...byKey]
    .filter(([, ms]) => ms >= NAMED_MIN_MINUTES * MINUTE_MS)
    .toSorted(([a, left], [b, right]) => right - left || compareText(a, b))
    .map(([key, ms]) => ({ key, ms }));
};

export type Stretch = Interval & { readonly category: string | null; readonly pieces: readonly TimelinePiece[] };

/** The timeline's pieces as stretches of one area each; pieces holds the area's own time in the stretch. */
export const stretchesOf = (pieces: readonly TimelinePiece[]): Stretch[] => {
  const stretches: Stretch[] = [];
  let index = 0;
  while (index < pieces.length) {
    const first = pieces[index] as TimelinePiece;
    let last = index;
    let end = first.end;
    for (let probe = index + 1; probe < pieces.length; probe += 1) {
      const piece = pieces[probe] as TimelinePiece;
      if (piece.start - end >= SWITCH_GRACE_MINUTES * MINUTE_MS) break;
      if (piece.category === first.category) {
        last = probe;
        end = piece.end;
      }
    }
    const own = pieces.slice(index, last + 1).filter((piece) => piece.category === first.category);
    stretches.push({ start: first.start, end, category: first.category, pieces: own });
    index = last + 1;
  }
  return stretches;
};

/** The threads of the stretch's area the user prompted in it, by the agent's names where it gave them, the first prompted first. */
const promptedIn = (stretch: Stretch, timeline: Timeline, names: ReadonlyMap<string, string>): string[] =>
  timeline.threads.items
    .flatMap((thread) => {
      if (thread.category !== stretch.category) return [];
      const first = thread.prompts.find((prompt) => prompt.at >= stretch.start && prompt.at <= stretch.end);
      return first === undefined ? [] : [{ name: names.get(thread.id) ?? threadTitle(thread), at: first.at }];
    })
    .toSorted((a, b) => a.at - b.at || compareText(a.name, b.name))
    .map((thread) => label(thread.name));

/** A stretch of screen time with one window in front, as the timeline's windows give it, or with none (app, title and thread all null) where no window was recorded. */
export type Segment = Interval & Pick<ScreenWindow, "app" | "title" | "thread">;

/** The screen time in pieces window by window, and the time no window was recorded for as segments without one. */
export const segmentsOf = (pieces: readonly Interval[], windows: readonly ScreenWindow[]): Segment[] => {
  const known = windows.flatMap((window) =>
    pieces.flatMap((piece): Segment[] => {
      const start = Math.max(piece.start, window.start);
      const end = Math.min(piece.end, window.end);
      return end > start ? [{ start, end, app: window.app, title: window.title, thread: window.thread }] : [];
    }),
  );
  const unrecorded = subtract(pieces, known).map((interval): Segment => ({ ...interval, app: null, title: null, thread: null }));
  return [...known, ...unrecorded].toSorted((a, b) => a.start - b.start);
};

/** A separator and the last part of a window's title after it, such as " - Mozilla Thunderbird". */
const TITLE_END = /\s+[-–—|·]\s+([^-–—|·]+)$/u;

/** A window's title without the end that names its app, such as "Inbox" for "Inbox - Mail" in Mail and "Drafts" for "Drafts - Mozilla Thunderbird" in Thunderbird, because a card names the app beside the title; null where nothing else is left. */
export const titleBesideApp = (title: string, app: string | null): string | null => {
  const end = TITLE_END.exec(title);
  const ending = end?.[1]?.trim().toLowerCase() ?? "";
  const own = app?.toLowerCase();
  if (end === null || own === undefined || (ending !== own && !ending.endsWith(` ${own}`))) return title;
  const rest = title.slice(0, end.index).trim();
  return rest === "" ? null : rest;
};

/** What a segment shows, without its time, under a key that two segments of the same window share. */
const frontOf = (segment: Segment, names: ReadonlyMap<string, string>): { readonly key: string; readonly front: Front } => {
  const { app, title, thread } = segment;
  if (app === T3_APP_NAME) {
    if (thread === null) return { key: "thread", front: { kind: "thread" } };
    const name = (thread.id === null ? undefined : names.get(thread.id)) ?? (thread.title.trim() === "" ? "Untitled thread" : thread.title);
    return { key: `thread:${thread.id ?? ""}:${name}`, front: { kind: "thread", name: label(name) } };
  }
  if (app === null && title === null) return { key: "unrecorded", front: { kind: "unrecorded" } };
  const shown = title === null ? null : titleBesideApp(title, app);
  return {
    key: `window:${app ?? ""}:${shown ?? ""}`,
    front: { kind: "window", ...(app === null ? {} : { app: label(app) }), ...(shown === null ? {} : { title: label(shown) }) },
  };
};

/** The name a list of what was in front is sorted by where two had the same time. */
const nameOfFront = (front: Front): string => {
  switch (front.kind) {
    case "window":
      return `${front.app ?? ""} ${front.title ?? ""}`;
    case "thread":
      return front.name ?? "";
    default:
      return "";
  }
};

/**
 * What was in front in segments, in whole seconds, the longest first: every window, thread and stretch without a window, however short, so even a minute made of a few glances says what it was. Of a list longer than Postlude takes, the longest five are named and the rest given as one. A window whose time rounds to no second is left out, and so is a list of nothing but time no window was recorded for, which says no more than the card's minutes, such as on a day whose windows couldn't be read.
 */
export const inFrontOf = (segments: readonly Segment[], names: ReadonlyMap<string, string>): InFront[] => {
  const byKey = new Map<string, { readonly front: Front; readonly segments: Segment[] }>();
  for (const segment of segments) {
    const { key, front } = frontOf(segment, names);
    const entry = byKey.get(key) ?? { front, segments: [] };
    entry.segments.push(segment);
    byKey.set(key, entry);
  }
  const fronts = [...byKey.values()]
    .map(({ front, segments: own }): InFront => ({ ...front, seconds: Math.round(totalMs(own) / 1000) }))
    .filter((front) => front.seconds > 0)
    .toSorted((a, b) => b.seconds - a.seconds || compareText(nameOfFront(a), nameOfFront(b)));
  if (fronts.every((front) => front.kind === "unrecorded")) return [];
  if (fronts.length <= IN_FRONT_PER_LIST) return fronts;
  const rest = fronts.slice(IN_FRONT_PER_LIST - 1);
  return [...fronts.slice(0, IN_FRONT_PER_LIST - 1), { kind: "more", count: rest.length, seconds: rest.reduce((sum, front) => sum + front.seconds, 0) }];
};

const withInFront = (inFront: readonly InFront[]): { readonly inFront?: readonly InFront[] } => (inFront.length === 0 ? {} : { inFront });

const screenMark = (stretch: Stretch, timeline: Timeline, names: ReadonlyMap<string, string>, areaLabel: (category: string) => string): ScreenMark => {
  const screen = stretch.pieces;
  const projects = ranked(stretch.pieces, screen, (piece) => (piece.project === null ? null : projectLabel(piece.project)));
  const threads = promptedIn(stretch, timeline, names);
  return {
    kind: "screen",
    start: toBerlinIso(stretch.start),
    end: toBerlinIso(stretch.end),
    ...(stretch.category === null ? {} : { area: label(areaLabel(stretch.category)) }),
    minutes: roundMinutes(totalMs(screen)),
    ...withInFront(inFrontOf(segmentsOf(screen, timeline.windows), names)),
    ...(projects.length === 0 ? {} : { projects: projects.slice(0, PROJECTS_PER_MARK).map(({ key }) => label(key)) }),
    ...(threads.length === 0 ? {} : { threads: threads.slice(0, THREADS_PER_MARK) }),
    ...(threads.length > THREADS_PER_MARK ? { moreThreads: threads.length - THREADS_PER_MARK } : {}),
  };
};

/** The screen row, with the day's screen time as its total, or null on a day without any. names holds the agent's names for threads, by id. */
export const screenRow = (timeline: Timeline, names: ReadonlyMap<string, string>, areaLabel: (category: string) => string): TimelineRow | null => {
  if (timeline.pieces.length === 0) return null;
  return {
    label: "Screen time",
    total: { minutes: roundMinutes(totalMs(timeline.pieces)) },
    marks: stretchesOf(timeline.pieces).map((stretch) => screenMark(stretch, timeline, names, areaLabel)),
  };
};

/** A row's screen time as stretches joined across gaps shorter than SWITCH_GRACE_MINUTES, each with its minutes on screen and what was in front. The stretches take the row's area. */
export const segmentMarks = (segments: readonly Segment[], names: ReadonlyMap<string, string>): ScreenMark[] =>
  joinGaps(segments, SWITCH_GRACE_MINUTES * MINUTE_MS).map((stretch): ScreenMark => {
    const own = segments.filter((segment) => overlaps(segment, stretch));
    return {
      kind: "screen",
      start: toBerlinIso(stretch.start),
      end: toBerlinIso(stretch.end),
      minutes: roundMinutes(totalMs(own)),
      ...withInFront(inFrontOf(own, names)),
    };
  });
