import { useContext } from "react";
import { ReferenceContext } from "./Reference.tsx";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Chip, Kbd, Modal, ScrollShadow } from "@heroui/react";
import {
  AlarmClock,
  ArrowDownUp,
  Bell,
  ChevronDown,
  CircleCheck,
  Eye,
  Gauge,
  Keyboard,
  Layers,
  MessageSquare,
  Moon,
  PanelLeft,
  Pin,
  Plus,
  RotateCcw,
  Search,
  Settings,
  Sparkles,
  Square,
  SquarePen,
  Sun,
  Terminal,
  ThumbsDown,
  ThumbsUp,
  X,
} from "lucide-react";
import { composeIntentInstruction, type IntentShortcutId } from "../../domain/intents.ts";
import type { SnoozeRuleInput, ThreadSection } from "../../domain/lifecycle.ts";
import { resourceQuickActions } from "../../domain/resource-actions.ts";
import type { ResourceAssociation } from "../../domain/resources.ts";
import type { ThreadSnapshot, ThreadSummary } from "../../domain/thread.ts";
import type { ThreadsBySectionResult } from "../../sync/queries.ts";
import { ACTIONS, primaryShortcut } from "../keyboard/catalog.ts";
import { useResourceOpener } from "../resource-opener.ts";
import { usePlatform, type ActionHandlers } from "../keyboard/keyboard-context.ts";
import { formatShortcut } from "../keyboard/keymap.ts";
import { IconButton, ResourceStateGlyph, ResourceTypeIcon, SectionIcon } from "../ui/icons.tsx";
import { quickActionIcon } from "./resource-menu.tsx";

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
  readonly attention?: boolean;
  readonly trailing?: ReactNode;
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

const ICON = "size-5 shrink-0 text-muted md:size-4";

const ACTION_ICONS: Readonly<Record<string, ReactNode>> = {
  "viewer.newTab": <Plus className={ICON} />,
  "viewer.closeTab": <X className={ICON} />,
  "viewer.reopenTab": <RotateCcw className={ICON} />,
  "threads.switcher": <ArrowDownUp className={ICON} />,
  "pane.focusThreads": <PanelLeft className={ICON} />,
  "pane.focusThread": <MessageSquare className={ICON} />,
  "pane.focusResources": <Layers className={ICON} />,
  "thread.prev": <ArrowDownUp className={ICON} />,
  "thread.next": <ArrowDownUp className={ICON} />,
  "thread.nextAttention": <Bell className="size-5 shrink-0 text-accent md:size-4" />,
  "thread.new": <SquarePen className={ICON} />,
  "thread.settle": <CircleCheck className={ICON} />,
  "thread.reopen": <RotateCcw className={ICON} />,
  "thread.snooze": <AlarmClock className={ICON} />,
  "thread.wake": <AlarmClock className={ICON} />,
  "run.stop": <Square className={ICON} />,
  "approval.approve": <ThumbsUp className="size-5 shrink-0 text-success md:size-4" />,
  "approval.deny": <ThumbsDown className="size-5 shrink-0 text-danger md:size-4" />,
  "resources.add": <Plus className={ICON} />,
  "view.hints": <Pin className={ICON} />,
  "app.usage": <Gauge className={ICON} />,
  "app.settings": <Settings className={ICON} />,
  "app.shortcuts": <Keyboard className={ICON} />,
};

/** Extra search terms so renamed/merged commands stay findable by their old names. */
const ACTION_KEYWORDS: Readonly<Record<string, string>> = {
  "thread.settle": "settle done complete archive close thread",
  "thread.reopen": "reopen reactivate resume settled thread",
  "thread.wake": "wake unsnooze resume thread",
  "thread.snooze": "snooze defer later hold",
  "view.theme": "theme light dark appearance mode color",
  "app.usage": "usage cost spend budget limit billing cloudflare workers ai sandbox tokens models r2",
  "app.settings": "settings preferences usage limits workers ai github",
  "app.shortcuts": "keyboard shortcuts keys help cheat sheet hotkeys",
  "view.hints": "hints keys overlay reveal pin",
  "viewer.newTab": "new tab all resources index list browser open",
  "viewer.closeTab": "close tab viewer",
  "viewer.reopenTab": "reopen closed tab undo close viewer restore",
};

export function CommandPalette(props: CommandPaletteProps) {
  const {workspace,open}=useContext(ReferenceContext);
  const platform = usePlatform();
  const opener = useResourceOpener();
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
            attention: bucket.section === "attention",
            keywords: hay,
            icon: <SectionIcon section={bucket.section} className="size-5 md:size-4" />,
            onSelect: () => props.onSelectThread(thread.id),
          });
        }
      }
    }

    if (includeResources && props.activeThread) {
      const activeThreadId = props.activeThread.id;
      for (const res of props.activeThread.resources as readonly ResourceAssociation[]) {
        const hay = `${res.displayName} ${res.subtitle} ${res.type} ${res.state}`;
        if (matchesTerms(hay, terms)) {
          results.push({
            id: `resource:${res.id}`,
            group: "Resources",
            title: res.displayName,
            subtitle: res.subtitle,
            trailing: <ResourceStateGlyph resource={res} />,
            keywords: hay,
            icon: <ResourceTypeIcon type={res.type} className="size-5 md:size-4" />,
            onSelect: () => opener.open(res, activeThreadId),
          });
        }
        // Quick actions show up once you search for them ("merge", "babysit 12"), not as a wall of rows.
        if (!terms) continue;
        for (const action of resourceQuickActions(res)) {
          if (action.group !== "work") continue;
          const title = `${action.label.replace(/…$/, "")} ${res.displayName}`;
          const actionHay = `${title} ${action.description} ${res.subtitle}`;
          if (!matchesTerms(actionHay, terms)) continue;
          const Icon = quickActionIcon(action.id);
          results.push({
            id: `resource-action:${res.id}:${action.id}`,
            group: "Resources",
            title,
            subtitle: action.description,
            keywords: actionHay,
            icon: <Icon className={ICON} />,
            onSelect: () => void opener.runAction(res, activeThreadId, action),
          });
        }
      }
    }

    if (includeResources && terms) {
      for (const node of workspace.query({text:terms,limit:30})) {
        if (node.type==="thread" || (node.resourceId && node.threadId===props.activeThread?.id)) continue;
        const parent = node.threadId && workspace.resolve("@thread:"+node.threadId);
        results.push({id:node.reference,group:"Resources",title:node.displayName,
          subtitle:node.type+(parent ? " · "+parent.displayName : " · Add to message"),
          keywords:node.reference,icon:<Layers className={ICON}/>,onSelect:()=>open(node.reference)});
      }
    }

    if (includeActions) {
      const catalogItems: PaletteItem[] = [];
      for (const def of ACTIONS) {
        if ("hiddenFromPalette" in def && def.hiddenFromPalette) continue;
        const handler = props.handlers[def.id];
        if (!handler || handler.enabled === false) continue;
        const primary = primaryShortcut(def.id);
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
                <Sun className={ICON} />
              ) : (
                <Moon className={ICON} />
              )
            ) : (
              (ACTION_ICONS[def.id] ?? <Eye className={ICON} />)
            ),
          onSelect: () => handler.run(),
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
                icon: <AlarmClock className={ICON} />,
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
                icon: <AlarmClock className={ICON} />,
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
          icon: <Terminal className={ICON} />,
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
  }, [parsed, props, opener, workspace, open]);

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
        <Modal.Container
          placement="top"
          className="pt-[max(0.75rem,env(safe-area-inset-top))] md:pt-[10vh]"
        >
          <Modal.Dialog
            aria-label="Command palette"
            className="w-full max-w-xl overflow-hidden rounded-3xl border border-border bg-surface p-0 shadow-lg md:rounded-2xl"
          >
            {/* Search */}
            <div className="flex items-center gap-2 border-b border-border/80 pr-2 pl-4 md:pr-3.5">
              <Search aria-hidden="true" className="size-5 shrink-0 text-muted" />
              <input
                ref={inputRef}
                type="text"
                autoFocus
                aria-label="Command palette search"
                placeholder="Search or run command"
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
                className="h-14 w-full min-w-0 border-0 bg-transparent text-base text-foreground outline-none placeholder:text-muted md:h-12"
              />
              <Kbd className="hidden shrink-0 text-xs md:inline-flex">
                <Kbd.Content>Esc</Kbd.Content>
              </Kbd>
              <span className="md:hidden">
                <IconButton
                  label="Close command palette"
                  icon={ChevronDown}
                  onPress={() => props.onOpenChange(false)}
                />
              </span>
            </div>

            {/* Scope filters */}
            <div className="flex items-center gap-1.5 overflow-x-auto border-b border-border/60 px-3 py-2">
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
                    className="h-9 shrink-0 rounded-lg px-3 font-mono text-sm md:h-7 md:px-2.5 md:text-xs"
                  >
                    {chip.label}
                  </Button>
                );
              })}
            </div>

            {/* Results */}
            <ScrollShadow
              role="listbox"
              aria-label="Command palette results"
              className="max-h-[55dvh] overflow-y-auto p-2 md:max-h-96"
            >
              {flatOrdered.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-12 text-center">
                  <Sparkles aria-hidden="true" className="size-5 text-muted" />
                  <p className="mt-3 text-base font-medium text-foreground md:text-sm">No results</p>
                </div>
              ) : (
                grouped.map((section) => (
                  <div key={section.group} className="mb-2 last:mb-0">
                    <div className="px-3 py-1.5 text-xs font-medium tracking-wide text-muted uppercase">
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
                            className={`flex min-h-14 w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left transition-colors md:min-h-11 md:py-1.5 ${
                              isActive
                                ? "bg-default text-foreground"
                                : "text-foreground/90 hover:bg-default/60"
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-3">
                              {item.icon}
                              <div className="min-w-0">
                                <div className="truncate text-base font-medium text-foreground md:text-sm">
                                  {item.title}
                                </div>
                                {item.subtitle && (
                                  <div className="truncate text-sm text-muted md:text-xs">
                                    {item.subtitle}
                                  </div>
                                )}
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-2">
                              {item.attention && (
                                <Chip
                                  size="sm"
                                  variant="soft"
                                  color="accent"
                                  className="h-6 px-2 text-xs font-medium"
                                >
                                  Attention
                                </Chip>
                              )}
                              {item.trailing}
                              {item.shortcut && (
                                <Kbd className="hidden text-xs md:inline-flex">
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

            {/* Keyboard legend (desktop only) */}
            <div className="hidden items-center gap-4 border-t border-border/70 px-4 py-2 text-xs text-muted md:flex">
              <span className="inline-flex items-center gap-1.5">
                <Kbd className="text-xs">
                  <Kbd.Content>↑↓</Kbd.Content>
                </Kbd>
                <span>Navigate</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Kbd className="text-xs">
                  <Kbd.Content>↵</Kbd.Content>
                </Kbd>
                <span>Select</span>
              </span>
              <span className="ml-auto">
                {platform === "mac" ? "⌘" : "Ctrl+"}P threads · {platform === "mac" ? "⌘" : "Ctrl+"}K palette · {platform === "mac" ? "⌘" : "Ctrl+"}/ shortcuts
              </span>
            </div>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}
