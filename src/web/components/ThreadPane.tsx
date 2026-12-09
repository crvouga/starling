import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Button,
  Checkbox,
  Chip,
  Dropdown,
  EmptyState,
  Modal,
  Popover,
  Separator,
  Spinner,
  Tabs,
} from "@heroui/react";
import {
  AlertTriangle,
  ArrowUp,
  CheckCheck,
  ChevronDown,
  CircleDot,
  Clock,
  FolderGit2,
  GitPullRequest,
  Globe,
  Layers,
  ListPlus,
  Loader2,
  Paperclip,
  RotateCcw,
  Send,
  Server,
  Square,
  Terminal,
  Zap,
} from "lucide-react";
import type { SnoozeRuleInput } from "../../domain/lifecycle.ts";
import type { ResourceAssociation } from "../../domain/resources.ts";
import type { MessageAttachment, ThreadSnapshot } from "../../domain/thread.ts";
import type { ReasoningEffort } from "../../domain/types.ts";
import { CODEX_DEFAULT_MODELS } from "../../integrations/codex/client.ts";
import type {
  GitHubIssueSummary,
  GitHubPullRequestSummary,
  GitHubRepoSummary,
} from "../../integrations/github/client.ts";
import { ApprovalPromptCard, MessageCard, ToolStepCard } from "#ui-kit";
import { api } from "../api.ts";

interface ThreadPaneProps {
  readonly thread: ThreadSnapshot | null;
  readonly draft: string;
  readonly onDraftChange: (value: string) => void;
  readonly model: string;
  readonly effort: ReasoningEffort;
  readonly onModelChange: (model: string) => void;
  readonly onEffortChange: (effort: ReasoningEffort) => void;
  readonly attachments: readonly MessageAttachment[];
  readonly onAddAttachment: (attachment: MessageAttachment) => void;
  readonly onRemoveAttachment: (index: number) => void;
  readonly availableRepos: readonly GitHubRepoSummary[];
  readonly sending: boolean;
  readonly onSendMessage: (mode?: "send" | "queue" | "steer") => void;
  readonly onInterrupt: () => void;
  readonly onResolveApproval: (approvalId: string, decision: "approved" | "denied") => void;
  readonly onSnooze: (rule: SnoozeRuleInput) => void;
  readonly onUnsnooze: () => void;
  readonly onSettle: (acknowledgedObligations: readonly string[]) => void;
  readonly onReactivate: () => void;
  readonly onOpenResource: (resourceId?: string) => void;
  readonly resourcesPaneOpen: boolean;
  readonly settleRequestSeq?: number;
}

const EFFORTS: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh"];

export function ThreadPane(props: ThreadPaneProps) {
  const { thread } = props;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [settleModalOpen, setSettleModalOpen] = useState(false);
  const [acknowledged, setAcknowledged] = useState<string[]>([]);

  // Attach popover GitHub browser state
  const [selectedRepoFullName, setSelectedRepoFullName] = useState<string>("");
  const [repoIssues, setRepoIssues] = useState<GitHubIssueSummary[]>([]);
  const [repoPulls, setRepoPulls] = useState<GitHubPullRequestSummary[]>([]);
  const [loadingRepoItems, setLoadingRepoItems] = useState(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thread?.messages.length, thread?.timeline.length, thread?.approvals.length]);

  // Smooth auto-sizing textarea inside the floating composer
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    const clamped = Math.min(Math.max(ta.scrollHeight, 44), 192);
    ta.style.height = `${clamped}px`;
  }, [props.draft]);

  useEffect(() => {
    if (!selectedRepoFullName && props.availableRepos.length > 0) {
      setSelectedRepoFullName(props.availableRepos[0]!.fullName);
    }
  }, [props.availableRepos, selectedRepoFullName]);

  useEffect(() => {
    const repo = props.availableRepos.find((r) => r.fullName === selectedRepoFullName);
    if (!repo) {
      setRepoIssues([]);
      setRepoPulls([]);
      return;
    }
    let active = true;
    setLoadingRepoItems(true);
    Promise.all([
      api.listGitHubIssues(repo.owner, repo.name).catch(() => ({ issues: [] })),
      api.listGitHubPulls(repo.owner, repo.name).catch(() => ({ pulls: [] })),
    ])
      .then(([issuesRes, pullsRes]) => {
        if (!active) return;
        setRepoIssues(issuesRes.issues);
        setRepoPulls(pullsRes.pulls);
      })
      .finally(() => {
        if (active) setLoadingRepoItems(false);
      });
    return () => {
      active = false;
    };
  }, [selectedRepoFullName, props.availableRepos]);

  const activeRun = thread?.runs.find(
    (r) => r.status === "running" || r.status === "queued" || r.status === "waiting_approval",
  );
  const unresolved = thread?.lifecycle.unresolvedObligations ?? [];
  const activeModelLabel =
    CODEX_DEFAULT_MODELS.find((m) => m.id === props.model)?.label ?? props.model;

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

  return (
    <main aria-label="Thread" className="flex h-full min-w-0 flex-1 flex-col bg-background">
      {/* Minimal Thread Sub-Header (h-10) */}
      <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-[13px] font-semibold tracking-tight text-foreground">
            {thread ? thread.title : "New thread"}
          </h1>
          {thread && <LifecycleStatusPill section={thread.lifecycle.section} />}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {thread && thread.lifecycle.section === "snoozed" && (
            <Button
              size="sm"
              variant="secondary"
              onPress={props.onUnsnooze}
              className="h-7 rounded-lg px-2.5 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Clock className="size-3.5 shrink-0" />
              <span>Wake</span>
            </Button>
          )}

          {thread && thread.lifecycle.section !== "settled" && (
            <Dropdown>
              <Dropdown.Trigger
                aria-label="Snooze thread"
                className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-xs font-medium text-muted transition-colors hover:bg-default/70 hover:text-foreground"
              >
                <Clock className="size-3.5 shrink-0" />
                <span className="hidden sm:inline">Snooze</span>
              </Dropdown.Trigger>
              <Dropdown.Popover>
                <Dropdown.Menu
                  aria-label="Snooze options"
                  onAction={(key) => {
                    const now = Date.now();
                    if (key === "1h") {
                      props.onSnooze({
                        kind: "until_time",
                        wakeAtMs: now + 3_600_000,
                        reason: "Snoozed for 1 hour",
                      });
                    } else if (key === "tomorrow") {
                      props.onSnooze({
                        kind: "until_time",
                        wakeAtMs: now + 24 * 3_600_000,
                        reason: "Snoozed until tomorrow",
                      });
                    } else if (key === "ci") {
                      props.onSnooze({
                        kind: "until_event",
                        eventTypes: ["ci_completed", "ci_failed"],
                        reason: "Snoozed until CI finishes",
                      });
                    } else if (key === "review") {
                      props.onSnooze({
                        kind: "until_event",
                        eventTypes: ["pr_reviewed", "pr_merged"],
                        reason: "Snoozed until PR review",
                      });
                    }
                  }}
                >
                  <Dropdown.Item id="1h">For 1 hour</Dropdown.Item>
                  <Dropdown.Item id="tomorrow">Until tomorrow</Dropdown.Item>
                  <Dropdown.Item id="ci">Until CI finishes</Dropdown.Item>
                  <Dropdown.Item id="review">Until PR is reviewed</Dropdown.Item>
                </Dropdown.Menu>
              </Dropdown.Popover>
            </Dropdown>
          )}

          {thread && thread.lifecycle.section === "settled" ? (
            <Button
              size="sm"
              variant="secondary"
              onPress={props.onReactivate}
              className="h-7 rounded-lg px-2.5 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <RotateCcw className="size-3.5 shrink-0" />
              <span>Reopen</span>
            </Button>
          ) : thread ? (
            <Button
              size="sm"
              variant="ghost"
              aria-label="Settle thread"
              onPress={handleOpenSettle}
              className="h-7 rounded-lg px-2 text-xs font-medium text-muted hover:text-foreground inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <CheckCheck className="size-3.5 shrink-0" />
              <span className="hidden sm:inline">Settle</span>
            </Button>
          ) : null}

          <Button
            size="sm"
            variant={props.resourcesPaneOpen ? "secondary" : "ghost"}
            onPress={() => props.onOpenResource()}
            aria-label="Toggle resources pane"
            className="h-7 rounded-lg px-2 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Layers className="size-3.5 shrink-0" />
            <span className="hidden sm:inline">Resources</span>
            {thread && thread.resources.length > 0 && (
              <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-default px-1 text-[10px] font-semibold tabular-nums text-foreground">
                {thread.resources.length}
              </span>
            )}
          </Button>
        </div>
      </header>

      {/* Compact contextual resource bar when resources exist */}
      {thread && thread.resources.length > 0 && (
        <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border/60 bg-surface/40 px-3 py-1.5">
          {thread.resources.map((resource) => (
            <button
              key={resource.id}
              type="button"
              onClick={() => props.onOpenResource(resource.id)}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border/70 bg-surface px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-default/60"
            >
              <ResourceTypeIcon type={resource.type} />
              <span className="max-w-44 truncate">{resource.displayName}</span>
              <span className="text-[10px] text-muted">{resource.state}</span>
            </button>
          ))}
        </div>
      )}

      {/* Conversation Timeline */}
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-6">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
          {!thread || (thread.messages.length === 0 && thread.timeline.length === 0) ? (
            <div className="py-14">
              <EmptyState className="text-center">
                <p className="text-base font-semibold tracking-tight text-foreground">
                  Start a thread with a message
                </p>
                <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-muted">
                  Describe the task. The agent discovers repositories, boots a sandbox and Mockingbird
                  services when needed, tests changes in an isolated preview, and opens pull requests.
                </p>
                <div className="mt-5 flex flex-wrap justify-center gap-2">
                  {[
                    "Run the Lark Goods demo and verify checkout with Postgres, S3, Stripe, and email",
                    "Review open PRs and check CI failures",
                    "Fix checkout tax calculation and open a PR",
                  ].map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => props.onDraftChange(prompt)}
                      className="rounded-xl border border-border bg-surface px-3 py-1.5 text-left text-xs text-foreground/90 transition-colors hover:border-border-secondary hover:bg-default/50"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </EmptyState>
            </div>
          ) : (
            <>
              {thread.providerFailure && (
                <Alert status="danger" className="rounded-xl">
                  <Alert.Indicator>
                    <AlertTriangle className="size-4" />
                  </Alert.Indicator>
                  <Alert.Content>
                    <Alert.Title className="text-xs font-semibold">
                      Provider issue ({thread.providerFailure.code})
                    </Alert.Title>
                    <Alert.Description className="text-xs">
                      {thread.providerFailure.message}
                    </Alert.Description>
                  </Alert.Content>
                </Alert>
              )}

              {thread.executionFailure && !thread.executionFailure.recovered && (
                <Alert status="warning" className="rounded-xl">
                  <Alert.Indicator>
                    <AlertTriangle className="size-4" />
                  </Alert.Indicator>
                  <Alert.Content>
                    <Alert.Title className="text-xs font-semibold">
                      Execution interrupted ({thread.executionFailure.code})
                    </Alert.Title>
                    <Alert.Description className="text-xs">
                      {thread.executionFailure.message}
                    </Alert.Description>
                  </Alert.Content>
                </Alert>
              )}

              {thread.messages.map((msg) => {
                const inlineResources = (msg.inlineResourceIds ?? [])
                  .map((id) => thread.resources.find((r) => r.id === id))
                  .filter((r): r is ResourceAssociation => r !== undefined);

                return (
                  <MessageCard
                    key={msg.id}
                    role={msg.role}
                    text={msg.text}
                    streaming={msg.streaming}
                    timestamp={new Date(msg.createdAtMs).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                    footer={
                      inlineResources.length > 0 ? (
                        <>
                          {inlineResources.map((res) => (
                            <button
                              key={res.id}
                              type="button"
                              onClick={() => props.onOpenResource(res.id)}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-border/80 bg-surface px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-default/60"
                            >
                              <ResourceTypeIcon type={res.type} />
                              <span>{res.displayName}</span>
                              <span className="rounded-full bg-default/80 px-1.5 py-0.25 text-[10px] font-medium text-muted">
                                {res.state}
                              </span>
                            </button>
                          ))}
                        </>
                      ) : undefined
                    }
                  />
                );
              })}

              {thread.timeline.length > 0 && (
                <div className="space-y-0.5">
                  {thread.timeline.map((item) => (
                    <ToolStepCard
                      key={item.id}
                      title={item.title}
                      status={item.status}
                      summary={item.summary}
                      output={item.output}
                      diff={item.diff}
                      action={
                        item.resourceId ? (
                          <button
                            type="button"
                            onClick={() => props.onOpenResource(item.resourceId)}
                            className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-accent transition-colors hover:bg-accent-soft"
                          >
                            View
                          </button>
                        ) : undefined
                      }
                    />
                  ))}
                </div>
              )}

              {thread.approvals.map((approval) => (
                <ApprovalPromptCard
                  key={approval.id}
                  title={approval.title}
                  description={approval.description}
                  command={approval.command}
                  status={approval.status}
                  busy={props.sending}
                  onApprove={() => props.onResolveApproval(approval.id, "approved")}
                  onDeny={() => props.onResolveApproval(approval.id, "denied")}
                />
              ))}

              {thread.queuedCommands.length > 0 && (
                <div className="rounded-xl border border-border/80 bg-surface-secondary/60 px-3 py-2 text-xs text-muted">
                  <div className="font-medium text-foreground">
                    Queued ({thread.queuedCommands.length})
                  </div>
                  {thread.queuedCommands.map((cmd) => (
                    <div key={cmd.id} className="truncate">
                      • {cmd.text}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Floating Rounded Composer Container */}
      <div className="shrink-0 bg-background px-4 pt-2 pb-[max(0.875rem,env(safe-area-inset-bottom))]">
        <div className="mx-auto w-full max-w-3xl">
          <div className="rounded-2xl border border-border bg-surface px-3.5 py-2.5 shadow-xs transition-colors focus-within:border-accent/50">
            {props.attachments.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-1.5">
                {props.attachments.map((att, idx) => (
                  <Chip key={`${att.label}-${idx}`} size="sm" variant="soft">
                    <span className="text-[11px]">{att.label}</span>
                    <button
                      type="button"
                      className="ml-1 text-muted hover:text-foreground"
                      aria-label={`Remove ${att.label}`}
                      onClick={() => props.onRemoveAttachment(idx)}
                    >
                      ×
                    </button>
                  </Chip>
                ))}
              </div>
            )}

            <textarea
              ref={textareaRef}
              aria-label="Message composer"
              placeholder={
                activeRun
                  ? "Steer the active run or queue a follow-up message…"
                  : "Ask anything, describe a task, or attach GitHub context…"
              }
              value={props.draft}
              onChange={(e) => props.onDraftChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (props.draft.trim()) {
                    props.onSendMessage(activeRun ? "queue" : "send");
                  }
                }
              }}
              rows={2}
              className="w-full resize-none border-0 bg-transparent p-0 text-sm leading-relaxed text-foreground placeholder:text-muted/80 outline-none focus:outline-none"
            />

            {/* Integrated Single-Row Bottom Controls */}
            <div className="mt-2 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-0.5">
                {/* Attach Context Popover (Repositories, Issues, PRs) */}
                <Popover>
                  <Button
                    size="sm"
                    variant="ghost"
                    isIconOnly
                    aria-label="Attach resource"
                    className="size-7 rounded-lg text-muted hover:text-foreground"
                  >
                    <Paperclip className="size-3.5" />
                  </Button>
                  <Popover.Content placement="top start" className="w-80 p-2.5">
                    <Popover.Dialog className="space-y-2">
                      {props.availableRepos.length === 0 ? (
                        <div className="space-y-1 px-1 py-1">
                          <p className="text-xs font-medium text-foreground">
                            Attach GitHub context
                          </p>
                          <p className="text-[11px] leading-relaxed text-muted">
                            Connect GitHub in Settings to browse repositories, issues, and pull
                            requests, or reference any <code>owner/repo</code> directly in your
                            message.
                          </p>
                        </div>
                      ) : (
                        <Tabs defaultSelectedKey="repos">
                          <Tabs.ListContainer>
                            <Tabs.List aria-label="Attach context tabs">
                              <Tabs.Tab id="repos">
                                Repositories
                                <Tabs.Indicator />
                              </Tabs.Tab>
                              <Tabs.Tab id="issues">
                                Issues
                                <Tabs.Indicator />
                              </Tabs.Tab>
                              <Tabs.Tab id="prs">
                                PRs
                                <Tabs.Indicator />
                              </Tabs.Tab>
                            </Tabs.List>
                          </Tabs.ListContainer>

                          <Tabs.Panel id="repos" className="pt-2">
                            <div className="max-h-48 overflow-y-auto space-y-0.5">
                              {props.availableRepos.map((repo) => (
                                <button
                                  key={repo.fullName}
                                  type="button"
                                  onClick={() => {
                                    setSelectedRepoFullName(repo.fullName);
                                    props.onAddAttachment({
                                      kind: "github_repo",
                                      label: repo.fullName,
                                      url: repo.htmlUrl,
                                      resourceId: `github:repo:${repo.fullName.toLowerCase()}`,
                                    });
                                  }}
                                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-default/60"
                                >
                                  <FolderGit2 className="size-3.5 shrink-0 text-muted" />
                                  <span className="truncate">{repo.fullName}</span>
                                </button>
                              ))}
                            </div>
                          </Tabs.Panel>

                          <Tabs.Panel id="issues" className="pt-2 space-y-1.5">
                            {props.availableRepos.length > 1 && (
                              <select
                                aria-label="Select repository for issues"
                                value={selectedRepoFullName}
                                onChange={(e) => setSelectedRepoFullName(e.target.value)}
                                className="w-full rounded-md border border-border bg-surface-secondary px-2 py-1 text-xs text-foreground outline-none"
                              >
                                {props.availableRepos.map((r) => (
                                  <option key={r.fullName} value={r.fullName}>
                                    {r.fullName}
                                  </option>
                                ))}
                              </select>
                            )}
                            {loadingRepoItems ? (
                              <div className="flex justify-center py-4">
                                <Spinner size="sm" />
                              </div>
                            ) : repoIssues.length === 0 ? (
                              <p className="px-2 py-2 text-xs text-muted">
                                No open issues found in {selectedRepoFullName}.
                              </p>
                            ) : (
                              <div className="max-h-44 overflow-y-auto space-y-0.5">
                                {repoIssues.map((issue) => (
                                  <button
                                    key={issue.number}
                                    type="button"
                                    onClick={() =>
                                      props.onAddAttachment({
                                        kind: "github_issue",
                                        label: `${selectedRepoFullName}#${issue.number}`,
                                        url: issue.htmlUrl,
                                        resourceId: `github:issue:${selectedRepoFullName.toLowerCase()}#${issue.number}`,
                                      })
                                    }
                                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-default/60"
                                  >
                                    <CircleDot className="size-3.5 shrink-0 text-success" />
                                    <span className="shrink-0 font-mono text-[11px] text-muted">
                                      #{issue.number}
                                    </span>
                                    <span className="truncate">{issue.title}</span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </Tabs.Panel>

                          <Tabs.Panel id="prs" className="pt-2 space-y-1.5">
                            {props.availableRepos.length > 1 && (
                              <select
                                aria-label="Select repository for pull requests"
                                value={selectedRepoFullName}
                                onChange={(e) => setSelectedRepoFullName(e.target.value)}
                                className="w-full rounded-md border border-border bg-surface-secondary px-2 py-1 text-xs text-foreground outline-none"
                              >
                                {props.availableRepos.map((r) => (
                                  <option key={r.fullName} value={r.fullName}>
                                    {r.fullName}
                                  </option>
                                ))}
                              </select>
                            )}
                            {loadingRepoItems ? (
                              <div className="flex justify-center py-4">
                                <Spinner size="sm" />
                              </div>
                            ) : repoPulls.length === 0 ? (
                              <p className="px-2 py-2 text-xs text-muted">
                                No open pull requests in {selectedRepoFullName}.
                              </p>
                            ) : (
                              <div className="max-h-44 overflow-y-auto space-y-0.5">
                                {repoPulls.map((pr) => (
                                  <button
                                    key={pr.number}
                                    type="button"
                                    onClick={() =>
                                      props.onAddAttachment({
                                        kind: "github_pr",
                                        label: `${selectedRepoFullName}#${pr.number}`,
                                        url: pr.htmlUrl,
                                        resourceId: `github:pr:${selectedRepoFullName.toLowerCase()}#${pr.number}`,
                                      })
                                    }
                                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-default/60"
                                  >
                                    <GitPullRequest className="size-3.5 shrink-0 text-accent" />
                                    <span className="shrink-0 font-mono text-[11px] text-muted">
                                      #{pr.number}
                                    </span>
                                    <span className="truncate">{pr.title}</span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </Tabs.Panel>
                        </Tabs>
                      )}
                    </Popover.Dialog>
                  </Popover.Content>
                </Popover>

                {/* Model Selector */}
                <Dropdown>
                  <Dropdown.Trigger
                    aria-label="Select model"
                    className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-lg px-2 text-xs font-medium text-muted transition-colors hover:bg-default/70 hover:text-foreground"
                  >
                    <span className="max-w-36 truncate">{activeModelLabel}</span>
                    <ChevronDown className="size-3 shrink-0 opacity-70" />
                  </Dropdown.Trigger>
                  <Dropdown.Popover>
                    <Dropdown.Menu
                      aria-label="Model options"
                      onAction={(key) => props.onModelChange(String(key))}
                    >
                      {CODEX_DEFAULT_MODELS.map((m) => (
                        <Dropdown.Item key={m.id} id={m.id}>
                          {m.label}
                        </Dropdown.Item>
                      ))}
                    </Dropdown.Menu>
                  </Dropdown.Popover>
                </Dropdown>

                {/* Reasoning Effort Selector */}
                <Dropdown>
                  <Dropdown.Trigger
                    aria-label="Select reasoning effort"
                    className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-lg px-2 text-xs font-medium text-muted transition-colors hover:bg-default/70 hover:text-foreground"
                  >
                    <Zap className="size-3 shrink-0 text-muted" />
                    <span className="capitalize">{props.effort}</span>
                    <ChevronDown className="size-3 shrink-0 opacity-70" />
                  </Dropdown.Trigger>
                  <Dropdown.Popover>
                    <Dropdown.Menu
                      aria-label="Reasoning effort"
                      onAction={(key) => props.onEffortChange(key as ReasoningEffort)}
                    >
                      {EFFORTS.map((e) => (
                        <Dropdown.Item key={e} id={e}>
                          Effort: {e}
                        </Dropdown.Item>
                      ))}
                    </Dropdown.Menu>
                  </Dropdown.Popover>
                </Dropdown>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {activeRun ? (
                  <>
                    <Button
                      size="sm"
                      variant="secondary"
                      isDisabled={!props.draft.trim() || props.sending}
                      onPress={() => props.onSendMessage("steer")}
                      className="h-7 rounded-full px-2.5 text-xs inline-flex items-center gap-1 whitespace-nowrap"
                    >
                      <Send className="size-3 shrink-0" />
                      <span>Steer</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      isDisabled={!props.draft.trim() || props.sending}
                      onPress={() => props.onSendMessage("queue")}
                      className="h-7 rounded-full px-2.5 text-xs inline-flex items-center gap-1 whitespace-nowrap"
                    >
                      <ListPlus className="size-3 shrink-0" />
                      <span>Queue</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="danger-soft"
                      aria-label="Stop active run"
                      onPress={props.onInterrupt}
                      className="h-7 rounded-full px-2.5 text-xs inline-flex items-center gap-1 whitespace-nowrap"
                    >
                      <Square className="size-3 shrink-0" />
                      <span>Stop</span>
                    </Button>
                  </>
                ) : (
                  <Button
                    size="sm"
                    variant="primary"
                    aria-label="Send"
                    isDisabled={!props.draft.trim() || props.sending}
                    onPress={() => props.onSendMessage("send")}
                    className="h-7.5 rounded-full px-3 text-xs font-medium inline-flex items-center gap-1 whitespace-nowrap"
                  >
                    <ArrowUp className="size-3.5 shrink-0" />
                    <span>Send</span>
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Manual settlement obligation acknowledgement modal */}
      <Modal isOpen={settleModalOpen} onOpenChange={setSettleModalOpen}>
        <Modal.Backdrop>
          <Modal.Container>
            <Modal.Dialog className="max-w-md">
              <Modal.Header>
                <Modal.Heading>Settle thread with open obligations</Modal.Heading>
              </Modal.Header>
              <Modal.Body className="space-y-3">
                <p className="text-xs leading-relaxed text-muted">
                  Threads normally settle automatically once all required resources and checks
                  resolve. Acknowledge each remaining obligation below to settle manually (the
                  thread will automatically reactivate if a resource reopens).
                </p>
                <Separator />
                <div className="space-y-2">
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
                          <span className="text-xs">{ob.label}</span>
                        </Checkbox.Content>
                      </Checkbox>
                    );
                  })}
                </div>
              </Modal.Body>
              <Modal.Footer>
                <Button size="sm" variant="ghost" onPress={() => setSettleModalOpen(false)}>
                  Cancel
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  isDisabled={acknowledged.length < unresolved.length}
                  onPress={() => {
                    props.onSettle(acknowledged);
                    setSettleModalOpen(false);
                  }}
                >
                  Confirm settle
                </Button>
              </Modal.Footer>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
    </main>
  );
}

function LifecycleStatusPill({ section }: { section: ThreadSnapshot["lifecycle"]["section"] }) {
  const isReady = section === "ready";
  const label = {
    ready: "Ready",
    working: "Working",
    snoozed: "Snoozed",
    settled: "Settled",
  }[section];

  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${
        isReady
          ? "bg-warning-soft text-warning-soft-foreground"
          : "bg-default/60 text-muted"
      }`}
    >
      {section === "working" ? (
        <Loader2 className="size-2.5 animate-spin text-muted" />
      ) : (
        <span className={`size-1.5 rounded-full ${isReady ? "bg-warning" : "bg-muted/70"}`} />
      )}
      <span>{label}</span>
    </span>
  );
}

export function ResourceTypeIcon({ type }: { type: ResourceAssociation["type"] }) {
  switch (type) {
    case "preview":
      return <Globe className="size-3.5 text-accent" />;
    case "mockingbird_fleet":
      return <Server className="size-3.5 text-success" />;
    case "github_pr":
      return <GitPullRequest className="size-3.5 text-accent" />;
    case "github_issue":
      return <CircleDot className="size-3.5 text-success" />;
    case "github_repo":
    case "github_branch":
      return <FolderGit2 className="size-3.5 text-muted" />;
    case "sandbox":
    case "agent_session":
      return <Terminal className="size-3.5 text-muted" />;
    default:
      return <Layers className="size-3.5 text-muted" />;
  }
}
