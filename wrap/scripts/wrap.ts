#!/usr/bin/env bun

import { hostname } from "node:os";
import { readLocalT3, readSources } from "./collect.ts";
import { agentAreaPayload, composeDocument } from "./compose.ts";
import { dayWindow, isDay, journalDayAt } from "./day.ts";
import { buildCollected, type Collected } from "./day-report.ts";
import { METRICS_VERSION } from "./metrics.ts";
import { measureDay, postludeJournal, RAW_LOG_DAYS, remeasure } from "./remeasure.ts";

const USAGE = `Usage:
  wrap.ts collect [YYYY-MM-DD]                    Read every source for the journal day (default: the current one) and print the metrics and report lists as JSON.
  wrap.ts compose <collected.json> --model <id>   Read the report as JSON on stdin, as SKILL.md describes, and print the stdin for \`postlude agent-area check|put <day>\`.
  wrap.ts remeasure                               Measure again the days of the last ${RAW_LOG_DAYS} that Postlude holds metrics of an older version for, with their stored corrections, store the new metrics where no source reads worse than before, and print what it measured and kept as JSON.
  wrap.ts t3 <YYYY-MM-DD>                         Print this machine's T3 Code threads, and the day's threads with their runs, prompts, messages and pull requests, as JSON (collect runs it on the z890 over SSH).`;

/** Remeasuring a day would change the area headings of its stored report until Postlude keeps the minutes the report was written with (#101), so it waits for that fix. */
const REMEASURE_PAUSED: string | undefined =
  "Remeasure is paused until Postlude keeps the area minutes each stored report was written with (davidvornholt/agent-skills#101). Nothing was measured or changed.";

class UsageError extends Error {}

const parseCollected = (raw: unknown): Collected => {
  const collected = raw as Partial<Collected> | null;
  if (typeof collected !== "object" || collected === null || typeof collected.dayMetrics !== "object" || typeof collected.reportInputs !== "object") {
    throw new Error("The collected file is not the output of `wrap.ts collect`.");
  }
  if (collected.dayMetrics?.metricsVersion !== METRICS_VERSION) {
    throw new Error(
      `The collected file has metrics version ${String(collected.dayMetrics?.metricsVersion)}, but this script writes version ${METRICS_VERSION}. Run collect again.`,
    );
  }
  return collected as Collected;
};

const main = async (args: readonly string[]): Promise<string> => {
  const [command, ...rest] = args;
  if (command === "collect") {
    const day = rest[0] ?? journalDayAt(Date.now());
    if (rest.length > 1 || !isDay(day)) throw new UsageError(`collect takes one optional date as YYYY-MM-DD, not: ${rest.join(" ")}`);
    const window = dayWindow(day);
    return JSON.stringify(buildCollected(window, await readSources(window, hostname())), null, 2);
  }
  if (command === "compose") {
    const file = rest[0];
    const modelIndex = rest.indexOf("--model");
    const model = modelIndex === -1 ? undefined : rest[modelIndex + 1];
    if (file === undefined || file.startsWith("--") || model === undefined || model.trim() === "" || rest.length !== 3) {
      throw new UsageError("compose takes the collected file and --model <id>.");
    }
    const { reportDocument, collected, corrections } = composeDocument(await Bun.stdin.text(), parseCollected(JSON.parse(await Bun.file(file).text())));
    return JSON.stringify(agentAreaPayload(collected, reportDocument, corrections, model.trim()));
  }
  if (command === "remeasure") {
    if (rest.length > 0) throw new UsageError("remeasure takes no arguments.");
    if (REMEASURE_PAUSED) return JSON.stringify({ paused: REMEASURE_PAUSED });
    return JSON.stringify(await remeasure(postludeJournal, measureDay, journalDayAt(Date.now())), null, 2);
  }
  if (command === "t3") {
    const day = rest[0];
    if (rest.length !== 1 || day === undefined || !isDay(day)) throw new UsageError("t3 takes one date as YYYY-MM-DD.");
    const reading = await readLocalT3(dayWindow(day), Date.now());
    if (!reading.ok) throw new Error(reading.error);
    return JSON.stringify(reading.value);
  }
  throw new UsageError(command === undefined ? "No command given." : `Unknown command: ${args.join(" ")}`);
};

if (import.meta.main) {
  try {
    console.log(await main(Bun.argv.slice(2)));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ error: message }));
    if (error instanceof UsageError) console.error(USAGE);
    process.exit(1);
  }
}
