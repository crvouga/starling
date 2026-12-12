import { useContext } from "react";
import { ReferenceContext } from "./Reference.tsx";
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import { ListBox, Surface } from "@heroui/react";
import { AtSign, CircleAlert, Cpu, Gauge, LoaderCircle, Paperclip, Pencil, Send, Square, X } from "lucide-react";
import { findActiveMentionAtCursor, parseMessageMentions, type MentionKind } from "../../domain/mentions.ts";
import type { QueuedCommand } from "../../domain/thread.ts";
import type { GitHubRepoSummary } from "../../integrations/github/client.ts";
import { formatUploadRef, parseUploadRef } from "../../domain/uploads.ts";
import { WORKERS_AI_EVALUATED_CANDIDATES } from "../../domain/ai-config.ts";
import { endpointModelLabel, endpointModelRef, modelDisplayName, type ModelEndpointView } from "../../domain/model-endpoints.ts";
import { formatReference } from "../../domain/mentions.ts";
import { getModelEndpoints } from "../../sync/queries.ts";
import { useQuery } from "../../sync/react.tsx";
import { acceptsDrop, dragModel, droppedText, referenceFor } from "../workspace-drag.ts";
import type { ThreadSummary } from "../../domain/thread.ts";
import { describeResource, type ResourceAssociation } from "../../domain/resources.ts";
import { api } from "../api.ts";
import { ResourceTypeIcon } from "../ui/icons.tsx";

/**
 * Drafts, attachments and follow-ups for the active thread.
 *
 * - Enter sends, or queues while a run is active; ⌘/Ctrl+Enter steers the active run.
 * - `@` opens suggestions for models, effort, repos, files and emulators.
 * - Esc leaves the composer (focus moves to the conversation, so bare-key shortcuts work).
 * - Any file can be dropped on the composer (or pasted, or picked with the paperclip). It is uploaded to
 *   the user's own tenant prefix in R2 and referenced in the message as `@upload:<id>/<name>`.
 */
export interface ChatComposerProps {
  readonly draft: string;
  readonly context: string;
  readonly onContextChange: (value: string) => void;
  readonly threads: ReadonlyMap<string, ThreadSummary>;
  readonly model?: string;
  readonly resources: readonly ResourceAssociation[];
  readonly onDraftChange: (value: string) => void;
  readonly running: boolean;
  readonly sending: boolean;
  readonly queued: readonly QueuedCommand[];
  readonly availableRepos: readonly GitHubRepoSummary[];
  readonly onSend: (mode: "send" | "queue" | "steer") => void;
  readonly onInterrupt: () => void;
  readonly onCancelQueued: (command: QueuedCommand) => void;
  readonly onEditQueued: (command: QueuedCommand) => void;
  readonly onSendQueuedNow: (command: QueuedCommand) => void;
  /** Esc: hand focus back to the conversation. */
  readonly onLeave: () => void;
  /** Bumped to focus the composer with the caret at the end. */
  readonly focusSeq?: number;
}

interface UploadState {
  readonly key: string;
  readonly name: string;
  readonly status: "uploading" | "failed";
  readonly error?: string;
}

interface MentionSuggestion {
  readonly token: string;
  readonly kind: MentionKind;
  readonly detail: string;
}

const SERVICE_NAMES = ["postgres", "stripe", "aws", "resend"] as const;

const MODEL_AND_EFFORT_SUGGESTIONS: readonly MentionSuggestion[] = [
  { token: "@model:deepseek-v4-flash", kind: "model", detail: "Default Workers AI model (1M ctx)" },
  { token: "@model:kimi-k2.7-code", kind: "model", detail: "Workers AI Kimi K2.7 Code" },
  { token: "@effort:low", kind: "effort", detail: "Fast reasoning" },
  { token: "@effort:medium", kind: "effort", detail: "Balanced reasoning" },
  { token: "@effort:high", kind: "effort", detail: "Deep reasoning" },
  { token: "@effort:xhigh", kind: "effort", detail: "Maximum reasoning" },
];

const NO_QUERY_PARAMS: Record<string, never> = {};
const NO_MODEL_ENDPOINTS: ModelEndpointView[] = [];

/** The model button's short label: the first word of a Workers AI name, or an endpoint model's id. */
function shortModelName(model: string | undefined, endpoints: readonly ModelEndpointView[]): string {
  const name = modelDisplayName(model, endpoints);
  return name.includes(" · ") ? name.slice(name.indexOf(" · ") + 3) : name.split(" ")[0]!;
}

export function ChatComposer(props: ChatComposerProps) {
  const {workspace}=useContext(ReferenceContext);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const [cursorPos, setCursorPos] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [dragging, setDragging] = useState<"files" | "context" | null>(null);
  const [modelsOpen, setModelsOpen] = useState(false);
  const modelEndpoints = useQuery(getModelEndpoints, NO_QUERY_PARAMS, NO_MODEL_ENDPOINTS);
  const [uploads, setUploads] = useState<readonly UploadState[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepth = useRef(0);
  // Uploads finish after the user may have kept typing: always append to the latest draft.
  const draftRef = useRef(props.draft);
  draftRef.current = props.draft;
  const uploadSeq = useRef(0);
  const uploading = uploads.some((u) => u.status === "uploading");

  const attachFiles = (files: readonly File[]) => {
    for (const file of files) {
      const key = `up${(uploadSeq.current += 1)}`;
      setUploads((all) => [...all, { key, name: file.name || "file", status: "uploading" }]);
      api
        .uploadFile(file)
        .then((record) => {
          const current = draftRef.current;
          const spacer = current.length > 0 && !/\s$/.test(current) ? " " : "";
          const next = `${current}${spacer}@upload:${formatUploadRef(record.id, record.name)} `;
          draftRef.current = next;
          props.onDraftChange(next);
          setUploads((all) => all.filter((u) => u.key !== key));
          focusAt(next.length);
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          setUploads((all) => all.map((u) => (u.key === key ? { ...u, status: "failed", error: message } : u)));
        });
    }
  };

  const insertContext = (text: string) => {
    if (!text) return;
    const tokens = parseMessageMentions(text).mentions.map(m => m.raw);
    if (tokens.length && tokens.join(" ") === text) {
      const existing = parseMessageMentions(props.context).mentions;
      const replaceModel = tokens.some(t => t.startsWith("@model:"));
      const keep = existing.filter(m => !replaceModel || m.kind !== "model");
      props.onContextChange([...new Set([...keep.map(m => m.raw), ...tokens])].join(" "));
      if (replaceModel) props.onDraftChange(props.draft.replace(/(^|\s)@model:\S+/g, "$1").trimEnd());
      focusAt(props.draft.length);
    } else {
      const el = textarea();
      const start = el?.selectionStart ?? props.draft.length;
      props.onDraftChange(props.draft.slice(0, start) + text + props.draft.slice(el?.selectionEnd ?? start));
      focusAt(start + text.length);
    }
    setModelsOpen(false);
    setMentionDismissed(true);
  };
  const onDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!acceptsDrop(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragging(e.dataTransfer.types.includes("Files") ? "files" : "context");
  };
  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!acceptsDrop(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };
  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!acceptsDrop(e.dataTransfer)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(null);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!acceptsDrop(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(null);
    if (e.dataTransfer.files.length) attachFiles(Array.from(e.dataTransfer.files));
    else insertContext(droppedText(e.dataTransfer, props.threads, props.resources,workspace));
  };
  const onPasteCapture = (e: ClipboardEvent<HTMLDivElement>) => {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.length === 0) return;
    e.preventDefault();
    attachFiles(files);
  };

  const textarea = () => wrapperRef.current?.querySelector("textarea") ?? null;
  // A drop can schedule focus just before the user types a new mention.
  const focusGeneration = useRef(0);
  const focusAt = (pos?: number) => {
    const generation = ++focusGeneration.current;
    requestAnimationFrame(() => {
      if (generation !== focusGeneration.current) return;
      const ta = textarea();
      if (!ta) return;
      ta.focus();
      const at = pos ?? ta.value.length;
      ta.setSelectionRange(at, at);
      setCursorPos(at);
    });
  };

  // A remounted composer must not replay a focus request from a different thread.
  const previousFocus = useRef(props.focusSeq);
  useEffect(() => {
    if (previousFocus.current === props.focusSeq) return;
    previousFocus.current = props.focusSeq;
    setMentionDismissed(false);
    focusAt();
  }, [props.focusSeq]);

  const parsedMentions = useMemo(() => parseMessageMentions(props.draft + "\n" + props.context), [props.draft, props.context]);
  const activeMention = useMemo(
    () => (mentionDismissed ? null : findActiveMentionAtCursor(props.draft, cursorPos)),
    [props.draft, cursorPos, mentionDismissed],
  );
  const suggestions = useMemo<MentionSuggestion[]>(() => {
    if (!activeMention) return [];
    const attached = props.resources.flatMap((resource) => {
      const token = referenceFor(resource);
      if (!token) return [];
      const mention = parseMessageMentions(token).mentions[0];
      return mention ? [{ token, kind: mention.kind, detail: describeResource(resource) }] : [];
    });
    const all: MentionSuggestion[] = [
      ...attached,
      ...workspace.query({text:activeMention.query,limit:100}).flatMap(node => {
        if (node.resourceId && props.resources.some(item => item.id===node.resourceId)) return [];
        const kind=parseMessageMentions(node.reference).mentions[0]?.kind;
        return kind ? [{token:node.reference,kind,detail:node.displayName}] : [];
      }),
      ...SERVICE_NAMES.map((name) => ({
        token: `@${activeMention.query.startsWith("emulator:") ? "emulator" : "service"}:${name}`,
        kind: "service" as const, detail: "Emulated service",
      })),
      ...props.availableRepos.map((repo) => ({ token: `@repo:${repo.fullName}`, kind: "repo" as const, detail: "GitHub repository" })),
      ...MODEL_AND_EFFORT_SUGGESTIONS,
    ];
    const q = activeMention.query;
    const unique = Array.from(new Map(all.map((s) => [s.token, s])).values());
    if (unique.some((s) => s.token.toLowerCase() === "@" + q)) return [];
    return unique.filter((s) => s.token.toLowerCase().includes(q) || s.detail.toLowerCase().includes(q) || s.kind.startsWith(q) || workspace.resolve(s.token)?.type.startsWith(q)).slice(0, 8);
  }, [activeMention, props.availableRepos, props.resources, workspace]);

  useEffect(() => setMentionIndex(0), [activeMention?.query]);

  const applySuggestion = (s: MentionSuggestion) => {
    if (!activeMention) return;
    const before = props.draft.slice(0, activeMention.startIndex);
    const after = props.draft.slice(activeMention.endIndex);
    const insertion = after.length === 0 || !/^\s/.test(after) ? `${s.token} ` : s.token;
    props.onDraftChange(`${before}${insertion}${after}`);
    setMentionDismissed(false);
    focusAt(before.length + insertion.length);
  };

  const insertMentionTrigger = () => {
    const spacer = props.draft.length > 0 && !/\s$/.test(props.draft) ? " " : "";
    const next = `${props.draft}${spacer}@`;
    props.onDraftChange(next);
    setMentionDismissed(false);
    focusAt(next.length);
  };

  // Suggestions and steering take precedence over ordinary submission.
  const onKeyDownCapture = (e: KeyboardEvent<HTMLDivElement>) => {
    if (modelsOpen && e.key === "Escape") { e.stopPropagation(); setModelsOpen(false); return; }
    if (e.nativeEvent.isComposing || (e.target as HTMLElement).tagName !== "TEXTAREA") return;
    const take = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (suggestions.length > 0) {
      if (e.key === "ArrowDown") return take(), setMentionIndex((i) => (i + 1) % suggestions.length);
      if (e.key === "ArrowUp") return take(), setMentionIndex((i) => (i - 1 + suggestions.length) % suggestions.length);
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
        const picked = suggestions[mentionIndex];
        if (picked) return take(), applySuggestion(picked);
      }
      if (e.key === "Escape") return take(), setMentionDismissed(true);
    }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      take();
      if ((props.draft.trim() || props.context) && !props.sending && !uploading) props.onSend(props.running ? "steer" : "send");
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
      take();
      if (canSend) props.onSend(props.running ? "queue" : "send");
      return;
    }
    if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      take();
      props.onLeave();
    }
  };

  const stopping = props.running && !(props.draft.trim() || props.context);
  const canSend = (props.draft.trim() || props.context).length > 0 && !props.sending && !uploading;
  return (
    <div
      ref={wrapperRef}
      data-shortcut="pane.focusThread"
      data-shortcut-placement="top-right"
      onKeyDownCapture={onKeyDownCapture}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onPasteCapture={onPasteCapture}
      className="relative mx-auto w-full max-w-3xl"
    >
      {dragging && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-accent bg-background/90 text-sm font-medium text-accent"
        >
          <Paperclip className="size-4" /> {dragging === "files" ? "Drop files to attach them" : "Drop to add to your message"}
        </div>
      )}
      {uploads.length > 0 && (
        <ul aria-label="File uploads" className="mb-2 flex flex-wrap gap-1.5">
          {uploads.map((u) => (
            <li
              key={u.key}
              role={u.status === "failed" ? "alert" : "status"}
              className={`inline-flex h-7 max-w-full items-center gap-1.5 rounded-lg px-2 text-xs ${u.status === "failed" ? "bg-danger/10 text-danger" : "bg-default text-foreground"}`}
            >
              {u.status === "failed" ? <CircleAlert aria-hidden="true" className="size-3.5 shrink-0" /> : <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin" />}
              <span className="truncate">{u.status === "failed" ? `${u.name}: ${u.error}` : `Uploading ${u.name}…`}</span>
              {u.status === "failed" && (
                <button type="button" aria-label={`Dismiss ${u.name}`} onClick={() => setUploads((all) => all.filter((x) => x.key !== u.key))} className="shrink-0">
                  <X aria-hidden="true" className="size-3.5" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        aria-label="Attach files"
        onChange={(e) => {
          attachFiles(Array.from(e.currentTarget.files ?? []));
          e.currentTarget.value = "";
        }}
      />
      {modelsOpen && (
        <div role="group" aria-label="Models" className="absolute bottom-full left-0 z-30 mb-2 max-h-[42dvh] w-80 max-w-full overflow-auto rounded-xl border border-border bg-surface p-2 shadow-lg">
          <p className="px-2 py-1 text-xs text-muted">Choose or drag a model for this message</p>
          {WORKERS_AI_EVALUATED_CANDIDATES.map(model => (
            <button key={model.id} draggable onDragStart={e => dragModel(e.dataTransfer, model.id)}
              onClick={() => insertContext("@model:" + model.id)}
              className="flex w-full items-center justify-between rounded-lg p-2 text-left text-sm hover:bg-default">
              {model.displayName}<span className="text-xs text-muted">{Math.round(model.contextWindowTokens / 1024)}K</span>
            </button>
          ))}
          {modelEndpoints.length > 0 && <p className="px-2 pt-2 pb-1 text-xs text-muted">Your endpoints</p>}
          {modelEndpoints.flatMap(endpoint => endpoint.models.map(model => {
            const id = endpointModelRef(endpoint.id, model);
            return (
              <button key={id} draggable onDragStart={e => dragModel(e.dataTransfer, id)}
                onClick={() => insertContext(formatReference("model", id))}
                title={endpoint.lastCheckStatus === "failed" ? `Last check failed: ${endpoint.lastCheckMessage ?? ""}` : endpoint.baseUrl}
                className="flex w-full items-center justify-between gap-2 rounded-lg p-2 text-left text-sm hover:bg-default">
                <span className="truncate">{endpointModelLabel(endpoint.name, model)}</span>
                <span className={`shrink-0 text-xs ${endpoint.lastCheckStatus === "failed" ? "text-danger" : "text-muted"}`}>
                  {endpoint.lastCheckStatus === "failed" ? "failing" : `${Math.round(endpoint.contextWindowTokens / 1024)}K`}
                </span>
              </button>
            );
          }))}
        </div>
      )}
      {!modelsOpen && suggestions.length > 0 && (
        <Surface className="absolute right-0 bottom-full left-0 z-30 mb-2 max-h-[40dvh] overflow-y-auto rounded-2xl border border-border p-1.5 shadow-lg md:max-h-72">
          <ListBox
            aria-label="Resource mention suggestions"
            selectionMode="none"
            onAction={(key) => {
              const picked = suggestions.find((s) => s.token === key);
              if (picked) applySuggestion(picked);
            }}
          >
            {suggestions.map((s, idx) => (
              <ListBox.Item
                key={s.token}
                id={s.token}
                textValue={s.token}
                data-highlighted={idx === mentionIndex || undefined}
                onHoverStart={() => setMentionIndex(idx)}
                className="flex min-h-9 items-center justify-between gap-3 rounded-xl data-[highlighted]:bg-default"
              >
                <span className="inline-flex min-w-0 items-center gap-2.5">
                  <MentionKindIcon kind={s.kind} />
                  <span className="truncate font-mono text-sm font-medium md:text-xs">{s.kind==="ref" || s.kind==="thread" ? s.detail : s.token}</span>
                </span>
                <span className="hidden max-w-48 truncate text-xs text-muted sm:inline">{workspace.resolve(s.token)?.type ?? s.detail}</span>
              </ListBox.Item>
            ))}
          </ListBox>
        </Surface>
      )}

      <div className="mx-auto max-w-3xl rounded-2xl border border-border bg-background p-2 shadow-sm focus-within:border-accent/60 [&_button]:shrink-0 [&_button]:rounded-lg [&_button]:p-2 [&_button:hover]:bg-default [&_button:disabled]:opacity-45 [&_svg]:size-4">
        {props.queued.length > 0 && (
          <ul aria-label="Queued messages" className="max-h-32 overflow-auto border-b border-border">
            {props.queued.map((cmd) => (
              <li key={cmd.id} className="flex items-center gap-1 px-2 text-sm">
                <span className="flex-1 truncate" title={cmd.text}>{cmd.text}</span>
                <button aria-label={`Send now: ${cmd.text}`} onClick={() => props.onSendQueuedNow(cmd)}><Send /></button>
                <button aria-label={`Edit queued message: ${cmd.text}`} onClick={() => props.onEditQueued(cmd)}><Pencil /></button>
                <button aria-label={`Remove queued message: ${cmd.text}`} onClick={() => props.onCancelQueued(cmd)}><X /></button>
              </li>
            ))}
          </ul>
        )}
        <textarea
          rows={2}
          value={props.draft}
          onChange={(e) => {
            focusGeneration.current++;
            props.onDraftChange(e.currentTarget.value);
            setCursorPos(e.currentTarget.selectionStart);
            setMentionDismissed(false);
          }}
          className="block max-h-[30dvh] min-h-14 w-full resize-none bg-transparent px-2 py-1 leading-6 outline-none [field-sizing:content] md:text-sm"
          aria-label="Message composer"
          placeholder={props.running ? "Steer or queue — @ to add a resource" : "Message — @ to add a resource"}
          onSelect={(e) => setCursorPos(e.currentTarget.selectionStart)}
        />
        <div className="flex items-center gap-1">
          <button aria-label="Attach files" title="Attach files or drop them here" onClick={() => fileInputRef.current?.click()}><Paperclip /></button>
          <button aria-label="Add mention" title="Mention a resource, model, or effort" onClick={insertMentionTrigger}><AtSign /></button>
          <button aria-label="Choose model" aria-expanded={modelsOpen} title={modelDisplayName(parsedMentions.model ?? props.model, modelEndpoints)}
            onClick={() => setModelsOpen(!modelsOpen)} className="flex items-center gap-1 text-xs text-muted">
            <Cpu /><span className="hidden max-w-40 truncate lg:inline">{shortModelName(parsedMentions.model ?? props.model, modelEndpoints)}</span>
          </button>
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                {parsedMentions.mentions.map((m, idx) => (
                  <span
                    key={`${m.raw}-${idx}`}
                    className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-default px-2 font-mono text-xs text-foreground"
                  >
                    <MentionKindIcon kind={m.kind} />
                    <span className="max-w-40 truncate" title={m.raw}>{m.kind === "upload" ? (parseUploadRef(m.value)?.name ?? m.raw)
                      : m.kind === "thread" ? props.threads.get(m.value)?.title ?? m.raw
                      : m.kind === "ref" ? workspace.resolve(m.raw)?.displayName ?? props.resources.find(r => r.id === m.value)?.displayName ?? m.raw
                      : m.kind === "model" ? modelDisplayName(parsedMentions.model, modelEndpoints) : m.raw}</span>
                    <button aria-label={`Remove ${m.raw}`} className="!p-0.5" onClick={() => {
                      const start = props.draft.indexOf(m.raw);
                      if (start >= 0) props.onDraftChange(props.draft.slice(0, start) + props.draft.slice(start + m.raw.length).replace(/^ /, ""));
                      else props.onContextChange(parseMessageMentions(props.context).mentions.filter(item => item.raw !== m.raw).map(item => item.raw).join(" "));
                      focusAt(start < 0 ? props.draft.length : start);
                    }}><X /></button>
                  </span>
                ))}
              </div>
          {props.running && !stopping && (
            <button aria-label="Steer" disabled={!canSend} onClick={() => props.onSend("steer")}>Steer</button>
          )}
          <button
            disabled={stopping ? props.sending : !canSend}
            aria-label={stopping ? "Stop active run" : props.running ? "Queue" : "Send"}
            data-shortcut={stopping ? "run.stop" : undefined}
            className="flex items-center gap-2 bg-accent text-sm text-accent-foreground hover:!bg-accent/90"
            onClick={() => stopping ? props.onInterrupt() : props.onSend(props.running ? "queue" : "send")}
          >
            {stopping ? <Square /> : <>{props.running && "Queue"}<Send /></>}
          </button>
        </div>
      </div>
    </div>
  );
}

function MentionKindIcon({ kind }: { kind: MentionKind }) {
  switch (kind) {
    case "thread": return <ResourceTypeIcon type="agent_session" />;
    case "ref": return <ResourceTypeIcon type="custom" />;
    case "model":
      return <Cpu aria-hidden="true" className="size-4 shrink-0 text-muted" />;
    case "effort":
      return <Gauge aria-hidden="true" className="size-4 shrink-0 text-muted" />;
    case "repo":
      return <ResourceTypeIcon type="github_repo" />;
    case "pr":
      return <ResourceTypeIcon type="github_pr" />;
    case "issue":
      return <ResourceTypeIcon type="github_issue" />;
    case "resource": return <ResourceTypeIcon type="custom" />;
    case "process": return <ResourceTypeIcon type="process" />;
    case "folder": return <ResourceTypeIcon type="folder" />;
    case "file":
    case "upload":
      return <ResourceTypeIcon type="artifact" />;
    case "emulator":
    case "service":
      return <ResourceTypeIcon type="mockingbird_fleet" />;
    case "url":
      return <ResourceTypeIcon type="url" />;
  }
}
