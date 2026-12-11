import { Modal } from "@heroui/react";
import { ACTIONS, ACTION_GROUP_ORDER, LIST_SHORTCUTS, runsInBrowserTab } from "./catalog.ts";
import { useKeyboard } from "./keyboard-context.ts";
import { ShortcutKeycaps } from "./Keycaps.tsx";
import { formatShortcut, isBrowserUnreachable } from "./keymap.ts";

const RANGE = "…";

/** A run of numbered keys (⌘1 … ⌘9) is one shortcut with a range, not nine alternatives. */
function isRange(shortcuts: readonly string[]): boolean {
  return shortcuts.length > 4;
}

/** What the sheet lists for an action: in a browser tab, not the keys the page can never receive (⌘N, ⌘W …). */
function sheetShortcuts(shortcuts: readonly string[], inBrowserTab: boolean): readonly string[] {
  const usable = shortcuts.filter((shortcut) => !(inBrowserTab && isBrowserUnreachable(shortcut)));
  return isRange(usable) ? [usable[0]!, RANGE, usable[usable.length - 1]!] : usable;
}

/** Full keyboard cheat sheet (`?`). Generated from the action catalog so it can never drift. */
export function ShortcutsSheet() {
  const { sheetOpen, setSheetOpen, platform } = useKeyboard();
  const modifierLabel = platform === "mac" ? "⌘" : "Ctrl";
  const inBrowserTab = runsInBrowserTab();

  return (
    <Modal isOpen={sheetOpen} onOpenChange={setSheetOpen}>
      <Modal.Backdrop>
        <Modal.Container placement="center">
          <Modal.Dialog
            aria-label="Keyboard shortcuts"
            className="w-full max-w-3xl overflow-hidden rounded-2xl border border-border bg-surface p-0 shadow-lg"
          >
            <div className="flex items-center justify-between gap-3 border-b border-border/80 px-4 py-3">
              <Modal.Heading className="text-sm font-semibold">Keyboard shortcuts</Modal.Heading>
              <span className="text-[11px] text-muted">
                Hold <b className="font-semibold text-foreground">{modifierLabel}</b> to reveal shortcuts on
                screen. Single keys work when you are not typing
              </span>
            </div>

            <div className="grid max-h-[70vh] gap-x-8 gap-y-5 overflow-y-auto px-4 py-4 sm:grid-cols-2">
              {ACTION_GROUP_ORDER.map((group) => {
                const actions = ACTIONS.filter(
                  (action) => action.group === group && action.shortcuts.length > 0,
                );
                if (actions.length === 0) return null;
                return (
                  <section key={group} aria-label={group} className="space-y-1.5">
                    <h3 className="text-[10px] font-semibold tracking-wider text-muted uppercase">
                      {group}
                    </h3>
                    <ul className="space-y-1">
                      {actions.map((action) => (
                        <li
                          key={action.id}
                          className="flex items-center justify-between gap-3 text-xs"
                        >
                          <span className="min-w-0 truncate text-foreground/90">{action.title}</span>
                          <span className="flex shrink-0 items-center gap-1.5">
                            {sheetShortcuts(action.shortcuts, inBrowserTab).map((shortcut, index) =>
                              shortcut === RANGE ? (
                                <span key={shortcut} className="text-[10px] text-muted">
                                  …
                                </span>
                              ) : (
                                <span
                                  key={shortcut}
                                  className="inline-flex items-center gap-1.5"
                                  title={formatShortcut(shortcut, platform)}
                                >
                                  {index > 0 && !isRange(action.shortcuts) && (
                                    <span className="text-[10px] text-muted">or</span>
                                  )}
                                  <ShortcutKeycaps shortcut={shortcut} />
                                </span>
                              ),
                            )}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </section>
                );
              })}

              <section aria-label="Lists and menus" className="space-y-1.5 sm:col-span-2">
                <h3 className="text-[10px] font-semibold tracking-wider text-muted uppercase">
                  Lists &amp; menus
                </h3>
                <ul className="grid gap-x-8 gap-y-1 sm:grid-cols-2">
                  {LIST_SHORTCUTS.map((item) => (
                    <li key={item.keys} className="flex items-center justify-between gap-3 text-xs">
                      <span className="min-w-0 truncate text-foreground/90">{item.label}</span>
                      <kbd className="shrink-0 rounded border border-border bg-surface-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted">
                        {item.keys}
                      </kbd>
                    </li>
                  ))}
                </ul>
              </section>
            </div>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}
