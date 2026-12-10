import { useCallback, useMemo, useState, type MouseEvent } from "react";
import { Button, Spinner } from "@heroui/react";
import {
  ArrowUpRight,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CornerDownRight,
  ListPlus,
  MousePointerClick,
  X,
} from "lucide-react";
import { formatUserActionMessage, parseUserActionMessage, splitA2uiSegments } from "../../domain/a2ui.ts";
import {
  buildConversationFeed,
  childThreadIdFromStep,
  parseSubAgentResult,
  type FeedEntry,
  type SubAgentResult,
} from "../../domain/conversation-feed.ts";
import { resolveResourceDestinationUrl, type ResourceAssociation } from "../../domain/resources.ts";
import type { ThreadMessage, ThreadSnapshot, ThreadSummary, TimelineItem } from "../../domain/thread.ts";
import { ApprovalPromptCard, MessageCard } from "#ui-kit";
import { humanizeToolName, ResourceStateGlyph, ResourceTypeIcon, SectionIcon } from "../ui/icons.tsx";
import { MarkdownView } from "./MarkdownView.tsx";
import { A2uiBlock } from "./A2uiSurface.tsx";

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

      {thread.queuedCommands.length > 0 && (
        <div className="space-y-1 rounded-xl border border-border/70 px-3 py-2 text-xs text-muted">
          <div className="flex items-center gap-1.5 font-medium text-foreground/80">
            <ListPlus className="size-3.5" />
            <span>Queued</span>
            <span className="tabular-nums">{thread.queuedCommands.length}</span>
          </div>
          {thread.queuedCommands.map((cmd) => (
            <div key={cmd.id} className="truncate">
              {cmd.text}
            </div>
          ))}
        </div>
      )}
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
        <ApprovalPromptCard
          title={entry.approval.title}
          description={entry.approval.description}
          command={entry.approval.command}
          status={entry.approval.status}
          busy={props.sending}
          onApprove={() => props.onResolveApproval(entry.approval.id, "approved")}
          onDeny={() => props.onResolveApproval(entry.approval.id, "denied")}
        />
      );
    case "error":
      return (
        <div
          role="alert"
          data-feed-error={entry.key}
          className="flex items-start gap-2.5 rounded-xl border border-danger/25 bg-danger-soft/20 py-2 pr-1.5 pl-3"
        >
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-danger" />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-sm font-medium text-foreground md:text-[0.8125rem]">{entry.title}</p>
            <p className="text-sm break-words text-muted md:text-xs">{entry.message}</p>
            {entry.budget && props.onOpenUsage && (
              <Button size="sm" variant="secondary" onPress={props.onOpenUsage} className="mt-1">
                Usage &amp; limits
              </Button>
            )}
          </div>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => props.onDismiss(entry.key)}
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-default hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>
      );
    case "message":
      return <MessageRow message={entry.message} {...props} />;
  }
}

function MessageRow(props: ConversationFeedProps & { readonly message: ThreadMessage }) {
  const { message: msg, thread } = props;
  const timestamp = new Date(msg.createdAtMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  if (msg.role === "user") {
    const action = parseUserActionMessage(msg.text);
    if (action) {
      const detail = Object.entries(action.context)
        .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(" · ");
      return (
        <div className="flex justify-end" title={timestamp}>
          <span className="inline-flex max-w-[88%] items-center gap-1.5 truncate rounded-full bg-default/70 px-3 py-1 text-xs text-muted">
            <MousePointerClick aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="font-medium text-foreground/85">{action.name}</span>
            {detail && <span className="truncate">{detail}</span>}
          </span>
        </div>
      );
    }
    const sub = parseSubAgentResult(msg.text);
    if (sub) {
      return (
        <SubAgentResultCard
          result={sub}
          summary={props.threadsById.get(sub.threadId)}
          onSelectThread={props.onSelectThread}
        />
      );
    }
  }

  const inlineResources = (msg.inlineResourceIds ?? [])
    .map((id) => thread.resources.find((r) => r.id === id))
    .filter((r): r is ResourceAssociation => r !== undefined);
  const segments = msg.role === "assistant" ? splitA2uiSegments(msg.text) : null;
  const text = segments
    ? segments
        .filter((s) => s.kind === "markdown")
        .map((s) => (s.kind === "markdown" ? s.text : ""))
        .join("\n\n")
    : msg.text;
  const surfaces = segments?.filter((s) => s.kind === "a2ui") ?? [];

  return (
    <div data-message-id={msg.id} onContextMenu={(e) => props.onMessageContextMenu?.(e, msg)}>
      <MessageCard
        role={msg.role}
        text={text}
        streaming={msg.streaming}
        timestamp={timestamp}
        footer={
          inlineResources.length > 0 ? (
            <>
              {inlineResources.map((res) => (
                <a
                  key={res.id}
                  href={resolveResourceDestinationUrl(res, thread.id)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-9 max-w-full items-center gap-2 rounded-xl border border-border bg-surface px-3 text-sm font-medium text-foreground transition-colors hover:bg-default/60 md:min-h-8 md:text-xs"
                >
                  <ResourceTypeIcon type={res.type} />
                  <span className="truncate">{res.displayName}</span>
                  <ResourceStateGlyph resource={res} />
                  <ArrowUpRight aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
                </a>
              ))}
            </>
          ) : undefined
        }
      >
        {surfaces.length > 0 &&
          surfaces.map((s, i) =>
            s.kind === "a2ui" ? (
              <A2uiBlock
                key={i}
                source={s.source}
                complete={s.complete && !msg.streaming}
                onAction={(action) => props.onSendText(formatUserActionMessage(action))}
              />
            ) : null,
          )}
      </MessageCard>
    </div>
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

function SubAgentResultCard(props: {
  readonly result: SubAgentResult;
  readonly summary: ThreadSummary | undefined;
  readonly onSelectThread?: (threadId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const failed = props.result.status === "failed";
  return (
    <div className="rounded-xl border border-border/70 px-3 py-2">
      <div className="flex items-center gap-2 text-xs">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left text-muted hover:text-foreground"
        >
          <ChevronRight
            aria-hidden="true"
            className={`size-3.5 shrink-0 transition-transform duration-150 ${open ? "rotate-90" : ""}`}
          />
          {failed ? (
            <CircleAlert aria-hidden="true" className="size-3.5 shrink-0 text-danger" />
          ) : (
            <CircleCheck aria-hidden="true" className="size-3.5 shrink-0" />
          )}
          <span className="shrink-0">Sub-agent {failed ? "failed" : "finished"}</span>
          <span className="truncate font-medium text-foreground/85">{props.summary?.title ?? props.result.title}</span>
        </button>
        {props.onSelectThread && (
          <button
            type="button"
            onClick={() => props.onSelectThread?.(props.result.threadId)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-muted hover:bg-default hover:text-foreground"
          >
            Open
            <ArrowUpRight aria-hidden="true" className="size-3" />
          </button>
        )}
      </div>
      {open && (
        <div className="mt-2 border-t border-border/60 pt-2">
          <MarkdownView text={props.result.body} />
        </div>
      )}
    </div>
  );
}

function StepStatusGlyph(props: { readonly status: TimelineItem["status"] }) {
  switch (props.status) {
    case "running":
      return <Spinner size="sm" className="size-3" />;
    case "failed":
      return <CircleAlert role="img" aria-label="Failed" className="size-3.5 shrink-0 text-danger" />;
    case "waiting_approval":
      return <CircleAlert role="img" aria-label="Needs approval" className="size-3.5 shrink-0 text-warning" />;
    default:
      return <CircleCheck role="img" aria-label="Done" className="size-3.5 shrink-0 text-muted/70" />;
  }
}

/**
 * Agent steps (tool calls, checkpoints, recoveries) collapse into a single quiet line:
 * "6 steps · 1 failed". Sub-agents spawned in the group stay visible underneath.
 */
function StepsGroup(props: {
  readonly items: readonly TimelineItem[];
  readonly threadsById: ReadonlyMap<string, ThreadSummary>;
  readonly onSelectThread?: (threadId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const running = props.items.filter((i) => i.status === "running");
  const failed = props.items.filter((i) => i.status === "failed").length;
  const children = props.items
    .map((i) => childThreadIdFromStep(i))
    .filter((id): id is string => id !== null);
  const current = running[running.length - 1];

  return (
    <div className="w-full min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-7 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-xs text-muted transition-colors hover:bg-default/60 hover:text-foreground"
      >
        <ChevronRight
          aria-hidden="true"
          className={`size-3.5 shrink-0 transition-transform duration-150 ${open ? "rotate-90" : ""}`}
        />
        {current ? <Spinner size="sm" className="size-3" /> : null}
        <span className="truncate">
          {current
            ? humanizeToolName(current.title)
            : `${props.items.length} ${props.items.length === 1 ? "step" : "steps"}`}
        </span>
        {failed > 0 && <span className="shrink-0 text-danger">· {failed} failed</span>}
      </button>

      {open && (
        <ul className="mt-0.5 ml-3.5 space-y-px border-l border-border/70 pl-2">
          {props.items.map((item) => {
            const hasDetail = Boolean(item.summary || item.output || item.diff);
            const expanded = detailId === item.id;
            return (
              <li key={item.id}>
                <button
                  type="button"
                  disabled={!hasDetail}
                  aria-expanded={hasDetail ? expanded : undefined}
                  onClick={() => setDetailId(expanded ? null : item.id)}
                  className="flex min-h-6 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left text-xs text-foreground/80 transition-colors enabled:hover:bg-default/60"
                >
                  <StepStatusGlyph status={item.status} />
                  <span className="truncate">{humanizeToolName(item.title)}</span>
                </button>
                {expanded && (
                  <div className="my-1 ml-5 space-y-1">
                    {item.summary && <p className="text-xs text-muted">{item.summary}</p>}
                    {(item.output || item.diff) && (
                      <pre className="max-h-52 overflow-auto rounded-lg border border-border/70 bg-surface-secondary px-2.5 py-2 font-mono text-[0.6875rem] leading-relaxed whitespace-pre-wrap break-words text-foreground">
                        {item.output ?? item.diff}
                      </pre>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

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
