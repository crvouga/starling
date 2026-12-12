import { CheckCheck, Clock, Copy, MessageSquareText, RotateCcw, Sparkles, SquarePen } from "lucide-react";
import type { SnoozeRuleInput, ThreadSection } from "../../domain/lifecycle.ts";
import type { MenuEntry } from "./ContextMenu.tsx";
import { primaryShortcut } from "../keyboard/catalog.ts";

/** Snooze presets shared by the Thread header, thread rows, and the keyboard `S` shortcut. */
export function snoozeEntries(onSnooze: (rule: SnoozeRuleInput) => void): MenuEntry[] {
  return [
    {
      id: "snooze-1h",
      label: "For 1 hour",
      hotkey: "1",
      onSelect: () =>
        onSnooze({
          kind: "until_time",
          wakeAtMs: Date.now() + 3_600_000,
          reason: "Snoozed for 1 hour",
        }),
    },
    {
      id: "snooze-tomorrow",
      label: "Until tomorrow",
      hotkey: "2",
      onSelect: () =>
        onSnooze({
          kind: "until_time",
          wakeAtMs: Date.now() + 24 * 3_600_000,
          reason: "Snoozed until tomorrow",
        }),
    },
    {
      id: "snooze-ci",
      label: "Until CI finishes",
      hotkey: "3",
      onSelect: () =>
        onSnooze({
          kind: "until_event",
          eventTypes: ["ci_completed", "ci_failed"],
          reason: "Snoozed until CI finishes",
        }),
    },
    {
      id: "snooze-review",
      label: "Until PR is reviewed",
      hotkey: "4",
      onSelect: () =>
        onSnooze({
          kind: "until_event",
          eventTypes: ["pr_reviewed", "pr_merged"],
          reason: "Snoozed until PR review",
        }),
    },
  ];
}

export interface ThreadMenuOptions {
  readonly title: string;
  readonly section: ThreadSection;
  /** Present for list rows ("Open thread"); omitted for the already-open active thread. */
  readonly onChild?: () => void;
  readonly onOpen?: () => void;
  readonly onSettle: () => void;
  readonly onReopen: () => void;
  readonly onSnooze: (rule: SnoozeRuleInput) => void;
  readonly onWake: () => void;
  readonly onRegenerateTitle: () => void;
  readonly onNewThread?: () => void;
  readonly onCopyLink?: () => void;
}

/** Context-menu entries for a thread, used by Threads rows and the Thread timeline background. */
export function buildThreadMenu(options: ThreadMenuOptions): MenuEntry[] {
  const entries: MenuEntry[] = [];
  if (options.onOpen) {
    entries.push({
      id: "open",
      label: "Open thread",
      icon: <MessageSquareText className="size-3.5" />,
      shortcut: "enter",
      onSelect: options.onOpen,
    });
  }

  if (options.onChild) entries.push({
    id: "child", label: "New child thread", icon: <SquarePen className="size-3.5" />, onSelect: options.onChild,
  });

  if (options.section === "settled") {
    entries.push({
      id: "reopen",
      label: "Reopen thread",
      icon: <RotateCcw className="size-3.5" />,
      shortcut: "e",
      hotkey: "e",
      onSelect: options.onReopen,
    });
  } else {
    entries.push({
      id: "settle",
      label: "Settle thread",
      icon: <CheckCheck className="size-3.5" />,
      shortcut: "e",
      hotkey: "e",
      onSelect: options.onSettle,
    });
    if (options.section === "snoozed") {
      entries.push({
        id: "wake",
        label: "Wake thread",
        icon: <Clock className="size-3.5" />,
        shortcut: "s",
        hotkey: "s",
        onSelect: options.onWake,
      });
    } else {
      entries.push({
        id: "snooze",
        label: "Snooze",
        icon: <Clock className="size-3.5" />,
        shortcut: "s",
        hotkey: "s",
        children: snoozeEntries(options.onSnooze),
      });
    }
  }

  entries.push({
    id: "regenerate-title",
    label: "Regenerate title",
    icon: <Sparkles className="size-3.5" />,
    shortcut: "r",
    hotkey: "r",
    onSelect: options.onRegenerateTitle,
  });
  if (options.onCopyLink) entries.push({ id: "copy-link", label: "Copy thread link", icon: <Copy className="size-3.5" />, onSelect: options.onCopyLink });
  entries.push({
    id: "copy-title",
    label: "Copy title",
    icon: <Copy className="size-3.5" />,
    hotkey: "c",
    onSelect: () => {
      void navigator.clipboard?.writeText(options.title).catch(() => {});
    },
  });

  if (options.onNewThread) {
    entries.push(
      { id: "sep-new", type: "separator" },
      {
        id: "new-thread",
        label: "New thread",
        icon: <SquarePen className="size-3.5" />,
        shortcut: primaryShortcut("thread.new"),
        onSelect: options.onNewThread,
      },
    );
  }
  return entries;
}
