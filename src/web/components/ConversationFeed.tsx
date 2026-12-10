import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { Button, Spinner } from "@heroui/react";
import {
  ArrowUp,
  ArrowUpRight,
  CircleAlert,
  CircleCheck,
  CornerDownRight,
  ListPlus,
  MousePointerClick,
  Pencil,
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
import { resourceLinkClick, useResourceOpener } from "../resource-opener.ts";
import type {
  QueuedCommand,
  ThreadMessage,
  ThreadSnapshot,
  ThreadSummary,
  TimelineItem,
} from "../../domain/thread.ts";
import { ApprovalPromptCard, MessageCard } from "#ui-kit";
import { humanizeToolName, ResourceStateGlyph, ResourceTypeIcon, SectionIcon } from "../ui/icons.tsx";
import { AnimatedCount, Collapse, DisclosureChevron, FlipLayer, usePresence } from "../ui/motion.tsx";
import { formatDurationSeconds } from "../../domain/cost.ts";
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
  /** Queued follow-ups: drop one, pull it back into the composer, or send it right now (steers the active run). */
  readonly onCancelQueued?: (command: QueuedCommand) => void;
  readonly onEditQueued?: (command: QueuedCommand) => void;
  readonly onSendQueuedNow?: (command: QueuedCommand) => void;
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

      <QueuedCommands
        commands={thread.queuedCommands}
        onCancel={props.onCancelQueued}
        onEdit={props.onEditQueued}
        onSendNow={props.onSendQueuedNow}
      />
    </>
  );
}

const QUEUE_ACTION_CLASS =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-default hover:text-foreground focus-visible:outline-2 focus-visible:outline-accent";

/** Follow-ups waiting for the active run. Each can be sent now, edited, or removed. */
const queuedKey = (command: QueuedCommand) => command.id;

function QueuedCommands(props: {
  readonly commands: readonly QueuedCommand[];
  readonly onCancel?: (command: QueuedCommand) => void;
  readonly onEdit?: (command: QueuedCommand) => void;
  readonly onSendNow?: (command: QueuedCommand) => void;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const count = props.commands.length;
  // Removed or sent messages fold out of the list instead of vanishing.
  const { entries, animateEnter } = usePresence(props.commands, queuedKey);
  return (
    <Collapse open={count > 0}>
      <div
        ref={listRef}
        aria-label="Queued messages"
        role="region"
        className="rounded-xl border border-border/70 px-2 py-1.5 text-xs text-muted"
      >
        <div className="flex min-h-7 items-center gap-1.5 px-1 font-medium text-foreground/80">
          <ListPlus aria-hidden="true" className="size-3.5" />
          <span>Queued</span>
          <AnimatedCount value={count} className="tabular-nums" />
          {count > 1 && props.onCancel && (
            <button
              type="button"
              onClick={() => props.commands.forEach((cmd) => props.onCancel?.(cmd))}
              className="ml-auto rounded-md px-1.5 py-0.5 font-normal text-muted transition-colors hover:bg-default hover:text-foreground"
            >
              Clear all
            </button>
          )}
        </div>
        <FlipLayer containerRef={listRef}>
          <div role="list">
            {entries.map(({ key, item: cmd, present }) => (
              <Collapse
                key={key}
                open={present}
                appear={animateEnter}
                data-flip-id={present ? cmd.id : undefined}
                data-flip-group="queued"
              >
                <div
                  role={present ? "listitem" : undefined}
                  aria-hidden={present ? undefined : true}
                  className="group flex min-h-8 items-center gap-2 rounded-lg pr-0.5 pl-1 transition-colors hover:bg-default/50"
                >
                  <span className="w-4 shrink-0 text-center tabular-nums text-muted/70">
                    {present ? props.commands.indexOf(cmd) + 1 : ""}
                  </span>
                  <span title={cmd.text} className="min-w-0 flex-1 truncate text-foreground/85">
                    {cmd.text}
                  </span>
                  <span className="flex shrink-0 items-center opacity-100 transition-opacity md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100">
                    {props.onSendNow && (
                      <button
                        type="button"
                        aria-label={`Send now: ${cmd.text}`}
                        title="Send now (steer the current run)"
                        onClick={() => props.onSendNow?.(cmd)}
                        className={QUEUE_ACTION_CLASS}
                      >
                        <ArrowUp aria-hidden="true" className="size-3.5" />
                      </button>
                    )}
                    {props.onEdit && (
                      <button
                        type="button"
                        aria-label={`Edit queued message: ${cmd.text}`}
                        title="Edit (move back to the composer)"
                        onClick={() => props.onEdit?.(cmd)}
                        className={QUEUE_ACTION_CLASS}
                      >
                        <Pencil aria-hidden="true" className="size-3.5" />
                      </button>
                    )}
                    {props.onCancel && (
                      <button
                        type="button"
                        aria-label={`Remove queued message: ${cmd.text}`}
                        title="Remove from queue"
                        onClick={() => props.onCancel?.(cmd)}
                        className={QUEUE_ACTION_CLASS}
                      >
                        <X aria-hidden="true" className="size-3.5" />
                      </button>
                    )}
                  </span>
                </div>
              </Collapse>
            ))}
          </div>
        </FlipLayer>
      </div>
    </Collapse>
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
  const opener = useResourceOpener();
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
                  onClick={resourceLinkClick(opener, res, thread.id)}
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
          <DisclosureChevron open={open} className="size-3.5" />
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
      <Collapse open={open} lazy>
        <div className="mt-2 border-t border-border/60 pt-2">
          <MarkdownView text={props.result.body} />
        </div>
      </Collapse>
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
function StepDuration(props: { readonly ms: number; readonly running: boolean; readonly className?: string }) {
  if (props.ms < 1000) return null;
  const slow = props.running && props.ms >= SLOW_STEP_MS;
  return (
    <span
      title={props.running ? "Running for" : "Took"}
      className={`shrink-0 tabular-nums ${slow ? "text-warning" : "text-muted/80"} ${props.className ?? ""}`}
    >
      {formatDurationSeconds(props.ms / 1000)}
    </span>
  );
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
  const now = useNow(running.length > 0);
  const groupMs = current
    ? stepElapsedMs(current, now)
    : Math.max(...props.items.map((i) => i.updatedAtMs)) - Math.min(...props.items.map((i) => i.createdAtMs));

  return (
    <div className="w-full min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-7 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-xs text-muted transition-colors hover:bg-default/60 hover:text-foreground"
      >
        <DisclosureChevron open={open} className="size-3.5" />
        {current ? <Spinner size="sm" className="size-3" /> : null}
        <span className="truncate">
          {current
            ? humanizeToolName(current.title)
            : `${props.items.length} ${props.items.length === 1 ? "step" : "steps"}`}
        </span>
        {failed > 0 && <span className="shrink-0 text-danger">· {failed} failed</span>}
        <StepDuration ms={groupMs} running={Boolean(current)} className="ml-auto pr-1" />
      </button>

      <Collapse open={open} lazy>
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
                  <StepDuration ms={stepElapsedMs(item, now)} running={item.status === "running"} className="ml-auto" />
                </button>
                <Collapse open={expanded} lazy>
                  <div className="my-1 ml-5 space-y-1">
                    {item.summary && <p className="text-xs text-muted">{item.summary}</p>}
                    {(item.output || item.diff) && (
                      <pre className="max-h-52 overflow-auto rounded-lg border border-border/70 bg-surface-secondary px-2.5 py-2 font-mono text-[0.6875rem] leading-relaxed whitespace-pre-wrap break-words text-foreground">
                        {item.output ?? item.diff}
                      </pre>
                    )}
                  </div>
                </Collapse>
              </li>
            );
          })}
        </ul>
      </Collapse>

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
