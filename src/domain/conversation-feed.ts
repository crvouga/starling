import type { ThreadSnapshot, ThreadMessage, TimelineItem, ApprovalRequest } from "./thread.ts";

/**
 * One chronological stream for the conversation: messages, agent steps (grouped), approvals and
 * errors all flow in the order they happened. Nothing is pinned to the top of the thread — an
 * error appears where it occurred and can be dismissed there.
 */
export type FeedEntry =
  | { readonly kind: "message"; readonly key: string; readonly atMs: number; readonly message: ThreadMessage }
  | { readonly kind: "steps"; readonly key: string; readonly atMs: number; readonly items: readonly TimelineItem[] }
  | { readonly kind: "approval"; readonly key: string; readonly atMs: number; readonly approval: ApprovalRequest }
  | {
      readonly kind: "error";
      /** Stable id used for dismissal. */
      readonly key: string;
      readonly atMs: number;
      readonly code: string;
      readonly title: string;
      readonly message: string;
      /** Spend-limit errors offer a shortcut to usage & limits. */
      readonly budget: boolean;
    };

export type FeedSource = Pick<
  ThreadSnapshot,
  "messages" | "timeline" | "approvals" | "runs" | "providerFailure" | "executionFailure"
>;

const BUDGET_CODES = new Set(["MONTHLY_BUDGET_EXCEEDED", "RUN_TOKEN_BUDGET_EXCEEDED"]);

function errorTitle(code: string): string {
  switch (code) {
    case "MONTHLY_BUDGET_EXCEEDED":
      return "Monthly budget reached";
    case "RUN_TOKEN_BUDGET_EXCEEDED":
      return "Run token budget reached";
    case "MAX_STEPS_EXCEEDED":
      return "Step limit reached";
    case "RUN_INTERRUPTED":
      return "Run interrupted";
    case "CONTROL_PLANE_UNAVAILABLE":
      return "Could not start the run";
    default:
      return "Run failed";
  }
}

export function buildConversationFeed(thread: FeedSource, dismissed: ReadonlySet<string> = new Set()): FeedEntry[] {
  const raw: FeedEntry[] = [];

  for (const message of thread.messages) {
    // A message still streaming belongs at the live edge of the conversation.
    raw.push({
      kind: "message",
      key: `msg:${message.id}`,
      atMs: message.streaming ? Number.POSITIVE_INFINITY : message.createdAtMs,
      message,
    });
  }
  for (const item of thread.timeline) {
    raw.push({ kind: "steps", key: `steps:${item.id}`, atMs: item.createdAtMs, items: [item] });
  }
  for (const approval of thread.approvals) {
    raw.push({ kind: "approval", key: `approval:${approval.id}`, atMs: approval.createdAtMs, approval });
  }

  const failedRunCodes = new Set<string>();
  for (const run of thread.runs) {
    if (run.status !== "failed" || !run.errorMessage) continue;
    const code = run.errorCode ?? "RUN_FAILED";
    failedRunCodes.add(code);
    raw.push({
      kind: "error",
      key: `run:${run.id}`,
      atMs: run.updatedAtMs,
      code,
      title: errorTitle(code),
      message: run.errorMessage,
      budget: BUDGET_CODES.has(code),
    });
  }
  const provider = thread.providerFailure;
  if (provider && !failedRunCodes.has(provider.code)) {
    raw.push({
      kind: "error",
      key: `provider:${provider.code}:${provider.occurredAtMs}`,
      atMs: provider.occurredAtMs,
      code: provider.code,
      title: provider.kind === "quota" ? "Usage limit reached" : "Model provider issue",
      message: provider.message,
      budget: provider.kind === "quota" || BUDGET_CODES.has(provider.code),
    });
  }
  const execution = thread.executionFailure;
  if (execution && !execution.recovered) {
    raw.push({
      kind: "error",
      key: `execution:${execution.code}:${execution.occurredAtMs}`,
      atMs: execution.occurredAtMs,
      code: execution.code,
      title: "Execution interrupted",
      message: execution.message,
      budget: false,
    });
  }

  const ordered = raw
    .filter((e) => e.kind !== "error" || !dismissed.has(e.key))
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => a.entry.atMs - b.entry.atMs || a.index - b.index)
    .map((x) => x.entry);

  // Consecutive agent steps collapse into one compact group.
  const feed: FeedEntry[] = [];
  for (const entry of ordered) {
    const prev = feed[feed.length - 1];
    if (entry.kind === "steps" && prev?.kind === "steps") {
      feed[feed.length - 1] = { ...prev, items: [...prev.items, ...entry.items] };
    } else {
      feed.push(entry);
    }
  }
  return feed;
}

/** `<sub_agent_result thread_id=".." title=".." status="..">body</sub_agent_result>` relayed from a child thread. */
export interface SubAgentResult {
  readonly threadId: string;
  readonly title: string;
  readonly status: "completed" | "failed";
  readonly body: string;
}

export function parseSubAgentResult(text: string): SubAgentResult | null {
  const m = /^\s*<sub_agent_result\s+thread_id="([^"]*)"\s+title="([^"]*)"\s+status="(completed|failed)">\n?([\s\S]*?)\n?<\/sub_agent_result>\s*$/.exec(
    text,
  );
  if (!m) return null;
  return { threadId: m[1]!, title: m[2]!, status: m[3] as "completed" | "failed", body: m[4]! };
}

/** The child thread id a `thread_create_child` step produced (from its JSON output), if any. */
export function childThreadIdFromStep(item: TimelineItem): string | null {
  if (item.title !== "thread_create_child" || !item.output) return null;
  try {
    const parsed = JSON.parse(item.output) as { threadId?: unknown };
    return typeof parsed.threadId === "string" ? parsed.threadId : null;
  } catch {
    return /"threadId"\s*:\s*"([^"]+)"/.exec(item.output)?.[1] ?? null;
  }
}
