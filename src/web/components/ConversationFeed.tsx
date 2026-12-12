import { MessageReference, Reference } from "./Reference.tsx";
import { parseMessageMentions } from "../../domain/mentions.ts";
import { modelDisplayName, type ModelEndpointView } from "../../domain/model-endpoints.ts";
import { getModelEndpoints } from "../../sync/queries.ts";
import { useQuery } from "../../sync/react.tsx";

import { parseUploadRef } from "../../domain/uploads.ts";
import { useCallback, useEffect, useId, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { Alert, Button, CloseButton } from "@heroui/react";
import { ArrowUpRight, Check, ChevronRight, CircleAlert, CircleCheck, CircleX, Copy, CornerDownRight, LoaderCircle, MousePointerClick } from "lucide-react";
import { formatUserActionMessage, parseUserActionMessage, splitA2uiSegments } from "../../domain/a2ui.ts";
import {
  buildConversationFeed,
  childThreadIdFromStep,
  deliveredSubAgentResult,
  type FeedEntry,
  type SubAgentResult,
} from "../../domain/conversation-feed.ts";
import type { EventActor } from "../../domain/events.ts";
import { formatDurationSeconds } from "../../domain/cost.ts";
import { resolveResourceDestinationUrl, type ResourceAssociation } from "../../domain/resources.ts";
import type { ApprovalRequest, ThreadMessage, ThreadSnapshot, ThreadSummary, TimelineItem } from "../../domain/thread.ts";
import { resourceLinkHandlers, useResourceOpener } from "../resource-opener.ts";
import { humanizeToolName, ResourceStateGlyph, ResourceTypeIcon, SectionIcon } from "../ui/icons.tsx";
import { A2uiBlock } from "./A2uiSurface.tsx";
import { MessageMarkdown } from "./MessageMarkdown.tsx";

const NO_QUERY_PARAMS: Record<string, never> = {};
const NO_MODEL_ENDPOINTS: ModelEndpointView[] = [];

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
      return <MessageRow actor={entry.actor} message={entry.message} {...props} />;
  }
}

/** Resources mentioned in a message, as citation-style chips that open in the resource viewer. */
function ResourceSources(props: { readonly resources: readonly ResourceAssociation[]; readonly threadId: string }) {
  const opener = useResourceOpener();
  if (props.resources.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {props.resources.map((res) => (
        <a
          key={res.id}
          href={resolveResourceDestinationUrl(res, props.threadId)}
          title={res.displayName}
          {...resourceLinkHandlers(opener, res, props.threadId)}
          className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-default/60 px-2.5 py-1 text-xs hover:bg-default"
        >
          <ResourceTypeIcon type={res.type} className="size-3.5 shrink-0" />
          <span className="truncate">{res.displayName}</span>
          <ResourceStateGlyph resource={res} />
        </a>
      ))}
    </div>
  );
}

function MessageRow(props: ConversationFeedProps & { readonly message: ThreadMessage; readonly actor: EventActor }) {
  const { message: msg, thread, actor } = props;
  const modelEndpoints = useQuery(getModelEndpoints, NO_QUERY_PARAMS, NO_MODEL_ENDPOINTS);
  const timestamp = new Date(msg.createdAtMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const inlineResources = (msg.inlineResourceIds ?? [])
    .map((id) => thread.resources.find((r) => r.id === id))
    .filter((r): r is ResourceAssociation => r !== undefined);
  const onContextMenu = (e: MouseEvent<HTMLElement>) => props.onMessageContextMenu?.(e, msg);

  if (msg.role === "user") {
    const sub = deliveredSubAgentResult(msg);
    if (sub) {
      return <SubAgentResultTool result={sub} summary={props.threadsById.get(sub.threadId)} onSelectThread={props.onSelectThread} />;
    }
    const sender = actor.kind === "agent" ? props.threadsById.get(actor.threadId)?.title ?? "Another thread"
      : actor.kind === "automation" ? "Automation" : actor.kind === "webhook" ? "Webhook" : undefined;
    const action = sender ? null : parseUserActionMessage(msg.text);
    const body: ReactNode[] = [];
    let cursor = 0;
    for (const mention of parseMessageMentions(msg.text).mentions) {
      const { kind, raw, value } = mention;
      const index = msg.text.indexOf(raw, cursor);
      if (index < 0) continue;
      body.push(msg.text.slice(cursor, index));
      cursor = index + raw.length;
      if (kind === "thread" && props.threadsById.has(value)) {
        body.push(<Reference key={index} token={raw} />);
      } else if (kind === "ref") {
        const resource = thread.resources.find(r => r.id === value);
        if (resource && !inlineResources.includes(resource)) inlineResources.push(resource);
        if (!resource) body.push(<Reference key={index} token={raw} />);
      } else if (kind === "model") {
        body.push(modelDisplayName(parseMessageMentions(raw).model, modelEndpoints));
      } else if (kind === "upload") {
        body.push("@" + (parseUploadRef(value)?.name ?? "file"));
      } else body.push(raw);
    }
    body.push(msg.text.slice(cursor));
    return (
      <article className="ml-auto flex max-w-[85%] flex-col items-end" data-message-id={msg.id} data-actor={actor.kind} title={timestamp} onContextMenu={onContextMenu}>
        {sender && <span className="mb-1 max-w-full truncate text-xs text-muted">{sender}</span>}
        <div className="max-w-full rounded-2xl bg-default px-4 py-2.5 text-sm">
          <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">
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
              body
            )}
          </div>
        </div>
        <ResourceSources resources={inlineResources} threadId={thread.id} />
        <MessageReference threadId={thread.id} id={msg.id} />
      </article>
    );
  }

  const segments = splitA2uiSegments(msg.text);
  const text = segments
    .map((s) => (s.kind === "markdown" ? s.text : ""))
    .filter((s) => s.length > 0)
    .join("\n\n");
  const hasText = text.trim().length > 0;
  return (
    <article className="w-full min-w-0" data-message-id={msg.id} data-actor={actor.kind} title={timestamp} onContextMenu={onContextMenu}>
      {actor.kind === "system" && <span className="text-xs text-muted">System</span>}
      <div aria-busy={msg.streaming || undefined}>
        {!segments.length && msg.streaming && <span className="text-sm text-muted motion-safe:animate-pulse">Thinking…</span>}
        {segments.map((segment, index) => segment.kind === "markdown"
          ? <MessageMarkdown key={index} text={segment.text} />
          : <A2uiBlock key={index} source={segment.source} complete={segment.complete && !msg.streaming}
              onAction={(action) => props.onSendText(formatUserActionMessage(action))} />)}
      </div>
      <ResourceSources resources={inlineResources} threadId={thread.id} />
      {!msg.streaming && hasText && <div className="flex items-center gap-1"><CopyMessage text={text} />
        <MessageReference threadId={thread.id} id={msg.id} /></div>}
    </article>
  );
}

function CopyMessage({ text }: { readonly text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  const Icon = copied ? Check : Copy;
  return (
    <button
      type="button"
      aria-label={copied ? "Copied" : "Copy message"}
      draggable
      onDragStart={event => event.dataTransfer.setData("text/plain", text)}
      title={copied ? "Copied" : "Copy or drag into a draft"}
      className="mt-1 rounded-lg p-1.5 text-muted hover:bg-default hover:text-foreground"
      onClick={() => void navigator.clipboard?.writeText(text).then(() => setCopied(true)).catch(() => {})}
    >
      <Icon aria-hidden="true" className="size-3.5" />
    </button>
  );
}

const statusIcons = {
  running: [LoaderCircle, "motion-safe:animate-spin", "Running"],
  completed: [CircleCheck, "text-success", "Completed"],
  failed: [CircleX, "text-danger", "Failed"],
  waiting_approval: [CircleAlert, "text-warning", "Waiting for approval"],
} as const;

function ToolRow(props: {
  readonly status?: TimelineItem["status"];
  readonly label: ReactNode;
  readonly defaultExpanded?: boolean;
  readonly children?: ReactNode;
  readonly "data-step-id"?: string;
  readonly "data-approval-id"?: string;
}) {
  const [expanded, setExpanded] = useState(Boolean(props.defaultExpanded));
  const id = useId();
  const status = props.status && statusIcons[props.status];
  const Icon = status?.[0];
  const label = (
    <>
      {Icon && status && (
        <Icon aria-label={status[2]} role="img" className={`size-3.5 shrink-0 ${status[1]}`} />
      )}
      {props.label}
    </>
  );
  const row = "flex min-h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-xs text-muted";
  return (
    <div data-step-id={props["data-step-id"]} data-approval-id={props["data-approval-id"]} className="min-w-0">
      {props.children ? (
        <>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={id}
            className={`${row} hover:bg-default/60 hover:text-foreground`}
            onClick={() => setExpanded(!expanded)}
          >
            {label}
            <ChevronRight aria-hidden="true" className={`size-3.5 shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`} />
          </button>
          <div id={id} hidden={!expanded} className="ml-3 space-y-2 border-l border-default py-1 pl-3 [overflow-wrap:anywhere]">
            {props.children}
          </div>
        </>
      ) : (
        <div className={row}>{label}</div>
      )}
    </div>
  );
}

function ToolOutput({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div className="text-xs">
      <span className="text-muted">{label}</span>
      <pre className="mt-1 max-h-80 overflow-auto rounded-lg bg-default/60 p-3 whitespace-pre-wrap">{value}</pre>
    </div>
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
    <ToolRow
      status={failed ? "failed" : "completed"}
      label={
        <>
          <span className="shrink-0">Sub-agent {failed ? "failed" : "finished"}</span>
          <span className="truncate font-medium">{props.summary?.title ?? props.result.title}</span>
        </>
      }
    >
      <MessageMarkdown text={props.result.body} />
      {props.onSelectThread && (
        <Button size="sm" variant="secondary" className="mt-2 self-start" onPress={() => props.onSelectThread?.(props.result.threadId)}>
          Open thread
          <ArrowUpRight aria-hidden="true" className="size-3.5" />
        </Button>
      )}
    </ToolRow>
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
    <ToolRow
      status={pending ? "waiting_approval" : approval.status === "approved" ? "completed" : "failed"}
      defaultExpanded={pending}
      data-approval-id={approval.id}
      label={
        <>
          <span className="truncate">{approval.title}</span>
          {!pending && <span className="shrink-0">· {approval.status === "approved" ? "Approved" : "Denied"}</span>}
        </>
      }
    >
      <p className="text-sm text-muted">{approval.description}</p>
      {approval.command && <ToolOutput label="Command" value={approval.command} />}
      {pending && (
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" isDisabled={props.busy} onPress={props.onDeny}>Deny</Button>
          <Button size="sm" isDisabled={props.busy} onPress={props.onApprove}>Approve</Button>
        </div>
      )}
    </ToolRow>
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

function StepTool(props: { readonly item: TimelineItem; readonly now: number }) {
  const { item } = props;
  const failed = item.status === "failed";
  const detail = item.output ?? item.diff;
  const hasDetail = Boolean(item.summary || detail);
  return (
    <ToolRow
      status={item.status}
      data-step-id={item.id}
      label={
        <>
          <span className="truncate">{humanizeToolName(item.title)}</span>
          <StepDuration ms={stepElapsedMs(item, props.now)} running={item.status === "running"} />
        </>
      }
    >
      {hasDetail && (
        <>
          {item.summary && !failed && <p className="text-xs text-muted">{item.summary}</p>}
          {detail && <ToolOutput label={item.diff && !item.output ? "Diff" : "Output"} value={detail} />}
          {failed && <p className="text-xs text-danger">Error · {item.summary ?? "Failed"}</p>}
        </>
      )}
    </ToolRow>
  );
}

/** Keep sub-agent links visible even when their spawning steps are collapsed. */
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
      <ToolRow
        status={current ? "running" : undefined}
        label={
          <>
            <span className="truncate">
              {current ? humanizeToolName(current.title) : `${props.items.length} ${props.items.length === 1 ? "step" : "steps"}`}
            </span>
            {failed > 0 && <span className="shrink-0 pl-1 text-danger">· {failed} failed</span>}
            <StepDuration ms={groupMs} running={Boolean(current)} />
          </>
        }
      >
        {props.items.map((item) => (
          <StepTool key={item.id} item={item} now={now} />
        ))}
      </ToolRow>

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
