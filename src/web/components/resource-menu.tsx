import {
  CircleCheck,
  CircleDot,
  Copy,
  ExternalLink,
  Eye,
  GitMerge,
  GitPullRequestCreate,
  Layers,
  Moon,
  PanelRight,
  Plus,
  ShieldCheck,
  Trash2,
  Wrench,
} from "lucide-react";
import {
  resourceQuickActions,
  type ResourceQuickAction,
  type ResourceQuickActionId,
} from "../../domain/resource-actions.ts";
import type { ResourceAssociation } from "../../domain/resources.ts";
import type { ResourceOpener } from "../resource-opener.ts";
import type { IconComponent } from "../ui/icons.tsx";
import type { MenuEntry } from "./ContextMenu.tsx";

/** One glyph per quick action, the same wherever the action shows up. */
const QUICK_ACTION_ICONS: Readonly<Record<ResourceQuickActionId, IconComponent>> = {
  use_resource: Plus,
  view: ExternalLink,
  merge: GitMerge,
  resolve: Wrench,
  babysit: Eye,
  stack_pr: Layers,
  new_pr: GitPullRequestCreate,
  new_issue: CircleDot,
  fix: Wrench,
  close_issue: CircleCheck,
  sleep_sandbox: Moon,
  copy_link: Copy,
  toggle_role: ShieldCheck,
  remove: Trash2,
};

export function quickActionIcon(id: ResourceQuickActionId): IconComponent {
  return QUICK_ACTION_ICONS[id];
}

/**
 * The menu of a resource, the same everywhere it appears (the Resources pane's list, a resource tab's
 * menu): how to open it, its quick actions, then how to manage it in the thread.
 */
export function buildResourceMenu(params: {
  readonly resource: ResourceAssociation;
  readonly threadId: string;
  readonly opener: ResourceOpener;
  /** Leave out "Open" / "Open in new tab" where the resource is already open (its own tab). */
  readonly navigation?: boolean;
  readonly onNotice?: (notice: string) => void;
}): MenuEntry[] {
  const { resource, threadId, opener } = params;
  const run = (action: ResourceQuickAction) => () => {
    void opener.runAction(resource, threadId, action).then((notice) => {
      if (notice) params.onNotice?.(notice);
    }).catch(() => params.onNotice?.("Could not complete this action. Please try again."));
  };
  const entry = (action: ResourceQuickAction): MenuEntry => {
    const Icon = quickActionIcon(action.id);
    return {
      id: action.id,
      label: action.label,
      icon: <Icon />,
      hotkey: action.hotkey,
      danger: action.danger,
      onSelect: run(action),
    };
  };

  const actions = resourceQuickActions(resource);
  const work = actions.filter((a) => a.group === "work");
  const manage = actions.filter((a) => a.group === "manage");
  const entries: MenuEntry[] = [];
  if (params.navigation !== false) {
    entries.push(
      {
        id: "open",
        label: "Open",
        icon: <PanelRight />,
        shortcut: "enter",
        hotkey: "o",
        onSelect: () => opener.open(resource, threadId),
      },
      {
        id: "open_tab",
        label: "Open in new tab",
        icon: <Plus />,
        shortcut: "mod+enter",
        hotkey: "t",
        onSelect: () => opener.open(resource, threadId, "new"),
      },
    );
    if (work.length > 0) entries.push({ id: "sep_work", type: "separator" });
  }
  entries.push(...work.map(entry));
  entries.push({ id: "sep_manage", type: "separator" });
  entries.push(...manage.filter((a) => !a.danger).map(entry));
  entries.push({ id: "sep_remove", type: "separator" });
  entries.push(...manage.filter((a) => a.danger).map(entry));
  return entries;
}
