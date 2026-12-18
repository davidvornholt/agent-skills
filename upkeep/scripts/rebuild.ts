// Switching this machine to nix-config's main, kept apart from the shell so that tests can cover the order of its steps.

import { MAX_THREADS, type State, track } from "./plan.ts";

export const NIX_CONFIG_REPOSITORY = "davidvornholt/nix-config";

/** The steps that touch the machine. check.ts runs them with git, Nix, bin/rebuild, T3 Code's database and `t3 thread start`. */
export type Machine = {
  /** Checks the commit out in a temporary worktree and returns its path. */
  readonly checkout: (commit: string) => Promise<string>;
  /** Builds the system the worktree describes without switching to it, and says whether that worked. */
  readonly build: (worktree: string) => Promise<boolean>;
  /** Whether anything runs in T3 Code right now. */
  readonly busy: () => boolean;
  /** Switches to the worktree's system with bin/rebuild, and says whether that worked. */
  readonly switchTo: (worktree: string) => Promise<boolean>;
  readonly remove: (worktree: string) => Promise<void>;
  readonly save: (state: State) => void;
  /** Starts a thread to fix the failed commit and returns its id. */
  readonly startRepair: (commit: string) => Promise<string>;
};

/**
 * Builds first and checks again that nothing runs just before the switch, because a build can take minutes and a switch can restart T3 Code under a thread that started meanwhile.
 * A commit that fails is recorded before the repair thread starts, so a failure to start it is retried by the next check instead of lost.
 */
export const rebuild = async (state: State, head: string, machine: Machine, now: Date): Promise<"switched" | "deferred" | "failed"> => {
  const worktree = await machine.checkout(head);
  let outcome: "switched" | "deferred" | "failed";
  try {
    if (!(await machine.build(worktree))) outcome = "failed";
    else if (machine.busy()) outcome = "deferred";
    else {
      const previous = state.rebuilt;
      // Recorded before the switch: if the switch restarts the check's own service, the next check must not switch again.
      state.rebuilt = head;
      machine.save(state);
      outcome = (await machine.switchTo(worktree)) ? "switched" : "failed";
      if (outcome === "failed" && previous !== undefined) state.rebuilt = previous;
    }
  } finally {
    await machine.remove(worktree);
  }
  if (outcome === "failed") {
    state.rebuildFailed = { commit: head };
    machine.save(state);
    // The check rebuilds only while no upkeep thread runs.
    await reportFailure(state, machine, now, []);
  }
  return outcome;
};

/**
 * Starts the repair thread for a failed commit unless one was started already. It waits while an upkeep thread works in nix-config or every slot is taken; `working` names the repository of each upkeep thread that runs or is about to start.
 * Says whether it started one.
 */
export const reportFailure = async (state: State, machine: Machine, now: Date, working: readonly string[]): Promise<boolean> => {
  const failed = state.rebuildFailed;
  if (failed === undefined || failed.thread !== undefined || working.includes(NIX_CONFIG_REPOSITORY) || working.length >= MAX_THREADS) return false;
  const threadId = await machine.startRepair(failed.commit);
  state.rebuildFailed = { commit: failed.commit, thread: threadId };
  track(state, { home: NIX_CONFIG_REPOSITORY, items: [], model: "opus" }, threadId, now);
  machine.save(state);
  return true;
};
