import { useCallback, useEffect, useMemo, useState, type MouseEvent } from "react";
import { Alert, Button, CloseButton } from "@heroui/react";
import { ChatMessage } from "@heroui-pro/react/chat-message";
import { ChatMessageActions } from "@heroui-pro/react/chat-message-actions";
import { ChatSource } from "@heroui-pro/react/chat-source";
import { ChatTool, ChatToolGroup } from "@heroui-pro/react/chat-tool";
import { Markdown, StreamMarkdown } from "@heroui-pro/react/markdown";
import { TextShimmer } from "@heroui-pro/react/text-shimmer";
import { ArrowUpRight, CornerDownRight, MousePointerClick } from "lucide-react";
import { formatUserActionMessage, parseUserActionMessage, splitA2uiSegments } from "../../domain/a2ui.ts";
import {
  buildConversationFeed,
  childThreadIdFromStep,
  parseSubAgentResult,
  type FeedEntry,
  type SubAgentResult,
} from "../../domain/conversation-feed.ts";
import { formatDurationSeconds } from "../../domain/cost.ts";
import { resolveResourceDestinationUrl, type ResourceAssociation } from "../../domain/resources.ts";
import type { ApprovalRequest, ThreadMessage, ThreadSnapshot, ThreadSummary, TimelineItem } from "../../domain/thread.ts";
import { resourceLinkHandlers, useResourceOpener } from "../resource-opener.ts";
import { humanizeToolName, ResourceStateGlyph, ResourceTypeIcon, SectionIcon } from "../ui/icons.tsx";
import { A2uiBlock } from "./A2uiSurface.tsx";

/**
 * The conversation, built from HeroUI Pro's AI components: `ChatMessage` turns with `Markdown` /
 * `StreamMarkdown`, `ChatToolGroup` + `ChatTool` for agent steps and approvals, `ChatSource` chips for
 * resources and `ChatMessageActions`. It renders inside `ChatConversation.Content` (see ThreadPane).
 */

const DISMISSED_KEY = "starling:dismissed-errors";
const MAX_DISMISSED = 300;

function readDismissed(): Set<string> {
  try {
    const raw = localStorage.getItem(DISMISSED_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

/** Dismissed inline errors, remembered per browser (keys are scoped by thread). */
function useDismissedErrors(threadId: string) {
  const [all, setAll] = useState<Set<string>>(readDismissed);
  const prefix = `${threadId}|`;
  const dismissed = useMemo(
    () => new Set([...all].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length))),
    [all, prefix],
  );
  const dismiss = useCallback(
    (key: string) => {
      setAll((prev) => {
        const next = new Set(prev).add(`${prefix}${key}`);
        const trimmed = [...next].slice(-MAX_DISMISSED);
        try {
          localStorage.setItem(DISMISSED_KEY, JSON.stringify(trimmed));
        } catch {}
        return new Set(trimmed);
      });
    },
    [prefix],
  );
  return { dismissed, dismiss };
}

export interface ConversationFeedProps {
  readonly thread: ThreadSnapshot;
  readonly threadsById: ReadonlyMap<string, ThreadSummary>;
  readonly sending: boolean;
  readonly onResolveApproval: (approvalId: string, decision: "approved" | "denied") => void;
  readonly onOpenUsage?: () => void;
  readonly onSelectThread?: (threadId: string) => void;
  /** Sends a message on the user's behalf (A2UI actions). */
  readonly onSendText: (text: string) => void;
  readonly onMessageContextMenu?: (e: MouseEvent<HTMLElement>, message: ThreadMessage) => void;
}

export function ConversationFeed(props: ConversationFeedProps) {
  const { thread } = props;
  const { dismissed, dismiss } = useDismissedErrors(thread.id);
  const feed = useMemo(() => buildConversationFeed(thread, dismissed), [thread, dismissed]);
  return (
    <>
      {feed.map((entry) => (
        <FeedRow key={entry.key} entry={entry} {...props} onDismiss={dismiss} />
      ))}
    </>
  );
}

function FeedRow(props: ConversationFeedProps & { readonly entry: FeedEntry; readonly onDismiss: (key: string) => void }) {
  const { entry } = props;
  switch (entry.kind) {
    case "steps":
      return <StepsGroup items={entry.items} threadsById={props.threadsById} onSelectThread={props.onSelectThread} />;
    case "approval":
      return (
        <ApprovalTool
          approval={entry.approval}
          busy={props.sending}
          onApprove={() => props.onResolveApproval(entry.approval.id, "approved")}
          onDeny={() => props.onResolveApproval(entry.approval.id, "denied")}
        />
      );
    case "error":
      return (
        <Alert status="danger" data-feed-error={entry.key} className="rounded-xl">
          <Alert.Indicator />
          <Alert.Content className="min-w-0">
            <Alert.Title>{entry.title}</Alert.Title>
            <Alert.Description className="break-words">{entry.message}</Alert.Description>
            {entry.budget && props.onOpenUsage && (
              <Button size="sm" variant="secondary" onPress={props.onOpenUsage} className="mt-2 self-start">
                Usage &amp; limits
              </Button>
            )}
          </Alert.Content>
          <CloseButton aria-label="Dismiss error" onPress={() => props.onDismiss(entry.key)} />
        </Alert>
      );
    case "message":
      return <MessageRow message={entry.message} {...props} />;
  }
}

/** Resources mentioned in a message, as citation-style chips that open in the resource viewer. */
function ResourceSources(props: { readonly resources: readonly ResourceAssociation[]; readonly threadId: string }) {
  const opener = useResourceOpener();
  if (props.resources.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {props.resources.map((res) => (
        <ChatSource key={res.id} href={resolveResourceDestinationUrl(res, props.threadId)} title={res.displayName} enablePreview={false}>
          <ChatSource.Trigger onClick={resourceLinkHandlers(opener, res, props.threadId).onClick}>
            <ChatSource.Icon>
              <ResourceTypeIcon type={res.type} className="size-3.5" />
            </ChatSource.Icon>
            <ChatSource.Title>{res.displayName}</ChatSource.Title>
            <ResourceStateGlyph resource={res} />
          </ChatSource.Trigger>
        </ChatSource>
      ))}
    </div>
  );
}

function MessageRow(props: ConversationFeedProps & { readonly message: ThreadMessage }) {
  const { message: msg, thread } = props;
  const timestamp = new Date(msg.createdAtMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const inlineResources = (msg.inlineResourceIds ?? [])
    .map((id) => thread.resources.find((r) => r.id === id))
    .filter((r): r is ResourceAssociation => r !== undefined);
  const onContextMenu = (e: MouseEvent<HTMLElement>) => props.onMessageContextMenu?.(e, msg);

  if (msg.role === "user") {
    const sub = parseSubAgentResult(msg.text);
    if (sub) {
      return <SubAgentResultTool result={sub} summary={props.threadsById.get(sub.threadId)} onSelectThread={props.onSelectThread} />;
    }
    const action = parseUserActionMessage(msg.text);
    return (
      <ChatMessage.User data-message-id={msg.id} title={timestamp} onContextMenu={onContextMenu}>
        <ChatMessage.Bubble>
          <ChatMessage.Content className="break-words whitespace-pre-wrap">
            {action ? (
              <span className="inline-flex items-center gap-1.5">
                <MousePointerClick aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
                <span className="font-medium">{action.name}</span>
                {Object.keys(action.context).length > 0 && (
                  <span className="text-muted">
                    {Object.entries(action.context)
                      .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
                      .join(" · ")}
                  </span>
                )}
              </span>
            ) : (
              msg.text
            )}
          </ChatMessage.Content>
        </ChatMessage.Bubble>
        <ResourceSources resources={inlineResources} threadId={thread.id} />
      </ChatMessage.User>
    );
  }

  // Assistant (and system) turns: no persona, no byline — the text is the message.
  const segments = splitA2uiSegments(msg.text);
  const text = segments
    .map((s) => (s.kind === "markdown" ? s.text : ""))
    .filter((s) => s.length > 0)
    .join("\n\n");
  const surfaces = segments.filter((s) => s.kind === "a2ui");
  const hasText = text.trim().length > 0;
  return (
    <ChatMessage.Assistant data-message-id={msg.id} title={timestamp} onContextMenu={onContextMenu}>
      <ChatMessage.Body>
        <ChatMessage.Content aria-busy={msg.streaming || undefined}>
          {msg.streaming ? (
            hasText ? (
              <StreamMarkdown isStreaming>{text}</StreamMarkdown>
            ) : (
              <TextShimmer className="text-muted">Thinking…</TextShimmer>
            )
          ) : (
            hasText && <Markdown>{text}</Markdown>
          )}
          {surfaces.map((s, i) =>
            s.kind === "a2ui" ? (
              <A2uiBlock
                key={i}
                source={s.source}
                complete={s.complete && !msg.streaming}
                onAction={(action) => props.onSendText(formatUserActionMessage(action))}
              />
            ) : null,
          )}
        </ChatMessage.Content>
        <ResourceSources resources={inlineResources} threadId={thread.id} />
        {!msg.streaming && hasText && (
          <ChatMessageActions>
            <ChatMessageActions.Copy
              aria-label="Copy message"
              tooltip="Copy"
              onPress={() => void navigator.clipboard?.writeText(text).catch(() => {})}
            />
          </ChatMessageActions>
        )}
      </ChatMessage.Body>
    </ChatMessage.Assistant>
  );
}

/** A sub-agent's report back to its parent: a tool result whose output is the sub-agent's answer. */
function SubAgentResultTool(props: {
  readonly result: SubAgentResult;
  readonly summary: ThreadSummary | undefined;
  readonly onSelectThread?: (threadId: string) => void;
}) {
  const failed = props.result.status === "failed";
  return (
    <ChatTool state={failed ? "output-error" : "output-available"} isExpandable>
      <ChatTool.Trigger>
        <ChatTool.StatusIcon />
        <span className="shrink-0">Sub-agent {failed ? "failed" : "finished"}</span>
        <span className="truncate font-medium">{props.summary?.title ?? props.result.title}</span>
      </ChatTool.Trigger>
      <ChatTool.Content>
        <Markdown>{props.result.body}</Markdown>
        {props.onSelectThread && (
          <Button size="sm" variant="secondary" className="mt-2 self-start" onPress={() => props.onSelectThread?.(props.result.threadId)}>
            Open thread
            <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </Button>
        )}
      </ChatTool.Content>
    </ChatTool>
  );
}

/** An agent request that needs the user: a tool call waiting for approval, then its outcome. */
function ApprovalTool(props: {
  readonly approval: ApprovalRequest;
  readonly busy: boolean;
  readonly onApprove: () => void;
  readonly onDeny: () => void;
}) {
  const { approval } = props;
  const pending = approval.status === "pending";
  return (
    <ChatTool
      state={pending ? "requires-action" : approval.status === "approved" ? "output-available" : "output-error"}
      defaultExpanded={pending}
      isExpandable
      data-approval-id={approval.id}
    >
      <ChatTool.Trigger>
        <ChatTool.StatusIcon />
        <span className="truncate">{approval.title}</span>
        {!pending && <span className="shrink-0 text-muted">· {approval.status === "approved" ? "Approved" : "Denied"}</span>}
      </ChatTool.Trigger>
      <ChatTool.Content>
        <p className="text-sm text-muted">{approval.description}</p>
        {approval.command && <ChatTool.Args label="Command" argsText={approval.command} />}
        {pending && (
          <ChatTool.Approval>
            <ChatTool.ApprovalActions>
              <ChatTool.Reject isDisabled={props.busy} onPress={props.onDeny}>
                Deny
              </ChatTool.Reject>
              <ChatTool.Approve isDisabled={props.busy} onPress={props.onApprove}>
                Approve
              </ChatTool.Approve>
            </ChatTool.ApprovalActions>
          </ChatTool.Approval>
        )}
      </ChatTool.Content>
    </ChatTool>
  );
}

function SubAgentLine(props: {
  readonly threadId: string;
  readonly summary: ThreadSummary | undefined;
  readonly onSelectThread?: (threadId: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => props.onSelectThread?.(props.threadId)}
      className="flex min-h-7 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-xs text-muted transition-colors hover:bg-default/60 hover:text-foreground"
    >
      <CornerDownRight aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="shrink-0">Sub-agent</span>
      <span className="truncate font-medium text-foreground/85">{props.summary?.title ?? props.threadId}</span>
      {props.summary && (
        <span className="ml-auto inline-flex shrink-0 items-center gap-1">
          <SectionIcon section={props.summary.section} tone="muted" className="size-3.5" />
          <span>{props.summary.statusLabel}</span>
        </span>
      )}
    </button>
  );
}

/** A step running longer than this shows its time in amber, so a stuck step stands out. */
const SLOW_STEP_MS = 60_000;

/** The current time, ticking every second while `active`. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** How long a step ran (finished) or has been running so far (in progress). */
function stepElapsedMs(item: TimelineItem, now: number): number {
  return Math.max(0, (item.status === "running" ? now : item.updatedAtMs) - item.createdAtMs);
}

/** "12s", "2m 5s" — only once a step has taken at least a second, so instant steps stay quiet. */
function StepDuration(props: { readonly ms: number; readonly running: boolean }) {
  if (props.ms < 1000) return null;
  const slow = props.running && props.ms >= SLOW_STEP_MS;
  return (
    <span
      title={props.running ? "Running for" : "Took"}
      className={`ml-auto shrink-0 pl-2 tabular-nums ${slow ? "text-warning" : "text-muted/80"}`}
    >
      {formatDurationSeconds(props.ms / 1000)}
    </span>
  );
}

const TOOL_STATE: Record<TimelineItem["status"], "input-available" | "output-available" | "output-error" | "requires-action"> = {
  running: "input-available",
  completed: "output-available",
  failed: "output-error",
  waiting_approval: "requires-action",
};

/** One agent step (tool call, checkpoint, recovery) as a ChatTool: status, name, duration, output. */
function StepTool(props: { readonly item: TimelineItem; readonly now: number }) {
  const { item } = props;
  const failed = item.status === "failed";
  const detail = item.output ?? item.diff;
  const hasDetail = Boolean(item.summary || detail);
  return (
    <ChatTool state={TOOL_STATE[item.status]} isExpandable={hasDetail} data-step-id={item.id}>
      <ChatTool.Trigger>
        <ChatTool.StatusIcon />
        <span className="truncate">{humanizeToolName(item.title)}</span>
        <StepDuration ms={stepElapsedMs(item, props.now)} running={item.status === "running"} />
      </ChatTool.Trigger>
      {hasDetail && (
        <ChatTool.Content>
          {item.summary && !failed && <p className="text-xs text-muted">{item.summary}</p>}
          {detail && <ChatTool.Result label={item.diff && !item.output ? "Diff" : "Output"} value={detail} />}
          {failed && <ChatTool.Error label="Error" errorText={item.summary ?? "Failed"} />}
        </ChatTool.Content>
      )}
    </ChatTool>
  );
}

/**
 * Consecutive agent steps collapse into one quiet `ChatToolGroup` line — "6 steps · 1 failed · 12s",
 * or the running step's name with a live timer. Sub-agents spawned in the group stay visible below.
 */
function StepsGroup(props: {
  readonly items: readonly TimelineItem[];
  readonly threadsById: ReadonlyMap<string, ThreadSummary>;
  readonly onSelectThread?: (threadId: string) => void;
}) {
  const running = props.items.filter((i) => i.status === "running");
  const failed = props.items.filter((i) => i.status === "failed").length;
  const children = props.items.map((i) => childThreadIdFromStep(i)).filter((id): id is string => id !== null);
  const current = running[running.length - 1];
  const now = useNow(running.length > 0);
  const groupMs = current
    ? stepElapsedMs(current, now)
    : Math.max(...props.items.map((i) => i.updatedAtMs)) - Math.min(...props.items.map((i) => i.createdAtMs));

  return (
    <div className="w-full min-w-0">
      <ChatToolGroup active={Boolean(current)}>
        <ChatToolGroup.Trigger>
          <span className="truncate">
            {current ? humanizeToolName(current.title) : `${props.items.length} ${props.items.length === 1 ? "step" : "steps"}`}
          </span>
          {failed > 0 && <span className="shrink-0 pl-1 text-danger">· {failed} failed</span>}
          <StepDuration ms={groupMs} running={Boolean(current)} />
        </ChatToolGroup.Trigger>
        <ChatToolGroup.Content>
          {props.items.map((item) => (
            <StepTool key={item.id} item={item} now={now} />
          ))}
        </ChatToolGroup.Content>
      </ChatToolGroup>

      {children.length > 0 && (
        <div className="mt-0.5 space-y-px">
          {children.map((id) => (
            <SubAgentLine key={id} threadId={id} summary={props.threadsById.get(id)} onSelectThread={props.onSelectThread} />
          ))}
        </div>
      )}
    </div>
  );
}
