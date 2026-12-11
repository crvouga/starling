import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { Button, Tooltip } from "@heroui/react";
import {
  AlarmClock,
  Bell,
  Box,
  Bot,
  CircleAlert,
  CircleCheck,
  CircleDot,
  CircleHelp,
  FileText,
  FolderGit2, Folder, Terminal, Database, Shapes,
  GitBranch,
  GitPullRequest,
  Globe,
  Link2,
  LoaderCircle,
  Rocket,
  Server,
  type LucideProps,
} from "lucide-react";
import type { ThreadSection } from "../../domain/lifecycle.ts";
import type { ResourceAssociation } from "../../domain/resources.ts";

/**
 * Shared, semantic icon vocabulary. One glyph per domain concept, used everywhere
 * (panes, palette, composer, chips) so the same thing always looks the same.
 *
 * Color discipline: icons are neutral (`text-muted`) by default. Only genuine failure
 * (danger) carries color; section glyphs in the sidebars are always neutral.
 */
export type IconComponent = ComponentType<LucideProps>;

/** Class for every icon-only control: 44px touch target on mobile, 40px on desktop. */
export const ICON_BUTTON_CLASS =
  "inline-flex size-11 shrink-0 items-center justify-center rounded-xl text-muted transition-colors hover:bg-default hover:text-foreground md:size-10 [&>svg]:size-[1.375rem] md:[&>svg]:size-5";

/** Tooltips are for pointers that can hover; on touch they only get stuck open after a tap. */
function useCanHover(): boolean {
  const [canHover, setCanHover] = useState(
    () => typeof window === "undefined" || window.matchMedia("(hover: hover)").matches,
  );
  useEffect(() => {
    const mq = window.matchMedia("(hover: hover)");
    const onChange = (e: MediaQueryListEvent) => setCanHover(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return canHover;
}

/** Large, labeled icon-only button with a tooltip. The label is also the accessible name. */
export function IconButton(props: {
  readonly label: string;
  readonly icon: IconComponent;
  readonly onPress: () => void;
  readonly tooltip?: ReactNode;
  readonly active?: boolean;
  readonly isDisabled?: boolean;
  readonly badge?: number;
  readonly className?: string;
  /** Keyboard action id (see keyboard/catalog.ts): shown as a badge while the modifier key is held. */
  readonly shortcutId?: string;
  readonly testId?: string;
}) {
  const Icon = props.icon;
  const canHover = useCanHover();
  return (
    <Tooltip isDisabled={!canHover}>
      <Button
        size="lg"
        variant={props.active ? "secondary" : "ghost"}
        isIconOnly
        aria-label={props.label}
        data-shortcut={props.shortcutId}
        data-testid={props.testId}
        isDisabled={props.isDisabled}
        onPress={props.onPress}
        className={`relative rounded-xl ${props.active ? "text-foreground" : "text-muted"} hover:text-foreground ${props.className ?? ""}`}
      >
        <Icon aria-hidden="true" />
        {props.badge !== undefined && props.badge > 0 && (
          <span
            aria-hidden="true"
            className="absolute top-1 right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-foreground px-1 text-[0.6875rem] leading-none font-semibold text-background tabular-nums"
          >
            {props.badge}
          </span>
        )}
      </Button>
      <Tooltip.Content>{props.tooltip ?? props.label}</Tooltip.Content>
    </Tooltip>
  );
}

/** Thread (and resource) lifecycle section glyph. Only Attention is colored. */
export function SectionIcon(props: {
  readonly section: ThreadSection;
  readonly tone?: "auto" | "muted";
  readonly className?: string;
}) {
  const size = props.className ?? "size-4";
  switch (props.section) {
    case "attention":
      return (
        <Bell
          aria-hidden="true"
          className={`${size} shrink-0 ${props.tone === "muted" ? "text-muted" : "text-accent"}`}
        />
      );
    case "working":
      return (
        <LoaderCircle
          aria-hidden="true"
          className={`${size} shrink-0 text-muted motion-safe:animate-spin`}
        />
      );
    case "snoozed":
      return <AlarmClock aria-hidden="true" className={`${size} shrink-0 text-muted`} />;
    case "settled":
      return <CircleCheck aria-hidden="true" className={`${size} shrink-0 text-muted`} />;
  }
}

export function ResourceTypeIcon(props: {
  readonly type: ResourceAssociation["type"];
  readonly className?: string;
}) {
  const className = `${props.className ?? "size-4"} shrink-0 text-muted`;
  switch (props.type) {
    case "preview":
      return <Globe aria-hidden="true" className={className} />;
    case "mockingbird_fleet":
      return <Server aria-hidden="true" className={className} />;
    case "github_pr":
      return <GitPullRequest aria-hidden="true" className={className} />;
    case "github_issue":
      return <CircleDot aria-hidden="true" className={className} />;
    case "github_repo":
      return <FolderGit2 aria-hidden="true" className={className} />;
    case "github_branch":
      return <GitBranch aria-hidden="true" className={className} />;
    case "github_release":
    case "github_check":
      return <Rocket aria-hidden="true" className={className} />;
    case "folder": return <Folder aria-hidden="true" className={className} />;
    case "process": return <Terminal aria-hidden="true" className={className} />;
    case "service": return <Database aria-hidden="true" className={className} />;
    case "custom": return <Shapes aria-hidden="true" className={className} />;
    case "artifact":
      return <FileText aria-hidden="true" className={className} />;
    case "url":
      return <Link2 aria-hidden="true" className={className} />;
    case "sandbox":
      return <Box aria-hidden="true" className={className} />;
    case "agent_session":
      return <Bot aria-hidden="true" className={className} />;
    default:
      return <Box aria-hidden="true" className={className} />;
  }
}

/** `open_ready_for_review` → `Ready for review`, `checks_failing` → `Checks failing`. */
export function humanizeState(state: string): string {
  const words = state
    .replace(/^open_(?=.)/, "")
    .replace(/[_-]+/g, " ")
    .trim();
  if (words.length === 0) return state;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Raw agent tool ids use domain words too: `mockingbird_fleet_control` → `Emulator control`. */
export function humanizeToolName(name: string): string {
  if (/\s/.test(name)) return name;
  return humanizeState(name.replace(/mockingbird_fleet|mockingbird/g, "emulator"));
}

/**
 * Resource state as a single glyph — color only when the user must act:
 * failed → danger, otherwise neutral. The humanized state is the accessible name.
 */
export function ResourceStateGlyph(props: { readonly resource: ResourceAssociation }) {
  const label = humanizeState(props.resource.state);
  switch (props.resource.resolution) {
    case "failed":
      return <CircleAlert role="img" aria-label={label} className="size-4 shrink-0 text-danger" />;
    case "in_progress":
      return (
        <LoaderCircle
          role="img"
          aria-label={label}
          className="size-4 shrink-0 text-muted motion-safe:animate-spin"
        />
      );
    case "resolved":
      return <CircleCheck role="img" aria-label={label} className="size-4 shrink-0 text-muted" />;
    case "unresolved":
      return <CircleDot role="img" aria-label={label} className="size-4 shrink-0 text-accent" />;
    default:
      return <CircleHelp role="img" aria-label={label} className="size-4 shrink-0 text-muted" />;
  }
}
