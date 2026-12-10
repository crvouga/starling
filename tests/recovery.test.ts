import { afterEach, describe, expect, it } from "vitest";
import type { ThreadToUserOp } from "../src/domain/ops.ts";
import { pullRequestToResource } from "../src/integrations/github/client.ts";
import { parseGitHubWebhookEvent } from "../src/integrations/github/webhooks.ts";
import { createScriptedAi } from "../src/local/scripted-ai.ts";
import { World } from "../src/local/world.ts";
import { buildSimulatedGitHubWebhook } from "../src/worker/app.ts";

let world: World;
afterEach(async () => {
  await world?.dispose();
});

const ALICE = "user_alice";
type Row = Record<string, unknown>;
const rows = (snap: { tables: Record<string, Row[] | undefined> }, table: string): Row[] => snap.tables[table] ?? [];
const threadRow = (w: World, id: string) => rows(w.userSnapshot(ALICE) as never, "threads").find((r) => r.id === id)!;
/** Everything except the calls the agent needs answered inline fails to reach the User DO. */
const dropDurableOps = (op: ThreadToUserOp) => !["reserve_run", "acquire_lease", "renew_lease", "commit_checkpoint", "release_lease"].includes(op.kind);

describe("cross-object recovery (no fake atomicity)", () => {
  it("state reports and usage settlement survive an unreachable User DO and converge exactly once via the durable outbox", async () => {
    world = new World();
    await world.mutate(ALICE, "createThread", { threadId: "thr_1" });
    world.faults.threadToUser = dropDurableOps;
    await world.send(ALICE, "thr_1", "hello");
    await world.settle();

    // The conversation completed locally; the User DO has not heard about it yet.
    expect(rows(await world.threadSnapshot(ALICE, "thr_1") as never, "messages").map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(threadRow(world, "thr_1").agent_run_status ?? null).not.toBe("completed");
    expect(world.threadStore(ALICE, "thr_1").pendingOpCount()).toBeGreaterThan(0);

    world.faults.threadToUser = undefined;
    await world.advance(5 * 60_000); // outbox backoff alarm fires; nothing polls before that
    expect(world.threadStore(ALICE, "thr_1").pendingOpCount()).toBe(0);
    expect(threadRow(world, "thr_1").agent_run_status).toBe("completed");
    const used = Number(threadRow(world, "thr_1").input_tokens);
    expect(used).toBeGreaterThan(0);

    // Redelivery of every op already applied changes nothing (idempotent ledger).
    for (const op of world.opLog.filter((o) => o.kind === "settle_run" || o.kind === "report_state")) {
      world.user(ALICE).applyThreadOp(op);
    }
    expect(Number(threadRow(world, "thr_1").input_tokens)).toBe(used);
  });

  it("commands from the User DO are delivered at-least-once but applied exactly once", async () => {
    const ai = createScriptedAi(() => ({ text: "ok" }));
    world = new World({ ai });
    let dropped = 0;
    world.faults.userToThread = () => dropped++ < 2;
    const { threadId } = world.user(ALICE).createAutomatedThread({ opId: "auto_1", title: "Automated", prompt: "do the thing", origin: "automation" });
    await world.settle();
    expect(ai.calls).toHaveLength(0); // both deliveries were lost

    await world.advance(10 * 60_000);
    expect(ai.calls).toHaveLength(1);
    const msgs = rows(await world.threadSnapshot(ALICE, threadId) as never, "messages");
    expect(msgs.filter((m) => m.role === "user")).toHaveLength(1);

    // A duplicate delivery of the same command is acknowledged without a second run.
    const dup = await world.thread(ALICE, threadId).applyCommand({
      userId: ALICE,
      command: { kind: "deliver_message", opId: "auto_1:deliver", threadId, messageId: "msg_auto_1", text: "do the thing", origin: "automation" },
    });
    expect(dup.duplicate).toBe(true);
    await world.settle();
    expect(ai.calls).toHaveLength(1);
  });

  it("a Thread DO crash mid-run is recovered deterministically and reflected in the User DO", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started = 0;
    const ai = createScriptedAi(async () => {
      started++;
      await gate;
      return { text: "late answer" };
    });
    world = new World({ ai });
    await world.mutate(ALICE, "createThread", { threadId: "thr_c" });
    await world.send(ALICE, "thr_c", "work");
    for (let i = 0; i < 100 && started === 0; i++) await new Promise((r) => setImmediate(r));
    expect(started).toBe(1);
    expect(threadRow(world, "thr_c").agent_run_status).toBe("running");

    await world.restartThread(ALICE, "thr_c");
    release(); // the dead process's pending model call resolves into the void
    await world.settle();

    const runs = rows(await world.threadSnapshot(ALICE, "thr_c") as never, "runs");
    expect(runs.at(-1)).toMatchObject({ status: "failed", error_code: "RUN_INTERRUPTED" });
    expect(rows(await world.threadSnapshot(ALICE, "thr_c") as never, "messages").some((m) => m.role === "assistant")).toBe(false);
    expect(threadRow(world, "thr_c").agent_run_status).toBe("failed");
    expect(threadRow(world, "thr_c").agent_error_code).toBe("RUN_INTERRUPTED");
  });

  it("a restart closes the interrupted run's in-progress steps, and older stuck steps, so nothing spins forever", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started = 0;
    const ai = createScriptedAi(async () => {
      started++;
      await gate;
      return { text: "late answer" };
    });
    world = new World({ ai });
    await world.mutate(ALICE, "createThread", { threadId: "thr_s" });
    await world.send(ALICE, "thr_s", "clone it");
    for (let i = 0; i < 100 && started === 0; i++) await new Promise((r) => setImmediate(r));
    const runId = String(rows(await world.threadSnapshot(ALICE, "thr_s") as never, "runs").at(-1)!.id);
    const store = world.threadStore(ALICE, "thr_s");
    store.upsertTimelineItem({ id: "tool_clone", runId, kind: "tool_call", title: "github_clone", status: "running" });
    // A step left running by a run that already ended before this fix existed.
    store.upsertTimelineItem({ id: "tool_old", runId: "run_gone", kind: "tool_call", title: "exec_command", status: "running" });

    await world.restartThread(ALICE, "thr_s");
    release();
    await world.settle();

    const timeline = rows(await world.threadSnapshot(ALICE, "thr_s") as never, "timeline_items");
    for (const id of ["tool_clone", "tool_old"]) {
      expect(timeline.find((t) => t.id === id)).toMatchObject({ status: "failed", summary: "Interrupted" });
    }
  });

  it("interrupting a run cancels it and settles reserved spend", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ai = createScriptedAi(async () => {
      await gate;
      return { text: "never shown" };
    });
    world = new World({ ai });
    await world.mutate(ALICE, "createThread", { threadId: "thr_i" });
    await world.send(ALICE, "thr_i", "long task");
    await new Promise((r) => setTimeout(r, 20));
    await world.mutate(ALICE, "interruptRun", { threadId: "thr_i" });
    release();
    await world.settle();
    expect(rows(await world.threadSnapshot(ALICE, "thr_i") as never, "runs").at(-1)!.status).toBe("cancelled");
    expect(rows(await world.threadSnapshot(ALICE, "thr_i") as never, "messages").some((m) => m.role === "assistant")).toBe(false);
    expect(world.userStore(ALICE).getUsageReport().reservedUsd ?? 0).toBe(0);
  });
});

describe("queued follow-ups", () => {
  it("a queued message can be cancelled before the active run finishes, so it never runs", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ai = createScriptedAi(async () => {
      await gate;
      return { text: "done" };
    });
    world = new World({ ai });
    await world.mutate(ALICE, "createThread", { threadId: "thr_q" });
    await world.send(ALICE, "thr_q", "long task");
    await new Promise((r) => setTimeout(r, 20));
    await world.send(ALICE, "thr_q", "keep follow-up", { queuedId: "q_keep" });
    await world.send(ALICE, "thr_q", "drop follow-up", { queuedId: "q_drop" });
    const queued = async () => rows((await world.threadSnapshot(ALICE, "thr_q")) as never, "queued_commands").map((r) => r.id);
    expect(await queued()).toEqual(["q_keep", "q_drop"]);

    await world.mutate(ALICE, "cancelQueuedCommand", { threadId: "thr_q", queuedId: "q_drop" });
    expect(await queued()).toEqual(["q_keep"]);
    const texts = rows((await world.threadSnapshot(ALICE, "thr_q")) as never, "messages").map((m) => m.text);
    expect(texts).toContain("keep follow-up");
    expect(texts).not.toContain("drop follow-up");
    // Cancelling something that is already gone is a harmless no-op.
    await world.mutate(ALICE, "cancelQueuedCommand", { threadId: "thr_q", queuedId: "q_drop" });

    release();
    await world.settle();
    expect(await queued()).toEqual([]);
    const prompts = ai.calls.map((c) => JSON.stringify(c));
    expect(prompts.some((p) => p.includes("keep follow-up"))).toBe(true);
    expect(prompts.some((p) => p.includes("drop follow-up"))).toBe(false);
  });
});

describe("lifecycle and auto-settlement", () => {
  it("a thread blocked on a pull request settles when the merge webhook arrives, without waking any compute", async () => {
    world = new World();
    const { threadId } = await world.startThread(ALICE, "open a PR");
    await world.settle();
    world.user(ALICE).applyThreadOp({
      kind: "associate_resource",
      opId: "assoc_pr",
      threadId,
      resource: pullRequestToResource({
        owner: "acme",
        repo: "shop",
        pr: {
          number: 7, title: "Fix cart", body: null, state: "open", merged: false, draft: false,
          headRef: "fix/cart", headSha: "abc123", baseRef: "main", htmlUrl: "https://github.com/acme/shop/pull/7",
          mergeable: true, mergeableState: "clean", autoMergeEnabled: false, reviewDecision: "NONE",
        },
        role: "blocking",
        source: "agent_tool",
        nowMs: world.clock.now(),
      }),
    });
    const before = threadRow(world, threadId).section;
    expect(["attention", "working", "snoozed"]).toContain(before);
    expect(before).not.toBe("settled");

    const sim = buildSimulatedGitHubWebhook({ kind: "pr_merged", owner: "acme", repo: "shop", number: 7 });
    const effect = parseGitHubWebhookEvent({ eventName: sim.eventName, deliveryId: sim.deliveryId, payload: sim.payload, receivedAtMs: world.clock.now() })!;
    expect(world.user(ALICE).applyGitHubWebhook(effect).threadIds).toContain(threadId);
    await world.settle();
    expect(threadRow(world, threadId).section).toBe("settled");
    expect(world.allocations).toEqual([]);
  });
});
