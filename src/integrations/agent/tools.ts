import { z } from "zod";
import { assertTenantOwnsResource } from "../../domain/security.ts";

/**
 * Minimal, orthogonal, strongly typed Agent tool surface.
 *
 * Architectural invariant:
 * - Build primitives, not workflows.
 * - Tools cover 5 fundamental capabilities: Execution, Threads, Resources, GitHub, Mockingbird.
 * - No workflow-specific wrapper tools (e.g., no `configurePostgresForReactApplication`).
 * - Every tool call is validated by Zod and explicitly authorized before execution.
 */

export type AgentToolCategory =
  | "execution"
  | "threads"
  | "resources"
  | "github"
  | "mockingbird";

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
      sandboxId: z.string().min(1),
      argv: z.array(z.string().min(1)).min(1),
      cwd: z.string().default("/workspace"),
      timeoutMs: z.number().int().min(1_000).max(600_000).default(60_000),
    }),
  },
  process_start: {
    name: "process_start",
    category: "execution",
    description: "Start a supervised background process inside a sandbox.",
    inputSchema: z.object({
      sandboxId: z.string().min(1),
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
      sandboxId: z.string().min(1),
      name: z.string().min(1).max(64),
    }),
  },
  process_logs: {
    name: "process_logs",
    category: "execution",
    description: "Inspect recent log lines from a sandbox process.",
    inputSchema: z.object({
      sandboxId: z.string().min(1),
      name: z.string().min(1).max(64),
      tailLines: z.number().int().min(1).max(2000).default(200),
    }),
  },
  fs_read: {
    name: "fs_read",
    category: "execution",
    description: "Read a file from a sandbox workspace.",
    inputSchema: z.object({
      sandboxId: z.string().min(1),
      path: z.string().min(1),
    }),
  },
  fs_write: {
    name: "fs_write",
    category: "execution",
    description: "Write a file into a sandbox workspace.",
    requiresApproval: true,
    inputSchema: z.object({
      sandboxId: z.string().min(1),
      path: z.string().min(1),
      content: z.string(),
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
  thread_create_child: {
    name: "thread_create_child",
    category: "threads",
    description: "Create a child thread to delegate an independent body of work.",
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
    description: "Read the authoritative lifecycle status and unresolved obligations of a thread.",
    inputSchema: z.object({
      targetThreadId: z.string().min(1),
    }),
  },

  // --- Resources ---
  resource_associate: {
    name: "resource_associate",
    category: "resources",
    description: "Associate a typed, observable resource with the current thread.",
    inputSchema: z.object({
      id: z.string().min(1),
      type: z.enum([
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
        "artifact",
      ]),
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
    description: "Inspect a resource attached to the thread.",
    inputSchema: z.object({
      resourceId: z.string().min(1),
    }),
  },
  resource_remove: {
    name: "resource_remove",
    category: "resources",
    description: "Remove a resource association from the thread.",
    inputSchema: z.object({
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
    description: "Clone an authorized GitHub repository into a sandbox without persisting credentials on disk.",
    inputSchema: z.object({
      sandboxId: z.string().min(1),
      owner: z.string().min(1),
      repo: z.string().min(1),
      branch: z.string().optional(),
      targetDir: z.string().optional(),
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
      head: z.string().min(1),
      base: z.string().default("main"),
      draft: z.boolean().default(false),
    }),
  },

  // --- Mockingbird ---
  mockingbird_discover: {
    name: "mockingbird_discover",
    category: "mockingbird",
    description: "Discover supported Mockingbird services and fleet capability contract.",
    inputSchema: z.object({
      sandboxId: z.string().min(1),
    }),
  },
  mockingbird_fleet_control: {
    name: "mockingbird_fleet_control",
    category: "mockingbird",
    description: "Start, stop, reset, snapshot, restore, or adjust virtual clock/faults on a Mockingbird fleet.",
    inputSchema: z.object({
      sandboxId: z.string().min(1),
      operation: z.enum([
        "start",
        "stop",
        "reset",
        "export_archive",
        "import_archive",
        "clock_advance",
        "clock_freeze",
        "inject_fault",
        "inspect_state",
        "list_notifications",
      ]),
      params: z.record(z.string(), z.unknown()).default({}),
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
