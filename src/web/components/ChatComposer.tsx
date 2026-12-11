import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ListBox, Surface } from "@heroui/react";
import { PromptInput } from "@heroui-pro/react/prompt-input";
import { AtSign, Cpu, Gauge, Pencil, Send } from "lucide-react";
import { findActiveMentionAtCursor, parseMessageMentions, type MentionKind } from "../../domain/mentions.ts";
import type { QueuedCommand } from "../../domain/thread.ts";
import type { GitHubRepoSummary } from "../../integrations/github/client.ts";
import { ResourceTypeIcon } from "../ui/icons.tsx";

/**
 * The thread composer: HeroUI Pro `PromptInput` (shell, autosizing text area, toolbar, send/stop
 * button) with `PromptInput.Queue` for follow-ups waiting on the active run.
 *
 * - Enter sends, or queues while a run is active; ⌘/Ctrl+Enter steers the active run.
 * - `@` opens suggestions for models, effort, repos, files and emulators.
 * - Esc leaves the composer (focus moves to the conversation, so bare-key shortcuts work).
 */
export interface ChatComposerProps {
  readonly draft: string;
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

interface MentionSuggestion {
  readonly token: string;
  readonly kind: MentionKind;
  readonly detail: string;
}

const STATIC_FILE_SUGGESTIONS: readonly string[] = [
  "examples/commerce-demo/src/app.ts",
  "examples/commerce-demo/mockingbird.json",
  "package.json",
  "README.md",
];

const STATIC_EMULATOR_SUGGESTIONS: readonly string[] = ["postgres", "aws", "stripe", "resend", "redis"];

const MODEL_AND_EFFORT_SUGGESTIONS: readonly MentionSuggestion[] = [
  { token: "@model:deepseek-v4-flash", kind: "model", detail: "Default Workers AI model (1M ctx)" },
  { token: "@model:kimi-k2.7-code", kind: "model", detail: "Workers AI Kimi K2.7 Code" },
  { token: "@effort:low", kind: "effort", detail: "Fast reasoning" },
  { token: "@effort:medium", kind: "effort", detail: "Balanced reasoning" },
  { token: "@effort:high", kind: "effort", detail: "Deep reasoning" },
  { token: "@effort:xhigh", kind: "effort", detail: "Maximum reasoning" },
];

export function ChatComposer(props: ChatComposerProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const [cursorPos, setCursorPos] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);

  // PromptInput.TextArea keeps its own ref for autosizing; reach the element through the wrapper.
  const textarea = () => wrapperRef.current?.querySelector("textarea") ?? null;
  const focusAt = (pos?: number) => {
    requestAnimationFrame(() => {
      const ta = textarea();
      if (!ta) return;
      ta.focus();
      const at = pos ?? ta.value.length;
      ta.setSelectionRange(at, at);
      setCursorPos(at);
    });
  };

  useEffect(() => {
    if (!props.focusSeq) return;
    setMentionDismissed(false);
    focusAt();
  }, [props.focusSeq]);

  const parsedMentions = useMemo(() => parseMessageMentions(props.draft), [props.draft]);
  const activeMention = useMemo(
    () => (mentionDismissed ? null : findActiveMentionAtCursor(props.draft, cursorPos)),
    [props.draft, cursorPos, mentionDismissed],
  );
  const suggestions = useMemo<MentionSuggestion[]>(() => {
    if (!activeMention) return [];
    const all: MentionSuggestion[] = [
      ...MODEL_AND_EFFORT_SUGGESTIONS,
      ...props.availableRepos.map((repo) => ({ token: `@repo:${repo.fullName}`, kind: "repo" as const, detail: "GitHub repository" })),
      ...STATIC_FILE_SUGGESTIONS.map((p) => ({ token: `@file:${p}`, kind: "file" as const, detail: "File resource" })),
      ...STATIC_EMULATOR_SUGGESTIONS.map((s) => ({
        token: `@emulator:${s}`,
        kind: "emulator" as const,
        detail: "Emulated dependency (stable URL)",
      })),
    ];
    const q = activeMention.query;
    if (!q) return all.slice(0, 8);
    return all
      .filter((s) => s.token.toLowerCase().includes(q) || s.detail.toLowerCase().includes(q) || s.kind.startsWith(q))
      .slice(0, 8);
  }, [activeMention, props.availableRepos]);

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

  // Runs before PromptInput's own Enter-to-submit, so suggestions and ⌘Enter win.
  const onKeyDownCapture = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).tagName !== "TEXTAREA") return;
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
      if (props.draft.trim() && !props.sending) props.onSend(props.running ? "steer" : "send");
      return;
    }
    if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      take();
      props.onLeave();
    }
  };

  const canSend = props.draft.trim().length > 0 && !props.sending;
  return (
    <div
      ref={wrapperRef}
      data-shortcut="pane.focusThread"
      data-shortcut-placement="top-right"
      onKeyDownCapture={onKeyDownCapture}
      className="relative mx-auto w-full max-w-3xl"
    >
      {suggestions.length > 0 && (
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
                  <span className="truncate font-mono text-sm font-medium md:text-xs">{s.token}</span>
                </span>
                <span className="hidden shrink-0 text-xs text-muted sm:inline">{s.detail}</span>
              </ListBox.Item>
            ))}
          </ListBox>
        </Surface>
      )}

      <PromptInput
        value={props.draft}
        onValueChange={(value) => {
          props.onDraftChange(value);
          setMentionDismissed(false);
        }}
        onSubmit={() => {
          if (props.draft.trim() && !props.sending) props.onSend(props.running ? "queue" : "send");
        }}
        onStop={props.onInterrupt}
        status={props.running ? "streaming" : "ready"}
        allowSubmitWhileRunning
        lockInputOnRun={false}
        isPending={props.sending}
      >
        {props.queued.length > 0 && (
          <PromptInput.Queue aria-label="Queued messages" actionsVisibility="hover">
            <PromptInput.Queue.List>
              {props.queued.map((cmd) => (
                <PromptInput.Queue.Item key={cmd.id} value={cmd.id}>
                  <PromptInput.Queue.Item.Body>
                    <PromptInput.Queue.Item.Content title={cmd.text}>{cmd.text}</PromptInput.Queue.Item.Content>
                  </PromptInput.Queue.Item.Body>
                  <PromptInput.Queue.Item.Actions>
                    <PromptInput.Queue.Item.Steer aria-label={`Send now: ${cmd.text}`} onPress={() => props.onSendQueuedNow(cmd)} />
                    <PromptInput.Queue.Item.Action
                      aria-label={`Edit queued message: ${cmd.text}`}
                      onPress={() => props.onEditQueued(cmd)}
                    >
                      <Pencil />
                    </PromptInput.Queue.Item.Action>
                    <PromptInput.Queue.Item.Remove
                      aria-label={`Remove queued message: ${cmd.text}`}
                      onPress={() => props.onCancelQueued(cmd)}
                    />
                  </PromptInput.Queue.Item.Actions>
                </PromptInput.Queue.Item>
              ))}
            </PromptInput.Queue.List>
          </PromptInput.Queue>
        )}
        <PromptInput.Shell className="shadow-sm [--field-background:var(--background)] [--field-border-focus:color-mix(in_oklab,var(--accent)_55%,var(--border))] [--field-border-hover:var(--border)] [--field-border:var(--border)] [--field-focus:var(--background)]">
          <PromptInput.Content>
            <PromptInput.TextArea
              aria-label="Message composer"
              placeholder={props.running ? "Steer or queue — @ to add a resource" : "Message — @ to add a resource"}
              onSelect={(e) => setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
              onKeyUp={(e) => setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
            />
          </PromptInput.Content>
          <PromptInput.Toolbar>
            <PromptInput.ToolbarStart>
              <PromptInput.Action aria-label="Add mention" tooltip="Mention a resource, model, or effort" onPress={insertMentionTrigger}>
                <AtSign />
              </PromptInput.Action>
              <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
                {parsedMentions.mentions.map((m, idx) => (
                  <span
                    key={`${m.raw}-${idx}`}
                    className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-default px-2 font-mono text-xs text-foreground"
                  >
                    <MentionKindIcon kind={m.kind} />
                    <span>{m.raw}</span>
                  </span>
                ))}
              </div>
            </PromptInput.ToolbarStart>
            <PromptInput.ToolbarEnd>
              {props.running && (
                <PromptInput.Action
                  aria-label="Steer"
                  tooltip="Steer the current run (⌘↵)"
                  isDisabled={!canSend}
                  onPress={() => props.onSend("steer")}
                >
                  <Send />
                </PromptInput.Action>
              )}
              <PromptInput.Send
                isDisabled={props.sending || (!props.running && !props.draft.trim())}
                aria-label={props.running ? (props.draft.trim() ? "Queue" : "Stop active run") : "Send"}
                data-shortcut={props.running && !props.draft.trim() ? "run.stop" : undefined}
              />
            </PromptInput.ToolbarEnd>
          </PromptInput.Toolbar>
        </PromptInput.Shell>
      </PromptInput>
    </div>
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
