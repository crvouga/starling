import { describe, expect, it } from "vitest";
import {
  buildConversationFeed,
  childThreadIdFromStep,
  parseSubAgentResult,
  type FeedSource,
} from "../src/domain/conversation-feed.ts";
import type { TimelineItem } from "../src/domain/thread.ts";

const step = (id: string, atMs: number, extra: Partial<TimelineItem> = {}): TimelineItem => ({
  id,
  kind: "tool_call",
  title: "exec_command",
  status: "completed",
  createdAtMs: atMs,
  updatedAtMs: atMs,
  ...extra,
});

const base: FeedSource = {
  messages: [],
  timeline: [],
  approvals: [],
  runs: [],
  providerFailure: null,
  executionFailure: null,
};

describe("conversation feed", () => {
  it("interleaves messages, grouped steps and an inline error in the order they happened", () => {
    const feed = buildConversationFeed({
      ...base,
      messages: [
        { id: "u1", role: "user", text: "go", createdAtMs: 100 },
        { id: "a1", role: "assistant", text: "done", createdAtMs: 400 },
        { id: "u2", role: "user", text: "again", createdAtMs: 500 },
      ],
      timeline: [step("t1", 200), step("t2", 300), step("t3", 600)],
      runs: [{ id: "r2", status: "failed", startedAtMs: 500, updatedAtMs: 700, errorCode: "MAX_STEPS_EXCEEDED", errorMessage: "Run reached its 10-step limit." }],
    });
    expect(feed.map((e) => e.kind)).toEqual(["message", "steps", "message", "message", "steps", "error"]);
    const firstSteps = feed[1];
    expect(firstSteps?.kind === "steps" && firstSteps.items.map((i) => i.id)).toEqual(["t1", "t2"]);
    expect(feed[5]).toMatchObject({ kind: "error", key: "run:r2", title: "Step limit reached", budget: false });
  });

  it("drops dismissed errors and does not duplicate a provider failure already shown on its run", () => {
    const source: FeedSource = {
      ...base,
      runs: [{ id: "r1", status: "failed", startedAtMs: 1, updatedAtMs: 2, errorCode: "MONTHLY_BUDGET_EXCEEDED", errorMessage: "cap" }],
      providerFailure: { code: "MONTHLY_BUDGET_EXCEEDED", message: "cap", kind: "quota", recoverable: true, occurredAtMs: 2 },
    };
    const feed = buildConversationFeed(source);
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ kind: "error", budget: true });
    expect(buildConversationFeed(source, new Set(["run:r1"]))).toEqual([]);
  });

  it("keeps a streaming message at the live edge", () => {
    const feed = buildConversationFeed({
      ...base,
      messages: [{ id: "a", role: "assistant", text: "…", createdAtMs: 10, streaming: true }],
      timeline: [step("t", 20)],
    });
    expect(feed.map((e) => e.kind)).toEqual(["steps", "message"]);
  });

  it("parses sub-agent results and child ids from spawn steps", () => {
    expect(
      parseSubAgentResult('<sub_agent_result thread_id="thr_1" title="Fix CI" status="completed">\nall green\n</sub_agent_result>'),
    ).toEqual({ threadId: "thr_1", title: "Fix CI", status: "completed", body: "all green" });
    expect(parseSubAgentResult("plain text")).toBeNull();
    expect(childThreadIdFromStep(step("s", 1, { title: "thread_create_child", output: '{"threadId":"thr_9"}' }))).toBe("thr_9");
    expect(childThreadIdFromStep(step("s", 1))).toBeNull();
  });
});
