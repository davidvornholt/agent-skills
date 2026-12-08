// The day's timeline and its parts. compose builds the report's timeline from it, and the agent writes a title and a few lines per part.
//
// A part starts as a stretch of the user's screen time: the timeline's pieces joined across gaps shorter than PART_GAP_MINUTES. A stretch with less than PART_MIN_MINUTES of screen time joins the stretch before it, or the one after it when it comes first, so a short check at night doesn't need lines of its own. Things that happened, such as a landed pull request, a prompt or an agent's run, belong to the part whose bound holds them: from the start of its stretch to the start of the next one, the first part from the start of the journal day, and the last part to its end. A part's printed time range covers its screen time and everything placed in it, so it can begin before its stretch and end after it, except what agents did outside the user's day (`Timeline.userDay`).

import { areaWithin, type Corrections, isT3Window, NO_CORRECTIONS, namedThreadTitle, shownThread, threadArea } from "./areas.ts";
import { compareText } from "./compare.ts";
import { type DayWindow, toBerlinClock, toBerlinIso } from "./day.ts";
import { clip, type Interval, joinGaps, subtract, totalMinutes, totalMs, union } from "./intervals.ts";
import { parseSummary, type Summary, type TimelinePiece, type WindowPiece } from "./metrics.ts";
import type { ListStatus } from "./report-inputs.ts";
import type { Sources, T3DayThread } from "./sources.ts";

export const PART_GAP_MINUTES = 30;
export const PART_MIN_MINUTES = 10;
/** The threads listed per part, those with the most prompts and then the most agent time first. */
export const PART_THREADS = 12;
/** The windows listed per part, those in front longest first, and the least time a window needs in a part to be listed. */
export const PART_WINDOWS = 12;
export const PART_WINDOW_MIN_MINUTES = 2;
/** The windows listed for the wrapping agent to put in tasks, those in front longest first, and the least time one needs on the day to be listed. */
export const DAY_WINDOWS = 200;
export const DAY_WINDOW_MIN_MINUTES = 1;

const REDACTED = "<redacted>";

export const UNCATEGORISED = "Not categorised";

export type Prompt = { readonly at: number; readonly fromPhone: boolean };

/**
 * A T3 Code thread the user prompted or an agent ran in, with its subagents folded in.
 * Two kinds of thread would take a row every day and say nothing about the day, so they count only where they do: a thread a repeating scheduled task started, such as a daily news digest, only on days the user prompted in it, and a thread that wraps a day never. The digest's run before the user's day starts would also stretch the timeline's axis. Their conversations stay, for the wrapping agent to mention.
 */
export type TimelineThread = {
  readonly id: string;
  readonly title: string;
  readonly project: string;
  /** The thread's area: its task's, else the summary category that files its project; null when neither does. */
  readonly category: string | null;
  /** When at least one agent of the thread was running. */
  readonly runs: readonly Interval[];
  readonly prompts: readonly Prompt[];
  /** The pull requests T3 Code links to the thread that merged within the journal day. repository is "owner/name". */
  readonly pullRequests: readonly { readonly repository: string; readonly number: number; readonly mergedAt: number }[];
};

/** The thread a T3 Code window shows: the day's thread it shows (areas.ts), by id and T3 title, or, where its title names a thread that isn't one of the day's or several, only the title it names. */
export type ShownThreadRef = { readonly id: string | null; readonly title: string };

/** A stretch in which a window was in front: its app, by the name people say, or null where the summary couldn't name it, its title where it is one of the user's own windows, not T3 Code's, and for a T3 Code window, whose app is always T3_APP_NAME, the thread it shows, or null where its title names none. */
export type ScreenWindow = Interval & { readonly app: string | null; readonly title: string | null; readonly thread: ShownThreadRef | null };

export const T3_APP_NAME = "T3 Code";

/** A sent mail. The report's timeline shows its subject on hover. */
export type SentMail = { readonly at: number; readonly mailbox: string; readonly subject: string };

/** What the report's timeline is built from; the agent doesn't need to read it. Times are epoch milliseconds, clipped to the journal day. */
export type Timeline = {
  readonly status: ListStatus;
  readonly pieces: readonly TimelinePiece[];
  readonly paused: readonly Interval[];
  readonly categoryLabels: Readonly<Record<string, string>>;
  /** The windows in front, leaving out redacted ones. */
  readonly windows: readonly ScreenWindow[];
  readonly threads: { readonly status: ListStatus; readonly items: readonly TimelineThread[] };
  /** From the mailboxes that could be read, the earliest first. */
  readonly sentMail: { readonly status: ListStatus; readonly items: readonly SentMail[] };
  /**
   * From the user's first screen time, prompt or sent mail in the journal day to their last; null when there is none.
   * What agents did outside it, such as the night shift's runs and the pull requests they landed while the user slept, isn't drawn on the timeline and doesn't widen a part's range, because it would stretch the timeline's axis to the ends of the journal day. The figures still count it.
   */
  readonly userDay: Interval | null;
};

/** Whether an instant lies outside the user's day. */
export const outsideUserDay = (timeline: Timeline, ms: number): boolean =>
  timeline.userDay !== null && (ms < timeline.userDay.start || ms > timeline.userDay.end);

/** The parts of the intervals within the user's day, or all of them on a day without screen time, prompts or sent mail. */
export const withinUserDay = (timeline: Timeline, intervals: readonly Interval[]): Interval[] =>
  timeline.userDay === null ? [...intervals] : clip(intervals, timeline.userDay);

export type DayPart = {
  readonly start: string;
  readonly end: string;
  /** start and end as clock times, such as "09:10–11:45". */
  readonly clock: string;
  readonly screenMinutes: number;
  /** Of screenMinutes, the time with T3 Code in front. */
  readonly t3Minutes: number;
  /** The time at least one agent ran while the user had no screen time, leaving out the time the activity log was paused. */
  readonly agentsAloneMinutes: number;
  /** The time the user paused the activity log on every host. It is neither screen time nor time away. */
  readonly pausedMinutes: number;
  readonly areas: readonly { readonly label: string; readonly minutes: number }[];
  readonly projects: readonly { readonly project: string; readonly screenMinutes: number; readonly agentMinutes: number }[];
  /** area is an area id, or null for a thread in none. */
  readonly threads: readonly {
    readonly id: string;
    readonly title: string;
    readonly project: string;
    readonly area: string | null;
    readonly prompts: number;
    readonly agentMinutes: number;
  }[];
  /** The user's own windows, without T3 Code's and redacted ones, with the area most of their time went to. title is null for a Windows program. */
  readonly windows: readonly { readonly app: string | null; readonly title: string | null; readonly area: string | null; readonly minutes: number }[];
};

/** A thread's T3 title, or a stand-in for a thread without one or with only white space, which the report can't show. */
export const threadTitle = (thread: { readonly title: string }): string => (thread.title.trim() === "" ? "Untitled thread" : thread.title);

/** A T3 project's name in the report: the last folder of its path. */
export const projectLabel = (project: string): string => project.split("/").filter(Boolean).at(-1) ?? project;

const windowInterval = (window: DayWindow): Interval => ({ start: window.startMs, end: window.endMs });

const clipped = <T extends Interval>(items: readonly T[], window: Interval): T[] =>
  items.flatMap((item) => clip([item], window).map((interval) => ({ ...item, ...interval })));

const minutes = (ms: number): number => Math.round(ms / 60_000);

const inDay = (ms: number, day: Interval): boolean => ms >= day.start && ms < day.end;

/** The activity summary, or null when it is unusable or no host was read. */
const usableSummary = (window: DayWindow, sources: Sources): Summary | null => {
  if (!sources.summary.ok) return null;
  try {
    const summary = parseSummary(sources.summary.value, window.day);
    return summary.hosts.every((host) => host.status === "missing") ? null : summary;
  } catch {
    return null;
  }
};

/** The summary's windows within the journal day, with app ids as the summary has them, for the parts. */
export const dayWindows = (window: DayWindow, sources: Sources): WindowPiece[] =>
  clipped(usableSummary(window, sources)?.windows ?? [], windowInterval(window));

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

const ownWindow = (piece: WindowPiece): boolean =>
  (piece.app !== null || piece.title !== null) && piece.app !== REDACTED && piece.title !== REDACTED && !isT3Window(piece);

/** The titles of the user's own windows on the day, which the wrapping agent may move to another area. */
export const ownTitles = (window: DayWindow, sources: Sources): Set<string> =>
  new Set(dayWindows(window, sources).flatMap((piece) => (piece.title !== null && ownWindow(piece) ? [piece.title] : [])));

/** Text that names something, or null for none or only white space, which the report can't show. */
const named = (text: string | null): string | null => (text === null || text.trim() === "" ? null : text);

const shownThreadRef = (piece: WindowPiece, threads: readonly T3DayThread[]): ShownThreadRef | null => {
  const shown = shownThread(piece, threads);
  if (shown !== undefined) return { id: shown.id, title: shown.title };
  const title = named(namedThreadTitle(piece));
  return title === null ? null : { id: null, title };
};

const screenWindows = (windows: readonly WindowPiece[], sources: Sources): ScreenWindow[] => {
  const threads = sources.t3.ok ? sources.t3.value.dayThreads : [];
  return windows.flatMap((piece): ScreenWindow[] => {
    const app = named(piece.app);
    const title = named(piece.title);
    if ((app === null && title === null) || app === REDACTED || title === REDACTED) return [];
    const interval = { start: piece.start, end: piece.end };
    if (isT3Window(piece)) return [{ ...interval, app: T3_APP_NAME, title: null, thread: shownThreadRef(piece, threads) }];
    return [{ ...interval, app: app === null ? null : appName(app), title, thread: null }];
  });
};

const dayThreads = (window: DayWindow, sources: Sources, summary: Summary | null, corrections: Corrections): Timeline["threads"] => {
  if (!sources.t3.ok) return { status: "missing", items: [] };
  const day = windowInterval(window);
  const { dayThreads: threads, runs, prompts } = sources.t3.value;
  const items = threads.flatMap((thread): TimelineThread[] => {
    if (thread.wraps) return [];
    const item = {
      id: thread.id,
      title: thread.title,
      project: thread.project,
      category: threadArea(thread, summary?.categories ?? [], corrections),
      runs: union(
        clip(
          runs.filter((run) => run.threadId === thread.id).map((run) => ({ start: Date.parse(run.start), end: Date.parse(run.end) })),
          day,
        ),
      ),
      prompts: prompts
        .filter((prompt) => prompt.threadId === thread.id)
        .map((prompt) => ({ at: Date.parse(prompt.at), fromPhone: prompt.fromPhone }))
        .filter((prompt) => inDay(prompt.at, day))
        .toSorted((a, b) => a.at - b.at),
      pullRequests: thread.pullRequests
        .flatMap(({ repository, number, mergedAt }) => (mergedAt === null ? [] : [{ repository, number, mergedAt: Date.parse(mergedAt) }]))
        .filter((pr) => inDay(pr.mergedAt, day))
        .toSorted((a, b) => a.mergedAt - b.mergedAt || compareText(a.repository, b.repository) || a.number - b.number),
    };
    return item.prompts.length > 0 || (item.runs.length > 0 && !thread.startedByRepeatingTask) ? [item] : [];
  });
  return { status: "complete", items };
};

/** The mail sent within the journal day from the mailboxes that could be read, the earliest first. */
export const sentMails = (window: DayWindow, sources: Sources): Timeline["sentMail"] => {
  if (!sources.mail.ok) return { status: "missing", items: [] };
  const day = windowInterval(window);
  const read = sources.mail.value.flatMap(({ mailbox, reading }) => (reading.ok ? [{ mailbox, ...reading.value }] : []));
  const items = read
    .flatMap(({ mailbox, sent }) => sent.map((mail) => ({ mailbox, at: Date.parse(mail.at), subject: mail.subject })))
    .filter((mail) => inDay(mail.at, day))
    .toSorted((a, b) => a.at - b.at || compareText(a.mailbox, b.mailbox));
  const status =
    read.length === 0 ? "missing" : read.length < sources.mail.value.length || read.some((mailbox) => mailbox.limitReached) ? "partial" : "complete";
  return { status, items };
};

/** The day's timeline. corrections holds the areas of the wrapping agent's tasks; collect has already moved the summary's window time to them. */
export const buildTimeline = (window: DayWindow, sources: Sources, corrections: Corrections = NO_CORRECTIONS): Timeline => {
  const day = windowInterval(window);
  const summary = usableSummary(window, sources);
  const threads = dayThreads(window, sources, summary, corrections);
  const mail = sentMails(window, sources);
  const pieces = summary === null ? [] : clipped(summary.timeline, day);
  // Every prompt counts, also those in threads the timeline leaves out, such as a wrap.
  const prompts = sources.t3.ok ? sources.t3.value.prompts.map((prompt) => Date.parse(prompt.at)).filter((at) => inDay(at, day)) : [];
  const user = [...pieces, ...[...prompts, ...mail.items.map((sent) => sent.at)].map((at) => ({ start: at, end: at }))];
  const userDay = user.length === 0 ? null : { start: Math.min(...user.map((entry) => entry.start)), end: Math.max(...user.map((entry) => entry.end)) };
  if (summary === null) return { status: "missing", pieces, paused: [], categoryLabels: {}, windows: [], threads, sentMail: mail, userDay };
  return {
    status: summary.hosts.every((host) => host.status === "complete") ? "complete" : "partial",
    pieces,
    paused: clip(summary.pausedIntervals, day),
    categoryLabels: Object.fromEntries(summary.categories.map((category) => [category.id, category.label])),
    windows: screenWindows(clipped(summary.windows, day), sources),
    threads,
    sentMail: mail,
    userDay,
  };
};

const stretches = (pieces: readonly TimelinePiece[]): Interval[] => {
  const joined = joinGaps(pieces, PART_GAP_MINUTES * 60_000);
  // Unrounded, so a stretch of nine and a half minutes doesn't count as ten.
  const short = (stretch: Interval) => totalMs(clip(pieces, stretch)) < PART_MIN_MINUTES * 60_000;
  const kept: Interval[] = [];
  for (const stretch of joined) {
    const last = kept.at(-1);
    if (last && short(stretch)) kept[kept.length - 1] = { start: last.start, end: stretch.end };
    else if (last && short(last)) kept[kept.length - 1] = { start: last.start, end: stretch.end };
    else kept.push(stretch);
  }
  return kept;
};

/** Where things that happened at a time belong: part i covers bounds[i]. There is one bound per part. */
export type PartBounds = readonly Interval[];

export const partBounds = (window: DayWindow, timeline: Timeline): PartBounds => {
  const found = stretches(timeline.pieces);
  return found.map((stretch, index) => ({
    start: index === 0 ? window.startMs : stretch.start,
    end: found[index + 1]?.start ?? window.endMs,
  }));
};

/** The index of the part an instant belongs to, or null when the day has no parts or the instant lies outside it. */
export const partAt = (bounds: PartBounds, ms: number): number | null => {
  const index = bounds.findIndex((bound) => ms >= bound.start && ms < bound.end);
  return index === -1 ? null : index;
};

const byMinutes = <T extends { readonly minutes: number; readonly label: string }>(a: T, b: T): number =>
  b.minutes - a.minutes || compareText(a.label, b.label);

/** When something placed in a part happened: an instant, with start equal to end, or an appointment. byAgents marks what agents may have done on their own, such as landing a pull request. */
export type Moment = Interval & { readonly part: number | null; readonly byAgents: boolean };

/** The screen time with T3 Code in front, and the time an agent ran while the user had no screen time, outside the pauses. */
export const splitTime = (pieces: readonly Interval[], paused: readonly Interval[], windows: readonly WindowPiece[], runs: readonly Interval[]) => {
  const t3 = windows.filter(isT3Window);
  return {
    t3Minutes: totalMinutes(subtract(pieces, subtract(pieces, t3))),
    agentsAloneMinutes: totalMinutes(subtract(runs, [...pieces, ...paused])),
  };
};

export type ListedWindow = { readonly app: string | null; readonly title: string; readonly area: string | null; readonly minutes: number };

/** The user's own windows with a title, by the time they were in front on the day, with the area most of it went to. */
export const listedWindows = (windows: readonly WindowPiece[], pieces: readonly TimelinePiece[]): ListedWindow[] => {
  const byWindow = new Map<string, { app: string | null; title: string; intervals: Interval[] }>();
  for (const piece of windows) {
    if (piece.title === null || !ownWindow(piece)) continue;
    const key = JSON.stringify([piece.app, piece.title]);
    const entry = byWindow.get(key) ?? { app: piece.app, title: piece.title, intervals: [] };
    byWindow.set(key, entry);
    entry.intervals.push(piece);
  }
  return [...byWindow.values()]
    .map((entry) => ({ ...entry, ms: totalMs(entry.intervals) }))
    .filter((entry) => entry.ms >= DAY_WINDOW_MIN_MINUTES * 60_000)
    .toSorted((a, b) => b.ms - a.ms || compareText(a.app ?? "", b.app ?? "") || compareText(a.title, b.title))
    .slice(0, DAY_WINDOWS)
    .map(({ app, title, intervals, ms }) => ({ app, title, area: areaWithin(pieces, intervals), minutes: minutes(ms) }));
};

const partWindows = (windows: readonly WindowPiece[], pieces: readonly TimelinePiece[], bound: Interval): DayPart["windows"] => {
  const byWindow = new Map<string, { app: string | null; title: string | null; intervals: Interval[] }>();
  for (const piece of clipped(windows.filter(ownWindow), bound)) {
    const key = JSON.stringify([piece.app, piece.title]);
    const entry = byWindow.get(key) ?? { app: piece.app, title: piece.title, intervals: [] };
    byWindow.set(key, entry);
    entry.intervals.push(piece);
  }
  return [...byWindow.values()]
    .map((entry) => ({ ...entry, ms: totalMs(entry.intervals) }))
    .filter((entry) => entry.ms >= PART_WINDOW_MIN_MINUTES * 60_000)
    .toSorted((a, b) => b.ms - a.ms || compareText(a.app ?? "", b.app ?? "") || compareText(a.title ?? "", b.title ?? ""))
    .slice(0, PART_WINDOWS)
    .map(({ app, title, intervals, ms }) => ({ app, title, area: areaWithin(pieces, intervals), minutes: minutes(ms) }));
};

export const buildParts = (timeline: Timeline, bounds: PartBounds, moments: readonly Moment[], windows: readonly WindowPiece[]): DayPart[] =>
  bounds.map((bound, index): DayPart => {
    const pieces = clipped(timeline.pieces, bound);
    const paused = clip(timeline.paused, bound);
    const threads = timeline.threads.items.map((thread) => ({
      thread,
      runs: clip(thread.runs, bound),
      prompts: thread.prompts.filter((prompt) => inDay(prompt.at, bound)),
    }));
    // An appointment can begin before the journal day or run into the next part, so only its time within this part's bound counts.
    const placed = moments
      .filter((moment) => moment.part === index && !(moment.byAgents && outsideUserDay(timeline, moment.end)))
      .map((moment) => ({ start: Math.max(moment.start, bound.start), end: Math.min(moment.end, bound.end) }));
    // Every part has screen time, so the range is never empty.
    const covered = [
      ...pieces,
      ...threads.flatMap((entry) => [...withinUserDay(timeline, entry.runs), ...entry.prompts.map((prompt) => ({ start: prompt.at, end: prompt.at }))]),
      ...placed,
    ];
    const start = Math.min(...covered.map((interval) => interval.start));
    const end = Math.max(...covered.map((interval) => interval.end));
    const areas = new Map<string, number>();
    const projects = new Map<string, { screen: Interval[]; agent: Interval[] }>();
    const project = (path: string) => {
      const time = projects.get(path) ?? { screen: [], agent: [] };
      projects.set(path, time);
      return time;
    };
    for (const piece of pieces) {
      const label = piece.category === null ? UNCATEGORISED : (timeline.categoryLabels[piece.category] ?? piece.category);
      areas.set(label, (areas.get(label) ?? 0) + piece.end - piece.start);
      if (piece.project !== null) project(piece.project).screen.push(piece);
    }
    for (const entry of threads) project(entry.thread.project).agent.push(...entry.runs);
    return {
      start: toBerlinIso(start),
      end: toBerlinIso(end),
      clock: `${toBerlinClock(start)}–${toBerlinClock(end)}`,
      screenMinutes: totalMinutes(pieces),
      ...splitTime(
        pieces,
        paused,
        windows,
        threads.flatMap((entry) => entry.runs),
      ),
      pausedMinutes: totalMinutes(paused),
      areas: [...areas]
        .map(([label, ms]) => ({ label, minutes: minutes(ms) }))
        .filter((area) => area.minutes > 0)
        .toSorted(byMinutes),
      projects: [...projects]
        .map(([path, time]) => ({ project: projectLabel(path), screenMinutes: totalMinutes(time.screen), agentMinutes: totalMinutes(time.agent) }))
        .filter((entry) => entry.screenMinutes + entry.agentMinutes > 0)
        .toSorted((a, b) => b.screenMinutes + b.agentMinutes - (a.screenMinutes + a.agentMinutes) || compareText(a.project, b.project)),
      threads: threads
        .map((entry) => ({
          id: entry.thread.id,
          title: entry.thread.title,
          project: projectLabel(entry.thread.project),
          area: entry.thread.category,
          prompts: entry.prompts.length,
          agentMinutes: totalMinutes(entry.runs),
        }))
        .filter((thread) => thread.prompts > 0 || thread.agentMinutes > 0)
        .toSorted((a, b) => b.prompts - a.prompts || b.agentMinutes - a.agentMinutes || compareText(a.title, b.title))
        .slice(0, PART_THREADS),
      windows: partWindows(windows, pieces, bound),
    };
  });
