// Upkeep's decisions, kept apart from GitHub, T3 Code and the shell so that tests can cover them: which items count as new, which repositories get a thread, and what the check remembers between runs.

/** A burst of issues or comments settles before a thread starts, so one thread gets all of it. */
export const QUIET_MS = 30 * 60_000;
/** An open issue is handed out again after a week, because what it waits for, such as a release, can change without the issue changing. */
export const RECHECK_ISSUE_MS = 7 * 24 * 3_600_000;
/** The user's pull request to another project is handed out again this long after a thread last looked at it, so that the thread can remind the maintainer. */
export const REMIND_MS = 30 * 24 * 3_600_000;
/** A draft in the user's own repositories is being worked on until nothing has happened on it for this long. Then the session that opened it is gone, and a thread finishes or closes it. */
export const ABANDONED_DRAFT_MS = 7 * 24 * 3_600_000;
/** At most this many upkeep threads run at once, to keep the machine and the usage limits free for the user. */
export const MAX_THREADS = 4;
/** A thread that has no run yet counts as running for this long after it was started, and as one that never started after that. */
export const START_GRACE_MS = 10 * 60_000;
/** A seen item is forgotten once it has been missing from the open items this long, so a search that briefly misses an item doesn't hand it out again. */
export const FORGET_MS = 24 * 3_600_000;

export type Item = {
  readonly url: string;
  readonly kind: "issue" | "pr";
  /** The repository whose thread handles the item: its own, or for an upstream pull request the fork it comes from. */
  readonly home: string;
  readonly updatedAt: string;
  /** A pull request that conflicts with its base branch. GitHub changes `updatedAt` neither for this nor for failing checks. */
  readonly conflict: boolean;
  /** A pull request whose checks fail. */
  readonly failing: boolean;
  readonly bot: boolean;
  /** The user's draft in one of their own repositories. Drafts in forks are held changes instead, and don't count. */
  readonly draft: boolean;
  /** The user's pull request to a project they don't maintain. */
  readonly upstream: boolean;
};

export type Seen = { readonly fingerprint: string; readonly at: string; readonly missingSince?: string };
export type Tracked = {
  readonly home: string;
  readonly startedAt: string;
  /** The items the thread was given, each with its fingerprint at that time. */
  readonly given: Readonly<Record<string, string>>;
  /** When the last run whose work the check took in finished. */
  readonly absorbed?: string;
};

export type State = {
  /** Items an upkeep thread was given or linked, as they were when it finished. */
  seen: Record<string, Seen>;
  /** Upkeep's threads by ID, kept until the user or the thread settles them, so that work the user asks for later in one is taken in too. */
  threads: Record<string, Tracked>;
  /** The nix-config commit this machine was last switched to, or found on when upkeep first ran. */
  rebuilt?: string;
  /** A nix-config commit whose rebuild failed, so it isn't tried again, and the thread started to fix it, once one was. */
  rebuildFailed?: { readonly commit: string; readonly thread?: string };
};

/** What the check reads from T3 Code. Threads are named by the root of their lineage, so a delegated child counts as part of the thread that started it. */
export type T3View = {
  /** Roots with work in progress: a run, background work the thread waits for, or a watched pull request whose checks run. */
  readonly busy: ReadonlySet<string>;
  /** Roots the user or the thread settled, archived or deleted. */
  readonly settled: ReadonlySet<string>;
  /** Roots that have had a run. */
  readonly started: ReadonlySet<string>;
  /** For each root whose runs have all ended, when the last one ended. A run that waits for the user hasn't ended. */
  readonly finished: ReadonlyMap<string, string>;
  /** For each linked issue or pull request URL, the roots that link it. */
  readonly links: ReadonlyMap<string, ReadonlySet<string>>;
};

export type Dispatch = { readonly home: string; readonly items: readonly Item[]; readonly model: "opus" | "astra" };

export const emptyState = (): State => ({ seen: {}, threads: {} });

export const fingerprint = (item: Item): string => `${item.updatedAt}${item.conflict ? " conflict" : ""}${item.failing ? " failing" : ""}`;

/**
 * Takes in what upkeep threads finished, then chooses the repositories that get a new thread.
 * Returns the repository of each upkeep thread that runs; the caller starts the chosen threads and records them with `track`.
 */
export const plan = (items: readonly Item[], previous: State, t3: T3View, now: Date): { state: State; dispatch: Dispatch[]; working: readonly string[] } => {
  const state: State = structuredClone(previous);
  const nowMs = now.getTime();
  const at = now.toISOString();
  const running = new Set<string>();

  for (const [id, thread] of Object.entries(state.threads)) {
    if (!t3.started.has(id)) {
      // A thread that never ran did nothing, so its items stay new.
      if (nowMs - Date.parse(thread.startedAt) < START_GRACE_MS) running.add(id);
      else {
        delete state.threads[id];
        // A repair thread that never ran is started again.
        if (state.rebuildFailed?.thread === id) state.rebuildFailed = { commit: state.rebuildFailed.commit };
      }
      continue;
    }
    const finished = t3.finished.get(id);
    if (t3.busy.has(id) || finished === undefined) {
      running.add(id);
      continue;
    }
    if (thread.absorbed === undefined || Date.parse(finished) > Date.parse(thread.absorbed)) {
      for (const item of items) {
        const given = thread.given[item.url];
        if (given === undefined && !t3.links.get(item.url)?.has(id)) continue;
        // An update after the run ended is news to the thread. A conflict or failing check doesn't change `updatedAt`, so one the thread wasn't given may have come after it ended, and is handed out once more.
        const flagged = item.conflict || item.failing;
        if (Date.parse(item.updatedAt) <= Date.parse(finished) && (!flagged || fingerprint(item) === given)) {
          state.seen[item.url] = { fingerprint: fingerprint(item), at };
        }
      }
      state.threads[id] = { ...thread, absorbed: finished };
    }
    if (t3.settled.has(id)) delete state.threads[id];
  }

  const open = new Set(items.map((item) => item.url));
  for (const [url, { fingerprint, at: seenAt, missingSince }] of Object.entries(state.seen)) {
    if (open.has(url)) state.seen[url] = { fingerprint, at: seenAt };
    else if (missingSince === undefined) state.seen[url] = { fingerprint, at: seenAt, missingSince: at };
    else if (nowMs - Date.parse(missingSince) >= FORGET_MS) delete state.seen[url];
  }

  const working = [...running].map((id) => state.threads[id]?.home ?? "");
  // A running thread owns what it links. So does another thread the user hasn't settled, because the user may be working on it there. An upkeep thread left open only waits for the user's answer, which it records on the item, so it doesn't hold back the item's next change.
  const owned = (url: string): boolean =>
    [...(t3.links.get(url) ?? [])].some((root) => running.has(root) || t3.busy.has(root) || (state.threads[root] === undefined && !t3.settled.has(root)));

  const recheckAfter = (item: Item): number => (item.kind === "issue" ? RECHECK_ISSUE_MS : item.upstream ? REMIND_MS : Number.POSITIVE_INFINITY);
  const byHome = new Map<string, Item[]>();
  for (const item of items) {
    if (working.includes(item.home) || owned(item.url)) continue;
    if (item.draft && nowMs - Date.parse(item.updatedAt) < ABANDONED_DRAFT_MS) continue;
    const seen = state.seen[item.url];
    const changed = seen === undefined || seen.fingerprint !== fingerprint(item);
    const recheck = seen !== undefined && nowMs - Date.parse(seen.at) >= recheckAfter(item);
    if (changed || recheck) byHome.set(item.home, [...(byHome.get(item.home) ?? []), item]);
  }

  const oldest = (list: readonly Item[]): number => Math.min(...list.map((item) => Date.parse(item.updatedAt)));
  const ready = [...byHome]
    .filter(([, list]) => list.every((item) => nowMs - Date.parse(item.updatedAt) >= QUIET_MS))
    .sort(([, a], [, b]) => oldest(a) - oldest(b));
  const slots = Math.max(0, MAX_THREADS - running.size);
  const dispatch = ready.slice(0, slots).map(([home, list]): Dispatch => ({ home, items: list, model: list.every((item) => item.bot) ? "astra" : "opus" }));
  return { state, dispatch, working };
};

export const track = (state: State, dispatch: Dispatch, threadId: string, now: Date): void => {
  state.threads[threadId] = {
    home: dispatch.home,
    startedAt: now.toISOString(),
    given: Object.fromEntries(dispatch.items.map((item) => [item.url, fingerprint(item)])),
  };
};

/**
 * Whether to switch this machine to nix-config's main: only after main moved since the last switch, and only while nothing runs in T3 Code, because a switch can restart T3 Code.
 * On upkeep's first run there is no record, and the caller records main as it is.
 */
export const shouldRebuild = (state: State, head: string, busy: boolean): boolean =>
  state.rebuilt !== undefined && head !== state.rebuilt && head !== state.rebuildFailed?.commit && !busy;

const note = (item: Item): string => {
  const notes = [
    item.conflict ? "it conflicts with its base branch" : "",
    item.failing ? "its checks fail" : "",
    item.draft ? "it's an abandoned draft to finish or close" : "",
  ].filter((text) => text !== "");
  return notes.length === 0 ? "" : ` (${notes.join(" and ")})`;
};

/**
 * The thread's first message. It names items only by URL and the timer's own words: a maintainer can retitle the user's upstream pull request, and the thread runs with full access, so other people's text reaches it only as something it reads.
 */
export const prompt = (worker: string, dispatch: Dispatch, upstream: string | undefined): string =>
  [
    `Follow ${worker} for ${dispatch.home}${upstream === undefined ? "" : `, a fork of ${upstream}`}. Upkeep's timer found these items to look at:`,
    ...dispatch.items.map((item) => `- ${item.url}${note(item)}`),
  ].join("\n");
