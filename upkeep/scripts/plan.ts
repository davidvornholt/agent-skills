// Upkeep's decisions, kept apart from GitHub, T3 Code and the shell so that tests can cover them: which items count as new, which repositories get a thread, and what the check remembers between runs.

/** A burst of issues or comments settles before a thread starts, so one thread gets all of it. */
export const QUIET_MS = 30 * 60_000;
/** An open issue is handed out again after a week, because what it waits for, such as a release, can change without the issue changing. */
export const RECHECK_ISSUE_MS = 7 * 24 * 3_600_000;
/** At most this many upkeep threads run at once, to keep the machine and the usage limits free for the user. */
export const MAX_THREADS = 4;
/** A thread that has no run yet counts as busy for this long after it was started. */
export const START_GRACE_MS = 10 * 60_000;
/** A seen item is forgotten once it has been missing from the open items this long, so a search that briefly misses an item doesn't hand it out again. */
export const FORGET_MS = 24 * 3_600_000;

export type Item = {
  readonly url: string;
  readonly kind: "issue" | "pr";
  /** The repository whose thread handles the item: its own, or for an upstream pull request the fork it comes from. */
  readonly home: string;
  readonly updatedAt: string;
  /** A pull request that conflicts with its base branch or whose checks fail. GitHub doesn't change `updatedAt` for either. */
  readonly attention: boolean;
  readonly bot: boolean;
};

export type Seen = { readonly fingerprint: string; readonly at: string; readonly missingSince?: string };
export type Tracked = { readonly threadId: string; readonly startedAt: string; readonly urls: readonly string[] };

export type State = {
  /** Items a finished upkeep thread was given or linked, as they were when it finished. */
  seen: Record<string, Seen>;
  /** The upkeep thread working in each repository. */
  threads: Record<string, Tracked>;
  /** The nix-config commit this machine was last switched to, or found on when upkeep first ran. */
  rebuilt?: string;
  /** A nix-config commit whose rebuild failed, so it isn't tried again, and whether a thread was started to fix it. */
  rebuildFailed?: { readonly commit: string; readonly reported: boolean };
};

/** What the check reads from T3 Code. Threads are named by the root of their lineage, so a delegated child counts as part of the thread that started it. */
export type T3View = {
  /** Roots with work in progress: a run, background work the thread waits for, or a watched pull request whose checks run. */
  readonly busy: ReadonlySet<string>;
  /** Roots the user settled or archived. */
  readonly settled: ReadonlySet<string>;
  /** Roots that have had a run. */
  readonly started: ReadonlySet<string>;
  /** For each linked issue or pull request URL, the roots that link it. */
  readonly links: ReadonlyMap<string, ReadonlySet<string>>;
};

export type Dispatch = { readonly home: string; readonly items: readonly Item[]; readonly model: "opus" | "sonnet" };

export const emptyState = (): State => ({ seen: {}, threads: {} });

export const fingerprint = (item: Item): string => `${item.updatedAt} ${item.attention ? "attention" : "fine"}`;

/**
 * Finishes upkeep threads that stopped, then chooses the repositories that get a new thread.
 * The caller starts those threads and records them with `track`.
 */
export const plan = (items: readonly Item[], previous: State, t3: T3View, now: Date): { state: State; dispatch: Dispatch[] } => {
  const state: State = structuredClone(previous);
  const nowMs = now.getTime();
  const at = now.toISOString();

  for (const [home, thread] of Object.entries(state.threads)) {
    const waitingForFirstRun = !t3.started.has(thread.threadId) && nowMs - Date.parse(thread.startedAt) < START_GRACE_MS;
    if (t3.busy.has(thread.threadId) || waitingForFirstRun) continue;
    // What the thread was given or linked, such as a pull request it opened, is handled as it is now. Anything else that arrived meanwhile stays new.
    for (const item of items) {
      if (thread.urls.includes(item.url) || t3.links.get(item.url)?.has(thread.threadId)) state.seen[item.url] = { fingerprint: fingerprint(item), at };
    }
    delete state.threads[home];
  }

  const open = new Set(items.map((item) => item.url));
  for (const [url, { fingerprint, at: seenAt, missingSince }] of Object.entries(state.seen)) {
    if (open.has(url)) state.seen[url] = { fingerprint, at: seenAt };
    else if (missingSince === undefined) state.seen[url] = { fingerprint, at: seenAt, missingSince: at };
    else if (nowMs - Date.parse(missingSince) >= FORGET_MS) delete state.seen[url];
  }

  // A thread that runs, or that hasn't been settled, owns what it links: the user may be working on it there, or an upkeep thread left it for the user.
  const ownedElsewhere = (url: string): boolean => [...(t3.links.get(url) ?? [])].some((root) => t3.busy.has(root) || !t3.settled.has(root));

  const byHome = new Map<string, Item[]>();
  for (const item of items) {
    if (state.threads[item.home] !== undefined || ownedElsewhere(item.url)) continue;
    const seen = state.seen[item.url];
    const changed = seen === undefined || seen.fingerprint !== fingerprint(item);
    const recheck = seen !== undefined && item.kind === "issue" && nowMs - Date.parse(seen.at) >= RECHECK_ISSUE_MS;
    if (changed || recheck) byHome.set(item.home, [...(byHome.get(item.home) ?? []), item]);
  }

  const oldest = (list: readonly Item[]): number => Math.min(...list.map((item) => Date.parse(item.updatedAt)));
  const ready = [...byHome]
    .filter(([, list]) => list.every((item) => nowMs - Date.parse(item.updatedAt) >= QUIET_MS))
    .sort(([, a], [, b]) => oldest(a) - oldest(b));
  const slots = Math.max(0, MAX_THREADS - Object.keys(state.threads).length);
  const dispatch = ready.slice(0, slots).map(([home, list]): Dispatch => ({ home, items: list, model: list.every((item) => item.bot) ? "sonnet" : "opus" }));
  return { state, dispatch };
};

export const track = (state: State, dispatch: Dispatch, threadId: string, now: Date): void => {
  state.threads[dispatch.home] = { threadId, startedAt: now.toISOString(), urls: dispatch.items.map((item) => item.url) };
};

/**
 * Whether to switch this machine to nix-config's main: only after main moved since the last switch, and only while nothing runs in T3 Code, because a switch can restart T3 Code.
 * On upkeep's first run there is no record, and the caller records main as it is.
 */
export const shouldRebuild = (state: State, head: string, anyBusy: boolean): boolean =>
  state.rebuilt !== undefined && head !== state.rebuilt && head !== state.rebuildFailed?.commit && !anyBusy && Object.keys(state.threads).length === 0;

/**
 * The thread's first message. It names items only by URL and the check's own words: a maintainer can retitle the user's upstream pull request, and the thread runs with full access, so other people's text reaches it only as something it reads.
 */
export const prompt = (worker: string, dispatch: Dispatch, upstream: string | undefined): string =>
  [
    `Follow ${worker} for ${dispatch.home}${upstream === undefined ? "" : `, a fork of ${upstream}`}. The upkeep check found these new or changed items:`,
    ...dispatch.items.map((item) => `- ${item.url}${item.attention ? " (it conflicts with its base branch or fails its checks)" : ""}`),
  ].join("\n");
