import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Checkbox,
  EmptyState,
  Modal,
  ScrollShadow,
  Separator,
  Spinner,
  Surface,
  TextArea,
} from "@heroui/react";
import {
  AlarmClock,
  AlarmClockOff,
  ArrowUp,
  Copy,
  AtSign,
  CircleCheck,
  CornerLeftUp,
  Cpu,
  Gauge,
  ListPlus,
  PanelLeft,
  Quote,
  Layers,
  RotateCcw,
  Send,
  Square,
} from "lucide-react";
import {
  formatCompactTokens,
  formatDurationSeconds,
  formatUsd,
} from "../../domain/cost.ts";
import type { SnoozeRuleInput, ThreadSection } from "../../domain/lifecycle.ts";
import {
  findActiveMentionAtCursor,
  parseMessageMentions,
  type MentionKind,
} from "../../domain/mentions.ts";
import type { ThreadSnapshot, ThreadSummary } from "../../domain/thread.ts";
import type { GitHubRepoSummary } from "../../integrations/github/client.ts";
import { useThreadSubscription } from "../../sync/react.tsx";
import { ConversationFeed } from "./ConversationFeed.tsx";
import { useMenu, type MenuEntry } from "./ContextMenu.tsx";
import { snoozeEntries } from "./thread-menu.tsx";
import { useActionShortcut } from "../keyboard/keyboard-context.ts";
import { ICON_BUTTON_CLASS, IconButton, ResourceTypeIcon, SectionIcon } from "../ui/icons.tsx";

interface ThreadPaneProps {
  readonly thread: ThreadSnapshot | null;
  readonly draft: string;
  readonly onDraftChange: (value: string) => void;
  readonly availableRepos: readonly GitHubRepoSummary[];
  readonly sending: boolean;
  readonly onSendMessage: (mode?: "send" | "queue" | "steer") => void;
  readonly onInterrupt: () => void;
  readonly onResolveApproval: (approvalId: string, decision: "approved" | "denied") => void;
  readonly onSnooze: (rule: SnoozeRuleInput) => void;
  readonly onUnsnooze: () => void;
  readonly onSettle: (acknowledgedObligations: readonly string[]) => void;
  readonly onReactivate: () => void;
  readonly threadsPaneOpen: boolean;
  readonly onToggleThreadsPane: () => void;
  readonly resourcesPaneOpen: boolean;
  readonly onToggleResourcesPane: () => void;
  readonly settleRequestSeq?: number;
  readonly composerFocusSeq?: number;
  readonly onOpenUsage?: () => void;
  /** Context-menu entries for the thread as a whole (right-click on the conversation background). */
  readonly contextMenuItems?: readonly MenuEntry[];
  /** Every thread summary by id (sub-agent titles and status, parent links). */
  readonly threadsById: ReadonlyMap<string, ThreadSummary>;
  readonly onSelectThread?: (threadId: string) => void;
  /** Sends a message into this thread on the user's behalf (A2UI actions). */
  readonly onSendText: (text: string) => void;
  /** Removes a queued follow-up before the agent picks it up. */
  readonly onCancelQueued: (queuedId: string) => void;
  /** Sends a queued follow-up immediately (steers the active run) instead of waiting. */
  readonly onSendQueuedNow: (queuedId: string, text: string) => void;
}

interface MentionSuggestion {
  readonly token: string;
  readonly kind: MentionKind;
  readonly label: string;
  readonly detail: string;
}

const STATIC_FILE_SUGGESTIONS: readonly string[] = [
  "examples/commerce-demo/src/app.ts",
  "examples/commerce-demo/mockingbird.json",
  "package.json",
  "README.md",
];

const STATIC_EMULATOR_SUGGESTIONS: readonly string[] = [
  "postgres",
  "aws",
  "stripe",
  "resend",
  "redis",
];

function normalizeSection(section: string): ThreadSection {
  if (section === "ready" || section === "attention") return "attention";
  if (section === "working" || section === "snoozed" || section === "settled") return section;
  return "attention";
}

export function ThreadPane(props: ThreadPaneProps) {
  const { thread } = props;
  const toggleThreadsShortcut = useActionShortcut("view.toggleThreads");
  const toggleResourcesShortcut = useActionShortcut("view.toggleResources");
  // Opening a thread loads ONLY this conversation (cached rows show instantly) and keeps it live
  // while mounted; switching away closes its socket. Token streaming arrives as an in-memory overlay.
  const conversation = useThreadSubscription(thread?.id ?? null);
  const loadingConversation =
    thread !== null && !conversation.synced && !conversation.cached && !conversation.error;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [settleModalOpen, setSettleModalOpen] = useState(false);
  const [acknowledged, setAcknowledged] = useState<string[]>([]);
  const [cursorPos, setCursorPos] = useState<number>(0);
  const [mentionIndex, setMentionIndex] = useState<number>(0);
  const [mentionDismissed, setMentionDismissed] = useState<boolean>(false);
  const menu = useMenu();

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thread?.messages.length, thread?.timeline.length, thread?.approvals.length]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    const clamped = Math.min(Math.max(ta.scrollHeight, 48), 192);
    ta.style.height = `${clamped}px`;
  }, [props.draft]);

  const activeRun = thread?.runs.find(
    (r) => r.status === "running" || r.status === "queued" || r.status === "waiting_approval",
  );
  const unresolved = thread?.lifecycle.unresolvedObligations ?? [];
  const threadSection = thread ? normalizeSection(thread.lifecycle.section) : "attention";

  const parsedMentions = useMemo(() => parseMessageMentions(props.draft), [props.draft]);

  const activeMention = useMemo(() => {
    if (mentionDismissed) return null;
    return findActiveMentionAtCursor(props.draft, cursorPos);
  }, [props.draft, cursorPos, mentionDismissed]);

  const mentionSuggestions = useMemo<MentionSuggestion[]>(() => {
    if (!activeMention) return [];
    const all: MentionSuggestion[] = [
      {
        token: "@model:deepseek-v4-flash",
        kind: "model",
        label: "@model:deepseek-v4-flash",
        detail: "Default Workers AI model (1M ctx)",
      },
      {
        token: "@model:kimi-k2.7-code",
        kind: "model",
        label: "@model:kimi-k2.7-code",
        detail: "Workers AI Kimi K2.7 Code",
      },
      { token: "@effort:low", kind: "effort", label: "@effort:low", detail: "Fast reasoning" },
      { token: "@effort:medium", kind: "effort", label: "@effort:medium", detail: "Balanced reasoning" },
      { token: "@effort:high", kind: "effort", label: "@effort:high", detail: "Deep reasoning" },
      { token: "@effort:xhigh", kind: "effort", label: "@effort:xhigh", detail: "Maximum reasoning" },
      ...props.availableRepos.map((repo) => ({
        token: `@repo:${repo.fullName}`,
        kind: "repo" as const,
        label: `@repo:${repo.fullName}`,
        detail: "GitHub repository",
      })),
      ...STATIC_FILE_SUGGESTIONS.map((filePath) => ({
        token: `@file:${filePath}`,
        kind: "file" as const,
        label: `@file:${filePath}`,
        detail: "File resource",
      })),
      ...STATIC_EMULATOR_SUGGESTIONS.map((svc) => ({
        token: `@emulator:${svc}`,
        kind: "emulator" as const,
        label: `@emulator:${svc}`,
        detail: "Emulated dependency (stable URL)",
      })),
    ];

    const q = activeMention.query;
    if (!q) return all.slice(0, 8);
    return all
      .filter(
        (item) =>
          item.token.toLowerCase().includes(q) ||
          item.detail.toLowerCase().includes(q) ||
          item.kind.startsWith(q),
      )
      .slice(0, 8);
  }, [activeMention, props.availableRepos]);

  useEffect(() => {
    setMentionIndex(0);
  }, [activeMention?.query]);

  const focusComposerAtEnd = (nextText?: string) => {
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      const end = (nextText ?? ta.value).length;
      ta.setSelectionRange(end, end);
      setCursorPos(end);
    });
  };

  const insertMentionTrigger = () => {
    const current = props.draft;
    const spacer = current.length > 0 && !/\s$/.test(current) ? " " : "";
    const nextDraft = `${current}${spacer}@`;
    props.onDraftChange(nextDraft);
    setMentionDismissed(false);
    focusComposerAtEnd(nextDraft);
  };

  const applyMentionSuggestion = (suggestion: MentionSuggestion) => {
    if (!activeMention) return;
    const before = props.draft.slice(0, activeMention.startIndex);
    const after = props.draft.slice(activeMention.endIndex);
    const needsSpace = after.length === 0 || !/^\s/.test(after);
    const insertion = needsSpace ? `${suggestion.token} ` : suggestion.token;
    const nextDraft = `${before}${insertion}${after}`;
    const nextPos = before.length + insertion.length;
    props.onDraftChange(nextDraft);
    setCursorPos(nextPos);
    setMentionDismissed(false);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (ta) {
        ta.focus();
        ta.setSelectionRange(nextPos, nextPos);
      }
    });
  };

  const handleOpenSettle = () => {
    if (!thread) return;
    if (unresolved.length === 0) {
      props.onSettle([]);
      return;
    }
    setAcknowledged(unresolved.map((u) => u.id));
    setSettleModalOpen(true);
  };

  useEffect(() => {
    if (!props.settleRequestSeq) return;
    handleOpenSettle();
  }, [props.settleRequestSeq]);

  useEffect(() => {
    if (!props.composerFocusSeq) return;
    setMentionDismissed(false);
    focusComposerAtEnd();
  }, [props.composerFocusSeq]);

  return (
    <main aria-label="Thread" data-zone="thread" className="flex h-full min-w-0 flex-1 flex-col bg-background">
      <header className="flex h-14 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2 md:h-12">
        <IconButton
          label="Toggle threads sidebar"
          shortcutId="view.toggleThreads"
          icon={PanelLeft}
          tooltip={`Threads (${toggleThreadsShortcut})`}
          active={props.threadsPaneOpen}
          onPress={props.onToggleThreadsPane}
        />

        <div className="flex min-w-0 flex-1 items-center gap-2.5 px-1">
          {thread?.parentThreadId && (
            <button
              type="button"
              onClick={() => props.onSelectThread?.(thread.parentThreadId!)}
              title="Open parent thread"
              className="inline-flex max-w-[40%] shrink-0 items-center gap-1 rounded-lg px-1.5 py-1 text-xs text-muted transition-colors hover:bg-default/60 hover:text-foreground"
            >
              <CornerLeftUp aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="truncate">
                {props.threadsById.get(thread.parentThreadId)?.title ?? "Parent thread"}
              </span>
            </button>
          )}
          {thread && <SectionIcon section={threadSection} tone="muted" className="size-5 md:size-4" />}
          <h1 className="truncate text-base font-semibold tracking-tight text-foreground md:text-[0.9375rem]">
            {thread ? thread.title : "New thread"}
          </h1>
        </div>

        <div className="flex shrink-0 items-center">
          {thread &&
            (thread.usage.totalUsd > 0 ||
              thread.usage.agentRuns > 0 ||
              thread.usage.sandboxActiveSeconds > 0) && (
              <button
                type="button"
                data-testid="thread-usage-pill"
                aria-label="Thread usage and cost"
                onClick={() => props.onOpenUsage?.()}
                className="mr-1 hidden items-center gap-1.5 rounded-lg border border-border/70 bg-surface-secondary/60 px-2 py-1 text-xs font-medium tabular-nums text-muted transition-colors hover:bg-default/60 hover:text-foreground sm:inline-flex"
              >
                <Gauge className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{formatUsd(thread.usage.totalUsd, { compact: true })}</span>
                <span className="text-muted/80">·</span>
                <span>
                  {formatCompactTokens(thread.usage.inputTokens + thread.usage.outputTokens)} tok
                </span>
                {thread.usage.sandboxActiveSeconds > 0 && (
                  <>
                    <span className="text-muted/80">·</span>
                    <span>{formatDurationSeconds(thread.usage.sandboxActiveSeconds)}</span>
                  </>
                )}
              </button>
            )}

          {thread && threadSection === "snoozed" && (
            <IconButton label="Wake" shortcutId="thread.wake" icon={AlarmClockOff} onPress={props.onUnsnooze} />
          )}

          {thread && threadSection !== "settled" && (
            <button
              type="button"
              aria-label="Snooze thread"
              aria-haspopup="menu"
              data-shortcut="thread.snooze"
              onClick={(e) =>
                menu.openAtElement(
                  e.currentTarget,
                  snoozeEntries(props.onSnooze),
                  "Snooze options",
                  "end",
                )
              }
              className={ICON_BUTTON_CLASS}
            >
              <AlarmClock />
            </button>
          )}

          {thread && threadSection === "settled" ? (
            <IconButton label="Reopen" shortcutId="thread.reopen" icon={RotateCcw} onPress={props.onReactivate} />
          ) : thread ? (
            <IconButton
              label="Settle thread"
              shortcutId="thread.settle"
              icon={CircleCheck}
              tooltip="Settle"
              onPress={handleOpenSettle}
            />
          ) : null}

          <IconButton
            label="Toggle resources pane"
            shortcutId="view.toggleResources"
            icon={Layers}
            tooltip={`Resources (${toggleResourcesShortcut})`}
            active={props.resourcesPaneOpen}
            badge={thread?.resources.length}
            onPress={props.onToggleResourcesPane}
          />
        </div>
      </header>

      {/* Conversation Timeline */}
      <ScrollShadow
        ref={scrollRef}
        role="region"
        aria-label="Conversation"
        tabIndex={0}
        onContextMenu={(e) => {
          if (props.contextMenuItems && props.contextMenuItems.length > 0) {
            menu.openFromEvent(e, props.contextMenuItems, "Thread actions");
          }
        }}
        onKeyDown={(e) => {
          if (e.metaKey || e.ctrlKey || e.altKey || e.target !== e.currentTarget) return;
          const el = e.currentTarget;
          if (e.key === "j") {
            e.preventDefault();
            el.scrollBy({ top: 72 });
          } else if (e.key === "k") {
            e.preventDefault();
            el.scrollBy({ top: -72 });
          } else if (e.key === "G") {
            e.preventDefault();
            el.scrollTo({ top: el.scrollHeight });
          }
        }}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-6 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/50 md:px-6"
      >
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-5">
          {!thread || (thread.messages.length === 0 && thread.timeline.length === 0) ? (
            <div className="flex flex-1 flex-col items-center justify-center py-8">
              {loadingConversation ? (
                <Spinner size="sm" aria-label="Loading conversation" />
              ) : (
                <EmptyState className="items-center text-center">
                  <h2 className="text-2xl font-medium tracking-tight text-foreground md:text-xl">
                    What are we working on?
                  </h2>
                </EmptyState>
              )}
            </div>
          ) : (
            <>
              <ConversationFeed
                thread={thread}
                threadsById={props.threadsById}
                sending={props.sending}
                onResolveApproval={props.onResolveApproval}
                onOpenUsage={props.onOpenUsage}
                onSelectThread={props.onSelectThread}
                onSendText={props.onSendText}
                onCancelQueued={(cmd) => props.onCancelQueued(cmd.id)}
                onSendQueuedNow={(cmd) => props.onSendQueuedNow(cmd.id, cmd.text)}
                onEditQueued={(cmd) => {
                  props.onCancelQueued(cmd.id);
                  const current = props.draft.trim();
                  const next = current ? `${cmd.text}\n\n${current}` : cmd.text;
                  props.onDraftChange(next);
                  focusComposerAtEnd(next);
                }}
                onMessageContextMenu={(e, msg) =>
                  menu.openFromEvent(
                    e,
                    [
                      {
                        id: "copy-message",
                        label: "Copy message",
                        icon: <Copy className="size-3.5" />,
                        hotkey: "c",
                        onSelect: () => {
                          void navigator.clipboard?.writeText(msg.text).catch(() => {});
                        },
                      },
                      {
                        id: "quote-message",
                        label: "Quote in composer",
                        icon: <Quote className="size-3.5" />,
                        hotkey: "q",
                        onSelect: () => {
                          const quoted = msg.text
                            .split("\n")
                            .map((line) => `> ${line}`)
                            .join("\n");
                          const current = props.draft;
                          const spacer = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
                          props.onDraftChange(`${current}${spacer}${quoted}\n\n`);
                          focusComposerAtEnd();
                        },
                      },
                      ...(props.contextMenuItems && props.contextMenuItems.length > 0
                        ? ([{ id: "sep-thread", type: "separator" }, ...props.contextMenuItems] as MenuEntry[])
                        : []),
                    ],
                    "Message actions",
                  )
                }
              />
            </>
          )}
        </div>
      </ScrollShadow>

      {/* Composer — type @ for @model:, @effort:, @repo:, @file:, @emulator: */}
      <div className="shrink-0 bg-background px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-6">
        <div
          data-shortcut="pane.focusThread"
          data-shortcut-placement="top-right"
          className="relative mx-auto w-full max-w-3xl"
        >
          {mentionSuggestions.length > 0 && (
            <Surface
              variant="default"
              role="listbox"
              aria-label="Resource mention suggestions"
              className="absolute right-0 bottom-full left-0 z-30 mb-2 max-h-[40dvh] overflow-y-auto md:max-h-72 rounded-2xl border border-border p-1.5 shadow-lg"
            >
              {mentionSuggestions.map((item, idx) => {
                const selected = idx === mentionIndex;
                return (
                  <button
                    key={item.token}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applyMentionSuggestion(item);
                    }}
                    onMouseEnter={() => setMentionIndex(idx)}
                    className={`flex min-h-11 w-full items-center justify-between gap-3 rounded-xl px-3 text-left transition-colors md:min-h-9 ${
                      selected ? "bg-default text-foreground" : "text-foreground/85 hover:bg-default/60"
                    }`}
                  >
                    <span className="inline-flex min-w-0 items-center gap-2.5">
                      <MentionKindIcon kind={item.kind} />
                      <span className="truncate font-mono text-sm font-medium md:text-xs">
                        {item.label}
                      </span>
                    </span>
                    <span className="hidden shrink-0 text-xs text-muted sm:inline">{item.detail}</span>
                  </button>
                );
              })}
            </Surface>
          )}

          <Surface
            variant="default"
            className="rounded-3xl border border-border px-4 pt-3 pb-2 shadow-sm transition-colors focus-within:border-foreground/40"
          >
            <TextArea
              ref={textareaRef}
              aria-label="Message composer"
              fullWidth
              variant="secondary"
              placeholder={
                activeRun ? "Steer or queue — @ to add a resource" : "Message — @ to add a resource"
              }
              value={props.draft}
              onChange={(e) => {
                props.onDraftChange(e.target.value);
                setCursorPos(e.target.selectionStart ?? e.target.value.length);
                setMentionDismissed(false);
              }}
              onSelect={(e) => {
                setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
              }}
              onKeyDown={(e) => {
                if (mentionSuggestions.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setMentionIndex((prev) => (prev + 1) % mentionSuggestions.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setMentionIndex(
                      (prev) => (prev - 1 + mentionSuggestions.length) % mentionSuggestions.length,
                    );
                    return;
                  }
                  if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                    const picked = mentionSuggestions[mentionIndex];
                    if (picked) {
                      e.preventDefault();
                      applyMentionSuggestion(picked);
                      return;
                    }
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setMentionDismissed(true);
                    return;
                  }
                }
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  // ⌘↵ / Ctrl+↵ steers an active run, otherwise sends.
                  e.preventDefault();
                  if (props.draft.trim()) {
                    props.onSendMessage(activeRun ? "steer" : "send");
                  }
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (props.draft.trim()) {
                    props.onSendMessage(activeRun ? "queue" : "send");
                  }
                  return;
                }
                if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey) {
                  // Leave the composer so bare-key navigation (J/K, [ ], G T …) becomes available.
                  e.preventDefault();
                  scrollRef.current?.focus();
                }
              }}
              rows={1}
              className="resize-none border-0 bg-transparent p-0 text-base leading-relaxed text-foreground shadow-none outline-none placeholder:text-muted focus:ring-0 focus-visible:outline-none md:text-sm"
            />

            <div className="mt-1 flex items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-1">
                <IconButton
                  label="Add mention"
                  icon={AtSign}
                  tooltip="Mention a resource, model, or effort"
                  onPress={insertMentionTrigger}
                />
                <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
                  {parsedMentions.mentions.map((m, idx) => (
                    <span
                      key={`${m.raw}-${idx}`}
                      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-default px-2.5 font-mono text-xs text-foreground"
                    >
                      <MentionKindIcon kind={m.kind} />
                      <span>{m.raw}</span>
                    </span>
                  ))}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {activeRun ? (
                  <>
                    <Button
                      size="lg"
                      variant="secondary"
                      isDisabled={!props.draft.trim() || props.sending}
                      onPress={() => props.onSendMessage("steer")}
                      className="rounded-full px-4"
                    >
                      <Send />
                      <span>Steer</span>
                    </Button>
                    <Button
                      size="lg"
                      variant="secondary"
                      isDisabled={!props.draft.trim() || props.sending}
                      onPress={() => props.onSendMessage("queue")}
                      className="rounded-full px-4"
                    >
                      <ListPlus />
                      <span>Queue</span>
                    </Button>
                    <Button
                      size="lg"
                      variant="secondary"
                      isIconOnly
                      aria-label="Stop active run"
                      data-shortcut="run.stop"
                      onPress={props.onInterrupt}
                      className="rounded-full"
                    >
                      <Square className="fill-current" />
                    </Button>
                  </>
                ) : (
                  <Button
                    size="lg"
                    variant="primary"
                    isIconOnly
                    aria-label="Send"
                    isDisabled={!props.draft.trim() || props.sending}
                    onPress={() => props.onSendMessage("send")}
                    className="btn-solid rounded-full"
                  >
                    <ArrowUp />
                  </Button>
                )}
              </div>
            </div>
          </Surface>
        </div>
      </div>

      {/* Manual settlement: acknowledge each open obligation */}
      <Modal isOpen={settleModalOpen} onOpenChange={setSettleModalOpen}>
        <Modal.Backdrop>
          <Modal.Container>
            <Modal.Dialog className="max-w-md">
              <Modal.Header>
                <Modal.Heading className="text-lg md:text-base">Settle with open obligations</Modal.Heading>
              </Modal.Header>
              <Modal.Body className="space-y-3">
                <p className="text-sm leading-relaxed text-muted">
                  Acknowledge each obligation to settle manually. The thread reactivates if a
                  resource reopens.
                </p>
                <Separator />
                <div className="space-y-3">
                  {unresolved.map((ob) => {
                    const checked = acknowledged.includes(ob.id);
                    return (
                      <Checkbox
                        key={ob.id}
                        isSelected={checked}
                        onChange={(selected) => {
                          setAcknowledged((prev) =>
                            selected ? [...prev, ob.id] : prev.filter((x) => x !== ob.id),
                          );
                        }}
                      >
                        <Checkbox.Control>
                          <Checkbox.Indicator />
                        </Checkbox.Control>
                        <Checkbox.Content>
                          <span className="text-base md:text-sm">{ob.label}</span>
                        </Checkbox.Content>
                      </Checkbox>
                    );
                  })}
                </div>
              </Modal.Body>
              <Modal.Footer>
                <Button size="lg" variant="ghost" onPress={() => setSettleModalOpen(false)}>
                  Cancel
                </Button>
                <Button
                  size="lg"
                  variant="primary"
                  isDisabled={acknowledged.length < unresolved.length}
                  onPress={() => {
                    props.onSettle(acknowledged);
                    setSettleModalOpen(false);
                  }}
                  className="btn-solid"
                >
                  Settle
                </Button>
              </Modal.Footer>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
    </main>
  );
}

function MentionKindIcon({ kind }: { kind: MentionKind }) {
  switch (kind) {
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
    case "file":
      return <ResourceTypeIcon type="artifact" />;
    case "emulator":
    case "service":
      return <ResourceTypeIcon type="mockingbird_fleet" />;
    case "url":
      return <ResourceTypeIcon type="url" />;
  }
}
