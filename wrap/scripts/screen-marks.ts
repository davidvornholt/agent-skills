// The user's screen time as the timeline draws it: the screen row, which draws the whole day's as stretches, each in one area and coloured by it, and the screen time of each task's row (task-rows.ts), with what each stretch's card says.
//
// A stretch starts at a piece of the timeline and takes in each later piece of the same area that starts less than SWITCH_GRACE_MINUTES after the stretch's current end, with whatever lies between: switches too short to draw. Time in no area makes stretches the same way, so the stretches never overlap and show the day in the order it went.

import { compareText } from "./compare.ts";
import { toBerlinIso } from "./day.ts";
import { clip, type Interval, joinGaps, totalMs } from "./intervals.ts";
import type { TimelinePiece } from "./metrics.ts";
import { label, type ScreenMark, type TimelineRow } from "./report-document.ts";
import { projectLabel, type Timeline, threadTitle } from "./timeline.ts";

/** A stretch passes over a switch away shorter than this. */
export const SWITCH_GRACE_MINUTES = 2;
/** What a stretch's card names, those with the most time first, and the least time an app or window needs in the stretch to be named. */
export const APPS_PER_MARK = 5;
export const WINDOWS_PER_MARK = 3;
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

const screenMark = (stretch: Stretch, timeline: Timeline, names: ReadonlyMap<string, string>, areaLabel: (category: string) => string): ScreenMark => {
  const screen = stretch.pieces;
  const inStretch = timeline.windows.filter((window) => overlaps(window, stretch));
  const apps = ranked(inStretch, screen, (window) => window.app).slice(0, APPS_PER_MARK);
  const windows = ranked(inStretch, screen, (window) => window.title).slice(0, WINDOWS_PER_MARK);
  const projects = ranked(stretch.pieces, screen, (piece) => (piece.project === null ? null : projectLabel(piece.project)));
  const threads = promptedIn(stretch, timeline, names);
  return {
    kind: "screen",
    start: toBerlinIso(stretch.start),
    end: toBerlinIso(stretch.end),
    ...(stretch.category === null ? {} : { area: label(areaLabel(stretch.category)) }),
    minutes: roundMinutes(totalMs(screen)),
    ...(apps.length === 0 ? {} : { apps: apps.map(({ key, ms }) => ({ name: label(key), minutes: roundMinutes(ms) })) }),
    ...(projects.length === 0 ? {} : { projects: projects.slice(0, PROJECTS_PER_MARK).map(({ key }) => label(key)) }),
    ...(threads.length === 0 ? {} : { threads: threads.slice(0, THREADS_PER_MARK) }),
    ...(threads.length > THREADS_PER_MARK ? { moreThreads: threads.length - THREADS_PER_MARK } : {}),
    ...(windows.length === 0 ? {} : { windows: windows.map(({ key }) => label(key)) }),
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

/** A stretch of screen time with one window in front: its app and the title of the user's own window, as the timeline's windows give them, or neither where no window is known. */
export type Segment = Interval & { readonly app: string | null; readonly title: string | null };

/** A row's screen time as stretches joined across gaps shorter than SWITCH_GRACE_MINUTES, each with its minutes on screen, apps and window titles. The stretches take the row's area. */
export const segmentMarks = (segments: readonly Segment[]): ScreenMark[] =>
  joinGaps(segments, SWITCH_GRACE_MINUTES * MINUTE_MS).map((stretch): ScreenMark => {
    const own = segments.filter((segment) => overlaps(segment, stretch));
    const apps = ranked(own, own, (segment) => segment.app).slice(0, APPS_PER_MARK);
    const windows = ranked(own, own, (segment) => segment.title).slice(0, WINDOWS_PER_MARK);
    return {
      kind: "screen",
      start: toBerlinIso(stretch.start),
      end: toBerlinIso(stretch.end),
      minutes: roundMinutes(totalMs(own)),
      ...(apps.length === 0 ? {} : { apps: apps.map(({ key, ms }) => ({ name: label(key), minutes: roundMinutes(ms) })) }),
      ...(windows.length === 0 ? {} : { windows: windows.map(({ key }) => label(key)) }),
    };
  });
