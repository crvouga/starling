import { useEffect, useRef, useState } from "react";
import { Button, Chip, ScrollShadow, Separator, Spinner, Tooltip } from "@heroui/react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Clock,
  Loader2,
  Plus,
  X,
} from "lucide-react";
import type { ThreadSection } from "../../domain/lifecycle.ts";
import type { ThreadSummary } from "../../domain/thread.ts";
import type { ThreadsBySectionResult } from "../../sync/queries.ts";
import { useRovingTabindex, usePaneKeyHandler } from "../keyboard/list-navigation.ts";
import { ShortcutKeycaps } from "../keyboard/Keycaps.tsx";
import { findHotkeyItem, useMenu, type MenuEntry } from "./ContextMenu.tsx";

interface ThreadsPaneProps {
  readonly threads: ThreadsBySectionResult;
  readonly selectedThreadId: string | null;
  readonly onSelectThread: (threadId: string) => void;
  readonly onCreateThread: () => void;
  readonly onClose: () => void;
  /** Select the thread and move keyboard focus to the composer (Enter on a row). */
  readonly onOpenThread: (threadId: string) => void;
  /** Context-menu entries for a thread row (right-click, Menu key, or `M`). */
  readonly getThreadMenu: (thread: ThreadSummary) => MenuEntry[];
  /** Escape inside the list hands focus back to the composer. */
  readonly onExit?: () => void;
  /** Bumped when the selection changed via keyboard/palette so the selected row is revealed and scrolled into view. */
  readonly revealSeq?: number;
}

const SECTIONS: readonly {
  readonly key: ThreadSection;
  readonly label: string;
  readonly emptyText: string;
  readonly placement: "primary" | "dock";
}[] = [
  { key: "attention", label: "Attention", emptyText: "Nothing needs attention", placement: "primary" },
  { key: "working", label: "Working", emptyText: "No active runs", placement: "dock" },
  { key: "snoozed", label: "Snoozed", emptyText: "Nothing snoozed", placement: "dock" },
  { key: "settled", label: "Settled", emptyText: "No settled threads", placement: "dock" },
];

const ATTENTION_SECTION = SECTIONS[0]!;
const NEUTRAL_DOCK_SECTIONS = SECTIONS.slice(1);

const ALL_SECTION_KEYS: readonly ThreadSection[] = ["attention", "working", "snoozed", "settled"];

export function ThreadsPane(props: ThreadsPaneProps) {
  // Only Attention is expanded by default; Working, Snoozed, and Settled are collapsed by default.
  const [collapsed, setCollapsed] = useState<Record<ThreadSection, boolean>>({
    attention: false,
    working: true,
    snoozed: true,
    settled: true,
  });
  const asideRef = useRef<HTMLElement | null>(null);
  const menu = useMenu();
  useRovingTabindex(asideRef);

  const toggleSection = (key: ThreadSection) => {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const setSection = (key: ThreadSection, isCollapsed: boolean) => {
    setCollapsed((prev) => (prev[key] === isCollapsed ? prev : { ...prev, [key]: isCollapsed }));
  };

  const setAllSections = (isCollapsed: boolean) => {
    setCollapsed({
      attention: isCollapsed,
      working: isCollapsed,
      snoozed: isCollapsed,
      settled: isCollapsed,
    });
  };

  const allThreads = ALL_SECTION_KEYS.flatMap((key) => props.threads[key]);

  // Keyboard navigation can select a thread that lives in a collapsed section: reveal it and keep it in view.
  const selectedSectionRef = useRef<ThreadSection | null>(null);
  selectedSectionRef.current =
    ALL_SECTION_KEYS.find((key) => props.threads[key].some((t) => t.id === props.selectedThreadId)) ?? null;
  useEffect(() => {
    const key = selectedSectionRef.current;
    if (!props.revealSeq || !props.selectedThreadId || !key) return;
    setCollapsed((prev) => (prev[key] ? { ...prev, [key]: false } : prev));
    requestAnimationFrame(() => {
      asideRef.current
        ?.querySelector<HTMLElement>('[aria-current="page"]')
        ?.scrollIntoView({ block: "nearest" });
    });
  }, [props.revealSeq]);

  const sectionMenu = (key: ThreadSection): MenuEntry[] => [
    {
      id: "toggle",
      label: collapsed[key] ? "Expand section" : "Collapse section",
      hotkey: "x",
      onSelect: () => toggleSection(key),
    },
    { id: "sep", type: "separator" },
    { id: "expand-all", label: "Expand all sections", onSelect: () => setAllSections(false) },
    { id: "collapse-all", label: "Collapse all sections", onSelect: () => setAllSections(true) },
  ];

  // Pane-scoped keys (the list-navigation keys ↑↓ J K Home End are handled before this runs).
  const onPaneKeyDown = usePaneKeyHandler(asideRef, (e, item) => {
    if (e.key === "Escape") {
      e.preventDefault();
      props.onExit?.();
      return;
    }
    if (!item) return;
    const sectionKey = item.dataset.section as ThreadSection | undefined;

    if (sectionKey) {
      if (e.key === "ArrowRight") {
        e.preventDefault();
        setSection(sectionKey, false);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        setSection(sectionKey, true);
      } else if (e.key.toLowerCase() === "m") {
        e.preventDefault();
        menu.openAtElement(item, sectionMenu(sectionKey), "Section actions");
      }
      return;
    }

    const thread = allThreads.find((t) => t.id === item.dataset.threadId);
    if (!thread) return;

    if (e.key === "Enter") {
      e.preventDefault();
      props.onOpenThread(thread.id);
      return;
    }
    if (e.key === "ArrowLeft") {
      // Jump back to the section header of this row.
      e.preventDefault();
      asideRef.current
        ?.querySelector<HTMLElement>(`[data-section="${thread.section}"]`)
        ?.focus();
      return;
    }
    const items = props.getThreadMenu(thread);
    if (e.key.toLowerCase() === "m") {
      e.preventDefault();
      menu.openAtElement(item, items, "Thread actions");
      return;
    }
    const hit = findHotkeyItem(items, e.key);
    if (hit) {
      e.preventDefault();
      if (hit.children) menu.openAtElement(item, hit.children, hit.label);
      else hit.onSelect?.();
    }
  });

  const attentionItems = props.threads.attention;
  const attentionCollapsed = collapsed.attention;

  return (
    <aside
      ref={asideRef}
      aria-label="Threads"
      data-zone="threads"
      onKeyDown={onPaneKeyDown}
      className="flex h-full w-full flex-col bg-surface text-foreground select-none"
    >
      {/* Aligned Sub-Header (h-10, exact same level as Thread & Resources headers) */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span
            data-shortcut="pane.focusThreads"
            className="truncate text-[13px] font-semibold tracking-tight text-foreground"
          >
            Threads
          </span>
          <Chip size="sm" variant="soft" className="h-4 min-w-4 px-1.5 text-[10px] font-semibold tabular-nums">
            {props.threads.total}
          </Chip>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip>
            <Button
              size="sm"
              variant="ghost"
              isIconOnly
              aria-label="New thread"
              data-shortcut="thread.new"
              onPress={props.onCreateThread}
              className="size-7 rounded-md text-muted hover:text-foreground"
            >
              <Plus className="size-3.5" />
            </Button>
            <Tooltip.Content>
              <span className="inline-flex items-center gap-1.5">
                New thread <ShortcutKeycaps shortcut="mod+shift+n" />
              </span>
            </Tooltip.Content>
          </Tooltip>
          <Button
            size="sm"
            variant="ghost"
            isIconOnly
            aria-label="Close threads pane"
            onPress={props.onClose}
            className="size-7 rounded-md text-muted hover:text-foreground"
          >
            <X className="size-4" />
          </Button>
        </div>
      </div>

      {/* Pure Threads Navigation: Attention (only colored section — blue) on top, Working/Snoozed/Settled neutral & collapsed at bottom */}
      <nav aria-label="Thread sections" className="flex min-h-0 flex-1 flex-col">
        {/* Upper scrollable area: Attention only */}
        <ScrollShadow className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          <section aria-label={ATTENTION_SECTION.label} className="space-y-0.5">
            <button
              type="button"
              data-kb-item=""
              data-section="attention"
              onClick={() => toggleSection("attention")}
              onContextMenu={(e) => menu.openFromEvent(e, sectionMenu("attention"), "Section actions")}
              aria-expanded={!attentionCollapsed}
              className="flex w-full items-center justify-between gap-1.5 rounded-md px-2 py-1 text-left text-[11px] font-medium text-foreground/90 transition-colors hover:bg-default/50"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <CircleDot className="size-3.5 shrink-0 text-accent" />
                <span className="truncate">{ATTENTION_SECTION.label}</span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-1">
                <Chip
                  size="sm"
                  variant="soft"
                  color="accent"
                  className="h-4 min-w-4 px-1.5 text-[10px] font-semibold tabular-nums"
                >
                  {attentionItems.length}
                </Chip>
                {attentionCollapsed ? (
                  <ChevronRight className="size-3 shrink-0 text-muted" />
                ) : (
                  <ChevronDown className="size-3 shrink-0 text-muted" />
                )}
              </span>
            </button>

            {!attentionCollapsed && (
              <div className="space-y-0.5 pt-0.5">
                {attentionItems.length === 0 ? (
                  <p className="px-2.5 py-1.5 text-[11px] text-muted/80">
                    {ATTENTION_SECTION.emptyText}
                  </p>
                ) : (
                  attentionItems.map((thread) => (
                    <ThreadRow
                      key={thread.id}
                      thread={thread}
                      selected={thread.id === props.selectedThreadId}
                      colored
                      onSelect={() => props.onSelectThread(thread.id)}
                      onContextMenu={(e) =>
                        menu.openFromEvent(e, props.getThreadMenu(thread), "Thread actions")
                      }
                    />
                  ))
                )}
              </div>
            )}
          </section>
        </ScrollShadow>

        {/* Bottom-anchored strictly neutral dock: Working, Snoozed, Settled (all collapsed by default) */}
        <Separator />
        <div className="shrink-0 space-y-0.5 px-2 py-1.5">
          {NEUTRAL_DOCK_SECTIONS.map((section) => {
            const items = props.threads[section.key];
            const isCollapsed = collapsed[section.key];

            return (
              <section key={section.key} aria-label={section.label}>
                <button
                  type="button"
                  data-kb-item=""
                  data-section={section.key}
                  onClick={() => toggleSection(section.key)}
                  onContextMenu={(e) => menu.openFromEvent(e, sectionMenu(section.key), "Section actions")}
                  aria-expanded={!isCollapsed}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-xs font-medium text-muted transition-colors hover:bg-default/50 hover:text-foreground"
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <NeutralSectionIcon section={section.key} />
                    <span className="truncate">{section.label}</span>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 tabular-nums text-[11px] text-muted">
                    <span>{items.length}</span>
                    {isCollapsed ? (
                      <ChevronRight className="size-3.5 opacity-70" />
                    ) : (
                      <ChevronDown className="size-3.5 opacity-70" />
                    )}
                  </span>
                </button>

                {!isCollapsed && (
                  <div className="mt-0.5 max-h-40 space-y-0.5 overflow-y-auto pb-1">
                    {items.length === 0 ? (
                      <p className="px-2.5 py-1 text-[11px] text-muted/80">{section.emptyText}</p>
                    ) : (
                      items.map((thread) => (
                        <ThreadRow
                          key={thread.id}
                          thread={thread}
                          selected={thread.id === props.selectedThreadId}
                          colored={false}
                          onSelect={() => props.onSelectThread(thread.id)}
                          onContextMenu={(e) =>
                            menu.openFromEvent(e, props.getThreadMenu(thread), "Thread actions")
                          }
                        />
                      ))
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </nav>
    </aside>
  );
}

function ThreadRow(props: {
  thread: ThreadSummary;
  selected: boolean;
  colored: boolean;
  onSelect: () => void;
  onContextMenu: (e: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  const { thread, selected, colored } = props;
  const secondaryText =
    thread.resourceBadges.length > 0
      ? `${thread.statusLabel} · ${thread.resourceBadges[0]}`
      : thread.statusLabel;

  return (
    <button
      type="button"
      data-kb-item=""
      data-thread-id={thread.id}
      onClick={props.onSelect}
      onContextMenu={props.onContextMenu}
      aria-current={selected ? "page" : undefined}
      className={`group w-full rounded-lg px-2.5 py-1.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent/70 ${
        selected
          ? "bg-default/90 text-foreground"
          : "text-foreground/85 hover:bg-default/50 hover:text-foreground"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span
          className={`truncate text-[13px] leading-snug ${
            selected || colored ? "font-semibold text-foreground" : "font-normal text-foreground/85"
          }`}
        >
          {thread.title}
        </span>
        <span className="shrink-0 tabular-nums text-[11px] text-muted">
          {formatRelativeTime(thread.updatedAtMs)}
        </span>
      </div>
      <div className="mt-0.5 flex items-center justify-between gap-2">
        <span className="truncate text-[11px] text-muted">{secondaryText}</span>
        {colored && thread.hasPendingApproval ? (
          <Chip size="sm" variant="soft" color="accent" className="h-4 shrink-0 px-1.5 text-[10px] font-medium">
            Approve
          </Chip>
        ) : !colored && thread.hasActiveAgent ? (
          <Spinner size="sm" className="size-3 shrink-0" />
        ) : null}
      </div>
    </button>
  );
}

function NeutralSectionIcon({ section }: { section: ThreadSection }) {
  switch (section) {
    case "working":
      return <Loader2 className="size-3.5 text-muted" />;
    case "snoozed":
      return <Clock className="size-3.5 text-muted" />;
    case "settled":
      return <CheckCircle2 className="size-3.5 text-muted" />;
    case "attention":
      return <CircleDot className="size-3.5 text-muted" />;
  }
}

function formatRelativeTime(timestampMs: number): string {
  const deltaSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (deltaSec < 60) return "now";
  if (deltaSec < 3600) return `${Math.floor(deltaSec / 60)}m`;
  if (deltaSec < 86400) return `${Math.floor(deltaSec / 3600)}h`;
  return `${Math.floor(deltaSec / 86400)}d`;
}
