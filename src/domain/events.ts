import type { AgentRunSummary } from "./lifecycle.ts";
import type { ApprovalRequest, ThreadMessage, ThreadSnapshot, TimelineItem } from "./thread.ts";

export type EventActor =
  | { readonly kind: "user"; readonly userId: string }
  | { readonly kind: "agent"; readonly threadId: string }
  | { readonly kind: "system" | "automation" | "webhook" | "unknown" };

interface EventRecord {
  /** Unique within the thread. Stable across stream updates, snapshots and replay. */
  readonly id: string;
  readonly threadId: string;
  readonly atMs: number;
  readonly actor: EventActor;
  readonly runId?: string;
}

export type Event = EventRecord & (
  | { readonly kind: "message"; readonly message: ThreadMessage }
  | { readonly kind: "progress"; readonly item: TimelineItem }
  | { readonly kind: "approval" | "decision"; readonly approval: ApprovalRequest }
  | { readonly kind: "run_started" | "run_finished"; readonly run: AgentRunSummary }
  | { readonly kind: "failure"; readonly source: "provider" | "execution"; readonly code: string; readonly message: string; readonly quota: boolean; readonly recovered: boolean }
);

export type EventSource = Pick<ThreadSnapshot,
  "id" | "userId" | "messages" | "timeline" | "approvals" | "runs" | "providerFailure" | "executionFailure"
>;

export function sender(thread: Pick<EventSource,"id" | "userId">, message: Pick<ThreadMessage,"role" | "origin" | "fromThreadId">): EventActor {
  if (message.role === "assistant") return { kind: "agent", threadId: thread.id };
  if (message.role === "system") return { kind: "system" };
  switch (message.origin) {
    case "user": return { kind: "user", userId: thread.userId };
    case "parent_thread":
    case "child_thread":
      return message.fromThreadId ? { kind: "agent", threadId: message.fromThreadId } : { kind: "unknown" };
    case "automation":
    case "webhook": return { kind: message.origin };
    // Legacy user-role rows also include machine deliveries. Text is never proof of authorship.
    default: return { kind: "unknown" };
  }
}

/**
 * Project the loaded snapshot after optimistic edits and stream overlays. Each mutable step
 * retains its identity and current state. No second log, synthetic token events or invented
 * intermediate transitions. Within a timestamp, stable sort preserves each table's seq order.
 */
export function threadEvents(thread: EventSource): Event[] {
  const events: Event[] = [];
  const threadId = thread.id;
  const agent = { kind: "agent", threadId } as const;
  const system = { kind: "system" } as const;
  for (const message of thread.messages) {
    events.push({ kind: "message", id: `msg:${message.id}`, threadId, runId: message.runId,
      actor: sender(thread, message), atMs: message.createdAtMs, message });
  }
  for (const run of thread.runs) {
    events.push({ kind: "run_started", id: `start:${run.id}`, threadId, actor: system,
      runId: run.id, atMs: run.startedAtMs, run });
  }
  for (const item of thread.timeline) {
    const actor = item.kind === "recovery" || item.kind === "error" || item.kind === "resource_event" ? system : agent;
    events.push({ kind: "progress", id: `steps:${item.id}`, threadId, runId: item.runId,
      actor, atMs: item.createdAtMs, item });
  }
  for (const approval of thread.approvals) {
    events.push({ kind: "approval", id: `approval:${approval.id}`, threadId, actor: agent,
      runId: approval.runId, atMs: approval.createdAtMs, approval });
    if (approval.status !== "pending" && approval.resolvedAtMs != null) {
      events.push({ kind: "decision", id: `decision:${approval.id}`, threadId,
        actor: { kind: "user", userId: thread.userId }, runId: approval.runId, atMs: approval.resolvedAtMs, approval });
    }
  }
  const provider = thread.providerFailure;
  let reportedByRun = false;
  for (const run of thread.runs) {
    if (run.status !== "completed" && run.status !== "failed" && run.status !== "cancelled") continue;
    events.push({ kind: "run_finished", id: `run:${run.id}`, threadId, actor: system,
      runId: run.id, atMs: run.updatedAtMs, run });
    if (provider && run.status === "failed" && run.errorMessage && run.errorCode === provider.code
      && (provider.runId ? run.id === provider.runId : run.updatedAtMs === provider.occurredAtMs)) reportedByRun = true;
  }
  if (provider && !reportedByRun) {
    events.push({ kind: "failure", source: "provider", id: `provider:${provider.code}:${provider.occurredAtMs}`,
      threadId, actor: system, atMs: provider.occurredAtMs, code: provider.code,
      message: provider.message, quota: provider.kind === "quota", recovered: false });
  }
  const execution = thread.executionFailure;
  if (execution && !thread.runs.some(run => run.status === "failed" && run.errorMessage && execution.runId === run.id)) {
    events.push({ kind: "failure", source: "execution", id: `execution:${execution.code}:${execution.occurredAtMs}`,
      threadId, actor: system, atMs: execution.occurredAtMs, code: execution.code, message: execution.message, quota: false, recovered: execution.recovered });
  }
  return events.sort((a, b) => a.atMs - b.atMs);
}
