// The report's timeline block, built from the collected timeline. Every mark is a value that Postlude lays out and explains on hover, and a mark holds only what its card says. A card may name a mail's subject and the titles of the user's own windows, but never a word of a prompt or a conversation.

import { toBerlinIso } from "./day.ts";
import type { Collected } from "./day-report.ts";
import type { Interval } from "./intervals.ts";
import { cardSummary } from "./pr-summary.ts";
import {
  LABEL_MAX_LENGTH,
  label,
  MARKS_PER_ROW,
  type PullRequestRef,
  repositoryName,
  type TimelineBlock,
  type TimelineGroup,
  type TimelineMark,
  type TimelineRow,
} from "./report-document.ts";
import { screenRow } from "./screen-marks.ts";
import { areaGroups, areaLabel, type Task } from "./task-rows.ts";
import { outsideUserDay } from "./timeline.ts";

/** A moment the agent picked to mark on the timeline, with a short label. */
export type KeyMoment = { readonly at: number; readonly label: string };

/** What the agent wrote that the timeline shows: the parts' titles in order, its names for threads by id, its tasks, and its moments. */
export type Written = {
  readonly titles: readonly string[];
  readonly names: ReadonlyMap<string, string>;
  readonly tasks: readonly Task[];
  readonly moments: readonly KeyMoment[];
};

const iso = (ms: number): string => toBerlinIso(ms);
const span = (interval: Interval) => ({ start: iso(interval.start), end: iso(interval.end) });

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
  const refs = new Map(collected.reportInputs.landedPrs.items.map((pr) => [`${pr.repository}#${pr.number}`, pullRequestRef(pr)]));
  const groups = [{ title: "The day", rows: day }, eventGroup(collected), ...areaGroups(collected, written, refs)]
    .filter((group) => group.rows.length > 0)
    .map((group) => ({ ...group, rows: group.rows.flatMap(fitRow) }));
  // Every area, also those without time today, so each keeps its colour from day to day; only a timeline that names one needs them.
  const named = groups.some((group) => group.rows.some((entry) => entry.area !== undefined || entry.marks.some((mark) => "area" in mark)));
  const areas = named ? Object.values(collected.timeline.categoryLabels).map((area) => label(area)) : [];
  const notes = notesOf(collected);
  return { kind: "timeline", heading, ...(areas.length === 0 ? {} : { areas }), groups, ...(notes.length === 0 ? {} : { notes }) };
};
