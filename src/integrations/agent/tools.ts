import { ThreadManagementSchema, ResourceUpdateSchema } from "../../domain/thread-management.ts";
import { ModelManagementSchema } from "../../domain/model-management.ts";
import { SwarmSchema } from "../../domain/delegation.ts";
import { z } from "zod";
import type { ResourceType } from "../../domain/resources.ts";
import { assertTenantOwnsResource } from "../../domain/security.ts";

/**
 * Minimal, orthogonal, strongly typed Agent tool surface.
 *
 * Architectural invariant:
 * - Build primitives, not workflows.
 * - Tools cover 5 fundamental capabilities: Execution, Threads, Resources, GitHub, Emulator.
 * - No workflow-specific wrapper tools (e.g., no `configurePostgresForReactApplication`).
 * - Every tool call is validated by Zod and explicitly authorized before execution.
 */

export type AgentToolCategory =
  | "execution"
  | "threads"
  | "resources"
  | "github"
  | "mockingbird"
  | "emulator";

export const ASSOCIABLE_RESOURCE_TYPES = [
  "github_repo",
  "github_branch",
  "github_pr",
  "github_issue",
  "github_check",
  "github_release",
  "agent_session",
  "sandbox",
  "preview",
  "mockingbird_fleet",
  "folder",
  "process",
  "service",
  "custom",
  "artifact",
  "url",
] as const satisfies readonly ResourceType[];

export interface AgentToolContext {
  readonly actorUserId: string;
  readonly threadId: string;
  readonly threadOwnerUserId: string;
}

export interface AgentToolDefinition<TSchema extends z.ZodType = z.ZodType> {
  readonly name: string;
  readonly category: AgentToolCategory;
  readonly description: string;
  readonly requiresApproval?: boolean;
  readonly inputSchema: TSchema;
}

export const AGENT_TOOL_DEFINITIONS = {
  // --- Execution ---
  exec_command: {
    name: "exec_command",
    category: "execution",
    description: "Execute a command inside a workspace sandbox.",
    requiresApproval: true,
    inputSchema: z.object({
      sandboxId: z.string().min(1).optional(),
      argv: z.array(z.string().min(1)).min(1),
      cwd: z.string().default("/workspace"),
      timeoutMs: z.number().int().min(1_000).max(600_000).default(60_000),
    }),
  },
  process_start: {
    name: "process_start",
    category: "execution",
    description: "Start a supervised background process inside a sandbox. Declaring a port attaches a preview resource that opens with a fresh signed URL. Use letters, digits, dots, underscores, or hyphens in the process name.",
    inputSchema: z.object({
      sandboxId: z.string().min(1).optional(),
      name: z.string().min(1).max(64),
      command: z.string().min(1),
      cwd: z.string().default("/workspace"),
      port: z.number().int().min(1024).max(65535).optional(),
    }),
  },
  process_stop: {
    name: "process_stop",
    category: "execution",
    description: "Stop a supervised background process inside a sandbox.",
    inputSchema: z.object({
      sandboxId: z.string().min(1).optional(),
      name: z.string().min(1).max(64),
    }),
  },
  process_logs: {
    name: "process_logs",
    category: "execution",
    description: "Inspect recent log lines from a sandbox process.",
    inputSchema: z.object({
      sandboxId: z.string().min(1).optional(),
      name: z.string().min(1).max(64),
      tailLines: z.number().int().min(1).max(2000).default(200),
    }),
  },
  fs_read: {
    name: "fs_read",
    category: "execution",
    description: "Read up to 256 KiB of UTF-8 text. Use exec_command to inspect binary formats and publish_file to deliver files.",
    inputSchema: z.object({
      sandboxId: z.string().min(1).optional(),
      path: z.string().min(1),
    }),
  },
  fs_write: {
    name: "fs_write",
    category: "execution",
    description: "Write a file into a sandbox workspace.",
    requiresApproval: true,
    inputSchema: z.object({
      sandboxId: z.string().min(1).optional(),
      path: z.string().min(1),
      content: z.string(),
    }),
  },
  upload_to_sandbox: {
    name: "upload_to_sandbox",
    category: "execution",
    description:
      "Copy a file the user dropped into the chat (an `@upload:<id>/<name>` mention in their message) into the sandbox workspace so you can read or use it. Only the current user's own uploads can be copied. Returns the path it was written to (default /workspace/uploads/<name>).",
    inputSchema: z.object({
      sandboxId: z.string().min(1).optional(),
      uploadId: z.string().regex(/^upl_[a-f0-9]{24}$/),
      path: z.string().min(1).optional(),
    }),
  },
  publish_file: {
    name: "publish_file",
    category: "execution",
    description:
      "Save an existing file under /workspace (including binary formats, up to 25 MB) as a persistent, downloadable resource for this thread's owner. Returns the download URL and file metadata. Defaults to the source filename.",
    inputSchema: z.object({
      path: z.string().min(1),
      name: z.string().trim().min(1).optional(),
      contentType: z.string().trim().min(1).optional(),
    }),
  },
  sandbox_provision: {
    name: "sandbox_provision",
    category: "execution",
    description: "Lazily provision or restore an isolated sandbox for execution.",
    inputSchema: z.object({
      sandboxId: z.string().min(1).optional(),
      checkpointId: z.string().min(1).optional(),
    }),
  },

  // --- Threads ---
  thread_manage: {
    name: "thread_manage",
    category: "threads",
    description: "List threads or trash (50 per page, offset). Create a standalone thread with title, then use thread_send to start work. Supply targetThreadId to rename with title, move under parentThreadId (null for root, leaves swarm), delete an idle leaf to trash or restore it.",
    inputSchema: ThreadManagementSchema,
  },
  resource_update: {
    name: "resource_update",
    category: "resources",
    description: "Edit a resource label, subtitle or blocking role without replacing the resource or its metadata.",
    inputSchema: ResourceUpdateSchema,
  },
  model_manage: {
    name: "model_manage",
    category: "threads",
    description: "List Workers AI models, user presets and current selection. Create a preset with name, model ID and optional effort (default medium), update by name, or delete by name. Select by preset name or model ID with optional effort for future runs in this thread or targetThreadId. Selection copies settings, so editing or deleting a preset leaves threads unchanged.",
    inputSchema: ModelManagementSchema,
  },
  swarm_create: {
    name: "swarm_create",
    category: "threads",
    description:
      "Launch a named swarm of 2–8 independent child threads. Give each task a title and self-contained instruction. Returns the swarm ID and child thread IDs immediately. Each child reports its result back separately.",
    inputSchema: SwarmSchema,
  },
  thread_create_child: {
    name: "thread_create_child",
    category: "threads",
    description:
      "Spawn a sub-agent in a child thread to do an independent body of work. Returns immediately; the sub-agent's result is delivered back to this thread as a <sub_agent_result> message when it finishes.",
    inputSchema: z.object({
      title: z.string().min(1).max(120),
      instruction: z.string().min(1).max(20_000),
    }),
  },
  thread_send: {
    name: "thread_send",
    category: "threads",
    description: "Send a follow-up instruction to an owned thread.",
    inputSchema: z.object({
      targetThreadId: z.string().min(1),
      instruction: z.string().min(1).max(20_000),
    }),
  },
  thread_status: {
    name: "thread_status",
    category: "threads",
    description: "Read owned thread details. Set includeMessages for up to 20 recent messages, offset counts back from newest.",
    inputSchema: z.object({
      targetThreadId: z.string().min(1),
      includeMessages: z.boolean().optional(),
      offset: z.number().int().min(0).optional(),
    }),
  },

  // --- Resources ---
  resource_associate: {
    name: "resource_associate",
    category: "resources",
    description: "Associate a typed, observable resource with the current thread or an owned targetThreadId. Use publish_file to deliver generated files. For folder, process or service use the workspace path, process name or service name as displayName. Use custom for other resources, with a descriptive subtitle and optional URL.",
    inputSchema: z.object({
      targetThreadId: z.string().min(1).max(128).optional(),
      id: z.string().min(1),
      type: z.enum(ASSOCIABLE_RESOURCE_TYPES),
      displayName: z.string().min(1),
      subtitle: z.string().default(""),
      state: z.string().min(1),
      role: z.enum(["blocking", "informational"]).default("informational"),
      url: z.string().optional(),
    }),
  },
  resource_inspect: {
    name: "resource_inspect",
    category: "resources",
    description: "List this thread's resources, or supply resourceId to inspect one resource's metadata, including artifactKey for uploads.",
    inputSchema: z.object({
      resourceId: z.string().min(1).optional(),
      targetThreadId: z.string().min(1).optional(),
    }),
  },
  resource_remove: {
    name: "resource_remove",
    category: "resources",
    description: "Detach a resource from this thread or an owned targetThreadId. The underlying file or service is preserved.",
    inputSchema: z.object({
      targetThreadId: z.string().min(1).max(128).optional(),
      resourceId: z.string().min(1),
    }),
  },

  // --- GitHub ---
  github_repos: {
    name: "github_repos",
    category: "github",
    description: "Discover GitHub repositories authorized for the current user.",
    inputSchema: z.object({
      perPage: z.number().int().min(1).max(100).default(30),
    }),
  },
  github_clone: {
    name: "github_clone",
    category: "github",
    description:
      "Clone an authorized GitHub repository into the sandbox. The control plane fetches the source; no credentials ever enter the sandbox.",
    inputSchema: z.object({
      sandboxId: z.string().min(1).optional(),
      owner: z.string().min(1),
      repo: z.string().min(1),
      branch: z.string().optional(),
      targetDir: z.string().optional(),
    }),
  },
  github_push: {
    name: "github_push",
    category: "github",
    description:
      "Commit every change made in a cloned repository (edited, new and deleted files) to a branch on GitHub in one commit, creating the branch if needed. Use a new branch name for new work, not the default branch. Call it again with the same branch to add more commits. The control plane performs the push; no credentials exist in the sandbox.",
    inputSchema: z.object({
      owner: z.string().min(1),
      repo: z.string().min(1),
      branch: z.string().min(1).max(200),
      message: z.string().min(1).max(500),
      repoDir: z.string().optional(),
    }),
  },
  github_inspect: {
    name: "github_inspect",
    category: "github",
    description: "Inspect an issue, pull request, or CI checks in an authorized GitHub repository.",
    inputSchema: z.object({
      owner: z.string().min(1),
      repo: z.string().min(1),
      kind: z.enum(["issue", "pull_request", "checks"]),
      numberOrRef: z.union([z.number().int().positive(), z.string().min(1)]),
    }),
  },
  github_pr_create: {
    name: "github_pr_create",
    category: "github",
    description: "Create a GitHub pull request and associate it with the thread.",
    requiresApproval: true,
    inputSchema: z.object({
      owner: z.string().min(1),
      repo: z.string().min(1),
      title: z.string().min(1).max(200),
      body: z.string(),
      /** The branch with your changes (as pushed with github_push). */
      head: z.string().min(1),
      /** The branch to merge into; the repository's default branch when omitted. */
      base: z.string().min(1).optional(),
      draft: z.boolean().default(false),
    }),
  },
  github_pr_merge: {
    name: "github_pr_merge",
    category: "github",
    description:
      "Merge a pull request. GitHub applies the repository's branch protection: when it will not merge yet, the reason is returned and nothing is bypassed. With `auto`, GitHub merges it on its own once its checks and reviews pass.",
    requiresApproval: true,
    inputSchema: z.object({
      owner: z.string().min(1),
      repo: z.string().min(1),
      pullNumber: z.number().int().positive(),
      method: z.enum(["squash", "merge", "rebase"]).default("squash"),
      auto: z.boolean().default(false),
    }),
  },
  github_repo_create: {
    name: "github_repo_create",
    category: "github",
    description:
      "Create a new GitHub repository under the authenticated user or an authorized organization.",
    requiresApproval: true,
    inputSchema: z.object({
      name: z.string().min(1).max(100),
      description: z.string().max(350).optional(),
      private: z.boolean().default(true),
      org: z.string().min(1).optional(),
      autoInit: z.boolean().default(true),
    }),
  },
  github_branch_create: {
    name: "github_branch_create",
    category: "github",
    description: "Create a Git branch reference in an authorized GitHub repository.",
    inputSchema: z.object({
      owner: z.string().min(1),
      repo: z.string().min(1),
      branch: z.string().min(1).max(255),
      fromSha: z.string().regex(/^[0-9a-fA-F]{40}$/),
    }),
  },
  github_issue_manage: {
    name: "github_issue_manage",
    category: "github",
    description:
      "Create, comment on, close, or reopen an issue in an authorized GitHub repository.",
    inputSchema: z
      .object({
        owner: z.string().min(1),
        repo: z.string().min(1),
        action: z.enum(["create", "comment", "close", "reopen"]),
        issueNumber: z.number().int().positive().optional(),
        title: z.string().min(1).max(256).optional(),
        body: z.string().max(65_536).optional(),
        labels: z.array(z.string().min(1)).max(20).optional(),
        stateReason: z.enum(["completed", "not_planned", "reopened"]).optional(),
      })
      .superRefine((val, ctx) => {
        if (val.action === "create" && !val.title?.trim()) {
          ctx.addIssue({
            code: "custom",
            path: ["title"],
            message: "title is required when action is 'create'",
          });
        }
        if (val.action !== "create" && val.issueNumber === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["issueNumber"],
            message: `issueNumber is required when action is '${val.action}'`,
          });
        }
        if (val.action === "comment" && !val.body?.trim()) {
          ctx.addIssue({
            code: "custom",
            path: ["body"],
            message: "body is required when action is 'comment'",
          });
        }
      }),
  },
  github_workflow_runs: {
    name: "github_workflow_runs",
    category: "github",
    description: "Inspect recent GitHub Actions workflow runs for an authorized repository.",
    inputSchema: z.object({
      owner: z.string().min(1),
      repo: z.string().min(1),
      branch: z.string().min(1).optional(),
      perPage: z.number().int().min(1).max(100).default(20),
    }),
  },
  github_webhooks: {
    name: "github_webhooks",
    category: "github",
    description:
      "List repository webhooks or ensure a webhook subscription with graceful fallback to bounded reconciliation.",
    inputSchema: z
      .object({
        owner: z.string().min(1),
        repo: z.string().min(1),
        action: z.enum(["list", "ensure"]),
        callbackUrl: z.string().url().optional(),
        events: z.array(z.string().min(1)).max(30).optional(),
      })
      .superRefine((val, ctx) => {
        if (val.action === "ensure" && !val.callbackUrl) {
          ctx.addIssue({
            code: "custom",
            path: ["callbackUrl"],
            message: "callbackUrl is required when action is 'ensure'",
          });
        }
      }),
  },
  github_deployments: {
    name: "github_deployments",
    category: "github",
    description: "Inspect GitHub deployments and releases for an authorized repository.",
    inputSchema: z.object({
      owner: z.string().min(1),
      repo: z.string().min(1),
      kind: z.enum(["deployments", "releases", "both"]).default("both"),
      perPage: z.number().int().min(1).max(100).default(20),
    }),
  },

  // --- Emulator (Mockingbird) ---
  mockingbird_discover: {
    name: "mockingbird_discover",
    category: "mockingbird",
    description:
      "Check which emulator services are running in the current workspace.",
    inputSchema: z.object({
      sandboxId: z.string().min(1).optional(),
    }),
  },
  mockingbird_fleet_control: {
    name: "mockingbird_fleet_control",
    category: "mockingbird",
    description:
      "Start or stop the local emulator fleet configured in mockingbird.json. Export or import its snapshot at /workspace/emulator-snapshot.json.",
    inputSchema: z.object({
      sandboxId: z.string().min(1).optional(),
      operation: z.enum(["start", "stop", "export_archive", "import_archive"]),
    }),
  },
} as const satisfies Record<string, AgentToolDefinition>;

export type AgentToolName = keyof typeof AGENT_TOOL_DEFINITIONS;

export type AgentToolHandlerMap = {
  [K in AgentToolName]?: (
    input: z.infer<(typeof AGENT_TOOL_DEFINITIONS)[K]["inputSchema"]>,
    ctx: AgentToolContext,
  ) => Promise<unknown>;
};

export class AgentToolRegistry {
  readonly #handlers: AgentToolHandlerMap;

  constructor(handlers: AgentToolHandlerMap) {
    this.#handlers = handlers;
  }

  listDefinitions(): readonly AgentToolDefinition[] {
    return Object.values(AGENT_TOOL_DEFINITIONS);
  }

  listDefinitionsByCategory(category: AgentToolCategory): readonly AgentToolDefinition[] {
    const isEmulatorAlias = category === "emulator" || category === "mockingbird";
    return this.listDefinitions().filter((def) =>
      isEmulatorAlias
        ? def.category === "mockingbird" || def.category === "emulator"
        : def.category === category,
    );
  }

  async invoke<K extends AgentToolName>(
    name: K,
    rawInput: unknown,
    ctx: AgentToolContext,
  ): Promise<unknown> {
    assertTenantOwnsResource(ctx.actorUserId, ctx.threadOwnerUserId, `thread ${ctx.threadId}`);
    const def = AGENT_TOOL_DEFINITIONS[name];
    if (!def) {
      throw new Error(`Unknown agent tool '${String(name)}'`);
    }
    const parsed = def.inputSchema.parse(rawInput);
    const handler = this.#handlers[name];
    if (!handler) {
      throw new Error(`Tool '${name}' is not bound in this runtime`);
    }
    return handler(parsed as never, ctx);
  }
}
