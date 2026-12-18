// Which GitHub issues and pull requests are upkeep's to handle, read from GitHub's search.

import type { Item } from "./plan.ts";

export const USER = "davidvornholt";
/** The accounts whose repositories upkeep looks after. The volunteer projects are included, because what David files there and their bots' pull requests are work he asked for. */
export const OWNERS = ["davidvornholt", "prosabridge", "fes-kirchheim", "cg-bibi"] as const;

const OWNED = OWNERS.map((owner) => `user:${owner}`).join(" ");
export const SEARCHES = [
  `is:open is:issue archived:false ${OWNED}`,
  `is:open is:pr archived:false ${OWNED}`,
  // The user's pull requests to projects they don't maintain, sent from their forks.
  `is:open is:pr archived:false author:${USER} ${OWNERS.map((owner) => `-user:${owner}`).join(" ")}`,
];

const REPOSITORY = "repository { nameWithOwner isFork parent { nameWithOwner } }";
export const SEARCH_QUERY = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      __typename
      ... on Issue { url title updatedAt author { login __typename } labels(first: 20) { nodes { name } } ${REPOSITORY} }
      ... on PullRequest {
        url title updatedAt isDraft mergeable author { login __typename } labels(first: 20) { nodes { name } } ${REPOSITORY}
        headRepository { nameWithOwner }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
  }
}`;

type Repository = { nameWithOwner: string; isFork: boolean; parent: { nameWithOwner: string } | null };
type Common = {
  url: string;
  title: string;
  updatedAt: string;
  author: { login: string; __typename: string } | null;
  labels: { nodes: { name: string }[] };
  repository: Repository;
};
export type SearchNode =
  | (Common & { __typename: "Issue" })
  | (Common & {
      __typename: "PullRequest";
      isDraft: boolean;
      mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
      headRepository: { nameWithOwner: string } | null;
      commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
    });

/** An item and, when its thread works in a fork, the project the fork comes from. */
export type Found = { item: Item; upstream: string | null };

/**
 * Upkeep handles issues the user or GitHub Actions opened, the user's pull requests that are ready for review, its bots' pull requests, and the user's pull requests to other projects.
 * Anyone can write to a public repository and upkeep threads run with full access, so nothing other people open reaches a thread. Drafts in the user's own repositories may still be in progress; in forks they are held changes that upkeep decides on.
 */
export const toFound = (node: SearchNode): Found | undefined => {
  if (node.labels.nodes.some((label) => label.name === "not-for-agents")) return undefined;
  const repository = node.repository.nameWithOwner;
  const login = node.author?.login;
  const bot = node.author?.__typename === "Bot";
  const base = { url: node.url, title: node.title, updatedAt: node.updatedAt };
  if (node.__typename === "Issue") {
    if (login !== USER && !(bot && login === "github-actions")) return undefined;
    return { item: { ...base, kind: "issue", home: repository, attention: false, bot: false }, upstream: node.repository.parent?.nameWithOwner ?? null };
  }
  const checks = node.commits.nodes[0]?.commit.statusCheckRollup?.state;
  const attention = node.mergeable === "CONFLICTING" || checks === "FAILURE" || checks === "ERROR";
  const owner = repository.split("/")[0] ?? "";
  if ((OWNERS as readonly string[]).includes(owner)) {
    if (!bot && !(login === USER && (!node.isDraft || node.repository.isFork))) return undefined;
    return { item: { ...base, kind: "pr", home: repository, attention, bot }, upstream: node.repository.parent?.nameWithOwner ?? null };
  }
  if (login !== USER) return undefined;
  const home = node.headRepository?.nameWithOwner ?? repository;
  return { item: { ...base, kind: "pr", home, attention, bot: false }, upstream: home === repository ? null : repository };
};
