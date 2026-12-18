import { describe, expect, test } from "bun:test";
import { emptyState, MAX_THREADS, plan, START_GRACE_MS, type State } from "./plan.ts";
import { type Machine, NIX_CONFIG_REPOSITORY, rebuild, reportFailure } from "./rebuild.ts";

const NOW = new Date("2026-12-18T12:00:00Z");

type Fake = Machine & { readonly steps: string[]; readonly saved: State[] };

const fake = (overrides: { build?: boolean; busyAfterBuild?: boolean; switchTo?: boolean; startRepair?: () => Promise<string> } = {}): Fake => {
  const steps: string[] = [];
  const saved: State[] = [];
  let built = false;
  return {
    steps,
    saved,
    checkout: async (commit) => {
      steps.push(`checkout ${commit}`);
      return "/tmp/worktree";
    },
    build: async () => {
      steps.push("build");
      built = true;
      return overrides.build ?? true;
    },
    busy: () => {
      steps.push("busy?");
      return built && (overrides.busyAfterBuild ?? false);
    },
    switchTo: async () => {
      steps.push("switch");
      return overrides.switchTo ?? true;
    },
    remove: async () => {
      steps.push("remove");
    },
    save: (state) => {
      saved.push(structuredClone(state));
    },
    startRepair:
      overrides.startRepair ??
      (async (commit) => {
        steps.push(`repair ${commit}`);
        return "repair-thread";
      }),
  };
};

const recorded = (): State => ({ ...emptyState(), rebuilt: "old" });

describe("rebuild", () => {
  test("builds, checks that nothing runs, then switches and records the commit", async () => {
    const state = recorded();
    const machine = fake();
    expect(await rebuild(state, "new", machine, NOW)).toBe("switched");
    expect(machine.steps).toEqual(["checkout new", "build", "busy?", "switch", "remove"]);
    expect(state.rebuilt).toBe("new");
  });

  test("doesn't switch when a thread started during the build, and tries again next time", async () => {
    const state = recorded();
    const machine = fake({ busyAfterBuild: true });
    expect(await rebuild(state, "new", machine, NOW)).toBe("deferred");
    expect(machine.steps).not.toContain("switch");
    expect(state.rebuilt).toBe("old");
    expect(state.rebuildFailed).toBeUndefined();
  });

  test("records a failed switch and starts a thread to fix it", async () => {
    const state = recorded();
    const machine = fake({ switchTo: false });
    expect(await rebuild(state, "new", machine, NOW)).toBe("failed");
    expect(state.rebuilt).toBe("old");
    expect(state.rebuildFailed).toEqual({ commit: "new", thread: "repair-thread" });
    expect(state.threads["repair-thread"]?.home).toBe(NIX_CONFIG_REPOSITORY);
  });

  test("records a failed build without switching", async () => {
    const state = recorded();
    const machine = fake({ build: false });
    expect(await rebuild(state, "new", machine, NOW)).toBe("failed");
    expect(machine.steps).not.toContain("switch");
    expect(state.rebuildFailed?.commit).toBe("new");
  });

  test("keeps the failure on disk when the repair thread can't start, and the next check starts it once", async () => {
    const state = recorded();
    const unavailable = fake({
      switchTo: false,
      startRepair: async () => {
        throw new Error("t3 is down");
      },
    });
    await expect(rebuild(state, "new", unavailable, NOW)).rejects.toThrow("t3 is down");
    const onDisk = unavailable.saved.at(-1);
    expect(onDisk?.rebuilt).toBe("old");
    expect(onDisk?.rebuildFailed).toEqual({ commit: "new" });

    const next = structuredClone(onDisk) as State;
    const available = fake();
    await reportFailure(next, available, NOW, []);
    await reportFailure(next, available, NOW, []);
    expect(available.steps).toEqual(["repair new"]);
    expect(next.rebuildFailed).toEqual({ commit: "new", thread: "repair-thread" });
  });

  test("starts the repair thread again when the one it started never ran", async () => {
    const state = recorded();
    await rebuild(state, "new", fake({ switchTo: false }), NOW);
    const later = new Date(NOW.getTime() + START_GRACE_MS + 60_000);
    const next = plan([], state, { busy: new Set(), settled: new Set(), started: new Set(), finished: new Map(), links: new Map() }, later);
    const machine = fake();
    expect(await reportFailure(next.state, machine, later, next.working)).toBe(true);
    expect(machine.steps).toEqual(["repair new"]);
  });

  test("waits with the repair thread while every slot is taken", async () => {
    const state: State = { ...recorded(), rebuildFailed: { commit: "new" } };
    const machine = fake();
    expect(
      await reportFailure(
        state,
        machine,
        NOW,
        Array.from({ length: MAX_THREADS }, (_, index) => `davidvornholt/repo-${index}`),
      ),
    ).toBe(false);
    expect(machine.steps).toEqual([]);
  });

  test("waits with the repair thread while an upkeep thread works in nix-config", async () => {
    const state: State = { ...recorded(), rebuildFailed: { commit: "new" } };
    const machine = fake();
    await reportFailure(state, machine, NOW, [NIX_CONFIG_REPOSITORY]);
    expect(machine.steps).toEqual([]);
    expect(state.rebuildFailed?.thread).toBeUndefined();
  });
});
