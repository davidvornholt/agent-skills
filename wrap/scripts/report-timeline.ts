// The report's timeline block, built from the collected timeline. Every mark is a value that Postlude lays out and explains on hover, and a mark holds only what its card says. A card may name a mail's subject and the titles of the user's own windows, but never a word of a prompt or a conversation.

import { compareText } from "./compare.ts";
import { toBerlinIso } from "./day.ts";
import type { Collected } from "./day-report.ts";
import { type Interval, totalMs, union } from "./intervals.ts";
import { cardSummary } from "./pr-summary.ts";
import {
  LABEL_MAX_LENGTH,
  label,
  MARKS_PER_ROW,
  PULL_REQUESTS_PER_RUN,
  type PullRequestRef,
  repositoryName,
  type TimelineBlock,
  type TimelineGroup,
  type TimelineMark,
  type TimelineRow,
} from "./report-document.ts";
import { screenRow } from "./screen-marks.ts";
import { outsideUserDay, projectLabel, type Timeline, type TimelineThread, threadTitle, UNCATEGORISED, withinUserDay } from "./timeline.ts";

/** The threads outside the agent's lines of work drawn as rows of their own per area, those with the most prompts and then the most agent time; the rest share one row. */
export const THREADS_PER_AREA = 5;

/** A line of work the agent named: threads that served one goal, drawn as one row under their area. area is an area id, or null for threads in none. */
export type Line = { readonly name: string; readonly area: string | null; readonly threads: readonly string[] };

/** A moment the agent picked to mark on the timeline, with a short label. */
export type KeyMoment = { readonly at: number; readonly label: string };

/** What the agent wrote that the timeline shows: the parts' titles in order, its names for threads by id, its lines of work, and its moments. */
export type Written = {
  readonly titles: readonly string[];
  readonly names: ReadonlyMap<string, string>;
  readonly lines: readonly Line[];
  readonly moments: readonly KeyMoment[];
};

const iso = (ms: number): string => toBerlinIso(ms);
const span = (interval: Interval) => ({ start: iso(interval.start), end: iso(interval.end) });

const areaLabel = (collected: Collected, category: string | null): string =>
  category === null ? UNCATEGORISED : (collected.timeline.categoryLabels[category] ?? category);

const pullRequestRef = (pr: Collected["reportInputs"]["landedPrs"]["items"][number]): PullRequestRef => ({
  repository: repositoryName(pr),
  number: pr.number,
  title: label(pr.title),
});

const eventGroup = (collected: Collected): TimelineGroup => {
  const { appointments, landedPrs } = collected.reportInputs;
  const rows: TimelineRow[] = [];
  const timed = appointments.items.flatMap((event): TimelineMark[] =>
    event.start === null || event.end === null
      ? []
      : [{ kind: "appointment", ...span({ start: Date.parse(event.start), end: Date.parse(event.end) }), title: label(event.title) }],
  );
  if (timed.length > 0) rows.push({ label: "Appointments", marks: timed });
  const drawnPrs = landedPrs.items.filter((pr) => !outsideUserDay(collected.timeline, Date.parse(pr.mergedAt)));
  if (drawnPrs.length > 0) {
    rows.push({
      label: "Pull requests",
      marks: drawnPrs.map(
        (pr): TimelineMark => ({
          kind: "pullRequest",
          at: iso(Date.parse(pr.mergedAt)),
          ...pullRequestRef(pr),
          ...(pr.summary === null ? {} : { summary: cardSummary(pr.summary) }),
        }),
      ),
    });
  }
  const mail = collected.timeline.sentMail.items;
  if (mail.length > 0)
    rows.push({
      label: "Sent mail",
      marks: mail.map(
        ({ at, mailbox, subject }): TimelineMark => ({
          kind: "mail",
          at: iso(at),
          mailbox: label(mailbox),
          ...(subject.trim() === "" ? {} : { subject: label(subject.trim()) }),
        }),
      ),
    });
  return { title: "Appointments, pull requests and mail", rows };
};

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

/** The names of the threads a shared row holds, as many as fit in a label, and how many more there are. */
const namesOf = (names: readonly string[]): string => {
  const text = (shown: number) => {
    const rest = names.length - shown;
    return [...names.slice(0, shown), ...(rest > 0 ? [`and ${rest} more`] : [])].join("; ");
  };
  let shown = 0;
  while (shown < names.length && text(shown + 1).length <= LABEL_MAX_LENGTH) shown += 1;
  return label(text(shown));
};

/** A row of threads: one of the agent's lines of work, or a thread outside them, with the agent's name for it where it gave one and the T3 title in its note, so the thread can still be found in T3 Code. */
type ThreadRow = { readonly name: string | undefined; readonly threads: readonly TimelineThread[] };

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

/**
 * One group per area, in the summary's order of areas and with threads in no area last, so a thread sits under the area its screen time went to. Each of the agent's lines of work is a row, and each other thread one too, up to THREADS_PER_AREA per area, in the order they started; the rest share a last row.
 */

const lineGroups = (collected: Collected, written: Written): TimelineGroup[] => {
  const refs = new Map(collected.reportInputs.landedPrs.items.map((pr) => [`${pr.repository}#${pr.number}`, pullRequestRef(pr)]));
  const { names, lines } = written;
  const drawn = drawnThreads(collected.timeline);
  const threads = new Map(drawn.map((thread) => [thread.id, thread]));
  const inLine = new Set(lines.flatMap((line) => line.threads));
  const nameOf = (thread: TimelineThread) => names.get(thread.id) ?? threadTitle(thread);
  const order = [...Object.keys(collected.timeline.categoryLabels), null];
  return order.flatMap((category): TimelineGroup[] => {
    const area = areaLabel(collected, category);
    const colour = category === null ? {} : { area: label(area) };
    const ranked = drawn
      .filter((thread) => thread.category === category && !inLine.has(thread.id))
      .toSorted((a, b) => b.prompts.length - a.prompts.length || totalMs(b.runs) - totalMs(a.runs) || compareText(a.title, b.title) || compareText(a.id, b.id));
    const rest = ranked.slice(THREADS_PER_AREA);
    const entries: ThreadRow[] = [
      ...lines.filter((line) => line.area === category).map((line) => ({ name: line.name, threads: line.threads.flatMap((id) => threads.get(id) ?? []) })),
      ...ranked.slice(0, THREADS_PER_AREA).map((thread) => ({ name: names.get(thread.id), threads: [thread] })),
    ].filter((entry) => entry.threads.length > 0);
    const start = (entry: ThreadRow) => Math.min(...entry.threads.map(firstActivity));
    const rows = entries
      .toSorted((a, b) => start(a) - start(b) || compareText(a.threads[0]?.id ?? "", b.threads[0]?.id ?? ""))
      .map(({ name, threads: own }): TimelineRow => {
        const only = own.length === 1 ? (own[0] as TimelineThread) : undefined;
        const title = only === undefined ? undefined : threadTitle(only);
        const project = only === undefined ? undefined : projectLabel(only.project);
        return {
          label: label(name ?? title ?? ""),
          note: only === undefined ? namesOf(own.map(nameOf)) : label(name === undefined ? (project ?? "") : `${title} · ${project}`),
          ...colour,
          marks: threadMarks(own, refs),
        };
      });
    if (rest.length > 0) {
      rows.push({
        label: rest.length === 1 ? "One other thread" : `${rest.length} other threads`,
        note: namesOf(rest.map(nameOf)),
        ...colour,
        marks: threadMarks(rest, refs),
      });
    }
    return rows.length === 0 ? [] : [{ title: label(area), rows }];
  });
};

const markTime = (mark: TimelineMark): number => Date.parse("at" in mark ? mark.at : mark.start);

/** A row with more marks than Postlude takes on one row, drawn as consecutive rows of at most that many, the earliest marks first, numbered in their labels. Each keeps the note, and only the first the total, which is the whole row's. */
const fitRow = (row: TimelineRow): TimelineRow[] => {
  if (row.marks.length <= MARKS_PER_ROW) return [row];
  const { total, ...shared } = row;
  const ordered = row.marks.toSorted((a, b) => markTime(a) - markTime(b));
  const count = Math.ceil(ordered.length / MARKS_PER_ROW);
  return Array.from({ length: count }, (_, index): TimelineRow => {
    const suffix = ` (${index + 1} of ${count})`;
    return {
      ...shared,
      label: `${label(row.label, LABEL_MAX_LENGTH - suffix.length)}${suffix}`,
      ...(index === 0 && total !== undefined ? { total } : {}),
      marks: ordered.slice(index * MARKS_PER_ROW, (index + 1) * MARKS_PER_ROW),
    };
  });
};

const notesOf = (collected: Collected): string[] =>
  [
    collected.timeline.status === "partial"
      ? "Some computers' activity wasn't fully read, so some screen time may be missing."
      : collected.timeline.status === "missing"
        ? "Screen activity was not available."
        : null,
    collected.timeline.threads.status === "missing" ? "T3 Code was not available, so its threads are missing." : null,
    collected.timeline.sentMail.status === "partial" ? "Some mailboxes could not be read in full, so some sent mail may be missing." : null,
  ].filter((line) => line !== null);

/** The day's timeline, under its heading, with what the agent wrote for it. */
export const timelineBlock = (collected: Collected, heading: string, written: Written): TimelineBlock => {
  const labelOf = (category: string) => areaLabel(collected, category);
  const parts: TimelineRow = {
    label: "Parts",
    marks: collected.reportInputs.parts.map((part, index): TimelineMark => {
      const title = written.titles[index];
      return { kind: "part", start: part.start, end: part.end, number: index + 1, ...(title === undefined ? {} : { title }) };
    }),
  };
  const moments: TimelineRow = {
    label: "Moments",
    marks: written.moments.map((moment): TimelineMark => ({ kind: "moment", at: iso(moment.at), label: label(moment.label) })),
  };
  const day = [parts, moments, screenRow(collected.timeline, written.names, labelOf)].filter((row): row is TimelineRow => row !== null && row.marks.length > 0);
  const groups = [{ title: "The day", rows: day }, eventGroup(collected), ...lineGroups(collected, written)]
    .filter((group) => group.rows.length > 0)
    .map((group) => ({ ...group, rows: group.rows.flatMap(fitRow) }));
  // Every area, also those without time today, so each keeps its colour from day to day; only a timeline that names one needs them.
  const named = groups.some((group) => group.rows.some((entry) => entry.area !== undefined || entry.marks.some((mark) => "area" in mark)));
  const areas = named ? Object.values(collected.timeline.categoryLabels).map((area) => label(area)) : [];
  const notes = notesOf(collected);
  return { kind: "timeline", heading, ...(areas.length === 0 ? {} : { areas }), groups, ...(notes.length === 0 ? {} : { notes }) };
};
