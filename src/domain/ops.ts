import { ResourceAssociationSchema, ResourceRemoveSchema, ResourceUpdateSchema } from "./resource-actions.ts";
import { ThreadManagementSchema } from "./thread-management.ts";
import { ModelManagementSchema } from "./model-management.ts";
import { z } from "zod";
import type { ExecutionTarget, MachineAccess } from "./compute.ts";

/**
 * The entire User ↔ Thread Durable Object protocol.
 *
 * Every operation is:
 *  - typed (zod),
 *  - idempotent by `opId` (the receiver records the outcome and replays it on duplicates),
 *  - delivered at-least-once from a durable outbox until acknowledged.
 *
 * There are no cross-object transactions. Each side commits its own SQLite transaction and the
 * `opId` ledger makes retries and duplicate delivery safe.
 */

const opId = z.string().min(1).max(128);

/** Thread → User operations (the User DO owns all relational application metadata). */
export const ThreadToUserOpSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("thread_manage"), opId, threadId: z.string(), request: ThreadManagementSchema,
  }),
  z.object({
    kind: z.literal("resource_update"), opId, threadId: z.string(), request: ResourceUpdateSchema,
  }),
  z.object({
    kind: z.literal("model_manage"),
    opId,
    threadId: z.string(),
    request: ModelManagementSchema,
  }),
  z.object({
    kind: z.literal("reserve_run"),
    opId,
    threadId: z.string(),
    runId: z.string(),
    /** Omitted when the thread's current selection should be used. */
    model: z.string().optional(),
    maxTokens: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal("report_state"),
    opId,
    threadId: z.string(),
    runId: z.string().nullable(),
    runStatus: z.enum(["queued", "running", "waiting_approval", "waiting_input", "completed", "failed", "cancelled"]),
    queuedCount: z.number().int().min(0),
    pendingApprovals: z.number().int().min(0),
    awaitingUserFeedback: z.boolean(),
    hasCompletedWork: z.boolean(),
    errorCode: z.string().nullable().optional(),
    errorMessage: z.string().nullable().optional(),
    providerFailureKind: z.enum(["auth", "rate_limit", "quota", "provider_error"]).nullable().optional(),
    /** Monotonic per-thread counter so reordered retries can never regress state. */
    stateSeq: z.number().int().min(0),
  }),
  z.object({
    kind: z.literal("settle_run"),
    opId,
    threadId: z.string(),
    runId: z.string(),
    inputTokens: z.number().int().min(0),
    cachedInputTokens: z.number().int().min(0),
    outputTokens: z.number().int().min(0),
    model: z.string().optional(),
    /** Token usage split by the model that served it, when a run fell back to another model. */
    usageByModel: z
      .array(
        z.object({
          model: z.string(),
          inputTokens: z.number().int().min(0),
          cachedInputTokens: z.number().int().min(0),
          outputTokens: z.number().int().min(0),
        }),
      )
      .max(8)
      .optional(),
    stepsExecuted: z.number().int().min(0).optional(),
    doRequests: z.number().int().min(0).optional(),
    doDurationGbSec: z.number().min(0).optional(),
    doSqliteRowsWritten: z.number().int().min(0).optional(),
    doSqliteRowsRead: z.number().int().min(0).optional(),
  }),
  z.object({
    kind: z.literal("report_infra_usage"),
    opId,
    threadId: z.string(),
    sandboxId: z.string().optional(),
    workerRequests: z.number().int().min(0).optional(),
    doRequests: z.number().int().min(0).optional(),
    doDurationGbSec: z.number().min(0).optional(),
    doSqliteRowsWritten: z.number().int().min(0).optional(),
    doSqliteRowsRead: z.number().int().min(0).optional(),
    r2ClassAOps: z.number().int().min(0).optional(),
    r2ClassBOps: z.number().int().min(0).optional(),
    r2StorageBytesDelta: z.number().int().optional(),
  }),
  z.object({ kind: z.literal("set_title"), opId, threadId: z.string(), title: z.string().min(1).max(200) }),
  z.object({
    kind: z.literal("associate_resource"),
    // Older deliveries only carried the destination thread.
    sourceThreadId: z.string().min(1).optional(),
    opId,
    threadId: z.string(),
    resource: ResourceAssociationSchema,
  }),
  z.object({
    kind: z.literal("remove_resource"),
    opId,
    threadId: z.string(),
    sourceThreadId: z.string().min(1).optional(),
    resourceId: ResourceRemoveSchema.shape.resourceId,
  }),
  z.object({
    kind: z.literal("create_child_thread"),
    opId,
    parentThreadId: z.string(),
    childThreadId: z.string(),
    title: z.string().min(1).max(200),
    prompt: z.string().min(1).max(20_000),
  }),
  z.object({
    kind: z.literal("send_to_thread"),
    opId,
    fromThreadId: z.string(),
    targetThreadId: z.string(),
    text: z.string().min(1).max(20_000),
    /** `child_thread` marks a sub-agent reporting its result back to the thread that spawned it. */
    origin: z.enum(["parent_thread", "child_thread"]).optional(),
  }),
  // Execution leases (fenced compute assignments).
  z.object({ kind: z.literal("acquire_lease"), opId, threadId: z.string() }),
  z.object({
    kind: z.literal("renew_lease"),
    opId,
    sandboxId: z.string(),
    generation: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal("commit_checkpoint"),
    opId,
    sandboxId: z.string(),
    generation: z.number().int().positive(),
    seq: z.number().int().positive(),
    manifestKey: z.string(),
    sizeBytes: z.number().int().min(0),
    arch: z.enum(["amd64", "arm64"]),
    /** R2 operations performed by this checkpoint, for metering. */
    uploadedBytes: z.number().int().min(0).default(0),
    uploadedObjects: z.number().int().min(0).default(0),
  }),
  z.object({
    kind: z.literal("release_lease"),
    opId,
    sandboxId: z.string(),
    generation: z.number().int().positive(),
    /** `unreachable`: the holder could not reach its compute; the machine is marked offline. */
    reason: z.enum(["idle", "completed", "unreachable"]).default("idle"),
  }),
  z.object({
    kind: z.literal("ack_fenced_environment"),
    opId,
    sandboxId: z.string(),
    generation: z.number().int().positive(),
  }),
]);

export type ThreadToUserOp = z.infer<typeof ThreadToUserOpSchema>;

export interface LeaseGrant {
  readonly status: "granted";
  readonly sandboxId: string;
  readonly generation: number;
  readonly target: ExecutionTarget;
  readonly access: MachineAccess | null;
  readonly expiresAtMs: number;
  /** Latest committed checkpoint to restore on fresh compute; null for a brand-new sandbox. */
  readonly checkpoint: { readonly manifestKey: string; readonly generation: number; readonly seq: number } | null;
  /** After this much idle time the holder should checkpoint and release (user preference). */
  readonly idleReleaseMs: number;
  /** Environments of expired, un-released leases that must be best-effort destroyed. */
  readonly fencedEnvironments: readonly { generation: number; target: ExecutionTarget; access: MachineAccess | null }[];
}

export interface OpDenied {
  readonly status: "denied";
  readonly code: string;
  readonly message: string;
}

export type ThreadToUserResult =
  | { readonly status: "ok"; readonly value?: Record<string, unknown> }
  | LeaseGrant
  | OpDenied;

export const LEGACY_CONVERSATION_TABLES = ["messages", "timeline_items", "runs", "queued_commands", "approvals"] as const;

/** User → Thread commands, delivered from the User DO's durable outbox. */
export const UserToThreadCommandSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("deliver_message"),
    opId,
    threadId: z.string(),
    messageId: z.string(),
    text: z.string().min(1).max(40_000),
    origin: z.enum(["automation", "parent_thread", "child_thread", "webhook"]),
    effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
    fromThreadId: z.string().optional(),
  }),
  z.object({ kind: z.literal("interrupt"), opId, threadId: z.string(), reason: z.string().max(200) }),
  z.object({
    kind: z.literal("lease_fenced"),
    opId,
    threadId: z.string(),
    sandboxId: z.string(),
    generation: z.number().int().positive(),
  }),
  /** One-time cutover: conversation rows that lived in the legacy single-DO layout move to their Thread DO. */
  z.object({
    kind: z.literal("import_legacy"),
    opId,
    threadId: z.string(),
    table: z.enum(LEGACY_CONVERSATION_TABLES),
    rows: z.array(z.record(z.string(), z.unknown())).max(500),
  }),
]);

export type UserToThreadCommand = z.infer<typeof UserToThreadCommandSchema>;

export const MAX_OUTBOX_ATTEMPTS = 12;

/** Exponential backoff with a ceiling, used by both outboxes. Deterministic for tests. */
export function outboxBackoffMs(attempts: number): number {
  return Math.min(5 * 60_000, 1_000 * 2 ** Math.min(attempts, 9));
}
