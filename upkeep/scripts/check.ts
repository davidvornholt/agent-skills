// Upkeep's check. A systemd user timer on the z890 runs it every 15 minutes (nix-config, ai-prompts.nix). It uses no model: it reads open issues and pull requests from GitHub and what runs in T3 Code, starts a T3 thread for each repository with new work, and switches this machine to nix-config's main once main moved and nothing runs.
// `--dry-run` prints what it would do and changes nothing. The state lives in $XDG_STATE_HOME/upkeep (default ~/.local/state/upkeep).

import { Database } from "bun:sqlite";
import { closeSync, existsSync, mkdirSync, openSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { type Found, SEARCH_QUERY, SEARCHES, type SearchNode, toFound } from "./items.ts";
import { emptyState, plan, prompt, type State, shouldRebuild, type T3View, track } from "./plan.ts";
import { type Machine, NIX_CONFIG_REPOSITORY, rebuild, reportFailure } from "./rebuild.ts";

const HOME = homedir();
const DEV = join(HOME, "dev");
const WORKER = join(DEV, "agent-skills/upkeep/worker.md");
const NIX_CONFIG = join(DEV, "nix-config");
const STATE_DIR = join(process.env.XDG_STATE_HOME ?? join(HOME, ".local/state"), "upkeep");
const STATE_FILE = join(STATE_DIR, "state.json");
const REBUILD_LOG = join(STATE_DIR, "rebuild.log");
const T3_DATABASE = join(HOME, ".t3/userdata/statev2.sqlite");
const MODELS = {
  opus: ["--provider", "claudeAgent", "--model", "claude-opus-5-5", "--option", "effort=high"],
  // Routine work runs on the user's Codex usage, which has room to spare.
  astra: ["--provider", "codex", "--model", "gpt-6.3-astra", "--option", "reasoningEffort=medium"],
} as const;

const dryRun = process.argv.includes("--dry-run");

const run = async (command: readonly string[], options: { cwd?: string } = {}): Promise<string> => {
  const child = Bun.spawn([...command], { ...options, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`${command.slice(0, 3).join(" ")} exited with ${code}: ${stderr.trim()}`);
  return stdout;
};

const loadState = async (): Promise<State> => (existsSync(STATE_FILE) ? ((await Bun.file(STATE_FILE).json()) as State) : emptyState());

const saveState = (state: State): void => {
  if (dryRun) return;
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(`${STATE_FILE}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
};

const search = async (query: string): Promise<SearchNode[]> => {
  const nodes: SearchNode[] = [];
  let after: string | null = null;
  do {
    const output = await run(["gh", "api", "graphql", "-f", `query=${SEARCH_QUERY}`, "-f", `q=${query}`, ...(after === null ? [] : ["-f", `after=${after}`])]);
    const page = JSON.parse(output).data.search as { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: SearchNode[] };
    nodes.push(...page.nodes);
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after !== null);
  return nodes;
};

/**
 * Reads T3 Code's database the way its keep-awake check does (apps/server/src/background/KeepAwake.ts in t3code): a thread is busy with a run in progress, background work it waits for, or a watched pull request whose checks run. A run waiting on the user doesn't count, because it can wait for days.
 */
const readT3 = (): T3View => {
  const database = new Database(T3_DATABASE, { readonly: true });
  try {
    const rootOf = new Map<string, string>();
    const settled = new Set<string>();
    const threads = database
      .query(
        `SELECT thread_id AS id, json_extract(payload_json, '$.lineage.rootThreadId') AS root, archived_at AS archived, deleted_at AS deleted,
          json_extract(payload_json, '$.settledOverride') AS settled
        FROM orchestration_v2_projection_threads WHERE json_valid(payload_json)`,
      )
      .all() as { id: string; root: string | null; archived: string | null; deleted: string | null; settled: string | null }[];
    for (const thread of threads) {
      rootOf.set(thread.id, thread.root ?? thread.id);
      if (thread.archived !== null || thread.deleted !== null || thread.settled === "settled") settled.add(thread.id);
    }
    const root = (id: string): string => rootOf.get(id) ?? id;
    // json_each fails on text that isn't JSON, which would stop the whole query.
    const each = (column: string, path: string): string => `json_each(CASE WHEN json_valid(${column}) THEN ${column} ELSE '{}' END, '${path}')`;

    const busy = new Set<string>();
    const runs = database
      .query("SELECT DISTINCT thread_id AS id FROM orchestration_v2_projection_runs WHERE status IN ('queued', 'preparing', 'starting', 'running')")
      .all() as { id: string }[];
    for (const { id } of runs) busy.add(root(id));
    const background = database
      .query(
        `SELECT DISTINCT provider.thread_id AS id FROM orchestration_v2_projection_provider_threads AS provider,
          ${each("provider.payload_json", "$.pendingBackgroundTasks")} AS task
        WHERE (json_extract(task.value, '$.awaited') = 1 OR json_extract(task.value, '$.kind') IN ('subagent', 'background_task'))
          -- T3's recovery skips deleted threads, so their pending tasks are never cleared.
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_threads AS owner WHERE owner.thread_id = provider.thread_id AND owner.deleted_at IS NOT NULL)`,
      )
      .all() as { id: string }[];
    for (const { id } of background) busy.add(root(id));
    const watches = database
      .query(
        `SELECT DISTINCT thread.thread_id AS id FROM orchestration_v2_projection_threads AS thread, ${each("thread.payload_json", "$.pullRequests")} AS link
        WHERE thread.deleted_at IS NULL AND thread.archived_at IS NULL AND json_type(link.value, '$.watch') = 'object'
          AND json_extract(link.value, '$.source') IS NOT 'stack-dismissed' AND IFNULL(json_extract(link.value, '$.watch.checksPending'), 1) = 1`,
      )
      .all() as { id: string }[];
    for (const { id } of watches) busy.add(root(id));

    // Every run that ended has `completed_at`; a run without one is in progress or waits for the user.
    const started = new Set<string>();
    const ended = new Map<string, string | null>();
    const lastRuns = database
      .query(
        "SELECT thread_id AS id, MAX(completed_at) AS last, COUNT(*) - COUNT(completed_at) AS open FROM orchestration_v2_projection_runs GROUP BY thread_id",
      )
      .all() as { id: string; last: string | null; open: number }[];
    for (const { id, last, open } of lastRuns) {
      const key = root(id);
      started.add(key);
      const before = ended.get(key);
      if (open > 0 || last === null || before === null) ended.set(key, null);
      else if (before === undefined || Date.parse(last) > Date.parse(before)) ended.set(key, last);
    }
    const finished = new Map([...ended].flatMap(([key, last]): [string, string][] => (last === null ? [] : [[key, last]])));

    const links = new Map<string, Set<string>>();
    const linked = database
      .query(
        `SELECT thread.thread_id AS id, json_extract(link.value, '$.url') AS url FROM orchestration_v2_projection_threads AS thread, ${each("thread.payload_json", "$.pullRequests")} AS link WHERE thread.deleted_at IS NULL
        UNION ALL
        SELECT thread.thread_id AS id, json_extract(link.value, '$.url') AS url FROM orchestration_v2_projection_threads AS thread, ${each("thread.payload_json", "$.issues")} AS link WHERE thread.deleted_at IS NULL`,
      )
      .all() as { id: string; url: string | null }[];
    for (const { id, url } of linked) {
      if (url !== null) links.set(url, (links.get(url) ?? new Set()).add(root(id)));
    }
    return { busy, settled, started, finished, links };
  } finally {
    database.close();
  }
};

const startThread = async (title: string, model: keyof typeof MODELS, prompt: string): Promise<string> => {
  const output = await run(["t3", "thread", "start", "--title", title, ...MODELS[model], DEV, prompt]);
  const threadId = output.trim().split("\n").at(-1);
  if (threadId === undefined || threadId === "") throw new Error("t3 thread start printed no thread id");
  return threadId;
};

/** Steps that write the rebuild's output to REBUILD_LOG, the build's first and then the switch's. */
const machine = (): Machine => {
  const logged = async (command: readonly string[], cwd: string, mode: "w" | "a"): Promise<boolean> => {
    const log = openSync(REBUILD_LOG, mode);
    try {
      return (await Bun.spawn([...command], { cwd, stdin: "ignore", stdout: log, stderr: log }).exited) === 0;
    } finally {
      closeSync(log);
    }
  };
  return {
    checkout: async (commit) => {
      const worktree = `/tmp/upkeep-rebuild-${commit.slice(0, 12)}`;
      await run(["git", "-C", NIX_CONFIG, "fetch", "--quiet", "origin", "main"]);
      if (existsSync(worktree)) await run(["git", "-C", NIX_CONFIG, "worktree", "remove", "--force", worktree]);
      await run(["git", "-C", NIX_CONFIG, "worktree", "add", "--quiet", "--detach", worktree, commit]);
      return worktree;
    },
    build: (worktree) => logged(["nix", "build", "--no-link", `.#nixosConfigurations.${hostname()}.config.system.build.toplevel`], worktree, "w"),
    busy: () => readT3().busy.size > 0,
    switchTo: (worktree) => logged([join(worktree, "bin/rebuild")], worktree, "a"),
    remove: async (worktree) => {
      await run(["git", "-C", NIX_CONFIG, "worktree", "remove", "--force", worktree]);
    },
    save: saveState,
    startRepair: (commit) =>
      startThread(
        "Upkeep: rebuild failed",
        "opus",
        `Follow ${WORKER} for ${NIX_CONFIG_REPOSITORY}. The upkeep check couldn't build or switch this machine to nix-config's main at ${commit}; the output is in ${REBUILD_LOG}. Find the cause and fix it on main. The check switches again once main moves and nothing runs.`,
      ),
  };
};

const main = async (): Promise<void> => {
  const now = new Date();
  const found = (await Promise.all(SEARCHES.map(search))).flat().flatMap((node): Found[] => {
    const one = toFound(node);
    return one === undefined ? [] : [one];
  });
  const upstreams = new Map(found.flatMap(({ item, upstream }): [string, string][] => (upstream === null ? [] : [[item.home, upstream]])));
  const t3 = readT3();
  const { state, dispatch, working } = plan(
    found.map(({ item }) => item),
    await loadState(),
    t3,
    now,
  );
  saveState(state);

  const head = JSON.parse(await run(["gh", "api", `repos/${NIX_CONFIG_REPOSITORY}/commits/main`, "--jq", "{sha}"])).sha as string;
  if (state.rebuilt === undefined) {
    // The first run records main as it is, because the switch that installed upkeep came from main.
    state.rebuilt = head;
    saveState(state);
  }
  // A repair thread that couldn't start before starts now, unless a thread works in nix-config.
  const repairing = !dryRun && (await reportFailure(state, machine(), now, [...working, ...dispatch.map((next) => next.home)]));

  for (const next of dispatch) {
    const text = prompt(WORKER, next, upstreams.get(next.home));
    if (dryRun) {
      console.log(`would start a thread with ${next.model}:\n${text}`);
      continue;
    }
    const threadId = await startThread(`Upkeep: ${next.home.split("/")[1]}`, next.model, text);
    track(state, next, threadId, now);
    saveState(state);
    console.log(`started ${threadId} for ${next.home} with ${next.items.length} items`);
  }
  if (dispatch.length > 0 || repairing) return;

  if (shouldRebuild(state, head, t3.busy.size > 0 || working.length > 0)) {
    if (dryRun) console.log(`would switch this machine to nix-config ${head.slice(0, 12)}`);
    else console.log(`rebuild of nix-config ${head.slice(0, 12)}: ${await rebuild(state, head, machine(), now)}`);
  }
};

await main();
