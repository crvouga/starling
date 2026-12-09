import { useState } from "react";
import { Button, Separator, Tooltip } from "@heroui/react";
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

interface ThreadsPaneProps {
  readonly threads: ThreadsBySectionResult;
  readonly selectedThreadId: string | null;
  readonly onSelectThread: (threadId: string) => void;
  readonly onCreateThread: () => void;
  readonly onClose: () => void;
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

export function ThreadsPane(props: ThreadsPaneProps) {
  // Only Attention is expanded by default; Working, Snoozed, and Settled are collapsed by default.
  const [collapsed, setCollapsed] = useState<Record<ThreadSection, boolean>>({
    attention: false,
    working: true,
    snoozed: true,
    settled: true,
  });

  const toggleSection = (key: ThreadSection) => {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const attentionItems = props.threads.attention;
  const attentionCollapsed = collapsed.attention;

  return (
    <aside
      aria-label="Threads"
      className="flex h-full w-full flex-col bg-surface text-foreground select-none"
    >
      {/* Aligned Sub-Header (h-10, exact same level as Thread & Resources headers) */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-semibold tracking-tight text-foreground">
            Threads
          </span>
          <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-default px-1.5 text-[10px] font-semibold tabular-nums text-muted">
            {props.threads.total}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip>
            <Button
              size="sm"
              variant="ghost"
              isIconOnly
              aria-label="New thread"
              onPress={props.onCreateThread}
              className="size-7 rounded-md text-muted hover:text-foreground"
            >
              <Plus className="size-3.5" />
            </Button>
            <Tooltip.Content>New thread (⌘⇧N)</Tooltip.Content>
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
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          <section aria-label={ATTENTION_SECTION.label} className="space-y-0.5">
            <button
              type="button"
              onClick={() => toggleSection("attention")}
              aria-expanded={!attentionCollapsed}
              className="flex w-full items-center justify-between gap-1.5 rounded-md px-2 py-1 text-left text-[11px] font-medium text-foreground/90 transition-colors hover:bg-default/50"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <CircleDot className="size-3.5 shrink-0 text-accent" />
                <span className="truncate">{ATTENTION_SECTION.label}</span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-1">
                <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-accent-soft px-1.5 py-0.25 text-[10px] font-semibold tabular-nums text-accent-soft-foreground">
                  {attentionItems.length}
                </span>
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
                    />
                  ))
                )}
              </div>
            )}
          </section>
        </div>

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
                  onClick={() => toggleSection(section.key)}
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
}) {
  const { thread, selected, colored } = props;
  const secondaryText =
    thread.resourceBadges.length > 0
      ? `${thread.statusLabel} · ${thread.resourceBadges[0]}`
      : thread.statusLabel;

  return (
    <button
      type="button"
      onClick={props.onSelect}
      aria-current={selected ? "page" : undefined}
      className={`group w-full rounded-lg px-2.5 py-1.5 text-left transition-colors ${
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
          <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.25 text-[10px] font-medium text-accent-soft-foreground">
            Approve
          </span>
        ) : !colored && thread.hasActiveAgent ? (
          <Loader2 className="size-3 shrink-0 animate-spin text-muted" />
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
