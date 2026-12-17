import { describe, expect, test } from "bun:test";
import type { Corrections } from "./areas.ts";
import { buildCollected } from "./day-report.ts";
import { METRICS_VERSION } from "./metrics.ts";
import { type Journal, lostSources, metricsOf, RAW_LOG_DAYS, remeasure, storedDayOf, worseSources } from "./remeasure.ts";
import { sources, WINDOW } from "./testing/fixtures.ts";

const metrics = buildCollected(WINDOW, sources).dayMetrics;
const TODAY = "2026-12-08";
const complete = [
  { source: "activity:z890", status: "complete" },
  { source: "github", status: "complete" },
] as const;

describe("worse sources", () => {
  test("are the ones that read less than before, a source no longer listed counting as missing", () => {
    expect(worseSources(complete, complete)).toEqual([]);
    expect(worseSources(complete, [{ source: "activity:z890", status: "partial" }])).toEqual(["activity:z890", "github"]);
    expect(worseSources([{ source: "activity", status: "missing" }], complete)).toEqual([]);
    expect(worseSources([{ source: "github", status: "partial" }], [{ source: "github", status: "complete" }])).toEqual([]);
  });

  test("include a new source that isn't complete, such as a host added since, which leaves figures that need every host unknown", () => {
    expect(worseSources(complete, [...complete, { source: "activity:new", status: "missing" }])).toEqual(["activity:new"]);
    expect(worseSources(complete, [...complete, { source: "activity:new", status: "complete" }])).toEqual([]);
  });
});

describe("lost sources", () => {
  const withMailbox = [...complete, { source: "mail:old@example.org", status: "complete" }] as const;
  const stored = (count: number | null) => ({
    coverage: withMailbox,
    sentMails: new Map([["old@example.org", count]]),
    corrections: { threads: new Map(), windows: new Map() },
  });

  test("leave out a mailbox no longer read whose stored day sent no mail, because that count was its only figure", () => {
    expect(lostSources(stored(0), complete)).toEqual([]);
    expect(lostSources(stored(2), complete)).toEqual(["mail:old@example.org"]);
    expect(lostSources(stored(null), complete)).toEqual(["mail:old@example.org"]);
  });

  test("keep a mailbox still read that reads worse, and every other source", () => {
    expect(lostSources(stored(0), [...complete, { source: "mail:old@example.org", status: "partial" }])).toEqual(["mail:old@example.org"]);
    expect(lostSources(stored(0), [complete[1]])).toEqual(["activity:z890"]);
  });
});

describe("the stored day", () => {
  test("gives the stored coverage and corrections, and none for a day stored before Postlude kept them", () => {
    const stored = storedDayOf({
      dayMetrics: { coverage: complete, sentMails: [{ mailbox: "me@example.org", count: 0 }] },
      areaCorrections: { threads: { t1: "code" }, windows: { "Garden plan": "admin" } },
    });
    expect(stored.coverage).toEqual([...complete]);
    expect([...stored.sentMails]).toEqual([["me@example.org", 0]]);
    expect([...stored.corrections.threads]).toEqual([["t1", "code"]]);
    expect([...stored.corrections.windows]).toEqual([["Garden plan", "admin"]]);
    expect(storedDayOf({ dayMetrics: { coverage: [] }, areaCorrections: null }).corrections.threads.size).toBe(0);
  });

  test("refuses a day without metrics or with corrections that aren't areas by key", () => {
    expect(() => storedDayOf({ dayMetrics: null, areaCorrections: null })).toThrow("Postlude holds no metrics for the day");
    expect(() => storedDayOf({ dayMetrics: { coverage: [] }, areaCorrections: { threads: { t1: 3 }, windows: {} } })).toThrow("areaCorrections.threads");
    expect(() => storedDayOf({ dayMetrics: { coverage: [], sentMails: [{ mailbox: "me@example.org", count: "0" }] }, areaCorrections: null })).toThrow(
      "sentMails",
    );
  });
});

test("a day T3 Code can't be read for isn't measured, because its threads decide the areas of its windows", () => {
  expect(metricsOf(WINDOW, sources, { threads: new Map(), windows: new Map() })).toEqual(metrics);
  expect(() => metricsOf(WINDOW, { ...sources, t3: { ok: false, error: "ssh exited with 255" } }, { threads: new Map(), windows: new Map() })).toThrow(
    "T3 Code unavailable, and its threads decide the areas of its windows: ssh exited with 255",
  );
});

describe("measuring stored days again", () => {
  const journalOf = (days: readonly { date: string; metricsVersion: number }[], coverage = metrics.coverage) => {
    const replaced: string[] = [];
    const asked: number[] = [];
    const journal: Journal = {
      outdated: async (version) => {
        asked.push(version);
        return days;
      },
      stored: async () => ({ coverage, sentMails: new Map(), corrections: { threads: new Map([["t1", "code"]]), windows: new Map() } }),
      replace: async (date, dayMetrics) => {
        expect(dayMetrics.day).toBe(date);
        replaced.push(date);
      },
    };
    return { journal, replaced, asked };
  };
  const measured: { day: string; corrections: Corrections }[] = [];
  const measure = async (day: string, corrections: Corrections) => {
    measured.push({ day, corrections });
    return { ...metrics, day };
  };

  test("replaces the outdated days the activity log still holds, with their stored corrections, and leaves older ones alone", async () => {
    measured.length = 0;
    const oldest = "2026-11-05";
    const { journal, replaced, asked } = journalOf([
      { date: "2026-11-04", metricsVersion: 9 },
      { date: oldest, metricsVersion: 10 },
      { date: "2026-12-07", metricsVersion: 10 },
    ]);
    const result = await remeasure(journal, measure, TODAY);
    expect(RAW_LOG_DAYS).toBe(34);
    expect(asked).toEqual([METRICS_VERSION]);
    expect(measured.map(({ day }) => day)).toEqual([oldest, "2026-12-07"]);
    expect([...(measured[0]?.corrections.threads ?? [])]).toEqual([["t1", "code"]]);
    expect(replaced).toEqual([oldest, "2026-12-07"]);
    expect(result).toEqual({
      metricsVersion: METRICS_VERSION,
      measured: [
        { date: oldest, from: 10 },
        { date: "2026-12-07", from: 10 },
      ],
      kept: [],
      outOfReach: 1,
    });
  });

  test("keeps a day when a source reads worse than when it was stored, or when reading it fails", async () => {
    measured.length = 0;
    const better = [...metrics.coverage, { source: "pim:old@example.com", status: "complete" as const }];
    const { journal, replaced } = journalOf([{ date: "2026-12-01", metricsVersion: 10 }], better);
    const result = await remeasure(journal, measure, TODAY);
    expect(replaced).toEqual([]);
    expect(result.kept).toEqual([
      {
        date: "2026-12-01",
        from: 10,
        reason: "measuring it again would leave figures unknown, because these sources weren't read in full: pim:old@example.com",
      },
    ]);

    const failing = journalOf([{ date: "2026-12-02", metricsVersion: 10 }]);
    const broken = await remeasure(
      failing.journal,
      async () => {
        throw new Error("activity-digest exited with 1");
      },
      TODAY,
    );
    expect(broken.kept).toEqual([{ date: "2026-12-02", from: 10, reason: "activity-digest exited with 1" }]);
    expect(failing.replaced).toEqual([]);
  });
});
