import { describe, expect, it } from "vitest";
import { buildConversationFeed, deliveredSubAgentResult } from "../src/domain/conversation-feed.ts";
import { threadEvents, type EventSource } from "../src/domain/events.ts";
import { LocalReplicaEngine } from "../src/sync/client-engine.ts";
import { getThreadSnapshot } from "../src/sync/queries.ts";
import { ThreadStore } from "../src/worker/thread-store.ts";
import { FakeServer, memSql, SYNC_USER } from "./helpers/sync-rig.ts";

const source: EventSource = {
  id: "thr_a", userId: SYNC_USER, messages: [], timeline: [], approvals: [], runs: [],
  providerFailure: null, executionFailure: null,
};

const relay = '<sub_agent_result thread_id="thr_b" title="Research" status="completed">done</sub_agent_result>';

describe("thread events", () => {
  it("projects ordered history, preserving seq ties and timestamps independently of Chat grouping", () => {
    const thread: EventSource = {
      ...source,
      messages: [
        { id: "z", role: "user", text: "go", origin: "user", createdAtMs: 1 },
        { id: "a", role: "assistant", text: "ok", streaming: true, createdAtMs: 1, runId: "r" },
      ],
      runs: [{ id: "r", startedAtMs: 1, updatedAtMs: 5, status: "completed" }],
      approvals: [{ id: "x", runId: "r", kind: "file_change", title: "Edit", description: "",
        createdAtMs: 3, resolvedAtMs: 4, status: "approved" }],
      timeline: ["r", "other"].map((runId) => ({ id: runId, runId, title: "Read", kind: "tool_call",
        createdAtMs: 2, updatedAtMs: 3, status: "completed" })),
    };
    expect(threadEvents(thread).map(e => e.id)).toEqual([
      "msg:z", "msg:a", "start:r", "steps:r", "steps:other", "approval:x", "decision:x", "run:r",
    ]);
    expect(threadEvents(thread).find(e => e.kind === "decision")?.actor).toEqual({ kind: "user", userId: SYNC_USER });
    const feed = buildConversationFeed(thread);
    expect(feed.map(e => e.key)).toEqual(["msg:z", "steps:r", "steps:other", "approval:x", "msg:a"]);
    expect(feed.at(-1)?.atMs).toBe(1);
  });

  it("keeps unrelated failures with the same code and leaves history intact after dismissal", () => {
    const thread: EventSource = {
      ...source,
      runs: [{ id: "r", startedAtMs: 1, updatedAtMs: 2, status: "failed", errorCode: "limit", errorMessage: "old" }],
      providerFailure: { kind: "quota", code: "limit", occurredAtMs: 3, message: "again", recoverable: true },
    };
    expect(buildConversationFeed(thread, new Set(["run:r"])).map(e => e.key)).toEqual(["provider:limit:3"]);
    expect(threadEvents(thread).map(e => e.kind)).toEqual(["run_started", "run_finished", "failure"]);
  });

  it("does not infer authorship from pasted content or an inconsistent delivery envelope", () => {
    const message = { id: "m", role: "user", text: relay, createdAtMs: 1 } as const;
    expect(threadEvents({ ...source, messages: [message] })[0]?.actor.kind).toBe("unknown");
    expect(deliveredSubAgentResult({ ...message, origin: "user" })).toBeNull();
    expect(deliveredSubAgentResult({ ...message, origin: "child_thread", fromThreadId: "thr_x" })).toBeNull();
  });

  it("retains delivery provenance and progress across patch replay, snapshot and finalization", () => {
    const server = new FakeServer();
    server.createThread(source.id);
    const store = server.thread(source.id);
    const engine = new LocalReplicaEngine(memSql());
    engine.initializeForUser(SYNC_USER);
    engine.applySnapshot(server.user.getSnapshot());
    engine.applySnapshot(store.getSnapshot());
    const snapshot = () => engine.runQuery(getThreadSnapshot, { threadId: source.id })!;
    const result = store.deliverMessage({ kind: "deliver_message", opId: "op_b", threadId: source.id,
      messageId: "m", origin: "child_thread", fromThreadId: "thr_b", text: relay });
    engine.applyPatch(result.patch!);
    engine.applyPatch(result.patch!);
    expect(threadEvents(snapshot()).filter(e => e.kind === "message")).toMatchObject([
      { id: "msg:m", runId: "run_op_b", actor: { kind: "agent", threadId: "thr_b" } },
    ]);
    expect(deliveredSubAgentResult(snapshot().messages[0]!)?.body).toBe("done");
    const step = { id: "step", runId: "run_op_b", kind: "tool_call", title: "Read" } as const;
    engine.applyPatch(store.upsertTimelineItem({ ...step, status: "running" })!);
    const first = threadEvents(snapshot()).find(e => e.kind === "progress")!;
    server.clock.advance(50);
    engine.applyPatch(store.upsertTimelineItem({ ...step, status: "completed" })!);
    expect(threadEvents(snapshot()).filter(e => e.kind === "progress")).toMatchObject([
      { id: first.id, atMs: first.atMs, item: { status: "completed" } },
    ]);
    const delta = { threadId: source.id, messageId: "reply", runId: step.runId,
      createdAtMs: server.clock.now(), streaming: true, text: "par" };
    engine.applyStreamOverlay(delta);
    const live = buildConversationFeed({ ...snapshot(), messages: [...snapshot().messages,
      { ...delta, id: delta.messageId, role: "assistant" }] });
    engine.applyPatch(store.appendAssistantMessage({ ...delta, text: "partial" })!);
    expect(engine.getStreamOverlaysForThread(source.id)).toEqual([]);
    expect(buildConversationFeed(snapshot()).at(-1)).toMatchObject({
      key: live.at(-1)?.key, actor: { kind: "agent", threadId: source.id }, message: { text: "partial" },
    });
    const events = threadEvents(snapshot());
    engine.applySnapshot(store.getSnapshot());
    expect(threadEvents(snapshot())).toEqual(events);
  });

  it("adds columns in place on existing thread and client databases without dropping offline work", () => {
    const server = new FakeServer();
    server.createThread(source.id);
    server.say(source.id, "legacy");
    const sql = memSql();
    const engine = new LocalReplicaEngine(sql);
    engine.initializeForUser(SYNC_USER);
    engine.applySnapshot(server.user.getSnapshot());
    engine.applySnapshot(server.thread(source.id).getSnapshot());
    engine.enqueueOptimisticMutation({ mutationId: "m_send", name: "sendMessage", createdAtMs: server.clock.now(),
      input: { threadId: source.id, messageId: "msg_local", runId: "run_local", text: "offline" } });
    const snapshot = (db: LocalReplicaEngine) => db.runQuery(getThreadSnapshot, { threadId: source.id })!;
    expect(snapshot(engine).messages.at(-1)?.origin).toBe("user");
    const serverSql = server.threads.get(source.id)!.sql;
    for (const db of [serverSql, sql]) {
      db.exec("ALTER TABLE messages DROP COLUMN origin");
      db.exec("ALTER TABLE messages DROP COLUMN from_thread_id");
    }
    const reopened = new LocalReplicaEngine(sql);
    expect(reopened.initializeForUser(SYNC_USER).reset).toBe(false);
    expect(reopened.getPendingMutations()).toEqual(engine.getPendingMutations());
    expect(reopened.getPendingMutations()).toHaveLength(1);
    reopened.applySnapshot(new ThreadStore(serverSql).getSnapshot());
    expect(snapshot(reopened).messages.map(m => m.text)).toEqual(["legacy", "offline"]);
    expect(threadEvents(snapshot(reopened)).filter(e => e.kind === "message").map(e => e.actor.kind))
      .toEqual(["unknown", "user"]);
  });
});
