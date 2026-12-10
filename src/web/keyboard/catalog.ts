/**
 * Static catalog of every keyboard-addressable workspace action. The catalog is the single source of truth for:
 *  - the global key dispatcher (`KeyboardProvider`)
 *  - hold-to-reveal hint badges (`data-shortcut="<action id>"` on any element)
 *  - the shortcuts cheat sheet (`?`)
 *  - the shortcut labels shown by the Command Palette and context menus
 *
 * Handlers are registered at runtime by the workspace; the catalog only describes *what* can be bound.
 *
 * Starling lives in a browser tab, so it never takes over a browser shortcut (⌘/Ctrl+K, +P, +B, +N, +1…,
 * Alt+1…, ⌘, …). Workspace shortcuts are bare keys and `g` sequences that only fire when you are not
 * typing (Gmail / GitHub style); the composer's Enter / ⌘Enter / Esc are the only exceptions.
 * `tests/keymap.test.ts` checks every entry against `BROWSER_RESERVED_SHORTCUTS`.
 */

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
    shortcuts: ["p"],
    hiddenFromPalette: true,
  },
  {
    id: "threads.switcher",
    title: "Go to thread…",
    description: "Quick-switch to any thread by name",
    group: "Navigate",
    shortcuts: ["t"],
  },
  {
    id: "pane.focusThreads",
    title: "Focus Threads",
    description: "Move keyboard focus into the Threads list",
    group: "Navigate",
    shortcuts: ["g t"],
  },
  {
    id: "pane.focusThread",
    title: "Focus Thread composer",
    description: "Move keyboard focus to the message composer",
    group: "Navigate",
    shortcuts: ["i", "g c"],
  },
  {
    id: "pane.focusResources",
    title: "Focus Resources",
    description: "Move keyboard focus into the Resources list",
    group: "Navigate",
    shortcuts: ["g r"],
  },
  {
    id: "thread.prev",
    title: "Previous thread",
    description: "Open the thread above the current one",
    group: "Navigate",
    shortcuts: ["["],
  },
  {
    id: "thread.next",
    title: "Next thread",
    description: "Open the thread below the current one",
    group: "Navigate",
    shortcuts: ["]"],
  },
  {
    id: "thread.nextAttention",
    title: "Next thread needing attention",
    description: "Jump to the next thread in Attention",
    group: "Navigate",
    shortcuts: ["g a"],
  },

  // ---- Threads ------------------------------------------------------------
  {
    id: "thread.new",
    title: "New thread",
    description: "Start a fresh conversation",
    group: "Threads",
    shortcuts: ["c"],
  },

  // ---- Thread -------------------------------------------------------------
  {
    id: "thread.settle",
    title: "Settle thread",
    description: "Mark active thread as settled",
    group: "Thread",
    shortcuts: ["e"],
  },
  {
    id: "thread.reopen",
    title: "Reopen thread",
    description: "Reactivate this settled thread",
    group: "Thread",
    shortcuts: ["e"],
  },
  {
    id: "thread.snooze",
    title: "Snooze thread…",
    description: "Choose when this thread should wake up",
    group: "Thread",
    shortcuts: ["s"],
  },
  {
    id: "thread.wake",
    title: "Wake thread",
    description: "Move thread back out of Snoozed",
    group: "Thread",
    shortcuts: ["s"],
  },
  {
    id: "run.stop",
    title: "Stop active run",
    description: "Interrupt the agent run that is in progress",
    group: "Thread",
    shortcuts: ["x"],
  },
  {
    id: "approval.approve",
    title: "Approve request",
    description: "Approve the first pending agent approval",
    group: "Thread",
    shortcuts: ["y"],
  },
  {
    id: "approval.deny",
    title: "Deny request",
    description: "Deny the first pending agent approval",
    group: "Thread",
    shortcuts: ["n"],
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
    shortcuts: ["a"],
  },

  // ---- View ---------------------------------------------------------------
  {
    id: "view.toggleThreads",
    title: "Toggle Threads sidebar",
    description: "Show or hide the left Threads sidebar",
    group: "View",
    shortcuts: ["b"],
  },
  {
    id: "view.toggleResources",
    title: "Toggle Resources pane",
    description: "Show or hide the right Resources pane",
    group: "View",
    shortcuts: ["shift+b"],
  },
  {
    id: "view.zen",
    title: "Toggle Zen mode",
    description: "Hide both sidebars to focus on the conversation",
    group: "View",
    shortcuts: ["z"],
  },
  {
    id: "view.theme",
    title: "Toggle Light/Dark theme",
    description: "Switch appearance",
    group: "View",
    shortcuts: ["g l"],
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
    shortcuts: ["g u"],
  },
  {
    id: "app.settings",
    title: "Open Settings",
    description: "Connections, preferences, and usage limits",
    group: "View",
    shortcuts: ["g s"],
  },

  // ---- Help ---------------------------------------------------------------
  {
    id: "app.shortcuts",
    title: "Keyboard shortcuts",
    description: "Show every shortcut in the workspace",
    group: "Help",
    shortcuts: ["?"],
  },
] as const satisfies readonly ActionDef[];

export type ActionId = (typeof ACTIONS)[number]["id"];

const ACTION_INDEX: ReadonlyMap<string, ActionDef> = new Map(ACTIONS.map((a) => [a.id, a]));

export function getAction(id: string): ActionDef | undefined {
  return ACTION_INDEX.get(id);
}

export function primaryShortcut(id: string): string | undefined {
  return ACTION_INDEX.get(id)?.shortcuts[0];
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
  { keys: "Enter", label: "Open (Threads: open + focus composer, Resources: open in new tab)" },
  { keys: "Space", label: "Peek thread without leaving the list" },
  { keys: "← →", label: "Collapse / expand a section" },
  { keys: "E", label: "Settle or reopen the focused thread" },
  { keys: "S", label: "Snooze or wake the focused thread" },
  { keys: "R", label: "Toggle required / informational on the focused resource" },
  { keys: "A", label: "Add a resource" },
  { keys: "M / Menu / Shift+F10", label: "Open the context menu (also right-click)" },
];
