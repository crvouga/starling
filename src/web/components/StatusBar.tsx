import { Gauge, Keyboard } from "lucide-react";
import { formatUsd } from "../../domain/cost.ts";
import type { ThreadSection } from "../../domain/lifecycle.ts";
import type { ClientUsageSummary } from "../../sync/queries.ts";
import { useSyncStatus } from "../../sync/react.tsx";
import { useKeyboard } from "../keyboard/keyboard-context.ts";
import { Keycaps } from "../keyboard/Keycaps.tsx";

export type FocusZone = "threads" | "resources" | "composer" | "conversation" | null;

interface Hint {
  readonly keys: readonly string[];
  readonly label: string;
}

function hintsForZone(zone: FocusZone, mod: string, enterKey: string): readonly Hint[] {
  switch (zone) {
    case "threads":
      return [
        { keys: ["↑", "↓"], label: "Move" },
        { keys: [enterKey], label: "Open" },
        { keys: ["Space"], label: "Peek" },
        { keys: ["E"], label: "Settle" },
        { keys: ["S"], label: "Snooze" },
        { keys: ["M"], label: "Menu" },
      ];
    case "resources":
      return [
        { keys: ["↑", "↓"], label: "Move" },
        { keys: [enterKey], label: "Open" },
        { keys: ["R"], label: "Require" },
        { keys: ["A"], label: "Add" },
        { keys: ["M"], label: "Menu" },
      ];
    case "composer":
      return [
        { keys: [enterKey], label: "Send" },
        { keys: [mod, enterKey], label: "Steer" },
        { keys: ["Esc"], label: "Leave composer" },
        { keys: ["@"], label: "Mention" },
      ];
    case "conversation":
      return [
        { keys: ["J", "K"], label: "Scroll" },
        { keys: ["I"], label: "Compose" },
        { keys: ["["], label: "Prev thread" },
        { keys: ["]"], label: "Next thread" },
        { keys: ["E"], label: "Settle" },
      ];
    default:
      return [
        { keys: ["G", "T"], label: "Threads" },
        { keys: ["G", "C"], label: "Composer" },
        { keys: ["G", "R"], label: "Resources" },
        { keys: ["C"], label: "New thread" },
      ];
  }
}

const ZONE_LABEL: Record<Exclude<FocusZone, null>, string> = {
  threads: "Threads",
  resources: "Resources",
  composer: "Composer",
  conversation: "Conversation",
};

/** IDE-style status bar: sync state, active thread section, and contextual keyboard hints for the focused pane. */
export function StatusBar(props: {
  readonly zone: FocusZone;
  readonly threadSection: ThreadSection | null;
  readonly model?: string;
  readonly usage?: ClientUsageSummary | null;
  readonly onOpenUsage?: () => void;
}) {
  const sync = useSyncStatus();
  const { platform, pendingSequence, hintsPinned, setHintsPinned, setSheetOpen } = useKeyboard();
  const mod = platform === "mac" ? "⌘" : "Ctrl";
  const enterKey = platform === "mac" ? "↵" : "Enter";

  const syncLabel = !sync.ready
    ? "Starting…"
    : sync.error
      ? "Sync error"
      : !sync.connected
        ? "Offline"
        : sync.pendingCount > 0
          ? `Syncing ${sync.pendingCount}`
          : "Synced";
  const syncTone = !sync.ready || sync.pendingCount > 0 ? "bg-warning" : sync.error || !sync.connected ? "bg-danger" : "bg-success";

  const hints = hintsForZone(props.zone, mod, enterKey);

  return (
    <footer
      aria-label="Status bar"
      className="hidden h-6 shrink-0 items-center justify-between gap-3 border-t border-border bg-surface px-3 text-[11px] text-muted select-none md:flex"
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className="inline-flex items-center gap-1.5" data-testid="sync-status">
          <span aria-hidden="true" className={`size-1.5 rounded-full ${syncTone}`} />
          <span>{syncLabel}</span>
        </span>
        {props.threadSection && (
          <span className="hidden capitalize lg:inline">{props.threadSection}</span>
        )}
        {props.zone && (
          <span className="hidden font-medium text-foreground/80 lg:inline">{ZONE_LABEL[props.zone]}</span>
        )}
      </div>

      <div
        aria-label="Contextual shortcuts"
        className="flex min-w-0 flex-1 items-center justify-center gap-3 overflow-hidden"
      >
        {pendingSequence.length > 0 ? (
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <Keycaps keys={pendingSequence.map((k) => k.toUpperCase())} />
            <span>then…</span>
          </span>
        ) : (
          hints.map((hint) => (
            <span key={hint.label} className="inline-flex shrink-0 items-center gap-1">
              <Keycaps keys={hint.keys} />
              <span>{hint.label}</span>
            </span>
          ))
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {props.usage && (
          <button
            type="button"
            data-testid="statusbar-usage"
            aria-label="Open usage and limits"
            onClick={() => props.onOpenUsage?.()}
            className="inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 tabular-nums hover:bg-default/60 hover:text-foreground"
          >
            <Gauge className="size-3 shrink-0" aria-hidden="true" />
            <span className="hidden lg:inline">
              Agents {formatUsd(props.usage.cost.workersAiInferenceUsd, { compact: true })}
            </span>
            <span className="hidden lg:inline text-muted/70">·</span>
            <span className="hidden xl:inline">
              Cloudflare {formatUsd(props.usage.cost.cloudflareInfraUsd, { compact: true })}
            </span>
            <span className="hidden xl:inline text-muted/70">·</span>
            <span>
              Budget {formatUsd(props.usage.committedUsd, { compact: true })}/
              {formatUsd(props.usage.monthlyBudgetUsd, { decimals: 2 })}
            </span>
          </button>
        )}
        {props.model && <span className="hidden truncate xl:inline">{props.model}</span>}
        <button
          type="button"
          aria-pressed={hintsPinned}
          aria-label="Show keyboard shortcuts"
          onClick={() => setSheetOpen(true)}
          onContextMenu={(e) => {
            e.preventDefault();
            setHintsPinned(!hintsPinned);
          }}
          className="inline-flex items-center gap-1.5 rounded px-1 py-0.5 hover:bg-default/60 hover:text-foreground"
        >
          <Keyboard className="size-3" />
          <span>
            Hold <b className="font-semibold">{mod}</b> for hints
          </span>
        </button>
      </div>
    </footer>
  );
}
