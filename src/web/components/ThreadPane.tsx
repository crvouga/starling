import { useEffect, useRef, useState } from "react";
import { Button, Checkbox, EmptyState, Modal, Separator } from "@heroui/react";
import {
  AlarmClock,
  AlarmClockOff,
  CircleCheck,
  Copy,
  CornerLeftUp,
  Gauge,
  Layers,
  PanelLeft,
  Quote,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import { formatCompactTokens, formatDurationSeconds, formatUsd } from "../../domain/cost.ts";
import type { SnoozeRuleInput, ThreadSection } from "../../domain/lifecycle.ts";
import type { ThreadSnapshot, ThreadSummary } from "../../domain/thread.ts";
import type { GitHubRepoSummary } from "../../integrations/github/client.ts";
import { useThreadSubscription } from "../../sync/react.tsx";
import { DelegationPanel } from "./DelegationPanel.tsx";
import { ChatComposer } from "./ChatComposer.tsx";
import { ConversationFeed } from "./ConversationFeed.tsx";
import { useMenu, type MenuEntry } from "./ContextMenu.tsx";
import { snoozeEntries } from "./thread-menu.tsx";
import { useActionShortcut } from "../keyboard/keyboard-context.ts";
import { ICON_BUTTON_CLASS, IconButton, SectionIcon } from "../ui/icons.tsx";
import { Swap } from "../ui/motion.tsx";

interface ThreadPaneProps {
  readonly thread: ThreadSnapshot | null;
  readonly emptyState?: "loading" | "unavailable";
  /** The title is being regenerated: it shows as pending until the new one arrives. */
  readonly retitling: boolean;
  readonly onRegenerateTitle: () => void;
  readonly draftKey: string;
  readonly draft: string;
  readonly context: string;
  readonly onContextChange: (value: string) => void;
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

function normalizeSection(section: string): ThreadSection {
  if (section === "ready" || section === "attention") return "attention";
  if (section === "working" || section === "snoozed" || section === "settled") return section;
  return "attention";
}

export function ThreadPane(props: ThreadPaneProps) {
  const { thread } = props;
  const heading = thread?.title ?? (props.emptyState === "loading" ? "Loading thread…" : props.emptyState === "unavailable" ? "Thread unavailable" : "New thread");
  const toggleThreadsShortcut = useActionShortcut("view.toggleThreads");
  const toggleResourcesShortcut = useActionShortcut("view.toggleResources");
  // Opening a thread loads ONLY this conversation (cached rows show instantly) and keeps it live
  // while mounted; switching away closes its socket. Token streaming arrives as an in-memory overlay.
  const conversation = useThreadSubscription(thread?.id ?? null);
  const loadingConversation =
    thread !== null && !conversation.synced && !conversation.cached && !conversation.error;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [following, setFollowing] = useState(true);
  const lastUser = thread?.messages.findLast((message) => message.role === "user")?.id;
  useEffect(() => { setFollowing(true); }, [thread?.id, lastUser]);
  useEffect(() => {
    const log = scrollRef.current;
    if (!following || !log || !log.firstElementChild) return;
    const follow = () => { log.scrollTop = log.scrollHeight; };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(log);
    observer.observe(log.firstElementChild);
    return () => observer.disconnect();
  }, [following, thread?.id, lastUser]);
  const [settleModalOpen, setSettleModalOpen] = useState(false);
  const [acknowledged, setAcknowledged] = useState<string[]>([]);
  const [composerFocusSeq, setComposerFocusSeq] = useState(0);
  const menu = useMenu();
  const focusComposer = () => setComposerFocusSeq((n) => n + 1);

  const activeRun = thread?.runs.find(
    (r) => r.status === "running" || r.status === "queued" || r.status === "waiting_approval",
  );
  const latestRun = thread?.runs.at(-1);
  const canContinue = !activeRun && (latestRun?.status === "failed" || latestRun?.status === "cancelled");
  const unresolved = thread?.lifecycle.unresolvedObligations ?? [];
  const threadSection = thread ? normalizeSection(thread.lifecycle.section) : "attention";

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
    if (props.composerFocusSeq) focusComposer();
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
          <h1
            title={thread?.title}
            className={`min-w-0 line-clamp-2 text-base font-semibold leading-tight tracking-tight md:text-[0.9375rem] ${
              props.retitling ? "animate-pulse text-muted" : "text-foreground"
            }`}
          >
            <Swap value={heading}>{heading}</Swap>
          </h1>
          {thread && (
            <button
              type="button"
              aria-label="Regenerate title"
              title={props.retitling ? "Writing a new title…" : "Regenerate title (R)"}
              data-shortcut="thread.regenerateTitle"
              disabled={props.retitling}
              onClick={props.onRegenerateTitle}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-default/60 hover:text-foreground disabled:cursor-default disabled:hover:bg-transparent"
            >
              <Sparkles aria-hidden="true" className={`size-3.5 ${props.retitling ? "animate-pulse text-accent" : ""}`} />
            </button>
          )}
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

      <div className="relative flex min-h-0 flex-1 flex-col">
      <div role="log"
        onScroll={({ currentTarget: log }) => setFollowing(log.scrollHeight - log.scrollTop - log.clientHeight < 40)}
        ref={scrollRef}
        aria-label="Conversation"
        aria-busy={Boolean(activeRun) || undefined}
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
        <div className="mx-auto flex min-h-full max-w-3xl flex-col gap-5">
          {!thread || (thread.messages.length === 0 && thread.timeline.length === 0) ? (
            <div className="flex flex-1 flex-col items-center justify-center py-8">
              {loadingConversation || props.emptyState === "loading" ? (
                <span role="status" className="animate-pulse text-sm text-muted">Loading conversation…</span>
              ) : (
                <EmptyState className="items-center text-center">
                  <h2 className="text-2xl font-medium tracking-tight text-foreground md:text-xl">
                    {props.emptyState === "unavailable" ? "This thread is not available to this account." : "What are we working on?"}
                  </h2>
                  {props.emptyState === "unavailable" && <p className="mt-2 text-sm text-muted">Open a thread from the sidebar, or start a new one.</p>}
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
                          focusComposer();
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
      </div>
      {!following && <button onClick={() => setFollowing(true)} className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-border bg-surface px-3 py-1 text-xs shadow">Scroll to latest</button>}
      </div>

      <div className="shrink-0 bg-background px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-6">
        {conversation.error && <p role="alert" className="mb-2 text-sm text-danger">The conversation could not sync. <button className="underline" onClick={() => window.location.reload()}>Reconnect</button></p>}
        {canContinue && (
          <div className="mb-3 flex items-center justify-between gap-3 rounded-xl bg-default/40 px-3 py-2 text-sm">
            <span className="text-muted">{latestRun?.status === "cancelled" ? "Work was stopped." : "The last run couldn't finish."}</span>
            <Button size="sm" variant="secondary" isDisabled={props.sending} onPress={() => props.onSendText("Continue the unfinished work from this thread. First inspect the current workspace and the last run's error. Preserve completed work and verify existing external changes before attempting them again.")}>Continue work</Button>
          </div>
        )}
        {thread && props.onSelectThread && <DelegationPanel thread={thread} threadsById={props.threadsById} onSelectThread={props.onSelectThread} />}
        <ChatComposer
          key={props.draftKey}
          resources={thread?.resources ?? []}
          threads={props.threadsById}
          model={thread?.model}
          draft={props.draft}
          context={props.context}
          onContextChange={props.onContextChange}
          onDraftChange={props.onDraftChange}
          running={Boolean(activeRun)}
          sending={props.sending}
          queued={thread?.queuedCommands ?? []}
          availableRepos={props.availableRepos}
          onSend={(mode) => props.onSendMessage(mode)}
          onInterrupt={props.onInterrupt}
          onCancelQueued={(cmd) => props.onCancelQueued(cmd.id)}
          onSendQueuedNow={(cmd) => props.onSendQueuedNow(cmd.id, cmd.text)}
          onEditQueued={(cmd) => {
            props.onCancelQueued(cmd.id);
            const current = props.draft.trim();
            props.onDraftChange(current ? `${cmd.text}\n\n${current}` : cmd.text);
            focusComposer();
          }}
          onLeave={() => scrollRef.current?.focus()}
          focusSeq={composerFocusSeq}
        />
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
