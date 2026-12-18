import { describe, expect, test } from "bun:test";
import { type SearchNode, toFound } from "./items.ts";

const repository = (nameWithOwner: string, parent: string | null = null) => ({
  nameWithOwner,
  isFork: parent !== null,
  parent: parent === null ? null : { nameWithOwner: parent },
});
const user = (login: string) => ({ login, __typename: "User" });
const bot = (login: string) => ({ login, __typename: "Bot" });

const issue = (overrides: Partial<Extract<SearchNode, { __typename: "Issue" }>> = {}): SearchNode => ({
  __typename: "Issue",
  url: "https://github.com/davidvornholt/keepsake/issues/1",
  updatedAt: "2026-12-18T10:00:00Z",
  author: user("davidvornholt"),
  labels: { nodes: [] },
  repository: repository("davidvornholt/keepsake"),
  ...overrides,
});

const pull = (overrides: Partial<Extract<SearchNode, { __typename: "PullRequest" }>> = {}): SearchNode => ({
  __typename: "PullRequest",
  url: "https://github.com/davidvornholt/keepsake/pull/2",
  updatedAt: "2026-12-18T10:00:00Z",
  author: user("davidvornholt"),
  labels: { nodes: [] },
  repository: repository("davidvornholt/keepsake"),
  isDraft: false,
  mergeable: "MERGEABLE",
  headRepository: { nameWithOwner: "davidvornholt/keepsake" },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
  ...overrides,
});

describe("toFound", () => {
  test("takes the user's issues and GitHub Actions' issues, and nobody else's", () => {
    expect(toFound(issue())?.item.home).toBe("davidvornholt/keepsake");
    expect(toFound(issue({ author: bot("github-actions"), repository: repository("davidvornholt/lib-fints", "robocode13/lib-fints") }))).toEqual({
      item: expect.objectContaining({ kind: "issue", home: "davidvornholt/lib-fints", bot: false }),
      upstream: "robocode13/lib-fints",
    });
    expect(toFound(issue({ author: user("someone") }))).toBeUndefined();
    expect(toFound(issue({ author: null }))).toBeUndefined();
  });

  test("leaves anything labelled not-for-agents", () => {
    expect(toFound(issue({ labels: { nodes: [{ name: "not-for-agents" }] } }))).toBeUndefined();
  });

  test("takes bots' pull requests and the user's, and marks the user's drafts except in forks, where they are held changes", () => {
    expect(toFound(pull({ author: bot("dependabot") }))?.item.bot).toBe(true);
    expect(toFound(pull())?.item.bot).toBe(false);
    expect(toFound(pull())?.item.draft).toBe(false);
    expect(toFound(pull({ isDraft: true }))?.item.draft).toBe(true);
    const fork = repository("davidvornholt/super-productivity", "super-productivity/super-productivity");
    expect(toFound(pull({ isDraft: true, repository: fork }))).toMatchObject({ item: { draft: false, upstream: false }, upstream: fork.parent?.nameWithOwner });
    expect(toFound(pull({ author: user("someone") }))).toBeUndefined();
  });

  test("takes a bot's pull request only from a branch of the repository itself, because any app can open one from its own fork", () => {
    expect(toFound(pull({ author: bot("standards-broker"), headRepository: { nameWithOwner: "davidvornholt/keepsake" } }))).toBeDefined();
    expect(toFound(pull({ author: bot("some-app"), headRepository: { nameWithOwner: "stranger/keepsake" } }))).toBeUndefined();
    expect(toFound(pull({ author: bot("some-app"), headRepository: null }))).toBeUndefined();
  });

  test("hands the user's upstream pull request to the thread of the fork it comes from", () => {
    const fields = {
      url: "https://github.com/super-productivity/super-productivity/pull/12427",
      repository: repository("super-productivity/super-productivity"),
      headRepository: { nameWithOwner: "davidvornholt/super-productivity" },
      isDraft: true,
    };
    expect(toFound(pull(fields))).toEqual({
      item: expect.objectContaining({ kind: "pr", home: "davidvornholt/super-productivity", conflict: false, failing: false, draft: false, upstream: true }),
      upstream: "super-productivity/super-productivity",
    });
    expect(toFound(pull({ ...fields, author: user("someone") }))).toBeUndefined();
  });

  test("marks a pull request that conflicts or fails its checks", () => {
    expect(toFound(pull({ mergeable: "CONFLICTING" }))?.item).toMatchObject({ conflict: true, failing: false });
    expect(toFound(pull({ commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } }))?.item).toMatchObject({
      conflict: false,
      failing: true,
    });
    expect(toFound(pull({ commits: { nodes: [{ commit: { statusCheckRollup: { state: "ERROR" } } }] } }))?.item.failing).toBe(true);
    expect(toFound(pull({ commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] } }))?.item.failing).toBe(false);
    expect(toFound(pull({ mergeable: "UNKNOWN", commits: { nodes: [] } }))?.item).toMatchObject({ conflict: false, failing: false });
  });
});
