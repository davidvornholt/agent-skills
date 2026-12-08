// The day report document that `postlude agent-area put` stores and Postlude draws. Postlude owns the schema (apps/web/src/features/journal/schemas/day-report-*.ts in the postlude repository) and `postlude agent-area check` holds a document to it; these types mirror it for the scripts that build one.
//
// A document is a list of blocks. Text is plain or restricted rich text: a list of spans that are each plain, emphasised, inline code, or an http(s) link. There is no markup. Numbers are values, such as { minutes: 65 }, and times ISO instants with their offset, so Postlude writes them.

export const REPORT_DOCUMENT_VERSION = 1;

/** The longest label or heading Postlude takes: a tile's or a row's label, a list item's meta, a section's heading. */
export const LABEL_MAX_LENGTH = 200;

/** The most pull requests Postlude takes on one run (`pullRequestsPerRun` in day-report-timeline.ts). */
export const PULL_REQUESTS_PER_RUN = 40;

/** The most marks Postlude takes on one timeline row (`marksPerRow` in day-report-timeline.ts). */
export const MARKS_PER_ROW = 2000;

export type Span = string | { readonly emphasis: string } | { readonly code: string } | { readonly link: string; readonly href: string };
export type RichText = readonly Span[];

export type ItemTime = { readonly at: string } | { readonly start: string; readonly end: string } | { readonly allDay: true };
export type TileValue = { readonly minutes: number } | { readonly count: number } | null;

export type PullRequestRef = { readonly repository: string; readonly number: number; readonly title: string };

/** The most entries Postlude takes in a list of what was in front (`inFrontPerList` in day-report-timeline.ts): five and the rest as one. */
export const IN_FRONT_PER_LIST = 6;

/**
 * What was in front for some of a stretch's or a row's screen time, with its whole seconds: a window of the user's own, by its app and its title, either of which may be unknown; T3 Code, with the name of the thread it showed where that is known; screen time no window was recorded for, such as a private window; or the rest of a list too long to name it all. A list puts the longest first and the rest last.
 */
export type InFront = Front & { readonly seconds: number };

/** What was in front, without its time. */
export type Front =
  | { readonly kind: "window"; readonly app?: string; readonly title?: string }
  | { readonly kind: "thread"; readonly name?: string }
  | { readonly kind: "unrecorded" }
  | { readonly kind: "more"; readonly count: number };

export type ScreenMark = {
  readonly kind: "screen";
  readonly start: string;
  readonly end: string;
  /** The stretch's area, one of the block's areas. On the screen row, a stretch without one is time in no area; on a row of tasks or threads (task-rows.ts), every stretch leaves it out and takes the row's. */
  readonly area?: string;
  /** The screen time inside the stretch, of its area on the screen row and of its row elsewhere, without the gaps it joins. */
  readonly minutes: number;
  /** What was in front in that screen time. */
  readonly inFront?: readonly InFront[];
  /** The T3 projects the stretch went to, most time first. */
  readonly projects?: readonly string[];
  /** The threads of the stretch's area the user prompted in it, the first prompted first, and how many more there were. */
  readonly threads?: readonly string[];
  readonly moreThreads?: number;
};

export type TimelineMark =
  | { readonly kind: "part"; readonly start: string; readonly end: string; readonly number: number; readonly title?: string }
  | ScreenMark
  | { readonly kind: "run"; readonly start: string; readonly end: string; readonly pullRequests?: readonly PullRequestRef[] }
  | { readonly kind: "prompt"; readonly at: string; readonly fromPhone?: true }
  | { readonly kind: "appointment"; readonly start: string; readonly end: string; readonly title: string }
  | ({ readonly kind: "pullRequest"; readonly at: string; readonly summary?: string } & PullRequestRef)
  | { readonly kind: "mail"; readonly at: string; readonly mailbox: string; readonly subject?: string }
  | { readonly kind: "moment"; readonly at: string; readonly label: string };

export type TimelineRow = {
  readonly label: string;
  readonly note?: string;
  /** The area whose colour the row's marks take, one of the block's areas. */
  readonly area?: string;
  readonly total?: { readonly minutes: number };
  /** The last row of an area's group, which holds the time and threads no task's or thread's row takes. */
  readonly rest?: true;
  /** What was in front in the row's screen time over the whole day. */
  readonly inFront?: readonly InFront[];
  readonly marks: readonly TimelineMark[];
};

export type TimelineGroup = { readonly title: string; readonly rows: readonly TimelineRow[] };

export type TimelineBlock = {
  readonly kind: "timeline";
  readonly heading: string;
  /** Every area of the activity summary, in its order, which gives each area its colour; marks and rows name them. */
  readonly areas?: readonly string[];
  readonly groups: readonly TimelineGroup[];
  readonly notes?: readonly string[];
};

export type SectionBlock = {
  readonly kind: "section";
  readonly heading: string;
  readonly note?: string;
  readonly collapsed?: boolean;
  readonly blocks: readonly Block[];
};

export type ParagraphBlock = { readonly kind: "paragraph"; readonly text: RichText };
export type PartsBlock = {
  readonly kind: "parts";
  readonly parts: readonly { readonly title: string; readonly start: string; readonly end: string; readonly text: readonly RichText[] }[];
};
export type FactsBlock = { readonly kind: "facts"; readonly items: readonly { readonly term: string; readonly details: readonly RichText[] }[] };
export type ListItem = { readonly text: RichText; readonly time?: ItemTime; readonly meta?: string };
export type ListBlock = { readonly kind: "list"; readonly items: readonly ListItem[] };
export type CalloutBlock = { readonly kind: "callout"; readonly tone: "note" | "warning"; readonly text: RichText };
export type Tile = { readonly label: string; readonly value: TileValue; readonly note?: RichText };
export type TilesBlock = { readonly kind: "tiles"; readonly label?: string; readonly tiles: readonly Tile[] };
export type TableBlock = {
  readonly kind: "table";
  readonly caption?: string;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly RichText[])[];
};

export type Block = SectionBlock | ParagraphBlock | PartsBlock | FactsBlock | ListBlock | CalloutBlock | TilesBlock | TimelineBlock | TableBlock;

export type ReportDocument = { readonly version: typeof REPORT_DOCUMENT_VERSION; readonly blocks: readonly Block[] };

/** A label cut to the length Postlude takes, or to max where it must leave room for more, with an ellipsis where it was cut. */
export const label = (text: string, max = LABEL_MAX_LENGTH): string => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`);

/** A repository as the report names it: as the pull request's ref ("name#12", or "owner/name#12" when two of the day's repositories share a name) does. */
export const repositoryName = (pr: { readonly ref: string }): string => label(pr.ref.slice(0, pr.ref.lastIndexOf("#")));

export const note = (text: string): CalloutBlock => ({ kind: "callout", tone: "note", text: [text] });
