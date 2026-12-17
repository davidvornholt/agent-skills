// The timeline's rows of tasks: one group per area, and a row in it for each task of the day. A task is what the wrapping agent named from the day's threads and windows, such as "French exam" from a thread about the exam and the windows the user studied in. Each row draws the user's own screen time on the task and, apart from it, what agents did for it: their runs and the user's prompts.
//
// The user's screen time goes to a row window by window: a T3 Code window that shows a thread (areas.ts) to the row of that thread, and any other window to the task the agent gave its name (windowName). Time in an area that no row takes, such as a window in no task or T3 Code with no thread open, goes to the area's last row, "Other", so an area's rows add up to the area's time. Time in no area has no such row, because no heading gives it a total. Each row lists what was in front in it over the day, so a card says what even an Other row's time went to.

import { apportion } from "./areas.ts";
import { compareText } from "./compare.ts";
import { toBerlinIso } from "./day.ts";
import type { Collected } from "./day-report.ts";
import { type Interval, totalMs, union } from "./intervals.ts";
import {
  LABEL_MAX_LENGTH,
  label,
  PULL_REQUESTS_PER_RUN,
  type PullRequestRef,
  type TimelineGroup,
  type TimelineMark,
  type TimelineRow,
} from "./report-document.ts";
import { inFrontOf, type Segment, segmentMarks, segmentsOf } from "./screen-marks.ts";
import { outsideUserDay, projectLabel, type Timeline, type TimelineThread, threadTitle, UNCATEGORISED, withinUserDay } from "./timeline.ts";

/** The threads in no task drawn as rows of their own per area, those with the most prompts and then the most agent time; the rest go to the area's last row. */
export const THREADS_PER_AREA = 5;

/** The row of an area that holds its time and threads no other row takes. */
export const OTHER_ROW = "Other";

/** A task the agent named: an area id, the threads that served it by id, and the user's own windows by their names (windowName). */
export type Task = { readonly name: string; readonly area: string; readonly threads: readonly string[]; readonly windows: readonly string[] };

const iso = (ms: number): string => toBerlinIso(ms);
const span = (interval: Interval) => ({ start: iso(interval.start), end: iso(interval.end) });

export const areaLabel = (collected: Collected, category: string | null): string =>
  category === null ? UNCATEGORISED : (collected.timeline.categoryLabels[category] ?? category);

type Placed = { readonly ref: PullRequestRef; readonly mergedAt: number };

/**
 * A run that landed more pull requests than Postlude takes on one run, drawn as consecutive runs of at most that many, each starting at the merge time of its first pull request. Together they cover the run exactly. A pull request that merged before the run started or after it ended puts its boundary at the run's start or end, which leaves a part with no length, as Postlude allows.
 */
const splitRun = (run: Interval, placed: readonly Placed[]): TimelineMark[] => {
  const ordered = placed.toSorted((a, b) => a.mergedAt - b.mergedAt);
  const chunks = Array.from({ length: Math.ceil(ordered.length / PULL_REQUESTS_PER_RUN) }, (_, index) =>
    ordered.slice(index * PULL_REQUESTS_PER_RUN, (index + 1) * PULL_REQUESTS_PER_RUN),
  );
  let from = run.start;
  return chunks.map((chunk, index): TimelineMark => {
    const next = chunks[index + 1]?.[0];
    const to = next === undefined ? run.end : Math.min(Math.max(next.mergedAt, from), run.end);
    const part = { start: from, end: to };
    from = to;
    return { kind: "run", ...span(part), pullRequests: chunk.map((pr) => pr.ref) };
  });
};

/**
 * The threads' runs, joined where they overlap. Each pull request goes to the run of its own thread that started last by the time it merged, or to the thread's first run when none had, and so to the joined run that holds it; one whose thread didn't run is only in the row of pull requests. A run with more pull requests than Postlude takes is split at merge times.
 */
const runMarks = (threads: readonly TimelineThread[], refs: ReadonlyMap<string, PullRequestRef>): TimelineMark[] => {
  const joined = union(threads.flatMap((thread) => thread.runs));
  const byRun = joined.map((): Placed[] => []);
  for (const thread of threads) {
    const own = thread.runs.toSorted((a, b) => a.start - b.start);
    for (const pr of thread.pullRequests) {
      const ref = refs.get(`${pr.repository}#${pr.number}`);
      if (ref === undefined) continue;
      const run = own.findLast((candidate) => candidate.start <= pr.mergedAt) ?? own[0];
      if (run === undefined) continue;
      byRun[joined.findLastIndex((candidate) => candidate.start <= run.start)]?.push({ ref, mergedAt: pr.mergedAt });
    }
  }
  return joined.flatMap((run, index): TimelineMark[] => {
    const placed = byRun[index] ?? [];
    if (placed.length > PULL_REQUESTS_PER_RUN) return splitRun(run, placed);
    return [{ kind: "run", ...span(run), ...(placed.length === 0 ? {} : { pullRequests: placed.map((pr) => pr.ref) }) }];
  });
};

const threadMarks = (threads: readonly TimelineThread[], refs: ReadonlyMap<string, PullRequestRef>): TimelineMark[] => [
  ...runMarks(threads, refs),
  ...threads
    .flatMap((thread) => thread.prompts)
    .toSorted((a, b) => a.at - b.at)
    .map((prompt): TimelineMark => ({ kind: "prompt", at: iso(prompt.at), ...(prompt.fromPhone ? { fromPhone: true } : {}) })),
];

const firstActivity = (thread: TimelineThread): number => Math.min(...thread.runs.map((run) => run.start), ...thread.prompts.map((prompt) => prompt.at));

/** The names of the threads a row holds, as many as fit in a label, and how many more there are. */
const namesOf = (names: readonly string[]): string => {
  const text = (shown: number) => {
    const rest = names.length - shown;
    return [...names.slice(0, shown), ...(rest > 0 ? [`and ${rest} more`] : [])].join("; ");
  };
  let shown = 0;
  while (shown < names.length && text(shown + 1).length <= LABEL_MAX_LENGTH) shown += 1;
  return label(text(shown));
};

/**
 * The threads as the timeline draws them: their runs and landed pull requests within the user's day, and only those with something left there.
 * A pull request whose run (as runMarks places it) lies wholly outside the user's day stays only in the row of pull requests, so it never moves onto a later run.
 */
const drawnThreads = (timeline: Timeline): TimelineThread[] =>
  timeline.threads.items.flatMap((thread) => {
    const runs = withinUserDay(timeline, thread.runs);
    const own = thread.runs.toSorted((a, b) => a.start - b.start);
    const runDrawn = (mergedAt: number) => {
      const run = own.findLast((candidate) => candidate.start <= mergedAt) ?? own[0];
      return run === undefined || withinUserDay(timeline, [run]).length > 0;
    };
    const pullRequests = thread.pullRequests.filter((pr) => !outsideUserDay(timeline, pr.mergedAt) && runDrawn(pr.mergedAt));
    return runs.length > 0 || thread.prompts.length > 0 ? [{ ...thread, runs, pullRequests }] : [];
  });

/** The area's screen time window by window, and the time no window was recorded for as segments without one. */
const segmentsIn = (timeline: Timeline, category: string | null): Segment[] =>
  segmentsOf(
    timeline.pieces.filter((piece) => piece.category === category),
    timeline.windows,
  );

/** A row before it is drawn: what it is called, its threads, the screen time it takes, and whether it is its group's last row, which takes what no other does. */
type Entry = {
  readonly label: string;
  readonly note?: string;
  readonly threads: readonly TimelineThread[];
  readonly segments: readonly Segment[];
  readonly rest?: true;
};

const startOf = (entry: Entry): number => Math.min(...entry.segments.map((segment) => segment.start), ...entry.threads.map(firstActivity));

/**
 * Each row's screen time in whole minutes. In an area they share out the area's minutes, as the summary rounds them, so they add up to the number beside its heading; in no area each row's is rounded on its own.
 */
const minutesOf = (collected: Collected, category: string | null, entries: readonly Entry[]): number[] => {
  const shares = entries.map((entry) => totalMs(entry.segments));
  const total = collected.dayMetrics.categories.find((area) => area.id === category)?.minutes;
  return total === undefined ? shares.map((ms) => Math.round(ms / 60_000)) : apportion(total, shares);
};

/**
 * One group per area, in the summary's order of areas and with threads in no area last. In an area, each of the agent's tasks is a row, and each other thread one too, up to THREADS_PER_AREA, in the order they started; the area's other time and threads go to a last row. In no area, the threads beyond THREADS_PER_AREA share a last row. A row's total is the user's screen time on it, also when that is zero. It is left out on an area's only row, whose heading already gives the same number, and on every row when the day's screen time couldn't be read. Threads in no area have no heading total, so even their only row shows its own.
 */
export const areaGroups = (
  collected: Collected,
  written: { readonly names: ReadonlyMap<string, string>; readonly tasks: readonly Task[] },
  refs: ReadonlyMap<string, PullRequestRef>,
): TimelineGroup[] => {
  const { timeline } = collected;
  const { names, tasks } = written;
  const drawn = drawnThreads(timeline);
  const byId = new Map(drawn.map((thread) => [thread.id, thread]));
  // A thread the timeline leaves out, such as a wrap, takes no row even in a task: the time the user looked at it goes to its area's other time.
  const shown = new Set(timeline.threads.items.map((thread) => thread.id));
  const taskOfThread = new Map(tasks.flatMap((task, index) => task.threads.flatMap((id): [string, number][] => (shown.has(id) ? [[id, index]] : []))));
  const taskOfWindow = new Map(tasks.flatMap((task, index) => task.windows.map((title): [string, number] => [title, index])));
  const nameOf = (thread: TimelineThread) => names.get(thread.id) ?? threadTitle(thread);
  const order = [...Object.keys(timeline.categoryLabels), null];
  return order.flatMap((category): TimelineGroup[] => {
    const area = areaLabel(collected, category);
    const ranked = drawn
      .filter((thread) => thread.category === category && !taskOfThread.has(thread.id))
      .toSorted((a, b) => b.prompts.length - a.prompts.length || totalMs(b.runs) - totalMs(a.runs) || compareText(a.title, b.title) || compareText(a.id, b.id));
    const own = ranked.slice(0, THREADS_PER_AREA);
    const rest = ranked.slice(THREADS_PER_AREA);
    const inArea = tasks.flatMap((task, index) => (task.area === category ? [index] : []));
    // The key of the row a segment goes to: a task's index, a thread's id, "threads" for a thread of the last row, or "rest" for the area's other time.
    const keyOf = (segment: Segment): number | string => {
      const shown = segment.thread?.id ?? null;
      const name = segment.title ?? segment.app;
      const task = shown === null ? (name === null ? undefined : taskOfWindow.get(name)) : taskOfThread.get(shown);
      if (task !== undefined) return inArea.includes(task) ? task : "rest";
      if (shown !== null && own.some((thread) => thread.id === shown)) return shown;
      return rest.some((thread) => thread.id === shown) ? "threads" : "rest";
    };
    const segments = Map.groupBy(segmentsIn(timeline, category), keyOf);
    const taken = (key: number | string) => segments.get(key) ?? [];
    const entries: Entry[] = [
      ...inArea.map((index): Entry => {
        const task = tasks[index] as Task;
        const threads = task.threads.flatMap((id) => byId.get(id) ?? []);
        const only = threads.length === 1 ? (threads[0] as TimelineThread) : undefined;
        const note =
          only === undefined ? (threads.length === 0 ? undefined : namesOf(threads.map(nameOf))) : `${threadTitle(only)} · ${projectLabel(only.project)}`;
        return { label: task.name, ...(note === undefined ? {} : { note: label(note) }), threads, segments: taken(index) };
      }),
      ...own.map((thread): Entry => {
        const name = names.get(thread.id);
        const project = projectLabel(thread.project);
        return {
          label: label(name ?? threadTitle(thread)),
          note: label(name === undefined ? project : `${threadTitle(thread)} · ${project}`),
          threads: [thread],
          segments: taken(thread.id),
        };
      }),
    ]
      .filter((entry) => entry.threads.length > 0 || entry.segments.length > 0)
      .toSorted((a, b) => startOf(a) - startOf(b) || compareText(a.label, b.label));
    // Time in no area that no thread's row takes has no row, because no heading gives it a total.
    const others = [...taken("threads"), ...(category === null ? [] : taken("rest"))];
    if (rest.length > 0 || others.length > 0) {
      const named = category === null ? (rest.length === 1 ? "One other thread" : `${rest.length} other threads`) : OTHER_ROW;
      entries.push({ label: named, ...(rest.length === 0 ? {} : { note: namesOf(rest.map(nameOf)) }), threads: rest, segments: others, rest: true });
    }
    const minutes = minutesOf(collected, category, entries);
    const colour = category === null ? {} : { area: label(area) };
    const totalled = timeline.status !== "missing" && (category === null || entries.length > 1);
    const rows = entries.map((entry, index): TimelineRow => {
      const inFront = inFrontOf(entry.segments, names);
      return {
        label: entry.label,
        ...(entry.note === undefined ? {} : { note: entry.note }),
        ...colour,
        ...(totalled ? { total: { minutes: minutes[index] as number } } : {}),
        ...(entry.rest === undefined ? {} : { rest: entry.rest }),
        ...(inFront.length === 0 ? {} : { inFront }),
        marks: [...segmentMarks(entry.segments, names), ...threadMarks(entry.threads, refs)],
      };
    });
    return rows.length === 0 ? [] : [{ title: label(area), rows }];
  });
};
