import { z } from "zod";
import { formatReference } from "./mentions.ts";
import { composeIntentInstruction } from "./intents.ts";
import { ResourceQuerySchema } from "./resource-query.ts";
import { canonicalizeAgentResource, isResourceTerminal, type ResourceAssociation, type ResourceType } from "./resources.ts";

/** Both transports validate the same editable fields. Ownership comes from the caller. */
const threadId = z.string().min(1).max(128);
const resourceId = z.string().min(1);
const role = z.enum(["blocking", "informational"]);
const displayName = z.string().trim().min(1).max(256);
const subtitle = z.string().max(512);
const targetThreadId = threadId.optional();

export const ASSOCIABLE_RESOURCE_TYPES = [
  "github_repo", "github_branch", "github_pr", "github_issue", "github_check", "github_release",
  "agent_session", "sandbox", "preview", "mockingbird_fleet", "folder", "process", "service",
  "custom", "artifact", "url",
] as const satisfies readonly ResourceType[];

/** Internal deliveries include observations and metadata unavailable to editable tool input. */
export const ResourceAssociationSchema: z.ZodType<ResourceAssociation> = z.object({
  id: resourceId,
  type: z.enum(ASSOCIABLE_RESOURCE_TYPES),
  displayName: z.string(),
  subtitle: z.string(),
  role,
  state: z.string(),
  resolution: z.enum(["unresolved", "in_progress", "resolved", "failed", "unknown", "stale"]),
  source: z.enum(["user", "agent_tool", "webhook", "system"]),
  url: z.string().optional(),
  availableActions: z.array(z.looseObject({ kind: z.string(), label: z.string() })),
  metadata: z.looseObject({}),
  version: z.number(),
  lastSyncedAtMs: z.number(),
  staleAfterMs: z.number().nullable(),
  lastDeliveryId: z.string().optional(),
});

export const ResourceAssociateSchema = z.object({
  targetThreadId, id: resourceId, type: z.enum(ASSOCIABLE_RESOURCE_TYPES), displayName,
  subtitle: subtitle.default(""), state: z.string().min(1), role: role.default("informational"),
  url: z.string().optional(),
});
export const ResourceInspectSchema = z.object({
  targetThreadId, resourceId: resourceId.optional(), query: ResourceQuerySchema.optional(),
});
export const ResourceRemoveSchema = z.object({ targetThreadId, resourceId });
const edits = { displayName: displayName.optional(), subtitle: subtitle.optional(), role: role.optional() };
const update = z.strictObject({ resourceId, ...edits });
type Update = z.infer<typeof update>;
const hasEdit = (input: Update) => input.displayName !== undefined || input.subtitle !== undefined || input.role !== undefined;
const editRequired = "Provide a display name, subtitle or role";
export const ResourceUpdateSchema = update.extend({ targetThreadId }).refine(hasEdit, editRequired);

export const AttachResourceInput = z.object({ threadId, reference: z.string().trim().min(1).max(4096) });
export const UpdateResourceInput = update.extend({ threadId }).refine(hasEdit, editRequired);
export const SetResourceRoleInput = z.object({ threadId, resourceId, role });
export const RemoveResourceInput = z.object({ threadId, resourceId });

/** Normalized writes after resolving a reference or a tool description to an association. */
export type ResourceMutation =
  | { kind: "associate"; resource: ResourceAssociation }
  | ({ kind: "update" } & Update)
  | { kind: "remove"; resourceId: string };

export function agentResourceAssociation(input: z.infer<typeof ResourceAssociateSchema>, nowMs: number): ResourceAssociation {
  const { id, metadata } = canonicalizeAgentResource(input);
  return {
    id, metadata, type: input.type, displayName: input.displayName, subtitle: input.subtitle,
    state: input.state, role: input.role, url: input.url, resolution: "resolved", source: "agent_tool",
    availableActions: [{ kind: "open_external", label: "Open in new tab" }],
    lastSyncedAtMs: nowMs, staleAfterMs: null, version: nowMs,
  };
}

/**
 * Quick actions: what you can do with a resource, by its type and state. One list feeds every surface
 * (the Resources pane menu, the Resource Viewer, the Command Palette).
 *
 * There are only two kinds of work here, the same two as everywhere else in Starling:
 *  - **ask**: a visible instruction sent into the thread, where the agent does the work. Nothing is
 *    hidden and nothing gets extra authority: it is the message the user could have typed;
 *  - a handful of direct things the user does to the resource itself (view it, copy its link, change
 *    whether it blocks settling, put a sandbox to sleep, remove it).
 */
export type ResourceQuickActionId =
  | "use_resource"
  | "view"
  | "merge"
  | "resolve"
  | "babysit"
  | "stack_pr"
  | "new_pr"
  | "new_issue"
  | "fix"
  | "close_issue"
  | "sleep_sandbox"
  | "copy_link"
  | "toggle_role"
  | "remove";

export type ResourceQuickActionEffect =
  /** Open the resource's own page (GitHub, the preview …) in a browser tab. */
  | { readonly kind: "view" }
  /**
   * An instruction for the thread's agent. `draft` instructions end where the user's own words belong
   * ("Open an issue in … about "), so they are placed in the composer instead of being sent.
   */
  | { readonly kind: "ask"; readonly text: string; readonly draft?: boolean }
  | { readonly kind: "copy_link" }
  | { readonly kind: "toggle_role" }
  | { readonly kind: "sleep_sandbox" }
  | { readonly kind: "remove" };

export interface ResourceQuickAction {
  readonly id: ResourceQuickActionId;
  /** A trailing "…" means the action first asks for the user's own words. */
  readonly label: string;
  /** What happens, in a few words (tooltips, palette subtitles). */
  readonly description: string;
  readonly effect: ResourceQuickActionEffect;
  /** Single key that runs it while the resource's row or menu has focus. */
  readonly hotkey?: string;
  readonly danger?: boolean;
  /** `work` acts on what the resource is; `manage` is about its place in the thread. */
  readonly group: "work" | "manage";
}

function isGitHub(resource: ResourceAssociation): boolean {
  return resource.type.startsWith("github_");
}

/** `@pr:owner/repo#12`, `@issue:…`, `@repo:owner/repo`: the reference the agent resolves to this resource. */
export function resourceMention(resource: ResourceAssociation): string | null {
  if (resource.metadata.credentialId) return formatReference("ref",resource.id);
  const { owner, repo, number } = resource.metadata;
  const name = resource.displayName;
  if (resource.type === "artifact") {
    const key = resource.metadata.artifactKey;
    if (key?.startsWith("upload:")) return formatReference("upload", key.slice(7) + "/" + name);
    if (key) return formatReference("file", key);
  }
  if (resource.type === "folder" || resource.type === "process" || resource.type === "service") return formatReference(resource.type, name);
  if (resource.type === "custom") return formatReference("resource", name);
  if (resource.type === "url" && resource.url) return formatReference("url", resource.url);
  if (!owner || !repo) return null;
  switch (resource.type) {
    case "github_pr":
      return number ? `@pr:${owner}/${repo}#${number}` : null;
    case "github_issue":
      return number ? `@issue:${owner}/${repo}#${number}` : null;
    case "github_repo":
    case "github_branch":
      return `@repo:${owner}/${repo}`;
    default:
      return null;
  }
}

function ask(text: string, draft = false): ResourceQuickActionEffect {
  return draft ? { kind: "ask", text, draft: true } : { kind: "ask", text };
}

function viewAction(resource: ResourceAssociation): ResourceQuickAction {
  return {
    id: "view",
    label: isGitHub(resource) ? "View on GitHub" : "Open in browser",
    description: isGitHub(resource) ? "Open it on github.com in a browser tab" : "Open it in a browser tab",
    effect: { kind: "view" },
    hotkey: "v",
    group: "work",
  };
}

/** What is in the way of merging, in the agent's words, from the pull request's current state. */
function pullRequestBlocker(state: string): string {
  switch (state) {
    case "merge_conflict":
      return "It has merge conflicts with its base branch.";
    case "checks_failing":
      return "Its checks are failing.";
    case "changes_requested":
      return "A reviewer requested changes.";
    default:
      return "";
  }
}

function pullRequestActions(resource: ResourceAssociation, ref: string): ResourceQuickAction[] {
  const base = resource.metadata.baseBranch ?? "its base branch";
  const head = resource.metadata.branch;
  const blocker = pullRequestBlocker(resource.state);
  return [
    {
      id: "merge",
      label: "Merge",
      description: "Ask the agent to merge it, or to say what is in the way",
      effect: ask(
        `Merge ${ref} now. If GitHub will not merge it yet (pending or failing checks, a required review, conflicts), tell me exactly what is in the way instead of working around it.`,
      ),
      group: "work",
    },
    {
      id: "resolve",
      label: "Resolve",
      description: "Ask the agent to clear what blocks merging: conflicts, failing checks, review feedback",
      effect: ask(
        `Resolve what is keeping ${ref} from merging.${blocker ? ` ${blocker}` : ""} Fix merge conflicts with ${base}, failing checks and unanswered review feedback, push the fixes, and tell me what is left.`,
      ),
      hotkey: "f",
      group: "work",
    },
    {
      id: "babysit",
      label: "Babysit",
      description: "Ask the agent to see it through to merge",
      effect: ask(
        `Babysit ${ref} until it is merged: check its checks and reviews, fix what fails, answer review feedback, keep it up to date with ${base}, and merge it once everything passes. Stop and tell me if it needs a decision from me.`,
      ),
      hotkey: "b",
      group: "work",
    },
    {
      id: "stack_pr",
      label: "Stack PR…",
      description: "Start a pull request on top of this one",
      effect: ask(
        `Stack a new pull request on top of ${ref} ${head ? `(branch from ${head} and target it) ` : ""}that does this: `,
        true,
      ),
      hotkey: "s",
      group: "work",
    },
  ];
}

function workActions(resource: ResourceAssociation): ResourceQuickAction[] {
  const ref = resourceMention(resource);
  const terminal = isResourceTerminal(resource);
  const actions: ResourceQuickAction[] = [];

  switch (resource.type) {
    case "github_pr":
      if (ref && !terminal) actions.push(...pullRequestActions(resource, ref));
      break;
    case "github_repo":
    case "github_branch": {
      if (!ref) break;
      const branch = resource.type === "github_branch" ? resource.metadata.branch : undefined;
      actions.push({
        id: "new_pr",
        label: "New PR",
        description: "Ask the agent to open a pull request for this thread's changes",
        effect: ask(
          `Open a pull request in ${ref}${branch ? ` from branch ${branch}` : " for the changes made in this thread"}: push the branch, write a clear title and description, and attach the pull request to this thread.`,
        ),
        hotkey: "p",
        group: "work",
      });
      if (resource.type === "github_repo") {
        actions.push({
          id: "new_issue",
          label: "New issue…",
          description: "Describe an issue and have the agent file it",
          effect: ask(`Open an issue in ${ref} about: `, true),
          hotkey: "i",
          group: "work",
        });
      }
      break;
    }
    case "github_issue":
      if (!ref || terminal) break;
      actions.push(
        {
          id: "fix",
          label: "Fix",
          description: "Ask the agent to fix it and open a pull request",
          effect: ask(
            `Fix ${ref} by reproducing it, making the change with a test that covers it, and opening a pull request that closes the issue.`,
          ),
          hotkey: "f",
          group: "work",
        },
        {
          id: "close_issue",
          label: "Close issue",
          description: "Ask the agent to close it as completed",
          effect: ask(`Close ${ref} as completed.`),
          group: "work",
        },
      );
      break;
    case "folder":
    case "artifact":
    case "process":
    case "service":
    case "url":
    case "custom":
      if (ref) actions.push({
        id: "use_resource", label: "Add to message", description: "Reference this resource in the composer",
        effect: ask(ref + " ", true), group: "work",
      });
      break;
    case "sandbox":
      actions.push({
        id: "sleep_sandbox",
        label: "Checkpoint & sleep",
        description: "Save the workspace and stop paying for compute",
        effect: { kind: "sleep_sandbox" },
        group: "work",
      });
      break;
    default:
      break;
  }

  // Anything else that has failed (a check, a deployment, a preview) can be handed to the agent.
  if (resource.resolution === "failed" && !terminal && !actions.some((a) => a.id === "fix" || a.id === "resolve")) {
    actions.push({
      id: "fix",
      label: "Fix",
      description: "Ask the agent to find and fix what failed",
      effect: ask(composeIntentInstruction({ intentId: "fix_ci", resource }).text),
      hotkey: "f",
      group: "work",
    });
  }

  // A sandbox has no page of its own worth leaving the app for; everything else does.
  if (resource.type !== "sandbox") actions.push(viewAction(resource));
  return actions;
}

function manageActions(resource: ResourceAssociation): ResourceQuickAction[] {
  return [
    {
      id: "copy_link",
      label: "Copy link",
      description: "Copy the resource's address",
      effect: { kind: "copy_link" },
      hotkey: "c",
      group: "manage",
    },
    {
      id: "toggle_role",
      label: resource.role === "blocking" ? "Make informational" : "Require for settlement",
      description:
        resource.role === "blocking"
          ? "Stop this resource from holding the thread open"
          : "Keep the thread open until this resource is resolved",
      effect: { kind: "toggle_role" },
      hotkey: "r",
      group: "manage",
    },
    {
      id: "remove",
      label: "Remove from thread",
      description: "Detach this resource from the thread",
      effect: { kind: "remove" },
      danger: true,
      group: "manage",
    },
  ];
}

/** Every quick action for a resource, the ones that do its work first. */
export function resourceQuickActions(resource: ResourceAssociation): ResourceQuickAction[] {
  if (resource.metadata.credentialId) return resource.state === "revoked"
    ? manageActions(resource).filter(a => a.id === "remove") : [];
  return [...workActions(resource), ...manageActions(resource)];
}

export type ResourceAction = ResourceQuickAction | {
  readonly id: "inspect" | "update";
  readonly label: string;
  readonly description: string;
  readonly group: "manage";
  readonly danger?: boolean;
  readonly effect: { readonly kind: "inspect" | "update" };
};

/** Discovery always uses the current association. Provider hints are historical wire data. */
export function resourceActions(resource: ResourceAssociation): readonly ResourceAction[] {
  return [
    { id: "inspect", label: "Inspect", description: "Read this resource and its metadata", group: "manage", effect: { kind: "inspect" } },
    ...(!resource.metadata.credentialId ? [{ id: "update", label: "Update", description: "Change the name, subtitle or settlement role", group: "manage", effect: { kind: "update" } } as const] : []),
    ...resourceQuickActions(resource),
  ];
}

/** Rebuild instructions from current state so a stale action cannot authorize work. */
export function resolveResourceAction(resource: ResourceAssociation, id: ResourceQuickActionId): ResourceQuickAction;
export function resolveResourceAction(resource: ResourceAssociation, id: ResourceAction["id"]): ResourceAction;
export function resolveResourceAction(resource: ResourceAssociation, id: ResourceAction["id"]): ResourceAction {
  const action = resourceActions(resource).find(candidate => candidate.id === id);
  if (!action) throw new Error("Action unavailable for this resource");
  return action;
}
