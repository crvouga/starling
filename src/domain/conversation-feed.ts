import { threadEvents, type EventActor, type EventSource } from "./events.ts";
import type { ThreadMessage, TimelineItem, ApprovalRequest } from "./thread.ts";

/**
 * One chronological stream for the conversation: messages, agent steps (grouped), approvals and
 * errors all flow in the order they happened. Nothing is pinned to the top of the thread — an
 * error appears where it occurred and can be dismissed there.
 */
export type FeedEntry =
  | { readonly kind: "message"; readonly key: string; readonly atMs: number; readonly actor: EventActor; readonly message: ThreadMessage }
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

export type FeedSource = Omit<EventSource, "id" | "userId"> & Partial<Pick<EventSource, "id" | "userId">>;

const BUDGET_CODES = new Set(["MONTHLY_BUDGET_EXCEEDED", "RUN_TOKEN_BUDGET_EXCEEDED"]);
/** Codes with their own title; a step limit is not a usage (spend) limit. */
const KNOWN_ERROR_CODES = new Set([...BUDGET_CODES, "MAX_STEPS_EXCEEDED", "RUN_INTERRUPTED", "CONTROL_PLANE_UNAVAILABLE"]);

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
  const feed: FeedEntry[] = [];
  const live: FeedEntry[] = [];
  let group: TimelineItem[] | undefined;
  for (const event of threadEvents({ id: "", userId: "", ...thread })) {
    const { id: key, atMs } = event;
    switch (event.kind) {
      case "message": {
        // Keep in-flight text at the live edge without changing its actual timestamp.
        const target = event.message.streaming ? live : feed;
        target.push({ kind: "message", key, atMs, actor: event.actor, message: event.message });
        if (target === feed) group = undefined;
        break;
      }
      case "progress":
        if (!group || group[0]?.runId !== event.runId) {
          group = [];
          feed.push({ kind: "steps", key, atMs, items: group });
        }
        group.push(event.item);
        break;
      case "approval":
        feed.push({ kind: "approval", key, atMs, approval: event.approval });
        group = undefined;
        break;
      case "decision":
      case "run_started":
        // The approval card reflects its decision. Run progress is shown through its steps.
        break;
      case "run_finished": {
        const { run } = event;
        if (run.status !== "failed" || !run.errorMessage || dismissed.has(key)) break;
        const code = run.errorCode ?? "RUN_FAILED";
        feed.push({ kind: "error", key, atMs, code, title: errorTitle(code),
          message: run.errorMessage, budget: BUDGET_CODES.has(code) });
        group = undefined;
        break;
      }
      case "failure":
        if (event.recovered || dismissed.has(key)) break;
        feed.push({ kind: "error", key, atMs, code: event.code, message: event.message,
          title: event.source === "execution" ? "Execution interrupted"
            : KNOWN_ERROR_CODES.has(event.code) ? errorTitle(event.code)
            : event.quota ? "Usage limit reached" : "Model provider issue",
          budget: event.quota || BUDGET_CODES.has(event.code) });
        group = undefined;
        break;
    }
  }
  return feed.concat(live);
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

/** Only the delivery envelope identifies the sender. Text alone can be pasted by anyone. */
export function deliveredSubAgentResult(message: ThreadMessage): SubAgentResult | null {
  if (message.origin !== "child_thread" || !message.fromThreadId) return null;
  const result = parseSubAgentResult(message.text);
  return result?.threadId === message.fromThreadId ? result : null;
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
