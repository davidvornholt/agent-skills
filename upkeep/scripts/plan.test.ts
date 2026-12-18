import { describe, expect, test } from "bun:test";
import {
  emptyState,
  FORGET_MS,
  fingerprint,
  type Item,
  MAX_THREADS,
  plan,
  prompt,
  QUIET_MS,
  RECHECK_ISSUE_MS,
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
  attention: false,
  bot: false,
  ...overrides,
});

const view = (overrides: Partial<T3View> = {}): T3View => ({ busy: new Set(), settled: new Set(), started: new Set(), links: new Map(), ...overrides });

describe("plan", () => {
  test("waits until a repository's new items have been quiet for half an hour, then hands them all to one thread", () => {
    const fresh = item(2, { updatedAt: ago(QUIET_MS - 60_000) });
    expect(plan([item(1), fresh], emptyState(), view(), NOW).dispatch).toEqual([]);
    const later = new Date(NOW.getTime() + 60_000);
    expect(plan([item(1), fresh], emptyState(), view(), later).dispatch).toEqual([{ home: "davidvornholt/keepsake", items: [item(1), fresh], model: "opus" }]);
  });

  test("gives a repository with only bot pull requests the cheaper model", () => {
    const bump = item(3, { kind: "pr", home: "davidvornholt/rota", url: "https://github.com/davidvornholt/rota/pull/3", bot: true });
    const { dispatch } = plan([bump, item(1)], emptyState(), view(), NOW);
    expect(dispatch.map(({ home, model }) => ({ home, model }))).toEqual([
      { home: "davidvornholt/rota", model: "sonnet" },
      { home: "davidvornholt/keepsake", model: "opus" },
    ]);
  });

  test("leaves a repository alone while its thread runs, then counts what the thread was given or linked as handled", () => {
    const state = emptyState();
    track(state, { home: "davidvornholt/keepsake", items: [item(1)], model: "opus" }, "thread-a", new Date(NOW.getTime() - 2 * HOUR));
    const opened = item(5, { kind: "pr", url: "https://github.com/davidvornholt/keepsake/pull/5", updatedAt: ago(QUIET_MS) });
    const arrived = item(6);
    const given = item(1, { updatedAt: ago(QUIET_MS) });
    const items = [given, opened, arrived];
    const links = new Map([[opened.url, new Set(["thread-a"])]]);

    const running = plan(items, state, view({ busy: new Set(["thread-a"]), started: new Set(["thread-a"]), links }), NOW);
    expect(running.dispatch).toEqual([]);
    expect(running.state.threads["davidvornholt/keepsake"]?.threadId).toBe("thread-a");

    const done = plan(items, state, view({ started: new Set(["thread-a"]), settled: new Set(["thread-a"]), links }), NOW);
    expect(done.state.threads).toEqual({});
    expect(Object.keys(done.state.seen).sort()).toEqual([given.url, opened.url].sort());
    expect(done.dispatch).toEqual([{ home: "davidvornholt/keepsake", items: [arrived], model: "opus" }]);
  });

  test("counts a started thread as busy until its first run shows up or ten minutes pass", () => {
    const state = emptyState();
    track(state, { home: "davidvornholt/keepsake", items: [item(1)], model: "opus" }, "thread-a", new Date(NOW.getTime() - 5 * 60_000));
    expect(plan([item(1)], state, view(), NOW).state.threads["davidvornholt/keepsake"]).toBeDefined();
    expect(plan([item(1)], state, view(), new Date(NOW.getTime() + 6 * 60_000)).state.threads).toEqual({});
  });

  test("hands out an item again when it changes, and an open issue again after a week", () => {
    const pull = item(4, { kind: "pr", url: "https://github.com/davidvornholt/keepsake/pull/4" });
    const state: State = {
      ...emptyState(),
      seen: { [item(1).url]: { fingerprint: fingerprint(item(1)), at: ago(HOUR) }, [pull.url]: { fingerprint: fingerprint(pull), at: ago(HOUR) } },
    };
    expect(plan([item(1), pull], state, view(), NOW).dispatch).toEqual([]);

    const conflicting = { ...pull, attention: true };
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

  test("skips an item that a running or unsettled thread links, because someone works on it there", () => {
    const links = new Map([[item(1).url, new Set(["user-thread"])]]);
    expect(plan([item(1)], emptyState(), view({ links }), NOW).dispatch).toEqual([]);
    expect(plan([item(1)], emptyState(), view({ links, settled: new Set(["user-thread"]), busy: new Set(["user-thread"]) }), NOW).dispatch).toEqual([]);
    expect(plan([item(1)], emptyState(), view({ links, settled: new Set(["user-thread"]) }), NOW).dispatch).toHaveLength(1);
  });

  test("runs at most a few threads at once, starting with the repository that has waited longest", () => {
    const homes = Array.from({ length: MAX_THREADS + 2 }, (_, index) =>
      item(index, { home: `davidvornholt/repo-${index}`, url: `https://github.com/davidvornholt/repo-${index}/issues/1`, updatedAt: ago((index + 1) * HOUR) }),
    );
    const state = emptyState();
    track(state, { home: "davidvornholt/busy", items: [], model: "opus" }, "thread-a", NOW);
    const { dispatch } = plan(homes, state, view({ busy: new Set(["thread-a"]) }), NOW);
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
  test("names the worker rules, the fork, and each item by URL with the check's own note", () => {
    const pull = item(7, {
      kind: "pr",
      url: "https://github.com/super-productivity/super-productivity/pull/7",
      home: "davidvornholt/super-productivity",
      attention: true,
    });
    expect(prompt("/w.md", { home: pull.home, items: [pull, item(1)], model: "opus" }, "super-productivity/super-productivity")).toBe(
      [
        "Follow /w.md for davidvornholt/super-productivity, a fork of super-productivity/super-productivity. The upkeep check found these new or changed items:",
        "- https://github.com/super-productivity/super-productivity/pull/7 (it conflicts with its base branch or fails its checks)",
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
  test("doesn't retry a commit that failed", () =>
    expect(shouldRebuild({ ...state, rebuildFailed: { commit: "new", reported: true } }, "new", false)).toBe(false));
  test("only records main on the first run", () => expect(shouldRebuild(emptyState(), "new", false)).toBe(false));
  test("waits for upkeep's own threads", () => {
    const tracked = structuredClone(state);
    track(tracked, { home: "davidvornholt/keepsake", items: [], model: "opus" }, "thread-a", NOW);
    expect(shouldRebuild(tracked, "new", false)).toBe(false);
  });
});
