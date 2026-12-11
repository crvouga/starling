/**
 * Static catalog of every keyboard-addressable workspace action. The catalog is the single source of truth for:
 *  - the global key dispatcher (`KeyboardProvider`)
 *  - hold-to-reveal hint badges (`data-shortcut="<action id>"` on any element)
 *  - the shortcuts cheat sheet (`?`)
 *  - the shortcut labels shown by the Command Palette and context menus
 *
 * Handlers are registered at runtime by the workspace; the catalog only describes *what* can be bound.
 *
 * Shortcuts follow desktop IDE conventions (VS Code, Cursor, Zed; Slack for switching conversations):
 * ⌘K / ⌘⇧P palette, ⌘P quick open, ⌘B / ⌘⌥B sidebars, ⌘, settings, ⌘N new. They take precedence over
 * the browser's own use of the same keys. A few keys never reach a web page at all (⌘N, ⌘T, ⌘W, Ctrl+Tab,
 * see `BROWSER_UNREACHABLE_SHORTCUTS`); actions bound to one also get a conventional alternate, which is
 * what hints and menus show when Starling runs in a browser tab. Single keys and `g` sequences are extra
 * aliases that only fire outside text fields.
 */

import { isBrowserUnreachable } from "./keymap.ts";

export type ActionGroup = "Navigate" | "Threads" | "Thread" | "Resources" | "View" | "Help";

export interface ActionDef {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly group: ActionGroup;
  /** First entry is the primary shortcut shown in hints and menus. */
  readonly shortcuts: readonly string[];
  /** Keep out of the Command Palette action list (palette already shows it another way). */
  readonly hiddenFromPalette?: boolean;
}

export const ACTIONS = [
  // ---- Navigate -----------------------------------------------------------
  {
    id: "palette.open",
    title: "Command palette",
    description: "Search threads, resources, and run any command",
    group: "Navigate",
    shortcuts: ["mod+k", "mod+shift+p", "f1"],
    hiddenFromPalette: true,
  },
  {
    id: "threads.switcher",
    title: "Go to thread…",
    description: "Quick-switch to any thread by name",
    group: "Navigate",
    shortcuts: ["mod+p", "t"],
  },
  {
    id: "pane.focusThreads",
    title: "Focus Threads",
    description: "Move keyboard focus into the Threads list",
    group: "Navigate",
    shortcuts: ["mod+shift+e", "g t"],
  },
  {
    id: "pane.focusThread",
    title: "Focus Thread composer",
    description: "Move keyboard focus to the message composer",
    group: "Navigate",
    shortcuts: ["mod+l", "i", "g c"],
  },
  {
    id: "pane.focusResources",
    title: "Focus Resources",
    description: "Move keyboard focus into the Resources list",
    group: "Navigate",
    shortcuts: ["mod+shift+r", "g r"],
  },
  {
    id: "thread.prev",
    title: "Previous thread",
    description: "Open the thread above the current one",
    group: "Navigate",
    shortcuts: ["alt+arrowup", "["],
  },
  {
    id: "thread.next",
    title: "Next thread",
    description: "Open the thread below the current one",
    group: "Navigate",
    shortcuts: ["alt+arrowdown", "]"],
  },
  {
    id: "thread.nextAttention",
    title: "Next thread needing attention",
    description: "Jump to the next thread in Attention",
    group: "Navigate",
    shortcuts: ["alt+shift+arrowdown", "g a"],
  },

  // ---- Threads ------------------------------------------------------------
  {
    id: "thread.new",
    title: "New thread",
    description: "Start a fresh conversation",
    group: "Threads",
    shortcuts: ["mod+n", "mod+shift+o", "c"],
  },

  // ---- Thread -------------------------------------------------------------
  {
    id: "thread.settle",
    title: "Settle thread",
    description: "Mark active thread as settled",
    group: "Thread",
    shortcuts: ["mod+shift+d", "e"],
  },
  {
    id: "thread.reopen",
    title: "Reopen thread",
    description: "Reactivate this settled thread",
    group: "Thread",
    shortcuts: ["mod+shift+d", "e"],
  },
  {
    id: "thread.snooze",
    title: "Snooze thread…",
    description: "Choose when this thread should wake up",
    group: "Thread",
    shortcuts: ["mod+shift+h", "s"],
  },
  {
    id: "thread.wake",
    title: "Wake thread",
    description: "Move thread back out of Snoozed",
    group: "Thread",
    shortcuts: ["mod+shift+h", "s"],
  },
  {
    id: "thread.regenerateTitle",
    title: "Regenerate title",
    description: "Ask the model for a new title from the conversation so far",
    group: "Thread",
    shortcuts: ["r"],
  },
  {
    id: "run.stop",
    title: "Stop active run",
    description: "Interrupt the agent run that is in progress",
    group: "Thread",
    shortcuts: ["mod+."],
  },
  {
    id: "approval.approve",
    title: "Approve request",
    description: "Approve the first pending agent approval",
    group: "Thread",
    shortcuts: ["mod+shift+enter", "y"],
  },
  {
    id: "approval.deny",
    title: "Deny request",
    description: "Deny the first pending agent approval",
    group: "Thread",
    shortcuts: ["mod+shift+backspace", "n"],
  },
  {
    id: "composer.send",
    title: "Send message",
    description: "Send the draft (queues while a run is active)",
    group: "Thread",
    shortcuts: ["enter"],
    hiddenFromPalette: true,
  },
  {
    id: "composer.steer",
    title: "Steer active run",
    description: "Send the draft as steering input to the running agent",
    group: "Thread",
    shortcuts: ["mod+enter"],
    hiddenFromPalette: true,
  },
  {
    id: "composer.leave",
    title: "Leave composer",
    description: "Move focus from the composer to the conversation",
    group: "Thread",
    shortcuts: ["escape"],
    hiddenFromPalette: true,
  },

  // ---- Resources ----------------------------------------------------------
  {
    id: "resources.add",
    title: "Add resource…",
    description: "Attach a repository, file, pull request, issue, emulator, or URL",
    group: "Resources",
    shortcuts: ["mod+shift+a", "a"],
  },

  // ---- The Resources pane's tabs, with a browser's keys ----
  {
    id: "viewer.newTab",
    title: "All resources (new tab)",
    description: "Go to the first tab of the Resources pane: the list of every resource",
    group: "Resources",
    shortcuts: ["mod+t", "alt+t"],
  },
  {
    id: "viewer.closeTab",
    title: "Close tab",
    description: "Close the resource tab in front",
    group: "Resources",
    shortcuts: ["mod+w", "alt+w"],
  },
  {
    id: "viewer.reopenTab",
    title: "Reopen closed tab",
    description: "Bring back the resource tab you closed last",
    group: "Resources",
    shortcuts: ["mod+shift+t", "alt+shift+t"],
  },
  {
    id: "viewer.nextTab",
    title: "Next tab",
    description: "Move to the tab on the right in the Resources pane",
    group: "Resources",
    shortcuts: ["mod+shift+]", "mod+alt+arrowright", "ctrl+tab"],
    hiddenFromPalette: true,
  },
  {
    id: "viewer.prevTab",
    title: "Previous tab",
    description: "Move to the tab on the left in the Resources pane",
    group: "Resources",
    shortcuts: ["mod+shift+[", "mod+alt+arrowleft", "ctrl+shift+tab"],
    hiddenFromPalette: true,
  },
  {
    id: "viewer.selectTab",
    title: "Go to tab 1–8, or the last tab",
    description: "Jump to a tab of the Resources pane by its position (1 is the list of all resources)",
    group: "Resources",
    shortcuts: ["mod+1", "mod+2", "mod+3", "mod+4", "mod+5", "mod+6", "mod+7", "mod+8", "mod+9"],
    hiddenFromPalette: true,
  },
  {
    id: "viewer.back",
    title: "Back",
    description: "Go back in the resource tab in front",
    group: "Resources",
    shortcuts: ["mod+["],
    hiddenFromPalette: true,
  },
  {
    id: "viewer.forward",
    title: "Forward",
    description: "Go forward in the resource tab in front",
    group: "Resources",
    shortcuts: ["mod+]"],
    hiddenFromPalette: true,
  },
  {
    id: "viewer.reload",
    title: "Reload tab",
    description: "Reload the page of the resource tab in front",
    group: "Resources",
    shortcuts: ["mod+r"],
    hiddenFromPalette: true,
  },

  // ---- View ---------------------------------------------------------------
  {
    id: "view.toggleThreads",
    title: "Toggle Threads sidebar",
    description: "Show or hide the left Threads sidebar",
    group: "View",
    shortcuts: ["mod+b"],
  },
  {
    id: "view.toggleResources",
    title: "Toggle Resources pane",
    description: "Show or hide the right Resources pane",
    group: "View",
    shortcuts: ["mod+alt+b"],
  },
  {
    id: "view.zen",
    title: "Toggle Zen mode",
    description: "Hide both sidebars to focus on the conversation",
    group: "View",
    shortcuts: ["mod+\\"],
  },
  {
    id: "view.theme",
    title: "Toggle Light/Dark theme",
    description: "Switch appearance",
    group: "View",
    shortcuts: ["mod+shift+l"],
  },
  {
    id: "view.hints",
    title: "Always show shortcut hints",
    description: "Pin keyboard hint badges on screen (otherwise hold ⌘ / Ctrl)",
    group: "View",
    shortcuts: [],
  },
  {
    id: "app.usage",
    title: "Open Usage & Limits",
    description: "Live Cloudflare, sandbox, agent, and model spend against your monthly budget",
    group: "View",
    shortcuts: ["mod+shift+u", "g u"],
  },
  {
    id: "app.settings",
    title: "Open Settings",
    description: "Connections, preferences, and usage limits",
    group: "View",
    shortcuts: ["mod+,"],
  },

  // ---- Help ---------------------------------------------------------------
  {
    id: "app.shortcuts",
    title: "Keyboard shortcuts",
    description: "Show every shortcut in the workspace",
    group: "Help",
    shortcuts: ["mod+/", "?"],
  },
] as const satisfies readonly ActionDef[];

export type ActionId = (typeof ACTIONS)[number]["id"];

const ACTION_INDEX: ReadonlyMap<string, ActionDef> = new Map(ACTIONS.map((a) => [a.id, a]));

export function getAction(id: string): ActionDef | undefined {
  return ACTION_INDEX.get(id);
}

/**
 * True when running as an ordinary browser tab, where a few keys (⌘N, ⌘T, ⌘W …) never reach the page.
 * A desktop shell (Electron, Tauri) or Starling installed as an app (its own window, no tab strip)
 * hands those keys to the page, so there they do what they do in a browser.
 */
export function runsInBrowserTab(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return true;
  if (/\bElectron\//.test(navigator.userAgent) || "__TAURI__" in window) return false;
  const installed =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone), (display-mode: window-controls-overlay), (display-mode: minimal-ui)")
      .matches;
  return !installed;
}

/**
 * The shortcut to show for an action: its first one, unless that key can't reach a web page and Starling
 * is in a browser tab, in which case the first one that can.
 */
export function primaryShortcut(
  id: string,
  options: { readonly inBrowserTab?: boolean } = {},
): string | undefined {
  const shortcuts = ACTION_INDEX.get(id)?.shortcuts;
  if (!shortcuts || shortcuts.length === 0) return undefined;
  if (!(options.inBrowserTab ?? runsInBrowserTab())) return shortcuts[0];
  return shortcuts.find((shortcut) => !isBrowserUnreachable(shortcut)) ?? shortcuts[0];
}

export const ACTION_GROUP_ORDER: readonly ActionGroup[] = [
  "Navigate",
  "Threads",
  "Thread",
  "Resources",
  "View",
  "Help",
];

/** Keys handled locally by the focused list/menu rather than the global dispatcher (documentation only). */
export const LIST_SHORTCUTS: readonly { readonly keys: string; readonly label: string }[] = [
  { keys: "↑ ↓ / J K", label: "Move through rows" },
  { keys: "Home / End", label: "First / last row" },
  { keys: "Enter", label: "Open (Threads: open + focus composer, Resources: open in a tab; ⌘Enter opens a new tab)" },
  { keys: "Space", label: "Peek thread without leaving the list" },
  { keys: "← →", label: "Collapse / expand a section" },
  { keys: "E", label: "Settle or reopen the focused thread" },
  { keys: "S", label: "Snooze or wake the focused thread" },
  { keys: "R", label: "Toggle required / informational on the focused resource" },
  { keys: "V / F / B / S / P / I", label: "Quick actions on the focused resource (view, fix or resolve, babysit, stack PR, new PR, new issue)" },
  { keys: "A", label: "Add a resource" },
  { keys: "M / Menu / Shift+F10", label: "Open the context menu (also right-click)" },
];
