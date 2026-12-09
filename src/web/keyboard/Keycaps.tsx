import { shortcutKeycaps } from "./keymap.ts";
import { usePlatform } from "./keyboard-context.ts";

/** Renders a row of keycaps from explicit labels (["⌘", "K"]). */
export function Keycaps(props: { readonly keys: readonly string[]; readonly className?: string }) {
  return (
    <span className={`inline-flex items-center gap-0.5 ${props.className ?? ""}`}>
      {props.keys.map((key, index) =>
        key === "then" ? (
          <span key={`${key}-${index}`} className="px-0.5 text-[10px] text-muted">
            then
          </span>
        ) : (
          <kbd
            key={`${key}-${index}`}
            className="inline-flex h-4 min-w-4 items-center justify-center rounded border border-border bg-surface-secondary px-1 font-mono text-[10px] leading-none font-medium text-muted"
          >
            {key}
          </kbd>
        ),
      )}
    </span>
  );
}

/** Renders a shortcut string (`mod+shift+n`, `g t`) as platform-correct keycaps. */
export function ShortcutKeycaps(props: { readonly shortcut: string; readonly className?: string }) {
  const platform = usePlatform();
  return <Keycaps keys={shortcutKeycaps(props.shortcut, platform)} className={props.className} />;
}
