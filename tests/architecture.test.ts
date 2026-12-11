import { afterEach, describe, expect, it } from "vitest";
import type { LeaseGrant } from "../src/domain/ops.ts";
import { createScriptedAi } from "../src/local/scripted-ai.ts";
import { World } from "../src/local/world.ts";
import { START_FAILURE_COOLDOWN_MS } from "../src/worker/sandbox-session.ts";

let world: World;
afterEach(async () => {
  await world?.dispose();
});

const ALICE = "user_alice";
const BOB = "user_bob";
const MIN = 60_000;

type Row = Record<string, unknown>;
const rows = (snap: { tables: Record<string, Row[] | undefined> }, table: string): Row[] => snap.tables[table] ?? [];
const userRow = (w: World, user: string, table: string, id: string) => rows(w.userSnapshot(user) as never, table).find((r) => r.id === id);
const exec = (cmd: string) => `/exec ${cmd}`;

describe("zero unnecessary allocation", () => {
  it("a reasoning-only thread answers without ever allocating compute or taking a lease", async () => {
    world = new World();
    const { threadId } = await world.startThread(ALICE, "hello there");
    await world.settle();

    const msgs = rows(await world.threadSnapshot(ALICE, threadId) as never, "messages");
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(String(msgs[1]!.text)).toContain("Simulated reply");
    expect(world.allocations).toEqual([]);
    expect(world.opLog.map((o) => o.kind)).not.toContain("acquire_lease");
    expect(userRow(world, ALICE, "threads", threadId)!.sandbox_id).toBeNull();
    expect(rows(world.userSnapshot(ALICE) as never, "sandboxes")).toEqual([]);
  });

  it("provisions lazily on first execution, exactly once, and reuses the environment", async () => {
    world = new World();
    const { threadId } = await world.startThread(ALICE, exec("echo hi > a.txt && cat a.txt"));
    await world.settle();
    expect(world.allocations).toHaveLength(1);

    await world.send(ALICE, threadId, exec("cat a.txt"));
    await world.settle();
    expect(world.allocations).toHaveLength(1);
    expect(world.opLog.filter((o) => o.kind === "acquire_lease").length).toBeGreaterThanOrEqual(1);

    const tl = rows(await world.threadSnapshot(ALICE, threadId) as never, "timeline_items");
    const execs = tl.filter((t) => t.title === "exec_command" && t.status === "completed");
    expect(execs).toHaveLength(2);
    expect(String(execs[0]!.output)).toContain("hi");

    // The user's relational view shows a logical sandbox bound to the thread; no infrastructure ids leak into rows.
    const sandboxId = String(userRow(world, ALICE, "threads", threadId)!.sandbox_id);
    expect(userRow(world, ALICE, "sandboxes", sandboxId)).toBeTruthy();
    expect(JSON.stringify(rows(world.userSnapshot(ALICE) as never, "sandboxes"))).not.toMatch(/-g\d|127\.0\.0\.1/);
  });

  it("releases compute after the idle period, leaves no alarm behind, and bills no idle time", async () => {
    world = new World();
    const { threadId } = await world.startThread(ALICE, exec("echo data > keep.txt"));
    await world.settle();
    const env = [...world.environments.values()][0]!;
    expect(env.gone).toBe(false);

    await world.advance(11 * MIN); // default idle release is 10 minutes
    expect(env.gone).toBe(true);
    const sandboxId = String(userRow(world, ALICE, "threads", threadId)!.sandbox_id);
    expect(world.userStore(ALICE).getLeaseState(sandboxId)).toMatchObject({ status: "released" });
    expect(world.pendingAlarms()).toEqual([]);

    const billedBefore = world.user(ALICE).getUsageReport().counters.sandboxActiveSeconds;
    await world.advance(3 * 60 * MIN);
    expect(world.user(ALICE).getUsageReport().counters.sandboxActiveSeconds).toBe(billedBefore);
    expect(world.allocations).toHaveLength(1);
  });

  it("sleeps a clean workspace after a thread restart without acquiring new compute", async () => {
    world = new World();
    const { threadId } = await world.startThread(ALICE, exec("echo saved > keep.txt"));
    await world.settle();
    const session = world.threadStore(ALICE, threadId).getSandboxSession()!;
    expect(session.dirty).toBe(false);
    const original = [...world.environments.values()][0]!;
    await world.restartThread(ALICE, threadId);
    const acquisitions = world.opLog.filter(o => o.kind === "acquire_lease").length;
    expect(await world.thread(ALICE, threadId).sleepSandbox({ userId: ALICE, threadId })).toEqual({ released: true });
    await world.settle();
    expect(original.gone).toBe(true);
    expect(world.userStore(ALICE).getLeaseState(session.sandboxId)?.status).toBe("released");
    expect(world.user(ALICE).getUsageReport().activeCloudSandboxes).toBe(0);
    expect(world.allocations).toHaveLength(1);
    expect(world.opLog.filter(o => o.kind === "acquire_lease")).toHaveLength(acquisitions);
  });

  it("cleanup resolves an expired generation without exposing it to previews or targeting its replacement", async () => {
    world = new World();
    const { threadId } = await world.startThread(ALICE, exec("echo saved > keep.txt"));
    await world.settle();
    const session = world.threadStore(ALICE, threadId).getSandboxSession()!;
    const store = world.userStore(ALICE);
    world.clock.set?.(session.leaseExpiresAtMs + 1);
    expect(store.resolveSandboxTarget(session.sandboxId)).toBeNull();
    expect(store.resolveSandboxTarget(session.sandboxId, session.generation)?.generation).toBe(session.generation);
    await world.restartThread(ALICE, threadId);
    expect(await world.thread(ALICE, threadId).sleepSandbox({ userId: ALICE, threadId })).toEqual({ released: true });
    await world.settle();
    expect([...world.environments.values()][0]!.gone).toBe(true);
    expect(world.allocations).toHaveLength(1);
    await world.send(ALICE, threadId, exec("cat keep.txt"));
    await world.settle();
    expect(store.resolveSandboxTarget(session.sandboxId, session.generation)).toBeNull();
    expect(store.getLeaseState(session.sandboxId)?.status).toBe("active");
  });
});

describe("portable checkpoints", () => {
  it("restores uncommitted git changes and files on brand-new compute after release", async () => {
    world = new World();
    const { threadId } = await world.startThread(
      ALICE,
      exec("git init -q . && git config user.email a@b.c && git config user.name t && echo base > tracked.txt && git add . && git commit -qm base && echo dirty >> tracked.txt && echo fresh > untracked.txt"),
    );
    await world.settle();
    await world.thread(ALICE, threadId).sleepSandbox({ userId: ALICE, threadId });
    expect([...world.environments.values()][0]!.gone).toBe(true);

    await world.send(ALICE, threadId, exec("git status --porcelain && cat tracked.txt untracked.txt"));
    await world.settle();
    expect(world.allocations).toHaveLength(2); // second physical environment, same logical sandbox
    const tl = rows(await world.threadSnapshot(ALICE, threadId) as never, "timeline_items").filter((t) => t.title === "exec_command");
    const out = String(tl[tl.length - 1]!.output);
    expect(out).toContain("M tracked.txt");
    expect(out).toContain("?? untracked.txt");
    expect(out).toContain("dirty");
    expect(out).toContain("fresh");
  });

  it("moves between cloud and an own machine in both directions without the thread noticing", async () => {
    world = new World();
    world.addMachine(ALICE, { machineId: "mach_home" });
    await world.mutate(ALICE, "updatePreferences", { computePreference: "cloud_only" });
    const { threadId } = await world.startThread(ALICE, exec("echo from-cloud > f.txt"));
    await world.settle();
    const backends = () => world.allocations.map((id) => world.environments.get(id)!.backend);
    expect(backends()).toEqual(["cloudflare"]);

    await world.thread(ALICE, threadId).sleepSandbox({ userId: ALICE, threadId });
    await world.mutate(ALICE, "updatePreferences", { computePreference: "own_machines_only" });
    await world.send(ALICE, threadId, exec("cat f.txt && echo from-machine >> f.txt"));
    await world.settle();
    expect(backends()).toEqual(["cloudflare", "opensandbox"]);

    await world.thread(ALICE, threadId).sleepSandbox({ userId: ALICE, threadId });
    await world.mutate(ALICE, "updatePreferences", { computePreference: "cloud_only" });
    await world.send(ALICE, threadId, exec("cat f.txt"));
    await world.settle();
    expect(backends()).toEqual(["cloudflare", "opensandbox", "cloudflare"]);
    const tl = rows(await world.threadSnapshot(ALICE, threadId) as never, "timeline_items").filter((t) => t.title === "exec_command");
    expect(String(tl[tl.length - 1]!.output)).toContain("from-cloud");
    expect(String(tl[tl.length - 1]!.output)).toContain("from-machine");
  });
});

describe("machine loss and compute failure", () => {
  it("relocates from the last checkpoint when the environment disappears", async () => {
    world = new World();
    const { threadId } = await world.startThread(ALICE, exec("echo precious > p.txt"));
    await world.settle(); // checkpoint taken at end of turn
    world.killEnvironment(world.allocations[0]!);

    await world.send(ALICE, threadId, exec("cat p.txt"));
    await world.settle();
    expect(world.allocations).toHaveLength(2);
    const tl = rows(await world.threadSnapshot(ALICE, threadId) as never, "timeline_items");
    expect(String(tl.filter((t) => t.title === "exec_command").at(-1)!.output)).toContain("precious");
    expect(tl.some((t) => t.kind === "recovery")).toBe(true);
  });

  it("a sandbox that cannot start fails once with its reason, then fails fast instead of starting more", async () => {
    world = new World();
    world.startFailure = "Container failed to start";
    const { threadId } = await world.startThread(ALICE, exec("echo one"));
    await world.settle();
    expect(world.allocations).toHaveLength(1); // not relocated to a second environment

    await world.send(ALICE, threadId, exec("echo two"));
    await world.settle();
    expect(world.allocations).toHaveLength(1); // within the cooldown: no new start attempt

    const tl = rows(await world.threadSnapshot(ALICE, threadId) as never, "timeline_items");
    const failed = tl.filter((t) => t.title === "exec_command" && t.status === "failed").map((t) => String(t.output));
    expect(failed).toHaveLength(2);
    expect(failed[0]).toContain("The sandbox could not start: Container failed to start");
    expect(failed[1]).toContain("is not retried for another");
    expect(tl.some((t) => t.kind === "recovery")).toBe(false);
    expect(rows(world.userSnapshot(ALICE) as never, "sandboxes").every((s) => s.status !== "running")).toBe(true);

    world.startFailure = null;
    await world.advance(START_FAILURE_COOLDOWN_MS);
    await world.send(ALICE, threadId, exec("echo three"));
    await world.settle();
    const last = rows(await world.threadSnapshot(ALICE, threadId) as never, "timeline_items").filter((t) => t.title === "exec_command").at(-1)!;
    expect(last.status).toBe("completed");
    expect(String(last.output)).toContain("three");
  });

  it("an unreachable own machine is marked offline and work falls back to cloud under 'automatic'", async () => {
    world = new World();
    const machine = world.addMachine(ALICE, { machineId: "mach_a" });
    const { threadId } = await world.startThread(ALICE, exec("echo m > m.txt"));
    await world.settle();
    expect(world.environments.get(world.allocations[0]!)!.backend).toBe("opensandbox");

    machine.unreachable = true;
    await world.send(ALICE, threadId, exec("ls"));
    await world.settle();
    const machineRow = userRow(world, ALICE, "machines", "mach_a")!;
    expect(machineRow.status).toBe("offline");
    // Fallback happened on cloud; the workspace from the last checkpoint came along.
    const last = world.environments.get(world.allocations.at(-1)!)!;
    expect(last.backend).toBe("cloudflare");
    const tl = rows(await world.threadSnapshot(ALICE, threadId) as never, "timeline_items").filter((t) => t.title === "exec_command");
    expect(String(tl.at(-1)!.output)).toContain("m.txt");
  });

  it("'own machines only' never silently spends cloud money when no machine is available", async () => {
    world = new World();
    await world.mutate(ALICE, "updatePreferences", { computePreference: "own_machines_only" });
    const { threadId } = await world.startThread(ALICE, exec("echo x"));
    await world.settle();
    expect(world.allocations).toEqual([]);
    const tl = rows(await world.threadSnapshot(ALICE, threadId) as never, "timeline_items");
    expect(tl.some((t) => t.title === "exec_command" && t.status === "failed")).toBe(true);
  });
});

describe("leases and fencing", () => {
  const acquire = (w: World, threadId: string, opId: string) =>
    w.user(ALICE).applyThreadOp({ kind: "acquire_lease", opId, threadId }) as LeaseGrant | { status: "denied"; code: string };

  it("retried acquire with the same holder is idempotent: one lease, one generation", async () => {
    world = new World();
    await world.mutate(ALICE, "createThread", { threadId: "thr_1" });
    const a = acquire(world, "thr_1", "op1") as LeaseGrant;
    const b = acquire(world, "thr_1", "op1") as LeaseGrant;
    expect(a.status).toBe("granted");
    expect(b.generation).toBe(a.generation);
    expect(b.target.environmentId).toBe(a.target.environmentId);
  });

  it("an expired lease is fenced, never assumed stopped; the stale holder cannot commit a checkpoint", async () => {
    world = new World();
    await world.mutate(ALICE, "createThread", { threadId: "thr_1" });
    const g1 = acquire(world, "thr_1", "op1") as LeaseGrant;
    await world.advance(11 * MIN); // lease TTL passes without renewal
    const g2 = acquire(world, "thr_1", "op2") as LeaseGrant;
    expect(g2.generation).toBe(g1.generation + 1);
    expect(g2.target.environmentId).not.toBe(g1.target.environmentId);
    expect(g2.fencedEnvironments.map((f) => f.generation)).toContain(g1.generation);

    const stale = world.user(ALICE).applyThreadOp({
      kind: "commit_checkpoint",
      opId: "ck_stale",
      sandboxId: g1.sandboxId,
      generation: g1.generation,
      seq: 1,
      manifestKey: "tenants/x/checkpoints/stale",
      sizeBytes: 1,
      arch: "amd64",
      uploadedBytes: 0,
      uploadedObjects: 0,
    });
    expect(stale).toMatchObject({ status: "denied" });
    expect(world.userStore(ALICE).getLeaseState(g1.sandboxId)).toMatchObject({ generation: g2.generation, status: "active" });
  });

  it("revoking a machine fences its leases immediately and tells the owning thread to forget the environment", async () => {
    world = new World();
    world.addMachine(ALICE, { machineId: "mach_x" });
    const { threadId } = await world.startThread(ALICE, exec("echo hi"));
    await world.settle();
    const sandboxId = String(userRow(world, ALICE, "threads", threadId)!.sandbox_id);
    expect(world.userStore(ALICE).getLeaseState(sandboxId)).toMatchObject({ status: "active", machineId: "mach_x" });

    const out = await world.user(ALICE).revokeMachine("mach_x");
    await world.settle();
    expect(out.ok).toBe(true);
    expect(world.userStore(ALICE).getLeaseState(sandboxId)!.status).toBe("fenced");
    expect(world.userStore(ALICE).getMachineAccess("mach_x")!.access).toBeNull();
    expect(world.threadStore(ALICE, threadId).getSandboxSession()).toBeNull();
    // The revoked machine can never be scheduled again.
    expect(userRow(world, ALICE, "machines", "mach_x")!.status).toBe("revoked");
  });
});

describe("spend limits are enforced outside the agent", () => {
  it("a run is refused before any inference when the monthly budget would be exceeded", async () => {
    const ai = createScriptedAi(() => ({ text: "should never be called" }));
    world = new World({ ai });
    await world.mutate(ALICE, "updatePreferences", { monthlyBudgetUsd: 1 });
    // Burn the budget with recorded usage.
    world.userStore(ALICE).recordUsage({ agentInputTokens: 500_000_000, agentOutputTokens: 100_000_000 });
    const { threadId } = await world.startThread(ALICE, "anything");
    await world.settle();
    expect(ai.calls).toHaveLength(0);
    const t = userRow(world, ALICE, "threads", threadId)!;
    expect(t.agent_run_status).toBe("failed");
    expect(t.agent_error_code).toBe("MONTHLY_BUDGET_EXCEEDED");
  });

  it("cloud compute is refused at the concurrency limit while own machines are unaffected", async () => {
    world = new World();
    await world.mutate(ALICE, "updatePreferences", { maxConcurrentSandboxes: 1, computePreference: "cloud_only" });
    for (const id of ["thr_a", "thr_b"]) await world.mutate(ALICE, "createThread", { threadId: id });
    const a = world.user(ALICE).applyThreadOp({ kind: "acquire_lease", opId: "a", threadId: "thr_a" });
    const b = world.user(ALICE).applyThreadOp({ kind: "acquire_lease", opId: "b", threadId: "thr_b" });
    expect(a.status).toBe("granted");
    expect(b).toMatchObject({ status: "denied", code: "CONCURRENCY_LIMIT_REACHED" });
  });
});

describe("tenant isolation and independent threads", () => {
  it("never loads other conversations into the user source and keeps thread revisions independent", async () => {
    world = new World();
    const { threadId: t1 } = await world.startThread(ALICE, "first thread");
    const { threadId: t2 } = await world.startThread(ALICE, "second thread");
    await world.settle();
    const userSnap = world.userSnapshot(ALICE);
    expect(Object.keys(userSnap.tables)).not.toContain("messages");
    expect(userSnap.source).toBe("user");

    const s1 = await world.threadSnapshot(ALICE, t1);
    const s2 = await world.threadSnapshot(ALICE, t2);
    expect(s1.source).toBe(`thread:${t1}`);
    expect(JSON.stringify(s1.tables)).not.toContain("second thread");
    expect(JSON.stringify(s2.tables)).not.toContain("first thread");

    const rev2 = s2.rev;
    await world.send(ALICE, t1, "more on the first");
    await world.settle();
    expect((await world.threadSnapshot(ALICE, t2)).rev).toBe(rev2);
    expect((await world.threadSnapshot(ALICE, t1)).rev).toBeGreaterThan(s1.rev);
  });

  it("a different user cannot read, mutate or deliver commands to someone else's thread", async () => {
    world = new World();
    const { threadId } = await world.startThread(ALICE, "private");
    await world.settle();
    await expect(world.thread(BOB, threadId).getSnapshot({ userId: BOB, threadId })).rejects.toThrow(/not found/i);
    await expect(world.send(BOB, threadId, "intrude")).rejects.toThrow();
    expect(JSON.stringify(world.userSnapshot(BOB).tables)).not.toContain("private");
    // Alice's thread object is addressed by Alice's identity only.
    await expect(world.thread(ALICE, threadId).getSnapshot({ userId: BOB, threadId })).rejects.toThrow(/tenant mismatch/i);
  });
});
