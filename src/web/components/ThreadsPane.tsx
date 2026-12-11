import { useEffect, useRef, useState, type ReactNode } from "react";
import { Chip, ScrollShadow, Separator } from "@heroui/react";
import { ChevronLeft, CornerDownRight, Network, SquarePen } from "lucide-react";
import type { ThreadSection } from "../../domain/lifecycle.ts";
import type { ThreadSummary } from "../../domain/thread.ts";
import { buildThreadTree, visibleThreadTree, type ThreadTreeRow } from "../../domain/thread-tree.ts";
import type { ThreadsBySectionResult } from "../../sync/queries.ts";
import { useActionShortcut } from "../keyboard/keyboard-context.ts";
import { useRovingTabindex, usePaneKeyHandler } from "../keyboard/list-navigation.ts";
import { IconButton, SectionIcon } from "../ui/icons.tsx";
import {
  AnimatedCount,
  Collapse,
  DisclosureChevron,
  FlipLayer,
  Swap,
  prefersReducedMotion,
  usePresence,
} from "../ui/motion.tsx";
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
  /** Threads whose title is being regenerated (shown as pending). */
  readonly retitlingIds?: ReadonlySet<string>;
  /** Escape inside the list hands focus back to the composer. */
  readonly onExit?: () => void;
  /** Bumped when the selection changed via keyboard/palette so the selected row is revealed and scrolled into view. */
  readonly revealSeq?: number;
  /** Workspace controls pinned to the bottom-left corner (account, usage, settings, theme). */
  readonly footer?: ReactNode;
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

/** How long a thread must stay in a new section before the sidebar moves it there. */
const SECTION_SETTLE_MS = 450;

type SectionLists = Record<ThreadSection, ThreadSummary[]>;

interface Placement {
  readonly section: ThreadSection;
  readonly pending?: { readonly section: ThreadSection; readonly since: number };
}

/**
 * Threads grouped by section, with section changes held back until they have been stable for
 * SECTION_SETTLE_MS. A run that flips Working → Attention → Working within a second only updates the
 * row's status text instead of bouncing the row between sections. New threads appear immediately,
 * and rows always carry the latest data.
 */
function useSettledSections(threads: ThreadsBySectionResult): SectionLists {
  const placements = useRef(new Map<string, Placement>());
  const lastOrder = useRef<Record<ThreadSection, readonly string[]>>({
    attention: [],
    working: [],
    snoozed: [],
    settled: [],
  });
  const [, setTick] = useState(0);
  const now = Date.now();
  const reduced = prefersReducedMotion();

  const shown: SectionLists = { attention: [], working: [], snoozed: [], settled: [] };
  const held: { thread: ThreadSummary; section: ThreadSection }[] = [];
  const seen = new Set<string>();
  let nextDue = Number.POSITIVE_INFINITY;
  for (const key of ALL_SECTION_KEYS) {
    for (const thread of threads[key]) {
      if (seen.has(thread.id)) continue;
      seen.add(thread.id);
      const placed = placements.current.get(thread.id);
      if (!placed || placed.section === key || reduced) {
        placements.current.set(thread.id, { section: key });
        shown[key].push(thread);
        continue;
      }
      const since = placed.pending?.section === key ? placed.pending.since : now;
      if (now - since >= SECTION_SETTLE_MS) {
        placements.current.set(thread.id, { section: key });
        shown[key].push(thread);
      } else {
        placements.current.set(thread.id, { section: placed.section, pending: { section: key, since } });
        held.push({ thread, section: placed.section });
        nextDue = Math.min(nextDue, since + SECTION_SETTLE_MS);
      }
    }
  }
  for (const id of placements.current.keys()) if (!seen.has(id)) placements.current.delete(id);
  // A held row keeps its old spot in its old section.
  for (const { thread, section } of held) {
    const list = shown[section];
    const index = lastOrder.current[section].indexOf(thread.id);
    list.splice(index < 0 ? list.length : Math.min(index, list.length), 0, thread);
  }
  lastOrder.current = {
    attention: shown.attention.map((t) => t.id),
    working: shown.working.map((t) => t.id),
    snoozed: shown.snoozed.map((t) => t.id),
    settled: shown.settled.map((t) => t.id),
  };

  useEffect(() => {
    if (!Number.isFinite(nextDue)) return;
    const timer = setTimeout(() => setTick((n) => n + 1), Math.max(0, nextDue - Date.now()) + 16);
    return () => clearTimeout(timer);
  });

  return shown;
}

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
  const newThreadShortcut = useActionShortcut("thread.new");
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

  const placed = useSettledSections(props.threads);
  const allThreads = ALL_SECTION_KEYS.flatMap((key) => placed[key]);
  const tree = buildThreadTree(allThreads);
  const byId = new Map(tree.map((row) => [row.thread.id, row]));
  const sections: SectionLists = { attention: [], working: [], snoozed: [], settled: [] };
  for (const key of ALL_SECTION_KEYS) {
    for (const thread of placed[key]) {
      const row = byId.get(thread.id)!;
      if (!row.depth && !row.descendants && !row.swarm) sections[key].push(thread);
    }
  }
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const toggleBranch = (id: string) => setFolded((previous) => {
    const next = new Set(previous);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const { visible, matches, headers } = visibleThreadTree(tree, folded, props.selectedThreadId, term);
  const firstMatch = visible.find((row) => matches.has(row.thread.id));
  const swarms = visible.filter((row) => row.depth || row.descendants || row.swarm);

  // Reveal a search result after returning to the normal list, or on a palette jump.
  useEffect(() => {
    if (props.revealSeq) setQuery("");
  }, [props.revealSeq]);

  useEffect(() => {
    if (term) return;
    const frame = requestAnimationFrame(() => {
      asideRef.current
        ?.querySelector<HTMLElement>('[aria-current="page"]')
        ?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [props.revealSeq, term]);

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

    const row = byId.get(item.dataset.threadId ?? "");
    if (!row) return;
    const { thread, parentId, descendants } = row;
    const focusRow = (id: string) => asideRef.current
      ?.querySelector<HTMLElement>(`[data-thread-id="${CSS.escape(id)}"]`)?.focus();

    if (e.key === "Enter") {
      e.preventDefault();
      setQuery("");
      props.onOpenThread(thread.id);
      return;
    }
    if (e.key === "ArrowRight" && descendants) {
      e.preventDefault();
      if (!term && folded.has(thread.id)) toggleBranch(thread.id);
      else {
        const child = visible.find((entry) => entry.parentId === thread.id);
        if (child) focusRow(child.thread.id);
      }
      return;
    }
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (!term && descendants && !folded.has(thread.id)) {
        toggleBranch(thread.id);
        return;
      }
      if (parentId !== null) {
        focusRow(parentId);
        return;
      }
      if (term || descendants) return;
      asideRef.current
        ?.querySelector<HTMLElement>(`[data-section="${item.dataset.rowSection ?? thread.section}"]`)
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

  const attentionItems = sections.attention;
  const attentionCollapsed = collapsed.attention;
  const rowMenu = (thread: ThreadSummary) => (e: React.MouseEvent<HTMLButtonElement>) =>
    menu.openFromEvent(e, props.getThreadMenu(thread), "Thread actions");

  const renderTreeRow = ({ thread, depth, descendants, settled, attention }: ThreadTreeRow) => {
    const swarm = headers.get(thread.id);
    const open = !folded.has(thread.id);
    const attentionLabel = attention ? ` · ${attention} need${attention === 1 ? "s" : ""} attention` : "";
    const progress = descendants ? `${settled}/${descendants} settled${attentionLabel}` : undefined;
    return (
      <div key={thread.id} style={{ paddingLeft: Math.min(depth, 6) * 14 }}
        className="grid grid-cols-[auto_minmax(0,1fr)] items-start pb-0.5" data-depth={depth}>
        {swarm && (
          <div className="col-span-2 mt-1 flex w-full items-center gap-2 px-3 py-1 text-xs font-medium text-muted">
            <span className="min-w-0 flex-1 truncate" title={swarm.name}>{swarm.name}</span>
            <span className="tabular-nums">{swarm.settled}/{swarm.total} settled</span>
          </div>
        )}
        {!!descendants && !term && (
          <button type="button" tabIndex={-1} aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} children of ${thread.title}`}
            onClick={() => toggleBranch(thread.id)}
            className="mt-1 flex h-8 w-6 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-default">
            <DisclosureChevron open={open} className="size-4" />
          </button>
        )}
        <ThreadRow thread={thread} section={thread.section} selected={thread.id === props.selectedThreadId}
          leaving={false} peeking={false} colored={thread.section === "attention"}
          retitling={props.retitlingIds?.has(thread.id) ?? false}
          onSelect={() => { setQuery(""); props.onSelectThread(thread.id); }} onContextMenu={rowMenu(thread)}
          expanded={descendants && !term ? open : undefined}
          progress={progress}
        />
      </div>
    );
  };

  return (
    <aside
      ref={asideRef}
      aria-label="Threads"
      data-zone="threads"
      onKeyDown={onPaneKeyDown}
      className="safe-top flex h-full w-full flex-col bg-surface text-foreground select-none"
    >
      <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border/60 pr-2 pl-4 md:h-12">
        <div className="flex min-w-0 items-baseline gap-2">
          <span
            data-shortcut="pane.focusThreads"
            className="truncate text-lg font-semibold tracking-tight text-foreground md:text-[0.9375rem]"
          >
            Threads
          </span>
          <AnimatedCount value={props.threads.total} className="text-sm tabular-nums text-muted md:text-xs" />
        </div>

        <div className="flex shrink-0 items-center">
          <IconButton
            label="New thread"
            icon={SquarePen}
            shortcutId="thread.new"
            tooltip={`New thread (${newThreadShortcut})`}
            onPress={props.onCreateThread}
          />
          <IconButton label="Close threads pane" icon={ChevronLeft} onPress={props.onClose} />
        </div>
      </div>

      {(allThreads.length > 0 || query) && (
        <input type="search" aria-label="Find a thread" placeholder="Find a thread…" value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") { e.stopPropagation(); setQuery(""); }
            if (e.key === "Enter" && firstMatch && !e.nativeEvent.isComposing) {
              e.preventDefault();
              props.onOpenThread(firstMatch.thread.id);
              setQuery("");
            }
          }}
          className="mx-3 mt-3 rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-accent" />
      )}

      {/* Attention on top; Working/Snoozed/Settled collapsed at the bottom; workspace controls in the corner */}
      <FlipLayer containerRef={asideRef}>
        <nav aria-label="Thread sections" className="flex min-h-0 flex-1 flex-col">
          {term ? (
            <div aria-label="Thread matches" role="region" className="min-h-0 flex-1 overflow-y-auto p-2">
              {matches.size === 0 && <p className="px-3 py-2 text-sm text-muted">No matching threads.</p>}
              {visible.map(renderTreeRow)}
            </div>
          ) : <>
          <ScrollShadow className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
            <section aria-label={ATTENTION_SECTION.label} className="space-y-1">
              <button
                type="button"
                data-kb-item=""
                data-section="attention"
                onClick={() => toggleSection("attention")}
                onContextMenu={(e) => menu.openFromEvent(e, sectionMenu("attention"), "Section actions")}
                aria-expanded={!attentionCollapsed}
                className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl px-3 text-left transition-colors hover:bg-default/60 md:min-h-9"
              >
                <span className="inline-flex min-w-0 items-center gap-2.5">
                  <SectionIcon section="attention" tone="muted" className="size-5 md:size-4" />
                  <span className="truncate text-base font-semibold text-foreground md:text-sm">
                    {ATTENTION_SECTION.label}
                  </span>
                </span>
                <span className="inline-flex shrink-0 items-center gap-2 tabular-nums">
                  <AnimatedCount value={attentionItems.length} className="text-sm text-muted md:text-xs" />
                  <DisclosureChevron open={!attentionCollapsed} className="size-4 text-muted" />
                </span>
              </button>

              <div>
                <SectionRows
                  section="attention"
                  items={attentionItems}
                  collapsed={attentionCollapsed}
                  emptyText={ATTENTION_SECTION.emptyText}
                  selectedThreadId={props.selectedThreadId}
                  colored
                  onSelect={props.onSelectThread}
                  onContextMenu={rowMenu}
                  retitlingIds={props.retitlingIds}
                />
              </div>
            </section>
            {swarms.length > 0 && (
              <section aria-label="Swarms" className="mt-3 border-t border-border/60 pt-2">
                <h2 className="flex items-center gap-2.5 px-3 py-2 text-base font-semibold md:text-sm">
                  <Network className="size-4 text-muted" />
                  Swarms
                </h2>
                {swarms.map(renderTreeRow)}
              </section>
            )}
          </ScrollShadow>

          {/* Bottom-anchored strictly neutral dock */}
          <Separator />
          <div className={`${props.footer ? "" : "safe-bottom "}shrink-0 space-y-0.5 px-2 py-2`}>
            {NEUTRAL_DOCK_SECTIONS.map((section) => {
              const items = sections[section.key];
              const isCollapsed = collapsed[section.key];
              const peeking = isCollapsed && items.some((t) => t.id === props.selectedThreadId);

              return (
                <section key={section.key} aria-label={section.label}>
                  <button
                    type="button"
                    data-kb-item=""
                    data-section={section.key}
                    onClick={() => toggleSection(section.key)}
                    onContextMenu={(e) => menu.openFromEvent(e, sectionMenu(section.key), "Section actions")}
                    aria-expanded={!isCollapsed}
                    className="flex min-h-11 w-full items-center justify-between rounded-xl px-3 text-base font-medium text-muted transition-colors hover:bg-default/60 hover:text-foreground md:min-h-9 md:text-sm"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2.5">
                      <SectionIcon section={section.key} className="size-5 md:size-4" />
                      <span className="truncate">{section.label}</span>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-2 tabular-nums">
                      <AnimatedCount value={items.length} className="text-sm md:text-xs" />
                      <DisclosureChevron open={!isCollapsed} className="size-4 opacity-70" />
                    </span>
                  </button>

                  <div
                    className={`max-h-48 overflow-y-auto transition-[margin,padding] duration-200 ${
                      isCollapsed && !peeking ? "" : "mt-0.5 pb-1"
                    }`}
                  >
                    <SectionRows
                      section={section.key}
                      items={items}
                      collapsed={isCollapsed}
                      emptyText={section.emptyText}
                      selectedThreadId={props.selectedThreadId}
                      colored={false}
                      onSelect={props.onSelectThread}
                      onContextMenu={rowMenu}
                      retitlingIds={props.retitlingIds}
                    />
                  </div>
                </section>
              );
            })}
          </div>
          </>}
          {props.footer && (
            <div className="safe-bottom flex shrink-0 items-center gap-0.5 border-t border-border/60 px-2 py-1.5">
              {props.footer}
            </div>
          )}
        </nav>
      </FlipLayer>
    </aside>
  );
}

/**
 * A section's rows. Each row collapses on its own so that when the section is closed, the open
 * thread stays put and "peeks" out under the header while every other row folds away around it.
 */
function SectionRows(props: {
  readonly section: ThreadSection;
  readonly items: readonly ThreadSummary[];
  readonly collapsed: boolean;
  readonly emptyText: string;
  readonly selectedThreadId: string | null;
  readonly colored: boolean;
  readonly onSelect: (threadId: string) => void;
  readonly onContextMenu: (thread: ThreadSummary) => (e: React.MouseEvent<HTMLButtonElement>) => void;
  readonly retitlingIds?: ReadonlySet<string>;
}) {
  // Rows that leave (moved to another section, deleted) fold closed in place; arriving rows unfold.
  const { entries, animateEnter } = usePresence(props.items, threadKey);
  return (
    <>
      <Collapse open={!props.collapsed && props.items.length === 0}>
        <p className="px-3 py-2 text-sm text-muted md:text-xs">{props.emptyText}</p>
      </Collapse>
      {entries.map(({ key, item: thread, present }) => {
        const selected = thread.id === props.selectedThreadId;
        return (
          <Collapse
            key={key}
            open={present && (!props.collapsed || selected)}
            appear={animateEnter && !selected}
            data-flip-id={present ? thread.id : undefined}
            data-flip-group={props.section}
          >
            <div className="pb-0.5" aria-hidden={present ? undefined : true}>
              <ThreadRow
                thread={thread}
                section={props.section}
                selected={selected}
                leaving={!present}
                peeking={props.collapsed && selected}
                colored={props.colored}
                onSelect={() => props.onSelect(thread.id)}
                onContextMenu={props.onContextMenu(thread)}
                retitling={props.retitlingIds?.has(thread.id) ?? false}
              />
            </div>
          </Collapse>
        );
      })}
    </>
  );
}

const threadKey = (thread: ThreadSummary) => thread.id;

function ThreadRow(props: {
  thread: ThreadSummary;
  section: ThreadSection;
  selected: boolean;
  /** A copy folding away after the thread left this section: not focusable or addressable. */
  leaving: boolean;
  /** Shown under a collapsed section header because it is the open thread. */
  peeking: boolean;
  colored: boolean;
  onSelect: () => void;
  onContextMenu: (e: React.MouseEvent<HTMLButtonElement>) => void;
  /** Its title is being regenerated. */
  retitling: boolean;
  expanded?: boolean;
  progress?: string;
}) {
  const { thread, selected, colored } = props;
  const secondaryText =
    thread.resourceBadges.length > 0
      ? `${thread.statusLabel} · ${thread.resourceBadges[0]}`
      : thread.statusLabel;

  return (
    <button
      type="button"
      data-kb-item={props.leaving ? undefined : ""}
      data-thread-id={props.leaving ? undefined : thread.id}
      data-row-section={props.section}
      aria-expanded={props.expanded}
      draggable={!props.leaving}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "copy";
        event.dataTransfer.setData("application/x-starling-thread", thread.id);
        event.dataTransfer.setData("text/plain", "@thread:" + thread.id);
      }}
      data-peeking={props.peeking ? "true" : undefined}
      tabIndex={props.leaving ? -1 : undefined}
      onClick={props.leaving ? undefined : props.onSelect}
      onContextMenu={props.leaving ? undefined : props.onContextMenu}
      aria-current={selected && !props.leaving ? "page" : undefined}
      className={`group col-start-2 w-full min-w-0 rounded-xl px-3 py-2.5 text-left transition-colors md:py-2 ${
        selected
          ? "bg-default text-foreground"
          : "text-foreground/85 hover:bg-default/60 hover:text-foreground"
      }`}
    >
      <div className="flex items-center justify-between gap-3">
        <span
          className={`inline-flex min-w-0 items-center gap-1.5 text-base leading-snug md:text-sm ${
            selected || colored ? "font-semibold text-foreground" : "font-normal text-foreground/85"
          }`}
        >
          {thread.parentThreadId && (
            <CornerDownRight aria-label="Sub-agent" className="size-3.5 shrink-0 text-muted" />
          )}
          <Swap
            value={thread.title}
            className={`min-w-0 line-clamp-2 ${props.retitling ? "animate-pulse text-muted" : ""}`}
          >
            <span title={thread.title}>{thread.title}</span>
          </Swap>
        </span>
        <span className="shrink-0 tabular-nums text-sm text-muted md:text-xs">
          {formatRelativeTime(thread.updatedAtMs)}
        </span>
      </div>
      <div className="mt-0.5 flex items-center justify-between gap-2">
        <Swap value={secondaryText} className="min-w-0 truncate text-sm text-muted md:text-xs">
          {secondaryText}
        </Swap>
        {colored && thread.hasPendingApproval ? (
          <Chip size="sm" variant="soft" color="accent" className="h-5 shrink-0 px-2 text-xs font-medium">
            Approve
          </Chip>
        ) : !colored && thread.hasActiveAgent ? (
          <SectionIcon section="working" className="size-4" />
        ) : null}
      </div>
      {props.progress && <div className="mt-1 text-xs tabular-nums text-muted">{props.progress}</div>}
    </button>
  );
}

function formatRelativeTime(timestampMs: number): string {
  const deltaSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (deltaSec < 60) return "now";
  if (deltaSec < 3600) return `${Math.floor(deltaSec / 60)}m`;
  if (deltaSec < 86400) return `${Math.floor(deltaSec / 3600)}h`;
  return `${Math.floor(deltaSec / 86400)}d`;
}
