---
name: wrap
description: Use when the user asks to close a journal day.
disable-model-invocation: true
# Reading the whole day and getting each fact right matters more than deep reasoning.
effort: high
argument-hint: [yesterday | YYYY-MM-DD]
---

# End-of-day wrap

A journal day runs from 04:00 to 04:00 Europe/Berlin. You write the day's report into Postlude's agent area; the user's journal text, scripture and rating live in their own area, which this skill never writes. Postlude's agent note, which a model writes later, judges the day, so the report tells what happened.

## Run it

1. Pick the day: the current journal day, the one before it for `yesterday`, or the given date. Before 04:00 the current journal day is still the previous date. The user usually wraps a day before it ends, so the collected day stops when you collect it; don't mention that.
2. Collect. A missing source doesn't fail the command: it shows in `dayMetrics.coverage` and `problems`.

   ```sh
   DAY=<YYYY-MM-DD>
   bun ~/.claude/skills/wrap/scripts/wrap.ts collect "$DAY" > "/tmp/wrap-$DAY.json"
   ```

3. Read `jq 'del(.timeline, .conversations, .sources)' "/tmp/wrap-$DAY.json"`. If the user can fix a missing source now, such as Super Productivity running on neither host, offer to collect again; otherwise go on, because the report shows a missing source as a gap. Then read all of the conversations, the day's T3 Code threads with their messages, in pieces:

   ```sh
   jq -r '.conversations.items[] | "# \(.title) [\(.id)] (\(.project), started by \(.startedBy // "unknown"), parts: \(.parts | map(tostring) | join(", ")))", .messages[], ""' "/tmp/wrap-$DAY.json" > "/tmp/wrap-$DAY.txt"
   ```

4. Write the report (below), and look up whatever else you need to understand the day; `postlude agent-area get <date>` prints an earlier day's report.

5. Compose, check and store. Compose and the check name the place of every problem, so fix the JSON and run them again; re-running replaces only the agent area.

   ```sh
   bun ~/.claude/skills/wrap/scripts/wrap.ts compose "/tmp/wrap-$DAY.json" --model <your model id> > "/tmp/wrap-$DAY-put.json" <<'EOF'
   <the report>
   EOF
   postlude agent-area check "$DAY" < "/tmp/wrap-$DAY-put.json" && postlude agent-area put "$DAY" < "/tmp/wrap-$DAY-put.json"
   ```

6. Check with `postlude agent-area get "$DAY"`, and delete the collected files, which hold window titles, mail subjects and conversations (`rm "/tmp/wrap-$DAY.json" "/tmp/wrap-$DAY.txt" "/tmp/wrap-$DAY-put.json"`).

7. Measure older days again with `bun ~/.claude/skills/wrap/scripts/wrap.ts remeasure`. After the metrics' definitions change, it measures the days of about the last month that Postlude holds older metrics for again, with the areas their tasks gave them, so Postlude can compare them with new days. That takes about 15 seconds per day, so up to about 10 minutes the first time.

8. Tell the user the report is in Postlude and which sources were missing. If remeasure measured or kept days, say how many, and why it kept any.

## The report

```json
{
  "threads": {"<thread id>": "<name>"},
  "tasks": [{"name": "<task>", "area": "<area id>", "threads": ["<thread id>"], "windows": ["<exact window title>"]}],
  "moments": [{"at": "2026-10-29T14:05+01:00", "label": "<at most 40 characters>"}],
  "blocks": [
    {"kind": "paragraph", "text": "<paragraph>\n\n<paragraph>"},
    {"use": "kontor"},
    {"use": "tiles"},
    {"kind": "section", "heading": "The day in parts", "blocks": [{"kind": "parts", "parts": [{"title": "<title>", "text": "<paragraphs>"}]}]},
    {"use": "timeline"},
    {"kind": "section", "heading": "How the day went", "blocks": [{"use": "figures"}, {"use": "leadTimes", "heading": "Lead times", "collapsed": true}]},
    {"use": "appointments", "heading": "Appointments"},
    {"use": "pullRequests", "heading": "Pull requests landed", "collapsed": true},
    {"use": "openThreads", "heading": "Threads open for several days"},
    {"use": "trackedTasks", "heading": "Tracked in Super Productivity"},
    {"use": "sources", "heading": "Sources", "collapsed": true}
  ]
}
```

Start from this composition and change it where the day calls for it: add sections, lists, tables or callouts, reorder, or leave out a data block that says nothing on this day.

What to write:

- Open with a few short paragraphs on what the parts can't show: the shape of the day, from start and stop to the main stretches and how screen time split between steering agents (`t3Minutes`) and everything else, and how long agents ran alone (`agentsAloneMinutes`); patterns worth noticing; and the one or two outcomes that defined the day. Paused time (`pausedMinutes`) is time the user kept out of the log: say how long it was, not what filled it.
- Give each entry of `reportInputs.parts` a short title and a text about it and everything whose `part` is its index, such as a paragraph per thread of work. Tell a reader who no longer remembers the day what happened, concretely: what the user asked for, what the agents found, built or decided, and what came of it. A ticked-off task isn't news by itself.
- Keep your words to about 700 to 800, telling what came of each thread of work rather than every step, and leave details to the data blocks.
- Say who started each thing: the user by hand, agents the user asked from the desk or the phone, or agents on their own, such as scheduled tasks, the night shift and delegated work. `startedBy` and the message authors tell them apart.
- Address the user as "you", and write agent work as work they had agents do. Describe windows and sent mail in your own words, and never name an app by its id. Don't invent what happened away from the computer.
- The report looks back, so nothing in it reads as a to-do for the user.
- If time that is likely to come back fits none of the areas, suggest a new area for it in a callout at the end of the report.

What shapes the timeline:

- `tasks` are what the user worked on during the day, such as "Plan the garden" or "Release the parser", each a row under its area on the timeline. A row draws when the user was on the task's windows and when agents worked on its threads, and its number is the user's own screen time on it, so the user sees what their time went to. Take your time over them: read the windows and conversations and group everything that served one goal into one task, across apps and threads, and give each task the area its work belongs to (`reportInputs.areas` lists them), even when the rules put its windows or its threads' project elsewhere, such as a clothing question asked in the school repository. `reportInputs.windows` lists the user's own windows by exact title with the area the rules gave them and their minutes; put every window with a few minutes that belongs to something the user did in a task, and every thread in one. A thread's T3 Code windows follow it, so tasks list only other windows. A window or thread belongs to one task. When `reportInputs.areas` is empty, leave out `tasks`.
- `threads` names threads whose T3 titles are unclear; your text and the timeline use the names.
- `moments` marks up to 12 turning points on the timeline, such as a decision, a launch, a result or an appointment that mattered, labelled so the user finds them at a glance.

Compose then works out the areas' minutes again, so the tiles, the figures and the stored metrics follow your tasks' areas.

Blocks:

- `{"kind": "paragraph", "text": <text>}`. A string with blank lines makes a paragraph each.
- `{"kind": "section", "heading": "...", "note": "...", "collapsed": true, "blocks": [...]}`, with `note` and `collapsed` optional. Sections nest three deep, and one whose blocks all come out empty is left out.
- `{"kind": "parts", "parts": [{"title": "...", "text": <paragraphs>}]}`: exactly one when the day has parts, an entry per entry of `reportInputs.parts` in order, with titles of at most 60 characters. Compose adds the times.
- `{"kind": "facts", "items": [{"term": "...", "details": <paragraphs>}]}`
- `{"kind": "list", "items": [{"text": <text>, "time": ..., "meta": "..."}]}`, with `time` optional as `{"at": instant}`, `{"start": instant, "end": instant}` or `{"allDay": true}`.
- `{"kind": "callout", "tone": "note" | "warning", "text": <text>}`
- `{"kind": "table", "caption": "...", "columns": ["..."], "rows": [[<text>, ...]]}`, with `""` for an empty cell.
- `{"use": "<name>", "heading": "...", "collapsed": true}` places a block compose builds from the collected data, in a section of its own when it has a heading: `tiles`, `timeline` (always shown), `figures`, `leadTimes`, `appointments`, `pullRequests`, `openThreads`, `trackedTasks`, `sources`, and `kontor` (a warning only when the bank connection needs an approval). Take any number you write from the collected data rather than computing it.

A `<text>` is a string or a list of spans: strings, `{"emphasis": "..."}`, `{"code": "..."}` and `{"link": "...", "href": "https://..."}`. `<paragraphs>` is a string split at its blank lines, or a list of texts. There is no Markdown or HTML.

## Changing the metrics or report

The definitions and their versioning rule are in `scripts/metrics.ts`, and how areas are corrected in `scripts/areas.ts`. The report document's schema is Postlude's, in `apps/web/src/features/journal/schemas/day-report-*.ts`, and `scripts/report-document.ts` mirrors its types. A new kind of block needs Postlude to draw it first; a new data block is a function in `scripts/report-blocks.ts` and a name in `scripts/compose.ts`.

Run `bun run check` from the repository root after any change.
