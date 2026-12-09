import { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Avatar,
  Button,
  Card,
  Checkbox,
  Chip,
  Dropdown,
  EmptyState,
  Modal,
  ScrollShadow,
  Separator,
  Spinner,
  Surface,
  TextArea,
} from "@heroui/react";
import {
  AlertTriangle,
  ArrowUp,
  Bird,
  CheckCheck,
  CircleDot,
  Clock,
  Cpu,
  ExternalLink,
  FileCode2,
  FileText,
  FolderGit2,
  GitPullRequest,
  Globe,
  Layers,
  Link2,
  ListPlus,
  PanelLeft,
  RotateCcw,
  Send,
  Server,
  Sparkles,
  Square,
  Terminal,
  Zap,
} from "lucide-react";
import type { SnoozeRuleInput, ThreadSection } from "../../domain/lifecycle.ts";
import {
  findActiveMentionAtCursor,
  parseMessageMentions,
  type MentionKind,
} from "../../domain/mentions.ts";
import {
  resolveResourceDestinationUrl,
  type ResourceAssociation,
} from "../../domain/resources.ts";
import type { ThreadSnapshot } from "../../domain/thread.ts";
import type { GitHubRepoSummary } from "../../integrations/github/client.ts";
import { ApprovalPromptCard, MessageCard, ToolStepCard } from "#ui-kit";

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
}

interface MentionSuggestion {
  readonly token: string;
  readonly kind: MentionKind;
  readonly label: string;
  readonly detail: string;
}

interface StarterCardSpec {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly tag: string;
  readonly tagTone: "accent" | "default" | "success";
  readonly prompt: string;
  readonly icon: "checkout" | "pr" | "file" | "emulator";
}

const STARTER_CARDS: readonly StarterCardSpec[] = [
  {
    id: "verify-checkout",
    title: "Verify checkout end-to-end",
    description: "Run the Lark Goods demo against Postgres, S3, Stripe, and email emulator.",
    tag: "@effort:high",
    tagTone: "accent",
    prompt:
      "@model:deepseek-v4-flash @effort:high Run the Lark Goods demo and verify checkout against the Postgres, S3, Stripe, and email emulator",
    icon: "checkout",
  },
  {
    id: "review-prs",
    title: "Review open pull requests",
    description: "Inspect open PRs across connected repos and diagnose any failing CI checks.",
    tag: "@repo:",
    tagTone: "default",
    prompt: "Review open PRs and check CI failures across my repositories",
    icon: "pr",
  },
  {
    id: "fix-tax",
    title: "Fix checkout tax rounding",
    description: "Patch multi-item rounding logic in commerce-demo and open a verified PR.",
    tag: "@file:",
    tagTone: "default",
    prompt: "@file:examples/commerce-demo/src/app.ts Fix checkout tax calculation and open a PR",
    icon: "file",
  },
  {
    id: "add-emulator",
    title: "Add an emulated service",
    description: "Configure a new local/cloud emulator exposing a stable URL for app code.",
    tag: "@emulator:",
    tagTone: "success",
    prompt:
      "@emulator:redis Add a Redis cache emulator with a stable URL, integrate it into the app, and verify with tests",
    icon: "emulator",
  },
];

const QUICK_MENTION_HINTS: readonly { readonly token: string; readonly kind: MentionKind }[] = [
  { token: "@model:deepseek-v4-flash", kind: "model" },
  { token: "@effort:high", kind: "effort" },
  { token: "@repo:", kind: "repo" },
  { token: "@file:", kind: "file" },
  { token: "@emulator:", kind: "emulator" },
];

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
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [settleModalOpen, setSettleModalOpen] = useState(false);
  const [acknowledged, setAcknowledged] = useState<string[]>([]);
  const [cursorPos, setCursorPos] = useState<number>(0);
  const [mentionIndex, setMentionIndex] = useState<number>(0);
  const [mentionDismissed, setMentionDismissed] = useState<boolean>(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thread?.messages.length, thread?.timeline.length, thread?.approvals.length]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    const clamped = Math.min(Math.max(ta.scrollHeight, 44), 192);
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
        token: "@model:glm-5.3-flash",
        kind: "model",
        label: "@model:glm-5.3-flash",
        detail: "Workers AI GLM-5.3 Flash",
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

  const insertQuickMention = (token: string) => {
    const current = props.draft;
    const spacer = current.length > 0 && !/\s$/.test(current) ? " " : "";
    const trailing = token.endsWith(":") ? "" : " ";
    const next = `${current}${spacer}${token}${trailing}`;
    props.onDraftChange(next);
    setMentionDismissed(false);
    focusComposerAtEnd(next);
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
    <main aria-label="Thread" className="flex h-full min-w-0 flex-1 flex-col bg-background">
      {/* Aligned h-10 Thread Sub-Header (NO duplicate resource strip below it!) */}
      <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            size="sm"
            variant={props.threadsPaneOpen ? "secondary" : "ghost"}
            onPress={props.onToggleThreadsPane}
            aria-label="Toggle threads sidebar"
            className="h-7 shrink-0 rounded-lg px-2 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <PanelLeft className="size-3.5 shrink-0" />
            <span className="hidden sm:inline">Threads</span>
          </Button>
          <h1 className="truncate text-[13px] font-semibold tracking-tight text-foreground">
            {thread ? thread.title : "New thread"}
          </h1>
          {thread && <LifecycleStatusPill section={threadSection} />}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {thread && threadSection === "snoozed" && (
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

          {thread && threadSection !== "settled" && (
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

          {thread && threadSection === "settled" ? (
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
            onPress={props.onToggleResourcesPane}
            aria-label="Toggle resources pane"
            className="h-7 rounded-lg px-2 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Layers className="size-3.5 shrink-0" />
            <span className="hidden sm:inline">Resources</span>
            {thread && thread.resources.length > 0 && (
              <Chip size="sm" variant="soft" className="h-4 min-w-4 px-1 text-[10px] font-semibold tabular-nums">
                {thread.resources.length}
              </Chip>
            )}
          </Button>
        </div>
      </header>

      {/* Conversation Timeline (HeroUI ScrollShadow) */}
      <ScrollShadow ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-6">
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-4">
          {!thread || (thread.messages.length === 0 && thread.timeline.length === 0) ? (
            <div className="flex flex-1 flex-col items-center justify-center py-8">
              <EmptyState className="w-full max-w-2xl items-center text-center">
                <Avatar size="lg" color="accent" variant="soft" className="mb-3 size-11">
                  <Avatar.Fallback>
                    <Bird className="size-5 text-accent" />
                  </Avatar.Fallback>
                </Avatar>

                <h2 className="text-lg font-semibold tracking-tight text-foreground">
                  What are we building?
                </h2>
                <p className="mt-1 max-w-md text-xs leading-relaxed text-muted">
                  Describe a task and Starling will discover repositories, start emulators, verify
                  changes, and open pull requests.
                </p>

                {/* Hyper-polished 2x2 HeroUI Card starter grid */}
                <div className="mt-6 grid w-full grid-cols-1 gap-2.5 text-left sm:grid-cols-2">
                  {STARTER_CARDS.map((starter) => (
                    <Card
                      key={starter.id}
                      variant="secondary"
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        props.onDraftChange(starter.prompt);
                        focusComposerAtEnd(starter.prompt);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          props.onDraftChange(starter.prompt);
                          focusComposerAtEnd(starter.prompt);
                        }
                      }}
                      className="group cursor-pointer border border-border/70 transition-all hover:border-accent/50 hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <Card.Header className="flex flex-row items-center justify-between gap-2 pb-1">
                        <div className="flex min-w-0 items-center gap-2">
                          <StarterCardIcon icon={starter.icon} />
                          <Card.Title className="truncate text-xs font-semibold text-foreground">
                            {starter.title}
                          </Card.Title>
                        </div>
                        <Chip
                          size="sm"
                          variant="soft"
                          color={starter.tagTone}
                          className="h-5 shrink-0 px-1.5 font-mono text-[10px]"
                        >
                          {starter.tag}
                        </Chip>
                      </Card.Header>
                      <Card.Content className="pt-0">
                        <Card.Description className="line-clamp-2 text-[11px] leading-relaxed text-muted">
                          {starter.description}
                        </Card.Description>
                      </Card.Content>
                    </Card>
                  ))}
                </div>

                {/* Quick-insert HeroUI Chip mention directives */}
                <div className="mt-5 flex flex-wrap items-center justify-center gap-1.5">
                  {QUICK_MENTION_HINTS.map((hint) => (
                    <Button
                      key={hint.token}
                      size="sm"
                      variant="ghost"
                      onPress={() => insertQuickMention(hint.token)}
                      className="h-6 rounded-full border border-border/60 px-2 font-mono text-[11px] font-normal text-muted hover:border-border hover:text-foreground inline-flex items-center gap-1"
                    >
                      <MentionKindIcon kind={hint.kind} />
                      <span>{hint.token}</span>
                    </Button>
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
                      Workers AI issue ({thread.providerFailure.code})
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
                            <a
                              key={res.id}
                              href={resolveResourceDestinationUrl(res, thread.id)}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1.5 rounded-lg border border-border/80 bg-surface px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-default/60"
                            >
                              <ResourceTypeIcon type={res.type} />
                              <span>{res.displayName}</span>
                              <Chip size="sm" variant="soft" className="h-4 px-1.5 text-[10px] font-medium">
                                {res.state}
                              </Chip>
                              <ExternalLink className="size-2.5 text-muted" />
                            </a>
                          ))}
                        </>
                      ) : undefined
                    }
                  />
                );
              })}

              {thread.timeline.length > 0 && (
                <div className="space-y-0.5">
                  {thread.timeline.map((item) => {
                    const linkedRes = item.resourceId
                      ? thread.resources.find((r) => r.id === item.resourceId)
                      : undefined;
                    return (
                      <ToolStepCard
                        key={item.id}
                        title={item.title}
                        status={item.status}
                        summary={item.summary}
                        output={item.output}
                        diff={item.diff}
                        action={
                          linkedRes ? (
                            <a
                              href={resolveResourceDestinationUrl(linkedRes, thread.id)}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-accent transition-colors hover:bg-accent-soft"
                            >
                              <span>Open</span>
                              <ExternalLink className="size-2.5" />
                            </a>
                          ) : undefined
                        }
                      />
                    );
                  })}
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
                <Card variant="secondary" className="border border-border/80">
                  <Card.Content className="px-3 py-2 text-xs text-muted space-y-0.5">
                    <div className="font-medium text-foreground">
                      Queued ({thread.queuedCommands.length})
                    </div>
                    {thread.queuedCommands.map((cmd) => (
                      <div key={cmd.id} className="truncate">
                        • {cmd.text}
                      </div>
                    ))}
                  </Card.Content>
                </Card>
              )}
            </>
          )}
        </div>
      </ScrollShadow>

      {/* HeroUI Surface + TextArea Floating Composer (no dropdowns or file pickers — use @model:, @effort:, @repo:, @file:, @emulator:) */}
      <div className="shrink-0 bg-background px-4 pt-2 pb-[max(0.875rem,env(safe-area-inset-bottom))]">
        <div className="relative mx-auto w-full max-w-3xl">
          {mentionSuggestions.length > 0 && (
            <Surface
              variant="default"
              role="listbox"
              aria-label="Resource mention suggestions"
              className="absolute right-0 bottom-full left-0 z-30 mb-1.5 overflow-hidden rounded-xl border border-border p-1 shadow-lg"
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
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                      selected
                        ? "bg-default/90 text-foreground"
                        : "text-foreground/85 hover:bg-default/50"
                    }`}
                  >
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <MentionKindIcon kind={item.kind} />
                      <span className="truncate font-mono text-[11px] font-medium">
                        {item.label}
                      </span>
                    </span>
                    <span className="shrink-0 text-[11px] text-muted">{item.detail}</span>
                  </button>
                );
              })}
            </Surface>
          )}

          <Surface
            variant="default"
            className="rounded-2xl border border-border px-3.5 py-2.5 shadow-sm transition-colors focus-within:border-accent/60"
          >
            <TextArea
              ref={textareaRef}
              aria-label="Message composer"
              fullWidth
              variant="secondary"
              placeholder={
                activeRun
                  ? "Steer or queue — type @model:, @effort:high, @repo:, @file:, @emulator:…"
                  : "Message — type @model:, @effort:high, @repo:, @file:, or @emulator:…"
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
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (props.draft.trim()) {
                    props.onSendMessage(activeRun ? "queue" : "send");
                  }
                }
              }}
              rows={2}
              className="resize-none border-0 bg-transparent p-0 text-sm leading-relaxed text-foreground shadow-none placeholder:text-muted/80 outline-none focus:ring-0 focus-visible:outline-none"
            />

            <div className="mt-2 flex items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1">
                {parsedMentions.mentions.length > 0 ? (
                  parsedMentions.mentions.map((m, idx) => (
                    <Chip
                      key={`${m.raw}-${idx}`}
                      size="sm"
                      variant="soft"
                      color={m.kind === "model" ? "accent" : "default"}
                      className="h-5 px-1.5 font-mono text-[10px] font-medium inline-flex items-center gap-1"
                    >
                      <MentionKindIcon kind={m.kind} />
                      <span>{m.raw}</span>
                    </Chip>
                  ))
                ) : (
                  <span className="truncate font-mono text-[10px] text-muted/75">
                    @model:deepseek-v4-flash · @effort:high · @repo: · @file: · @emulator:
                  </span>
                )}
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
          </Surface>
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

function StarterCardIcon({ icon }: { icon: StarterCardSpec["icon"] }) {
  switch (icon) {
    case "checkout":
      return <Sparkles className="size-3.5 shrink-0 text-accent" />;
    case "pr":
      return <GitPullRequest className="size-3.5 shrink-0 text-accent" />;
    case "file":
      return <FileCode2 className="size-3.5 shrink-0 text-muted" />;
    case "emulator":
      return <Server className="size-3.5 shrink-0 text-success" />;
  }
}

function MentionKindIcon({ kind }: { kind: MentionKind }) {
  switch (kind) {
    case "model":
      return <Cpu className="size-3 shrink-0 text-accent" />;
    case "effort":
      return <Zap className="size-3 shrink-0 text-muted" />;
    case "repo":
      return <FolderGit2 className="size-3 shrink-0 text-muted" />;
    case "pr":
      return <GitPullRequest className="size-3 shrink-0 text-accent" />;
    case "issue":
      return <CircleDot className="size-3 shrink-0 text-success" />;
    case "file":
      return <FileText className="size-3 shrink-0 text-muted" />;
    case "emulator":
    case "service":
      return <Server className="size-3 shrink-0 text-success" />;
    case "url":
      return <Link2 className="size-3 shrink-0 text-muted" />;
  }
}

function LifecycleStatusPill({ section }: { section: ThreadSection }) {
  const needsAttention = section === "attention";
  const label = {
    attention: "Attention",
    working: "Working",
    snoozed: "Snoozed",
    settled: "Settled",
  }[section];

  return (
    <Chip
      size="sm"
      variant="soft"
      color={needsAttention ? "accent" : "default"}
      className="h-5 shrink-0 px-2 text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
    >
      {section === "working" ? (
        <Spinner size="sm" className="size-2.5" />
      ) : (
        <span className={`size-1.5 rounded-full ${needsAttention ? "bg-accent" : "bg-muted/70"}`} />
      )}
      <span>{label}</span>
    </Chip>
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
    case "artifact":
      return <FileText className="size-3.5 text-muted" />;
    case "url":
      return <Link2 className="size-3.5 text-muted" />;
    case "sandbox":
    case "agent_session":
      return <Terminal className="size-3.5 text-muted" />;
    default:
      return <Layers className="size-3.5 text-muted" />;
  }
}
