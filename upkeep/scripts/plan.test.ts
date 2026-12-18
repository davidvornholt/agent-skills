import { describe, expect, test } from "bun:test";
import {
  ABANDONED_DRAFT_MS,
  emptyState,
  FORGET_MS,
  fingerprint,
  type Item,
  MAX_THREADS,
  plan,
  prompt,
  QUIET_MS,
  RECHECK_ISSUE_MS,
  REMIND_MS,
  type State,
  shouldRebuild,
  type T3View,
  track,
} from "./plan.ts";

const NOW = new Date("2026-12-18T12:00:00Z");
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const HOUR = 3_600_000;

const item = (number: number, overrides: Partial<Item> = {}): Item => ({
  url: `https://github.com/davidvornholt/keepsake/issues/${number}`,
  kind: "issue",
  home: "davidvornholt/keepsake",
  updatedAt: ago(HOUR),
  conflict: false,
  failing: false,
  bot: false,
  draft: false,
  upstream: false,
  ...overrides,
});

const view = (overrides: Partial<T3View> = {}): T3View => ({
  busy: new Set(),
  settled: new Set(),
  started: new Set(),
  finished: new Map(),
  links: new Map(),
  ...overrides,
});
const KEEPSAKE = "davidvornholt/keepsake";
const pr = (number: number, overrides: Partial<Item> = {}): Item =>
  item(number, { kind: "pr", url: `https://github.com/davidvornholt/keepsake/pull/${number}`, ...overrides });
/** A state with one upkeep thread, `thread-a`, that was given the items two hours ago. */
const tracking = (given: readonly Item[]): State => {
  const state = emptyState();
  track(state, { home: KEEPSAKE, items: given, model: "opus" }, "thread-a", new Date(NOW.getTime() - 2 * HOUR));
  return state;
};
/** T3 Code after thread-a's last run ended at `at`. */
const ended = (at: string, overrides: Partial<T3View> = {}): T3View =>
  view({ started: new Set(["thread-a"]), finished: new Map([["thread-a", at]]), ...overrides });

describe("plan", () => {
  test("waits until a repository's new items have been quiet for half an hour, then hands them all to one thread", () => {
    const fresh = item(2, { updatedAt: ago(QUIET_MS - 60_000) });
    expect(plan([item(1), fresh], emptyState(), view(), NOW).dispatch).toEqual([]);
    const later = new Date(NOW.getTime() + 60_000);
    expect(plan([item(1), fresh], emptyState(), view(), later).dispatch).toEqual([{ home: "davidvornholt/keepsake", items: [item(1), fresh], model: "opus" }]);
  });

  test("gives a repository with only bot pull requests the model for routine work", () => {
    const bump = item(3, { kind: "pr", home: "davidvornholt/rota", url: "https://github.com/davidvornholt/rota/pull/3", bot: true });
    const { dispatch } = plan([bump, item(1)], emptyState(), view(), NOW);
    expect(dispatch.map(({ home, model }) => ({ home, model }))).toEqual([
      { home: "davidvornholt/rota", model: "astra" },
      { home: "davidvornholt/keepsake", model: "opus" },
    ]);
  });

  test("leaves a repository alone while its thread runs, then takes in what the thread was given or linked", () => {
    const state = tracking([item(1)]);
    const given = item(1, { updatedAt: ago(QUIET_MS) });
    const opened = pr(5, { updatedAt: ago(QUIET_MS) });
    const arrived = item(6);
    const items = [given, opened, arrived];
    const links = new Map([[opened.url, new Set(["thread-a"])]]);

    const running = plan(items, state, view({ busy: new Set(["thread-a"]), started: new Set(["thread-a"]), links }), NOW);
    expect(running.dispatch).toEqual([]);
    expect(running.working).toEqual([KEEPSAKE]);

    const done = plan(items, state, ended(ago(10 * 60_000), { links }), NOW);
    expect(Object.keys(done.state.seen).sort()).toEqual([given.url, opened.url].sort());
    expect(done.dispatch).toEqual([{ home: KEEPSAKE, items: [arrived], model: "opus" }]);
    expect(done.working).toEqual([]);
    expect(done.state.threads["thread-a"]?.absorbed).toBe(ago(10 * 60_000));
  });

  test("keeps an item new when it changed after the thread's last run ended", () => {
    const reviewed = pr(5, { updatedAt: ago(HOUR) });
    const { state, dispatch } = plan([reviewed], tracking([pr(5, { updatedAt: ago(3 * HOUR) })]), ended(ago(HOUR + 60_000)), NOW);
    expect(state.seen[reviewed.url]).toBeUndefined();
    expect(dispatch[0]?.items).toEqual([reviewed]);
  });

  test("hands out a conflict or failing check once more unless the thread was given the pull request that way", () => {
    const fine = pr(5, { updatedAt: ago(3 * HOUR) });
    const conflicting = { ...fine, conflict: true };
    // The conflict may have come after the thread ended, because GitHub doesn't change updatedAt for it.
    expect(plan([conflicting], tracking([fine]), ended(ago(HOUR)), NOW).dispatch[0]?.items).toEqual([conflicting]);
    // The thread saw the conflict and left it.
    expect(plan([conflicting], tracking([conflicting]), ended(ago(HOUR)), NOW).dispatch).toEqual([]);
    // A pull request the thread opened whose checks fail gets one more look.
    const opened = pr(6, { updatedAt: ago(2 * HOUR), failing: true });
    const links = new Map([[opened.url, new Set(["thread-a"])]]);
    expect(plan([opened], tracking([]), ended(ago(HOUR), { links }), NOW).dispatch[0]?.items).toEqual([opened]);
  });

  test("counts a started thread as running until its first run shows up, and releases one that never ran without taking in its items", () => {
    const state = emptyState();
    track(state, { home: KEEPSAKE, items: [item(1)], model: "opus" }, "thread-a", new Date(NOW.getTime() - 5 * 60_000));
    const waiting = plan([item(1)], state, view(), NOW);
    expect(waiting.working).toEqual([KEEPSAKE]);
    expect(waiting.dispatch).toEqual([]);
    const released = plan([item(1)], state, view(), new Date(NOW.getTime() + 6 * 60_000));
    expect(released.state.threads).toEqual({});
    expect(released.state.seen).toEqual({});
    expect(released.dispatch[0]?.items).toEqual([item(1)]);
  });

  test("counts a thread whose run waits for the user as running", () => {
    const { dispatch, working } = plan([item(2)], tracking([item(1)]), view({ started: new Set(["thread-a"]) }), NOW);
    expect(working).toEqual([KEEPSAKE]);
    expect(dispatch).toEqual([]);
  });

  test("takes in a later run when the user continues a thread, and forgets the thread once it is settled", () => {
    const first = plan([item(1, { updatedAt: ago(3 * HOUR) })], tracking([item(1)]), ended(ago(90 * 60_000)), NOW).state;
    const opened = pr(5, { updatedAt: ago(QUIET_MS) });
    const links = new Map([[opened.url, new Set(["thread-a"])]]);
    const later = plan([opened], first, ended(ago(10 * 60_000), { links, settled: new Set(["thread-a"]) }), NOW);
    expect(later.state.seen[opened.url]).toBeDefined();
    expect(later.state.threads).toEqual({});
    expect(later.dispatch).toEqual([]);
  });

  test("hands out an item again when it changes, and an open issue again after a week", () => {
    const pull = item(4, { kind: "pr", url: "https://github.com/davidvornholt/keepsake/pull/4" });
    const state: State = {
      ...emptyState(),
      seen: { [item(1).url]: { fingerprint: fingerprint(item(1)), at: ago(HOUR) }, [pull.url]: { fingerprint: fingerprint(pull), at: ago(HOUR) } },
    };
    expect(plan([item(1), pull], state, view(), NOW).dispatch).toEqual([]);

    const conflicting = { ...pull, conflict: true };
    expect(plan([item(1), conflicting], state, view(), NOW).dispatch[0]?.items).toEqual([conflicting]);

    const old: State = {
      ...emptyState(),
      seen: {
        [item(1).url]: { fingerprint: fingerprint(item(1)), at: ago(RECHECK_ISSUE_MS) },
        [pull.url]: { fingerprint: fingerprint(pull), at: ago(RECHECK_ISSUE_MS) },
      },
    };
    expect(plan([item(1), pull], old, view(), NOW).dispatch[0]?.items).toEqual([item(1)]);
  });

  test("hands out the user's unchanged upstream pull request again after a month, and their own one never", () => {
    const theirs = pr(7, { upstream: true, updatedAt: ago(REMIND_MS + HOUR) });
    const own = pr(8, { updatedAt: ago(REMIND_MS + HOUR) });
    const seenAt = (at: string): State => ({
      ...emptyState(),
      seen: { [theirs.url]: { fingerprint: fingerprint(theirs), at }, [own.url]: { fingerprint: fingerprint(own), at } },
    });
    expect(plan([theirs, own], seenAt(ago(REMIND_MS - 60_000)), view(), NOW).dispatch).toEqual([]);
    expect(plan([theirs, own], seenAt(ago(REMIND_MS)), view(), NOW).dispatch[0]?.items).toEqual([theirs]);
  });

  test("leaves a draft alone until nothing has happened on it for a week, without holding back the repository's other items", () => {
    const draft = pr(9, { draft: true, updatedAt: ago(ABANDONED_DRAFT_MS - 60_000) });
    expect(plan([draft, item(1)], emptyState(), view(), NOW).dispatch[0]?.items).toEqual([item(1)]);
    const abandoned = { ...draft, updatedAt: ago(ABANDONED_DRAFT_MS) };
    expect(plan([abandoned], emptyState(), view(), NOW).dispatch[0]?.items).toEqual([abandoned]);
  });

  test("skips an item that a running thread or the user's unsettled thread links, because someone works on it there", () => {
    const links = new Map([[item(1).url, new Set(["user-thread"])]]);
    expect(plan([item(1)], emptyState(), view({ links }), NOW).dispatch).toEqual([]);
    expect(plan([item(1)], emptyState(), view({ links, settled: new Set(["user-thread"]), busy: new Set(["user-thread"]) }), NOW).dispatch).toEqual([]);
    expect(plan([item(1)], emptyState(), view({ links, settled: new Set(["user-thread"]) }), NOW).dispatch).toHaveLength(1);
  });

  test("hands out the next change to an item that an upkeep thread left open for the user", () => {
    const held = pr(5, { updatedAt: ago(3 * HOUR) });
    const links = new Map([[held.url, new Set(["thread-a"])]]);
    const left = plan([held], tracking([held]), ended(ago(2 * HOUR), { links }), NOW).state;
    const reviewed = { ...held, updatedAt: ago(HOUR) };
    expect(plan([reviewed], left, ended(ago(2 * HOUR), { links }), NOW).dispatch[0]?.items).toEqual([reviewed]);
  });

  test("runs at most a few threads at once, starting with the repository that has waited longest", () => {
    const homes = Array.from({ length: MAX_THREADS + 2 }, (_, index) =>
      item(index, { home: `davidvornholt/repo-${index}`, url: `https://github.com/davidvornholt/repo-${index}/issues/1`, updatedAt: ago((index + 1) * HOUR) }),
    );
    const state = emptyState();
    track(state, { home: "davidvornholt/busy", items: [], model: "opus" }, "thread-a", NOW);
    const { dispatch } = plan(homes, state, view({ busy: new Set(["thread-a"]), started: new Set(["thread-a"]) }), NOW);
    expect(dispatch.map((next) => next.home)).toEqual(["davidvornholt/repo-5", "davidvornholt/repo-4", "davidvornholt/repo-3"]);
  });

  test("forgets an item only after it has been missing from the open items for a day", () => {
    const old = item(1, { kind: "pr", url: "https://github.com/davidvornholt/keepsake/pull/1", updatedAt: ago(30 * 24 * HOUR) });
    const state: State = { ...emptyState(), seen: { [old.url]: { fingerprint: fingerprint(old), at: ago(30 * 24 * HOUR) } } };
    // A search that misses the item once, then finds it unchanged, hands nothing out.
    const missed = plan([], state, view(), NOW).state;
    expect(missed.seen[old.url]?.missingSince).toBe(NOW.toISOString());
    const back = plan([old], missed, view(), new Date(NOW.getTime() + 15 * 60_000));
    expect(back.dispatch).toEqual([]);
    expect(back.state.seen[old.url]?.missingSince).toBeUndefined();
    // A day of absence forgets it.
    expect(plan([], missed, view(), new Date(NOW.getTime() + FORGET_MS - 60_000)).state.seen[old.url]).toBeDefined();
    expect(plan([], missed, view(), new Date(NOW.getTime() + FORGET_MS)).state.seen[old.url]).toBeUndefined();
  });
});

describe("prompt", () => {
  test("names the worker rules, the fork, and each item by URL with the timer's own note", () => {
    const upstream = (number: number, overrides: Partial<Item>): Item =>
      item(number, {
        kind: "pr",
        url: `https://github.com/super-productivity/super-productivity/pull/${number}`,
        home: "davidvornholt/super-productivity",
        ...overrides,
      });
    const items = [upstream(7, { conflict: true, failing: true }), upstream(8, { failing: true }), pr(9, { draft: true }), item(1)];
    expect(prompt("/w.md", { home: "davidvornholt/super-productivity", items, model: "opus" }, "super-productivity/super-productivity")).toBe(
      [
        "Follow /w.md for davidvornholt/super-productivity, a fork of super-productivity/super-productivity. Upkeep's timer found these items to look at:",
        "- https://github.com/super-productivity/super-productivity/pull/7 (it conflicts with its base branch and its checks fail)",
        "- https://github.com/super-productivity/super-productivity/pull/8 (its checks fail)",
        "- https://github.com/davidvornholt/keepsake/pull/9 (it's an abandoned draft to finish or close)",
        "- https://github.com/davidvornholt/keepsake/issues/1",
      ].join("\n"),
    );
  });
});

describe("shouldRebuild", () => {
  const state: State = { ...emptyState(), rebuilt: "old" };
  test("switches after main moved while nothing runs", () => expect(shouldRebuild(state, "new", false)).toBe(true));
  test("waits while anything runs in T3 Code", () => expect(shouldRebuild(state, "new", true)).toBe(false));
  test("does nothing when main hasn't moved", () => expect(shouldRebuild(state, "old", false)).toBe(false));
  test("doesn't retry a commit that failed", () => expect(shouldRebuild({ ...state, rebuildFailed: { commit: "new" } }, "new", false)).toBe(false));
  test("only records main on the first run", () => expect(shouldRebuild(emptyState(), "new", false)).toBe(false));
});
