import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Chip, Kbd, Modal, ScrollShadow } from "@heroui/react";
import {
  ArrowDownUp,
  CheckCheck,
  CheckCircle2,
  CircleDot,
  Clock,
  Command,
  Eye,
  Keyboard,
  Layers,
  Loader2,
  MessageSquare,
  Moon,
  Maximize2,
  PanelLeft,
  Pin,
  Plus,
  RotateCcw,
  Search,
  Settings,
  Sparkles,
  SquarePen,
  Square,
  Sun,
  Terminal,
  ThumbsDown,
  ThumbsUp,
} from "lucide-react";
import { composeIntentInstruction, type IntentShortcutId } from "../../domain/intents.ts";
import type { SnoozeRuleInput, ThreadSection } from "../../domain/lifecycle.ts";
import {
  resolveResourceDestinationUrl,
  type ResourceAssociation,
} from "../../domain/resources.ts";
import type { ThreadSnapshot, ThreadSummary } from "../../domain/thread.ts";
import type { ThreadsBySectionResult } from "../../sync/queries.ts";
import { ACTIONS } from "../keyboard/catalog.ts";
import { usePlatform, type ActionHandlers } from "../keyboard/keyboard-context.ts";
import { formatShortcut } from "../keyboard/keymap.ts";
import { ResourceTypeIcon } from "./ThreadPane.tsx";

interface CommandPaletteProps {
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly query: string;
  readonly onQueryChange: (value: string) => void;
  readonly threads: ThreadsBySectionResult;
  readonly activeThread: ThreadSnapshot | null;
  readonly resolvedTheme: "light" | "dark";
  /** Live action handlers (shared with the global key dispatcher); enabled ones become palette actions. */
  readonly handlers: ActionHandlers;
  readonly onSelectThread: (threadId: string) => void;
  readonly onSnooze: (rule: SnoozeRuleInput) => void;
  readonly onSendIntent: (text: string) => void;
}

const ACTION_ICONS: Readonly<Record<string, ReactNode>> = {
  "threads.switcher": <ArrowDownUp className="size-3.5 shrink-0 text-muted" />,
  "pane.focusThreads": <PanelLeft className="size-3.5 shrink-0 text-muted" />,
  "pane.focusThread": <MessageSquare className="size-3.5 shrink-0 text-muted" />,
  "pane.focusResources": <Layers className="size-3.5 shrink-0 text-muted" />,
  "thread.prev": <ArrowDownUp className="size-3.5 shrink-0 text-muted" />,
  "thread.next": <ArrowDownUp className="size-3.5 shrink-0 text-muted" />,
  "thread.nextAttention": <CircleDot className="size-3.5 shrink-0 text-accent" />,
  "thread.new": <SquarePen className="size-3.5 shrink-0 text-muted" />,
  "thread.settle": <CheckCheck className="size-3.5 shrink-0 text-muted" />,
  "thread.reopen": <RotateCcw className="size-3.5 shrink-0 text-muted" />,
  "thread.snooze": <Clock className="size-3.5 shrink-0 text-muted" />,
  "thread.wake": <Clock className="size-3.5 shrink-0 text-muted" />,
  "run.stop": <Square className="size-3.5 shrink-0 text-muted" />,
  "approval.approve": <ThumbsUp className="size-3.5 shrink-0 text-success" />,
  "approval.deny": <ThumbsDown className="size-3.5 shrink-0 text-danger" />,
  "resources.add": <Plus className="size-3.5 shrink-0 text-muted" />,
  "view.toggleThreads": <PanelLeft className="size-3.5 shrink-0 text-muted" />,
  "view.toggleResources": <Layers className="size-3.5 shrink-0 text-muted" />,
  "view.zen": <Maximize2 className="size-3.5 shrink-0 text-muted" />,
  "view.hints": <Pin className="size-3.5 shrink-0 text-muted" />,
  "app.settings": <Settings className="size-3.5 shrink-0 text-muted" />,
  "app.shortcuts": <Keyboard className="size-3.5 shrink-0 text-muted" />,
};

/** Extra search terms so renamed/merged commands stay findable by their old names. */
const ACTION_KEYWORDS: Readonly<Record<string, string>> = {
  "thread.settle": "settle done complete archive close thread",
  "thread.reopen": "reopen reactivate resume settled thread",
  "thread.wake": "wake unsnooze resume thread",
  "thread.snooze": "snooze defer later hold",
  "view.toggleThreads": "toggle sidebar threads left panel collapse expand",
  "view.toggleResources": "toggle resources right pane panel",
  "view.theme": "theme light dark appearance mode color",
  "app.settings": "settings preferences usage limits workers ai github",
  "app.shortcuts": "keyboard shortcuts keys help cheat sheet hotkeys",
  "view.hints": "hints keys overlay reveal pin",
};

type PaletteScope =
  | "all"
  | "thread"
  | "attention"
  | "working"
  | "snoozed"
  | "settled"
  | "resource"
  | "action";

interface PaletteItem {
  readonly id: string;
  readonly group: "Threads" | "Resources" | "Actions";
  readonly title: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly badgeTone?: "attention" | "neutral";
  readonly shortcut?: string;
  readonly keywords: string;
  readonly icon: ReactNode;
  readonly onSelect: () => void;
}

const FILTER_CHIPS: readonly { readonly prefix: string; readonly label: string }[] = [
  { prefix: "is:thread ", label: "is:thread" },
  { prefix: "is:resource ", label: "is:resource" },
  { prefix: "is:action ", label: "is:action" },
  { prefix: "is:attention ", label: "is:attention" },
  { prefix: "is:working ", label: "is:working" },
  { prefix: "is:snoozed ", label: "is:snoozed" },
  { prefix: "is:settled ", label: "is:settled" },
];

const INTENT_ACTIONS: readonly { readonly id: IntentShortcutId; readonly label: string; readonly keywords: string }[] = [
  { id: "add_service", label: "Add Emulator", keywords: "emulator service postgres redis stripe resend s3 url" },
  { id: "add_script", label: "Add Script", keywords: "package script command setup" },
  { id: "start_preview", label: "Start Preview", keywords: "preview dev server port browser" },
  { id: "configure_ci", label: "Configure CI", keywords: "github actions workflow checks" },
  { id: "run_tests", label: "Run Tests", keywords: "vitest playwright verify test suite" },
  { id: "configure_deployment", label: "Configure Deployment", keywords: "deploy cloudflare worker wrangler" },
];

function parseQuery(raw: string): { scope: PaletteScope; terms: string } {
  const trimmed = raw.trim();
  const match =
    /^is:(thread|threads|attention|working|snoozed|settled|resource|resources|action|actions)\b\s*(.*)$/i.exec(
      trimmed,
    );
  if (!match) {
    return { scope: "all", terms: trimmed.toLowerCase() };
  }
  const token = match[1]!.toLowerCase();
  const rest = (match[2] ?? "").trim().toLowerCase();
  if (token === "thread" || token === "threads") return { scope: "thread", terms: rest };
  if (token === "attention") return { scope: "attention", terms: rest };
  if (token === "working") return { scope: "working", terms: rest };
  if (token === "snoozed") return { scope: "snoozed", terms: rest };
  if (token === "settled") return { scope: "settled", terms: rest };
  if (token === "resource" || token === "resources") return { scope: "resource", terms: rest };
  return { scope: "action", terms: rest };
}

function matchesTerms(haystack: string, terms: string): boolean {
  if (!terms) return true;
  const lower = haystack.toLowerCase();
  return terms.split(/\s+/).every((part) => lower.includes(part));
}

function sectionDisplayLabel(section: ThreadSection): string {
  switch (section) {
    case "attention":
      return "Attention";
    case "working":
      return "Working";
    case "snoozed":
      return "Snoozed";
    case "settled":
      return "Settled";
  }
}

function ThreadPaletteIcon({ section }: { section: ThreadSection }) {
  switch (section) {
    case "attention":
      return <CircleDot className="size-3.5 shrink-0 text-accent" />;
    case "working":
      return <Loader2 className="size-3.5 shrink-0 text-muted" />;
    case "snoozed":
      return <Clock className="size-3.5 shrink-0 text-muted" />;
    case "settled":
      return <CheckCircle2 className="size-3.5 shrink-0 text-muted" />;
  }
}

export function CommandPalette(props: CommandPaletteProps) {
  const platform = usePlatform();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [activeIndex, setActiveIndex] = useState(0);

  const parsed = useMemo(() => parseQuery(props.query), [props.query]);

  const items = useMemo<PaletteItem[]>(() => {
    const results: PaletteItem[] = [];
    const { scope, terms } = parsed;

    const includeThreads =
      scope === "all" ||
      scope === "thread" ||
      scope === "attention" ||
      scope === "working" ||
      scope === "snoozed" ||
      scope === "settled";
    const includeResources = scope === "all" || scope === "resource";
    const includeActions = scope === "all" || scope === "action";

    if (includeThreads) {
      const buckets: readonly { section: ThreadSection; list: readonly ThreadSummary[] }[] = [
        { section: "attention", list: props.threads.attention },
        { section: "working", list: props.threads.working },
        { section: "snoozed", list: props.threads.snoozed },
        { section: "settled", list: props.threads.settled },
      ];
      for (const bucket of buckets) {
        if (
          (scope === "attention" ||
            scope === "working" ||
            scope === "snoozed" ||
            scope === "settled") &&
          bucket.section !== scope
        ) {
          continue;
        }
        for (const thread of bucket.list) {
          const hay = `${thread.title} ${thread.statusLabel} ${bucket.section} ${thread.resourceBadges.join(" ")}`;
          if (!matchesTerms(hay, terms)) continue;
          results.push({
            id: `thread:${thread.id}`,
            group: "Threads",
            title: thread.title,
            subtitle:
              thread.resourceBadges.length > 0
                ? `${thread.statusLabel} · ${thread.resourceBadges[0]}`
                : thread.statusLabel,
            badge: sectionDisplayLabel(bucket.section),
            badgeTone: bucket.section === "attention" ? "attention" : "neutral",
            keywords: hay,
            icon: <ThreadPaletteIcon section={bucket.section} />,
            onSelect: () => props.onSelectThread(thread.id),
          });
        }
      }
    }

    if (includeResources && props.activeThread) {
      const activeThreadId = props.activeThread.id;
      for (const res of props.activeThread.resources as readonly ResourceAssociation[]) {
        const hay = `${res.displayName} ${res.subtitle} ${res.type} ${res.state}`;
        if (!matchesTerms(hay, terms)) continue;
        results.push({
          id: `resource:${res.id}`,
          group: "Resources",
          title: res.displayName,
          subtitle: res.subtitle,
          badge: res.state,
          badgeTone: "neutral",
          keywords: hay,
          icon: <ResourceTypeIcon type={res.type} />,
          onSelect: () => {
            window.open(
              resolveResourceDestinationUrl(res, activeThreadId),
              "_blank",
              "noopener,noreferrer",
            );
          },
        });
      }
    }

    if (includeActions) {
      const catalogItems: PaletteItem[] = [];
      for (const def of ACTIONS) {
        if ("hiddenFromPalette" in def && def.hiddenFromPalette) continue;
        const handler = props.handlers[def.id];
        if (!handler || handler.enabled === false) continue;
        const primary = def.shortcuts[0];
        catalogItems.push({
          id: `action:${def.id}`,
          group: "Actions",
          title: def.title,
          subtitle:
            def.id === "view.theme"
              ? `Switch to ${props.resolvedTheme === "dark" ? "light" : "dark"} mode`
              : def.description,
          shortcut: primary ? formatShortcut(primary, platform) : undefined,
          keywords: `${def.title} ${def.description} ${ACTION_KEYWORDS[def.id] ?? ""}`,
          icon:
            def.id === "view.theme" ? (
              props.resolvedTheme === "dark" ? (
                <Sun className="size-3.5 shrink-0 text-muted" />
              ) : (
                <Moon className="size-3.5 shrink-0 text-muted" />
              )
            ) : (
              (ACTION_ICONS[def.id] ?? <Eye className="size-3.5 shrink-0 text-muted" />)
            ),
          onSelect: handler.run,
        });
      }

      const canQuickSnooze =
        props.activeThread !== null &&
        props.activeThread.lifecycle.section !== "settled" &&
        props.activeThread.lifecycle.section !== "snoozed";

      const actionItems: PaletteItem[] = [
        ...catalogItems,
        ...(canQuickSnooze
          ? [
              {
                id: "action:snooze-1h",
                group: "Actions" as const,
                title: "Snooze 1 hour",
                subtitle: "Defer current thread for 1 hour",
                keywords: "snooze 1h hour defer later",
                icon: <Clock className="size-3.5 shrink-0 text-muted" />,
                onSelect: () =>
                  props.onSnooze({
                    kind: "until_time",
                    wakeAtMs: Date.now() + 3_600_000,
                    reason: "Snoozed for 1 hour",
                  }),
              },
              {
                id: "action:snooze-ci",
                group: "Actions" as const,
                title: "Snooze until CI",
                subtitle: "Wake automatically when CI checks complete or fail",
                keywords: "snooze ci checks workflow wait",
                icon: <Clock className="size-3.5 shrink-0 text-muted" />,
                onSelect: () =>
                  props.onSnooze({
                    kind: "until_event",
                    eventTypes: ["ci_completed", "ci_failed"],
                    reason: "Snoozed until CI finishes",
                  }),
              },
            ]
          : []),
        ...INTENT_ACTIONS.map((intent) => ({
          id: `intent:${intent.id}`,
          group: "Actions" as const,
          title: intent.label,
          subtitle: "Send agent instruction into thread",
          keywords: `${intent.label} ${intent.keywords} agent intent`,
          icon: <Terminal className="size-3.5 shrink-0 text-muted" />,
          onSelect: () => {
            const composed = composeIntentInstruction({ intentId: intent.id });
            props.onSendIntent(composed.text);
          },
        })),
      ];

      for (const action of actionItems) {
        if (!matchesTerms(`${action.title} ${action.subtitle ?? ""} ${action.keywords}`, terms)) {
          continue;
        }
        results.push(action);
      }
    }

    return results;
  }, [parsed, props]);

  useEffect(() => {
    setActiveIndex(0);
  }, [props.query, props.isOpen]);

  useEffect(() => {
    if (!props.isOpen) return;
    const id = requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
    return () => cancelAnimationFrame(id);
  }, [props.isOpen]);

  useEffect(() => {
    const activeEl = itemRefs.current[activeIndex];
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const runItem = (item: PaletteItem | undefined) => {
    if (!item) return;
    props.onOpenChange(false);
    // Run once the dialog has fully unmounted: its focus scope restores focus to the previously focused element
    // on close, which would otherwise undo commands that move focus (Focus Threads, Focus Thread composer, …).
    let frames = 0;
    const tick = () => {
      frames += 1;
      if (document.querySelector('[role="dialog"]') && frames < 90) {
        requestAnimationFrame(tick);
        return;
      }
      requestAnimationFrame(() => requestAnimationFrame(item.onSelect));
    };
    requestAnimationFrame(tick);
  };

  const applyFilterChip = (prefix: string) => {
    const currentWithoutPrefix = props.query
      .replace(/^is:(?:thread|threads|attention|working|snoozed|settled|resource|resources|action|actions)\b\s*/i, "")
      .trimStart();
    if (props.query.toLowerCase().startsWith(prefix.trim().toLowerCase())) {
      props.onQueryChange(currentWithoutPrefix);
    } else {
      props.onQueryChange(`${prefix}${currentWithoutPrefix}`);
    }
    inputRef.current?.focus();
  };

  // Group items while preserving flat index for keyboard navigation
  const grouped = useMemo(() => {
    const order: readonly PaletteItem["group"][] = ["Threads", "Resources", "Actions"];
    const out: { group: PaletteItem["group"]; entries: { item: PaletteItem; flatIndex: number }[] }[] =
      [];
    let cursor = 0;
    for (const group of order) {
      const groupItems = items.filter((it) => it.group === group);
      if (groupItems.length === 0) continue;
      out.push({
        group,
        entries: groupItems.map((item) => ({ item, flatIndex: cursor++ })),
      });
    }
    return out;
  }, [items]);

  const flatOrdered = useMemo(
    () => grouped.flatMap((g) => g.entries.map((e) => e.item)),
    [grouped],
  );

  return (
    <Modal isOpen={props.isOpen} onOpenChange={props.onOpenChange}>
      <Modal.Backdrop>
        <Modal.Container placement="top" className="pt-[10vh]">
          <Modal.Dialog
            aria-label="Command palette"
            className="w-full max-w-xl overflow-hidden rounded-2xl border border-border bg-surface p-0 shadow-lg"
          >
            {/* Search Input Bar */}
            <div className="flex items-center gap-2.5 border-b border-border/80 px-3.5 py-2.5">
              <Search className="size-4 shrink-0 text-muted" />
              <input
                ref={inputRef}
                type="text"
                autoFocus
                aria-label="Command palette search"
                placeholder="Search or run command… (try is:thread, is:resource, is:action)"
                value={props.query}
                onChange={(e) => props.onQueryChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    if (flatOrdered.length > 0) {
                      setActiveIndex((prev) => (prev + 1) % flatOrdered.length);
                    }
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    if (flatOrdered.length > 0) {
                      setActiveIndex((prev) => (prev - 1 + flatOrdered.length) % flatOrdered.length);
                    }
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    runItem(flatOrdered[activeIndex]);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    props.onOpenChange(false);
                  }
                }}
                className="w-full min-w-0 border-0 bg-transparent text-sm text-foreground placeholder:text-muted/80 outline-none"
              />
              <Kbd className="shrink-0 text-[10px]">
                <Kbd.Content>Esc</Kbd.Content>
              </Kbd>
            </div>

            {/* Discoverable Keyword Filter Chips */}
            <div className="flex items-center gap-1 overflow-x-auto border-b border-border/60 bg-background/50 px-3 py-1.5">
              {FILTER_CHIPS.map((chip) => {
                const active = props.query
                  .trimStart()
                  .toLowerCase()
                  .startsWith(chip.label.toLowerCase());
                return (
                  <Button
                    key={chip.label}
                    size="sm"
                    variant={active ? "secondary" : "ghost"}
                    onPress={() => applyFilterChip(chip.prefix)}
                    className="h-6 shrink-0 rounded-md px-2 font-mono text-[11px]"
                  >
                    {chip.label}
                  </Button>
                );
              })}
            </div>

            {/* Results List */}
            <ScrollShadow
              role="listbox"
              aria-label="Command palette results"
              className="max-h-80 overflow-y-auto p-1.5"
            >
              {flatOrdered.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-10 text-center">
                  <Sparkles className="size-4 text-muted/60" />
                  <p className="mt-2 text-xs font-medium text-foreground">No matching results</p>
                  <p className="mt-0.5 text-[11px] text-muted">
                    Try clearing a filter or switching between <code>is:thread</code>,{" "}
                    <code>is:resource</code>, and <code>is:action</code>.
                  </p>
                </div>
              ) : (
                grouped.map((section) => (
                  <div key={section.group} className="mb-1.5 last:mb-0">
                    <div className="px-2.5 py-1 text-[10px] font-medium uppercase tracking-wider text-muted">
                      {section.group}
                    </div>
                    <div className="space-y-0.5">
                      {section.entries.map(({ item, flatIndex }) => {
                        const isActive = flatIndex === activeIndex;
                        return (
                          <button
                            key={item.id}
                            ref={(el) => {
                              itemRefs.current[flatIndex] = el;
                            }}
                            type="button"
                            role="option"
                            aria-selected={isActive}
                            onMouseEnter={() => setActiveIndex(flatIndex)}
                            onClick={() => runItem(item)}
                            className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                              isActive
                                ? "bg-default text-foreground"
                                : "text-foreground/90 hover:bg-default/50"
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-2.5">
                              {item.icon}
                              <div className="min-w-0">
                                <div className="truncate text-xs font-medium text-foreground">
                                  {item.title}
                                </div>
                                {item.subtitle && (
                                  <div className="truncate text-[11px] text-muted">
                                    {item.subtitle}
                                  </div>
                                )}
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-1.5">
                              {item.badge && (
                                <Chip
                                  size="sm"
                                  variant="soft"
                                  color={item.badgeTone === "attention" ? "accent" : "default"}
                                  className="h-5 px-1.5 text-[10px] font-medium"
                                >
                                  {item.badge}
                                </Chip>
                              )}
                              {item.shortcut && (
                                <Kbd className="text-[10px]">
                                  <Kbd.Content>{item.shortcut}</Kbd.Content>
                                </Kbd>
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))
              )}
            </ScrollShadow>

            {/* Minimal Keyboard Legend Footer */}
            <div className="flex items-center justify-between border-t border-border/70 bg-background/60 px-3.5 py-1.5 text-[11px] text-muted">
              <div className="flex items-center gap-3">
                <span className="inline-flex items-center gap-1">
                  <Kbd className="text-[10px]">
                    <Kbd.Content>↑↓</Kbd.Content>
                  </Kbd>
                  <span>Navigate</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <Kbd className="text-[10px]">
                    <Kbd.Content>↵</Kbd.Content>
                  </Kbd>
                  <span>Select</span>
                </span>
              </div>
              <span className="inline-flex items-center gap-1">
                <Command className="size-3" />
                <span>
                  {platform === "mac" ? "⌘" : "Ctrl+"}P threads · {platform === "mac" ? "⌘" : "Ctrl+"}K palette · ? shortcuts
                </span>
              </span>
            </div>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}
