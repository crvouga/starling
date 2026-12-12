import { useEffect, useRef, useState, type ReactNode } from "react";
import { Chip, ScrollShadow } from "@heroui/react";
import { ChevronLeft, CornerDownRight, SquarePen } from "lucide-react";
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
  Swap,
} from "../ui/motion.tsx";
import { findHotkeyItem, useMenu, type MenuEntry } from "./ContextMenu.tsx";

interface ThreadsPaneProps {
  readonly threads: ThreadsBySectionResult;
  readonly selectedThreadId: string | null;
  readonly onSelectThread: (threadId: string) => void;
  readonly onCreateThread: () => void;
  readonly onClose?: () => void;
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

/** Quiet groups folded away at the bottom of the list, like T3 Code's sidebar. */
type DockGroup = "snoozed" | "settled";
const DOCK_GROUPS: readonly { readonly key: DockGroup; readonly label: string }[] = [
  { key: "snoozed", label: "Snoozed" },
  { key: "settled", label: "Settled" },
];
const DOCK_STORAGE_KEY = "starling.threads.dockOpen";

function readDockOpen(): Record<DockGroup, boolean> {
  try {
    const saved = JSON.parse(localStorage.getItem(DOCK_STORAGE_KEY) ?? "{}") as Partial<Record<DockGroup, boolean>>;
    return { snoozed: saved.snoozed === true, settled: saved.settled === true };
  } catch {
    return { snoozed: false, settled: false };
  }
}

/** A root and its sub-threads stay together: the branch is active while any row in it still needs work. */
function groupRows(tree: readonly ThreadTreeRow[]) {
  const groups: Record<"active" | DockGroup, ThreadTreeRow[]> = { active: [], snoozed: [], settled: [] };
  let branch: ThreadTreeRow[] = [];
  const flush = () => {
    if (!branch.length) return;
    const root = branch[0]!.thread.section;
    const active = branch.some(({ thread }) => thread.section === "attention" || thread.section === "working");
    groups[active ? "active" : root === "snoozed" ? "snoozed" : "settled"].push(...branch);
    branch = [];
  };
  for (const row of tree) {
    if (row.depth === 0) flush();
    branch.push(row);
  }
  flush();
  return groups;
}

export function ThreadsPane(props: ThreadsPaneProps) {
  const asideRef = useRef<HTMLElement | null>(null);
  const menu = useMenu();
  const newThreadShortcut = useActionShortcut("thread.new");
  useRovingTabindex(asideRef);

  const allThreads = [...props.threads.attention, ...props.threads.working, ...props.threads.snoozed, ...props.threads.settled]
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const tree = buildThreadTree(allThreads);
  const byId = new Map(tree.map((row) => [row.thread.id, row]));
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const toggleBranch = (id: string) => setFolded((previous) => {
    const next = new Set(previous);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const { visible, matches } = visibleThreadTree(tree, folded, props.selectedThreadId, term);
  const firstMatch = visible.find((row) => matches.has(row.thread.id));
  const groups = groupRows(tree);
  const [dockOpen, setDockOpen] = useState(readDockOpen);
  const toggleDock = (key: DockGroup) => setDockOpen((previous) => {
    const next = { ...previous, [key]: !previous[key] };
    try { localStorage.setItem(DOCK_STORAGE_KEY, JSON.stringify(next)); } catch { /* per-browser convenience only */ }
    return next;
  });
  const groupVisible = (rows: readonly ThreadTreeRow[]) =>
    visibleThreadTree(rows, folded, props.selectedThreadId, "").visible;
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

  // Pane-scoped keys (the list-navigation keys ↑↓ J K Home End are handled before this runs).
  const onPaneKeyDown = usePaneKeyHandler(asideRef, (e, item) => {
    if (e.key === "Escape") {
      e.preventDefault();
      props.onExit?.();
      return;
    }
    if (!item) return;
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

  const rowMenu = (thread: ThreadSummary) => (e: React.MouseEvent<HTMLButtonElement>) =>
    menu.openFromEvent(e, props.getThreadMenu(thread), "Thread actions");

  const renderTreeRow = ({ thread, depth, descendants, settled, attention }: ThreadTreeRow) => {
    const open = !folded.has(thread.id);
    const attentionLabel = attention ? ` · ${attention} need${attention === 1 ? "s" : ""} attention` : "";
    const progress = descendants ? `${settled}/${descendants} settled${attentionLabel}` : undefined;
    return (
      <div key={thread.id} style={{ paddingLeft: Math.min(depth, 6) * 14 }}
        className="grid grid-cols-[auto_minmax(0,1fr)] items-start pb-0.5" data-depth={depth}>
        {!!descendants && !term && (
          <button type="button" tabIndex={-1} aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} children of ${thread.title}`}
            onClick={() => toggleBranch(thread.id)}
            className="mt-1 flex h-8 w-6 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-default">
            <DisclosureChevron open={open} className="size-4" />
          </button>
        )}
        <ThreadRow thread={thread} section={thread.section} selected={thread.id === props.selectedThreadId}
          colored={thread.section === "attention"}
          retitling={props.retitlingIds?.has(thread.id) ?? false}
          onSelect={() => { setQuery(""); props.onSelectThread(thread.id); }} onContextMenu={rowMenu(thread)}
          expanded={descendants && !term ? open : undefined}
          progress={!open ? progress : undefined}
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
          {props.onClose && <IconButton label="Close threads pane" icon={ChevronLeft} onPress={props.onClose} />}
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

      <nav aria-label="Threads" className="flex min-h-0 flex-1 flex-col">
        <ScrollShadow role={term ? "region" : undefined} aria-label={term ? "Thread matches" : undefined} className="min-h-0 flex-1 overflow-y-auto p-2">
          {term && !matches.size && <p className="px-3 py-2 text-sm text-muted">No matching threads.</p>}
          {term ? visible.map(renderTreeRow) : <>
            {groupVisible(groups.active).map(renderTreeRow)}
            {DOCK_GROUPS.map(({ key, label }) => {
              const rows = groups[key];
              if (!rows.length) return null;
              const open = dockOpen[key];
              const shown = groupVisible(rows);
              // A collapsed group still shows the open thread (and its ancestors) so the selection never disappears.
              const pinned = open ? [] : shown.filter(({ thread }) =>
                thread.id === props.selectedThreadId || isAncestorOf(rows, thread.id, props.selectedThreadId));
              const pinnedIds = new Set(pinned.map(({ thread }) => thread.id));
              return (
                <section key={key} aria-label={label} className="mt-2 border-t border-border/60 pt-2">
                  <button type="button" data-kb-item="" data-section={key} aria-expanded={open}
                    onClick={() => toggleDock(key)}
                    className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl px-3 text-left text-muted transition-colors hover:bg-default/60 hover:text-foreground md:min-h-9">
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <SectionIcon section={key} className="size-4 shrink-0" />
                      <span className="truncate text-sm font-medium">{label}</span>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-2 tabular-nums">
                      <AnimatedCount value={rows.filter((row) => row.depth === 0).length} className="text-xs" />
                      <DisclosureChevron open={open} className="size-4" />
                    </span>
                  </button>
                  <Collapse open={open}>{shown.filter(({ thread }) => !pinnedIds.has(thread.id)).map(renderTreeRow)}</Collapse>
                  {pinned.map(renderTreeRow)}
                </section>
              );
            })}
          </>}
        </ScrollShadow>
          {props.footer && (
            <div className="safe-bottom flex shrink-0 flex-wrap items-center gap-0.5 border-t border-border/60 px-2 py-1.5">
              {props.footer}
            </div>
          )}
        </nav>
    </aside>
  );
}

function ThreadRow(props: {
  thread: ThreadSummary;
  section: ThreadSection;
  selected: boolean;
  colored: boolean;
  onSelect: () => void;
  onContextMenu: (e: React.MouseEvent<HTMLButtonElement>) => void;
  /** Its title is being regenerated. */
  retitling: boolean;
  expanded?: boolean;
  progress?: string;
}) {
  const { thread, selected, colored } = props;
  const secondaryText = thread.section === "settled" ? "Settled"
    : thread.reasonCode === "awaiting_user_feedback" ? "" : thread.statusLabel;

  return (
    <button
      type="button"
      data-kb-item={""}
      data-thread-id={thread.id}
      data-row-section={props.section}
      aria-expanded={props.expanded}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "copy";
        event.dataTransfer.setData("application/x-starling-thread", thread.id);
        event.dataTransfer.setData("text/plain", "@thread:" + thread.id);
      }}
      tabIndex={undefined}
      onClick={props.onSelect}
      onContextMenu={props.onContextMenu}
      aria-current={selected ? "page" : undefined}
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
      {(secondaryText || thread.hasActiveAgent || thread.hasPendingApproval) && <div className="mt-0.5 flex items-center justify-between gap-2">
        <Swap value={secondaryText} className="min-w-0 truncate text-sm text-muted md:text-xs">
          {secondaryText}
        </Swap>
        {thread.section === "settled" || thread.section === "snoozed" ? (
          <SectionIcon section={thread.section} className="size-4 shrink-0" />
        ) : colored && thread.hasPendingApproval ? (
          <Chip size="sm" variant="soft" color="accent" className="h-5 shrink-0 px-2 text-xs font-medium">
            Approve
          </Chip>
        ) : !colored && thread.hasActiveAgent ? (
          <SectionIcon section="working" className="size-4" />
        ) : null}
      </div>}
      {props.progress && <div className="mt-1 text-xs tabular-nums text-muted">{props.progress}</div>}
    </button>
  );
}

function isAncestorOf(rows: readonly ThreadTreeRow[], id: string, descendantId: string | null): boolean {
  const parents = new Map(rows.map((row) => [row.thread.id, row.parentId]));
  for (let cursor = descendantId ? parents.get(descendantId) ?? null : null; cursor; cursor = parents.get(cursor) ?? null) {
    if (cursor === id) return true;
  }
  return false;
}

function formatRelativeTime(timestampMs: number): string {
  const deltaSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (deltaSec < 60) return "now";
  if (deltaSec < 3600) return `${Math.floor(deltaSec / 60)}m`;
  if (deltaSec < 86400) return `${Math.floor(deltaSec / 3600)}h`;
  return `${Math.floor(deltaSec / 86400)}d`;
}
