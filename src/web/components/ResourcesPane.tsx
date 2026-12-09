import { useState } from "react";
import { Button, Dropdown, EmptyState, Separator } from "@heroui/react";
import {
  CheckCircle2,
  CircleDot,
  ExternalLink,
  FileText,
  FolderGit2,
  GitMerge,
  GitPullRequest,
  Globe,
  Link2,
  Moon,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Server,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { composeIntentInstruction, type IntentShortcutId } from "../../domain/intents.ts";
import {
  resolveResourceDestinationUrl,
  type ResourceAssociation,
  type ResourceRole,
} from "../../domain/resources.ts";
import type { ThreadSnapshot } from "../../domain/thread.ts";
import { api, type SimulateWebhookParams } from "../api.ts";
import { ResourceTypeIcon } from "./ThreadPane.tsx";

interface ResourcesPaneProps {
  readonly thread: ThreadSnapshot | null;
  readonly onClose: () => void;
  readonly onToggleRole: (resourceId: string, role: ResourceRole) => void;
  readonly onRemoveResource: (resourceId: string) => void;
  readonly onSendIntent: (text: string) => void;
  readonly onAddMentionPrefix: (prefix: string) => void;
  readonly emulatorMode?: boolean;
}

const INTENT_SHORTCUTS: readonly { id: IntentShortcutId; label: string }[] = [
  { id: "add_service", label: "Add Emulator" },
  { id: "add_script", label: "Add Script" },
  { id: "start_preview", label: "Start Preview" },
  { id: "configure_ci", label: "Configure CI" },
  { id: "run_tests", label: "Run Tests" },
  { id: "configure_deployment", label: "Configure Deployment" },
];

/**
 * Compact stateful Resources sidebar.
 * Clicking any resource opens its destination directly in a new browser tab
 * (GitHub, isolated Preview URL, Emulator Dashboard, or standalone resource page).
 */
export function ResourcesPane(props: ResourcesPaneProps) {
  const { thread } = props;
  const resources = thread?.resources ?? [];
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const runSandboxSleep = async (sandboxId: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await api.controlSandbox(sandboxId, "sleep");
      setNotice("Sandbox checkpointed & sleeping ($0/hr)");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const runEmulatorReset = async () => {
    if (!thread) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.controlEmulator(thread.id, { type: "reset" });
      setNotice("Emulator reset cleanly");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const runSimulateWebhook = async (params: SimulateWebhookParams, fallback: string) => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.simulateWebhook(params);
      setNotice(res.summary ?? fallback);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside
      aria-label="Resources"
      className="flex h-full w-full flex-col bg-surface text-foreground select-none"
    >
      {/* Aligned h-10 Sub-Header (same level as Threads & Thread headers) */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-semibold tracking-tight text-foreground">
            Resources
          </span>
          <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-default px-1.5 text-[10px] font-semibold tabular-nums text-muted">
            {resources.length}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <Dropdown>
            <Dropdown.Trigger
              aria-label="Add resource"
              className="inline-flex size-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-default/70 hover:text-foreground"
            >
              <Plus className="size-3.5" />
            </Dropdown.Trigger>
            <Dropdown.Popover>
              <Dropdown.Menu
                aria-label="Add resource options"
                onAction={(key) => {
                  const k = String(key);
                  if (k.startsWith("mention:")) {
                    props.onAddMentionPrefix(k.slice("mention:".length));
                  } else if (k.startsWith("intent:")) {
                    const intentId = k.slice("intent:".length) as IntentShortcutId;
                    const composed = composeIntentInstruction({ intentId });
                    props.onSendIntent(composed.text);
                  }
                }}
              >
                <Dropdown.Item id="mention:@repo:">
                  <span className="inline-flex w-full items-center gap-2 text-xs">
                    <FolderGit2 className="size-3.5 text-muted" />
                    <span>Repository</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@repo:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="mention:@file:">
                  <span className="inline-flex w-full items-center gap-2 text-xs">
                    <FileText className="size-3.5 text-muted" />
                    <span>File</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@file:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="mention:@pr:">
                  <span className="inline-flex w-full items-center gap-2 text-xs">
                    <GitPullRequest className="size-3.5 text-accent" />
                    <span>Pull Request</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@pr:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="mention:@issue:">
                  <span className="inline-flex w-full items-center gap-2 text-xs">
                    <CircleDot className="size-3.5 text-success" />
                    <span>Issue</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@issue:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="mention:@emulator:">
                  <span className="inline-flex w-full items-center gap-2 text-xs">
                    <Server className="size-3.5 text-success" />
                    <span>Emulator</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@emulator:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="mention:@url:">
                  <span className="inline-flex w-full items-center gap-2 text-xs">
                    <Link2 className="size-3.5 text-muted" />
                    <span>URL</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@url:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="intent:start_preview">
                  <span className="inline-flex items-center gap-2 text-xs">
                    <Globe className="size-3.5 text-accent" />
                    <span>Start Preview</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="intent:add_service">
                  <span className="inline-flex items-center gap-2 text-xs">
                    <Server className="size-3.5 text-muted" />
                    <span>Configure Emulator</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="intent:add_script">
                  <span className="inline-flex items-center gap-2 text-xs">
                    <Terminal className="size-3.5 text-muted" />
                    <span>Add Script</span>
                  </span>
                </Dropdown.Item>
              </Dropdown.Menu>
            </Dropdown.Popover>
          </Dropdown>

          <Button
            size="sm"
            variant="ghost"
            isIconOnly
            aria-label="Close resources pane"
            onPress={props.onClose}
            className="size-7 rounded-md text-muted hover:text-foreground"
          >
            <X className="size-4" />
          </Button>
        </div>
      </div>

      {notice && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-surface-secondary/70 px-3 py-1.5 text-[11px] text-muted">
          <span className="truncate">{notice}</span>
          <button
            type="button"
            aria-label="Dismiss notice"
            onClick={() => setNotice(null)}
            className="shrink-0 text-muted hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        </div>
      )}

      {/* Compact Resource List — clicking any resource opens its destination in a new browser tab */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {resources.length === 0 ? (
          <EmptyState className="px-3 py-8 text-center">
            <p className="text-xs font-semibold text-foreground">No attached resources</p>
            <p className="mt-1 text-[11px] leading-relaxed text-muted">
              Stateful resources (repos, PRs, previews, emulators, files) appear here and open in a
              new browser tab when clicked.
            </p>
          </EmptyState>
        ) : (
          <ul aria-label="Associated resources" className="space-y-0.5">
            {resources.map((resource) => {
              const href = resolveResourceDestinationUrl(resource, thread?.id ?? "");
              return (
                <li
                  key={resource.id}
                  className="group flex items-center gap-1 rounded-lg px-2 py-1.5 transition-colors hover:bg-default/50"
                >
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <span className="shrink-0">
                      <ResourceTypeIcon type={resource.type} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-medium text-foreground">
                          {resource.displayName}
                        </span>
                        <ExternalLink className="size-2.5 shrink-0 text-muted opacity-0 transition-opacity group-hover:opacity-100" />
                      </span>
                      <span className="flex items-center gap-1.5 text-[10px] text-muted">
                        <span className="truncate">{resource.subtitle}</span>
                        {resource.role === "blocking" && (
                          <span className="shrink-0 font-medium text-accent">· required</span>
                        )}
                      </span>
                    </span>
                    <StatusDotBadge resource={resource} />
                  </a>

                  <Dropdown>
                    <Dropdown.Trigger
                      aria-label={`Actions for ${resource.displayName}`}
                      isDisabled={busy}
                      className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted opacity-70 transition-opacity hover:bg-default hover:text-foreground group-hover:opacity-100"
                    >
                      <MoreHorizontal className="size-3.5" />
                    </Dropdown.Trigger>
                    <Dropdown.Popover>
                      <Dropdown.Menu
                        aria-label={`Context menu for ${resource.displayName}`}
                        onAction={(key) => {
                          const k = String(key);
                          if (k === "open") {
                            window.open(href, "_blank", "noopener,noreferrer");
                          } else if (k === "toggle_role") {
                            props.onToggleRole(
                              resource.id,
                              resource.role === "blocking" ? "informational" : "blocking",
                            );
                          } else if (k === "fix_ci") {
                            props.onSendIntent(
                              composeIntentInstruction({ intentId: "fix_ci", resource }).text,
                            );
                          } else if (k === "sleep_sandbox" && resource.metadata.sandboxId) {
                            void runSandboxSleep(resource.metadata.sandboxId);
                          } else if (k === "reset_emulator") {
                            void runEmulatorReset();
                          } else if (
                            k === "sim_ci_fail" &&
                            resource.metadata.owner &&
                            resource.metadata.repo &&
                            resource.metadata.number
                          ) {
                            void runSimulateWebhook(
                              {
                                kind: "ci_failed",
                                owner: resource.metadata.owner,
                                repo: resource.metadata.repo,
                                number: resource.metadata.number,
                                sha: resource.metadata.sha,
                              },
                              "Simulated CI failure",
                            );
                          } else if (
                            k === "sim_ci_pass" &&
                            resource.metadata.owner &&
                            resource.metadata.repo &&
                            resource.metadata.number
                          ) {
                            void runSimulateWebhook(
                              {
                                kind: "ci_passed",
                                owner: resource.metadata.owner,
                                repo: resource.metadata.repo,
                                number: resource.metadata.number,
                                sha: resource.metadata.sha,
                              },
                              "Simulated CI pass",
                            );
                          } else if (
                            k === "sim_merge" &&
                            resource.metadata.owner &&
                            resource.metadata.repo &&
                            resource.metadata.number
                          ) {
                            void runSimulateWebhook(
                              {
                                kind: "pr_merged",
                                owner: resource.metadata.owner,
                                repo: resource.metadata.repo,
                                number: resource.metadata.number,
                                sha: resource.metadata.sha,
                              },
                              "Simulated PR merge",
                            );
                          } else if (k === "remove") {
                            props.onRemoveResource(resource.id);
                          }
                        }}
                      >
                        <Dropdown.Item id="open">
                          <span className="inline-flex items-center gap-2 text-xs">
                            <ExternalLink className="size-3.5 text-muted" />
                            <span>Open in new tab</span>
                          </span>
                        </Dropdown.Item>
                        <Dropdown.Item id="toggle_role">
                          <span className="inline-flex items-center gap-2 text-xs">
                            <ShieldCheck className="size-3.5 text-muted" />
                            <span>
                              {resource.role === "blocking"
                                ? "Make informational"
                                : "Require for settlement"}
                            </span>
                          </span>
                        </Dropdown.Item>
                        {resource.resolution === "failed" && (
                          <Dropdown.Item id="fix_ci">
                            <span className="inline-flex items-center gap-2 text-xs">
                              <Terminal className="size-3.5 text-accent" />
                              <span>Ask agent to fix</span>
                            </span>
                          </Dropdown.Item>
                        )}
                        {resource.type === "sandbox" && resource.metadata.sandboxId && (
                          <Dropdown.Item id="sleep_sandbox">
                            <span className="inline-flex items-center gap-2 text-xs">
                              <Moon className="size-3.5 text-muted" />
                              <span>Checkpoint &amp; sleep</span>
                            </span>
                          </Dropdown.Item>
                        )}
                        {resource.type === "mockingbird_fleet" && (
                          <Dropdown.Item id="reset_emulator">
                            <span className="inline-flex items-center gap-2 text-xs">
                              <RotateCcw className="size-3.5 text-muted" />
                              <span>Reset emulator</span>
                            </span>
                          </Dropdown.Item>
                        )}
                        {props.emulatorMode &&
                          resource.type === "github_pr" &&
                          resource.metadata.owner &&
                          resource.metadata.repo &&
                          resource.metadata.number && (
                            <>
                              <Dropdown.Item id="sim_ci_fail">
                                <span className="inline-flex items-center gap-2 text-xs">
                                  <XCircle className="size-3.5 text-danger" />
                                  <span>Simulate CI Fail</span>
                                </span>
                              </Dropdown.Item>
                              <Dropdown.Item id="sim_ci_pass">
                                <span className="inline-flex items-center gap-2 text-xs">
                                  <CheckCircle2 className="size-3.5 text-success" />
                                  <span>Simulate CI Pass</span>
                                </span>
                              </Dropdown.Item>
                              <Dropdown.Item id="sim_merge">
                                <span className="inline-flex items-center gap-2 text-xs">
                                  <GitMerge className="size-3.5 text-accent" />
                                  <span>Merge PR (webhook)</span>
                                </span>
                              </Dropdown.Item>
                            </>
                          )}
                        <Dropdown.Item id="remove" variant="danger">
                          <span className="inline-flex items-center gap-2 text-xs">
                            <Trash2 className="size-3.5" />
                            <span>Remove from thread</span>
                          </span>
                        </Dropdown.Item>
                      </Dropdown.Menu>
                    </Dropdown.Popover>
                  </Dropdown>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Compact Agent-Native Intent Shortcuts */}
      <Separator />
      <div className="shrink-0 space-y-1.5 px-3 py-2.5">
        <p className="text-[10px] font-medium tracking-wide text-muted uppercase">Agent Actions</p>
        <div className="flex flex-wrap gap-1">
          {INTENT_SHORTCUTS.map((shortcut) => (
            <Button
              key={shortcut.id}
              size="sm"
              variant="ghost"
              onPress={() => {
                const composed = composeIntentInstruction({ intentId: shortcut.id });
                props.onSendIntent(composed.text);
              }}
              className="h-6 rounded-md border border-border/70 px-2 text-[11px] font-normal text-muted hover:bg-default/60 hover:text-foreground"
            >
              {shortcut.label}
            </Button>
          ))}
        </div>
      </div>
    </aside>
  );
}

function StatusDotBadge({ resource }: { resource: ResourceAssociation }) {
  const tone =
    resource.resolution === "failed"
      ? "text-danger bg-danger-soft"
      : resource.resolution === "in_progress"
        ? "text-accent-soft-foreground bg-accent-soft"
        : resource.resolution === "resolved"
          ? "text-muted bg-default/70"
          : "text-foreground/80 bg-default/80";

  return (
    <span
      className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap ${tone}`}
    >
      {resource.state}
    </span>
  );
}
