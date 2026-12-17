// Measures stored days again after METRICS_VERSION changes, so Postlude can compare them with the days measured since: it compares only days of the newest version.
import { hostname } from "node:os";
import type { Corrections } from "./areas.ts";
import { readSources } from "./collect.ts";
import { addDays, type DayWindow, dayWindow } from "./day.ts";
import { buildCollected } from "./day-report.ts";
import { type Coverage, type CoverageStatus, type DayMetrics, METRICS_VERSION } from "./metrics.ts";
import type { Sources } from "./sources.ts";

/**
 * How many journal days, the current one included, the activity log still holds the raw focus events of: nix-config's activity.nix deletes the hosts' exchanged logs after 35 days. A day without them reads with its screen time missing, so older days aren't read at all.
 */
export const RAW_LOG_DAYS = 34;

/** What Postlude holds for a day /wrap measured under an older version: its sources' coverage then, the mail each mailbox sent, and the wrapping agent's corrections of areas. */
export type StoredDay = { readonly coverage: readonly Coverage[]; readonly sentMails: ReadonlyMap<string, number | null>; readonly corrections: Corrections };

/** The `postlude agent-area` commands remeasure needs. */
export type Journal = {
  readonly outdated: (version: number) => Promise<readonly { readonly date: string; readonly metricsVersion: number }[]>;
  readonly stored: (date: string) => Promise<StoredDay>;
  readonly replace: (date: string, dayMetrics: DayMetrics) => Promise<void>;
};

export type Remeasured = {
  readonly metricsVersion: number;
  /** Days whose metrics Postlude now holds under this version. */
  readonly measured: readonly { readonly date: string; readonly from: number }[];
  /** Days measured again but kept as they were, because a source read worse than when they were stored, or reading or storing failed. */
  readonly kept: readonly { readonly date: string; readonly from: number; readonly reason: string }[];
  /** Older days of an older version, which the activity log no longer holds and which stay out of Postlude's comparisons. */
  readonly outOfReach: number;
};

const RANK: Record<CoverageStatus, number> = { missing: 0, partial: 1, complete: 2 };

/**
 * The sources that read worse now than before. A source no longer listed counts as missing, and a new one, such as a host added since, must be complete, because figures that need every host, such as the appointments' time off screen, are unknown while one misses the day.
 */
export const worseSources = (before: readonly Coverage[], after: readonly Coverage[]): string[] => {
  const then = new Map(before.map((coverage) => [coverage.source, coverage.status]));
  const now = new Map(after.map((coverage) => [coverage.source, coverage.status]));
  return [...new Set([...then.keys(), ...now.keys()])].filter((source) => RANK[now.get(source) ?? "missing"] < RANK[then.get(source) ?? "complete"]);
};

/**
 * The sources that read worse now than when the day was stored and so would leave a figure unknown. A mailbox no longer read, such as one removed from pim, whose stored day sent no mail leaves none: its only figure is that count.
 */
export const lostSources = (stored: StoredDay, after: readonly Coverage[]): string[] => {
  const now = new Set(after.map((coverage) => coverage.source));
  return worseSources(stored.coverage, after).filter((source) => {
    const mailbox = source.startsWith("mail:") ? source.slice("mail:".length) : null;
    return mailbox === null || now.has(source) || stored.sentMails.get(mailbox) !== 0;
  });
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Measures each outdated day within the activity log's reach again, oldest first, with the corrections stored with it, and replaces its metrics only when no source reads worse than when it was stored (lostSources), so a source that has since gone, such as an old day's raw focus events, never turns known numbers into gaps.
 */
export const remeasure = async (
  journal: Journal,
  measure: (day: string, corrections: Corrections) => Promise<DayMetrics>,
  today: string,
): Promise<Remeasured> => {
  const oldest = addDays(today, 1 - RAW_LOG_DAYS);
  const outdated = await journal.outdated(METRICS_VERSION);
  const reachable = outdated.filter((day) => day.date >= oldest && day.date <= today);
  const measured: Remeasured["measured"][number][] = [];
  const kept: Remeasured["kept"][number][] = [];
  for (const { date, metricsVersion: from } of reachable) {
    try {
      const stored = await journal.stored(date);
      const dayMetrics = await measure(date, stored.corrections);
      const worse = lostSources(stored, dayMetrics.coverage);
      if (worse.length > 0) {
        kept.push({ date, from, reason: `measuring it again would leave figures unknown, because these sources weren't read in full: ${worse.join(", ")}` });
        continue;
      }
      await journal.replace(date, dayMetrics);
      measured.push({ date, from });
    } catch (error) {
      kept.push({ date, from, reason: messageOf(error) });
    }
  }
  return { metricsVersion: METRICS_VERSION, measured, kept, outOfReach: outdated.length - reachable.length };
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const areaMap = (value: unknown, path: string): Map<string, string> => {
  if (!isRecord(value)) throw new Error(`${path} is not an object`);
  return new Map(
    Object.entries(value).map(([key, area]): [string, string] => {
      if (typeof area !== "string") throw new Error(`${path} gives an area that is not text`);
      return [key, area];
    }),
  );
};

/** What `postlude agent-area get <date>` printed for a day: its stored coverage, sent mail and corrections, or no corrections for a day stored before Postlude kept them. */
export const storedDayOf = (raw: unknown): StoredDay => {
  if (!isRecord(raw) || !isRecord(raw.dayMetrics) || !Array.isArray(raw.dayMetrics.coverage)) throw new Error("Postlude holds no metrics for the day");
  const coverage = raw.dayMetrics.coverage.map((item): Coverage => {
    if (!isRecord(item) || typeof item.source !== "string" || !(item.status === "complete" || item.status === "partial" || item.status === "missing")) {
      throw new Error("the stored coverage is not a list of sources and statuses");
    }
    return { source: item.source, status: item.status };
  });
  const sent = raw.dayMetrics.sentMails ?? [];
  if (!Array.isArray(sent)) throw new Error("the stored sentMails is not a list");
  const sentMails = new Map(
    sent.map((item): [string, number | null] => {
      if (!isRecord(item) || typeof item.mailbox !== "string" || !(typeof item.count === "number" || item.count === null)) {
        throw new Error("the stored sentMails is not a list of mailboxes and counts");
      }
      return [item.mailbox, item.count];
    }),
  );
  const corrections = raw.areaCorrections;
  if (corrections === null || corrections === undefined) return { coverage, sentMails, corrections: { threads: new Map(), windows: new Map() } };
  if (!isRecord(corrections)) throw new Error("the stored areaCorrections is not an object");
  return {
    coverage,
    sentMails,
    corrections: { threads: areaMap(corrections.threads, "areaCorrections.threads"), windows: areaMap(corrections.windows, "areaCorrections.windows") },
  };
};

/** Runs `postlude agent-area <args>` and parses what it prints. Its stdout never appears in an error, because `get` prints the day's report. */
const postlude = async (args: readonly string[], stdin?: string): Promise<unknown> => {
  const child = Bun.spawn(["postlude", "agent-area", ...args], { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exitCode !== 0) throw new Error(`postlude agent-area ${args[0]} exited with ${exitCode}: ${stderr.trim().split("\n")[0] ?? ""}`);
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`postlude agent-area ${args[0]} printed output that is not JSON`);
  }
};

const outdatedDays = (raw: unknown): { date: string; metricsVersion: number }[] => {
  if (!isRecord(raw) || !Array.isArray(raw.days)) throw new Error("postlude agent-area outdated printed no list of days");
  return raw.days.map((day) => {
    if (!isRecord(day) || typeof day.date !== "string" || typeof day.metricsVersion !== "number")
      throw new Error("postlude agent-area outdated printed a day without a date and version");
    return { date: day.date, metricsVersion: day.metricsVersion };
  });
};

/** Postlude, reached through its CLI. */
export const postludeJournal: Journal = {
  outdated: async (version) => outdatedDays(await postlude(["outdated", String(version)])),
  stored: async (date) => storedDayOf(await postlude(["get", date])),
  replace: async (date, dayMetrics) => {
    await postlude(["remeasure", date], JSON.stringify({ dayMetrics, metricsVersion: dayMetrics.metricsVersion }));
  },
};

/**
 * A day's metrics as collect and compose measure them, with the stored corrections in place of the agent's new ones. T3 Code's threads decide the areas of its windows, and the coverage doesn't list T3 Code, so a day it can't be read for isn't measured.
 */
export const metricsOf = (window: DayWindow, sources: Sources, corrections: Corrections): DayMetrics => {
  if (!sources.t3.ok) throw new Error(`T3 Code unavailable, and its threads decide the areas of its windows: ${sources.t3.error}`);
  return buildCollected(window, sources, corrections).dayMetrics;
};

export const measureDay = async (day: string, corrections: Corrections): Promise<DayMetrics> => {
  const window = dayWindow(day);
  return metricsOf(window, await readSources(window, hostname()), corrections);
};
