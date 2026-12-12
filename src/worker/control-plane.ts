import type { WorkspaceTarget, WorkspaceView } from "../compute/workspace-view.ts";
import type { WorkspaceTextFile } from "../compute/workspace-file.ts";
import type { ResourceAssociation } from "../domain/resources.ts";
import type { UploadRecord } from "../domain/uploads.ts";
import type { GitHubRepoSummary } from "../integrations/github/client.ts";
import type { ParsedWebhookEffect } from "../integrations/github/webhooks.ts";
import type { SyncPatch, SyncSnapshot } from "../sync/schema.ts";
import type { ModelEndpointView } from "../domain/model-endpoints.ts";
import type { ModelEndpointResult } from "./user-runtime.ts";
import type { UserProfile, UserUsageReport } from "./user-store.ts";

export type LocalWebhookSimulationKind =
  | "pr_merged"
  | "ci_passed"
  | "ci_failed"
  | "pr_review_requested"
  | "issue_reopened";

export interface LocalWebhookSimulationInput {
  readonly kind: LocalWebhookSimulationKind;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly sha?: string;
  readonly checkName?: string;
}

export interface LocalWebhookSimulationResult {
  readonly ok: boolean;
  readonly kind?: LocalWebhookSimulationKind;
  readonly eventName: string;
  readonly deliveryId: string;
  readonly deliveredThreads: number;
  readonly deduplicated: boolean;
  readonly automatedThreadId?: string;
  readonly summary?: string;
}

export type RequestAuthResult =
  | {
      readonly authenticated: true;
      readonly userId: string;
      readonly authMode: "clerk" | "local_dev";
      readonly login?: string;
      readonly name?: string | null;
      readonly avatarUrl?: string | null;
      readonly githubConnected?: boolean;
      readonly githubLogin?: string | null;
      readonly approvedScopes?: readonly string[];
      readonly missingGitHubScopes?: readonly string[];
      readonly githubAuthError?: string | null;
    }
  | {
      readonly authenticated: false;
      readonly reason?: string;
    };

export type SyncPullResult =
  | { readonly mode: "patches"; readonly currentRev: number; readonly patches: SyncPatch[] }
  | { readonly mode: "snapshot"; readonly snapshot: SyncSnapshot };

export interface MutationOutcome {
  readonly deduplicated: boolean;
  readonly patch: SyncPatch | null;
  readonly result: Record<string, unknown>;
}

export interface MachineProbeView {
  readonly ok: boolean;
  readonly reason?: string;
}

export interface PreviewTarget {
  /** Forwards one HTTP request or WebSocket upgrade to the port inside the sandbox's current compute. */
  fetch(port: number, request: Request): Promise<Response>;
}

/**
 * The Worker's seam to the two kinds of Durable Object (and, locally, to in-process equivalents).
 * Routing by sync source lives here: user-source reads/writes go to the User DO, thread-source
 * reads/writes go to that thread's own Durable Object.
 */
export interface StarlingControlPlane {
  sheetAction(userId:string, input:import("../domain/sheets.ts").SheetRequest):Promise<import("../domain/sheets.ts").SheetResult>;
  readonly appOrigin: string;
  /** Extra trusted browser origins (CSRF + Clerk authorized parties), e.g. workers.dev. */
  readonly additionalOrigins?: readonly string[];
  readonly previewOrigin: string;
  readonly workersAiModel: string;
  /** Names of machine settings this deployment lacks (empty = ready); absent where not applicable (local host). */
  readonly machinesMissingSettings?: readonly string[];
  readonly previewSigningSecret: string;
  readonly githubWebhookSecret: string;
  readonly clerkPublishableKey: string | null;
  readonly clerkSecretKey: string | null;
  readonly allowLocalDevLogin: boolean;
  readonly emulatorMode?: boolean;

  authenticateRequest(request: Request): Promise<RequestAuthResult>;

  ensureUser(params: {
    userId: string;
    login: string;
    name?: string | null;
    avatarUrl?: string | null;
    githubConnected?: boolean;
    githubLogin?: string | null;
  }): Promise<UserProfile>;
  getUserProfile(userId: string): Promise<UserProfile>;
  getUsage(userId: string): Promise<UserUsageReport>;

  // ---- Sync: one protocol, independent revisions per source ----
  getUserSnapshot(userId: string): Promise<SyncSnapshot>;
  pullUserSince(userId: string, sinceRev: number): Promise<SyncPullResult>;
  connectUserSocket(userId: string, request: Request): Promise<Response>;

  getThreadSnapshot(userId: string, threadId: string): Promise<SyncSnapshot>;
  pullThreadSince(userId: string, threadId: string, sinceRev: number): Promise<SyncPullResult>;
  connectThreadSocket(userId: string, threadId: string, request: Request): Promise<Response>;

  /** Routes to the owning object by the mutation's declared source. */
  executeSyncMutation(params: {
    userId: string;
    mutationId: string;
    name: string;
    input: unknown;
  }): Promise<MutationOutcome>;

  // ---- Compute (Settings → Compute) ----
  beginMachineEnrollment(userId: string, name: string): Promise<{ machineId: string; command: string; expiresAtMs: number }>;
  verifyMachine(userId: string, machineId: string): Promise<MachineProbeView>;
  revokeMachine(userId: string, machineId: string): Promise<{ ok: true; infraCleanup: "complete" | "incomplete" }>;
  /** Unauthenticated `/enroll/:token`: returns the compose file once, or null. */
  enrollMachine(userId: string, tokenHash: string): Promise<string | null>;
  sleepSandbox(userId: string, threadId: string): Promise<{ released: boolean }>;

  // ---- Previews ----
  /** The logical sandbox of a thread the user owns, or null when the thread never needed one. */
  getThreadSandboxId(userId: string, threadId: string): Promise<string | null>;
  /** Resolves a logical sandbox to its current compute assignment; null when nothing is executing. */
  resolvePreview(userId: string, sandboxId: string): Promise<PreviewTarget | null>;

  // ---- Model endpoints (Settings → Models): API keys go in, never come back out ----
  listModelEndpoints(userId: string): Promise<ModelEndpointView[]>;
  discoverModelEndpointModels(
    userId: string,
    input: unknown,
  ): Promise<ModelEndpointResult<{ baseUrl: string; models: string[]; listed: boolean; message?: string }>>;
  createModelEndpoint(userId: string, input: unknown): Promise<ModelEndpointResult<{ endpoint: ModelEndpointView }>>;
  updateModelEndpoint(userId: string, endpointId: string, input: unknown): Promise<ModelEndpointResult<{ endpoint: ModelEndpointView }>>;
  testModelEndpoint(
    userId: string,
    endpointId: string,
    input: unknown,
  ): Promise<ModelEndpointResult<{ check: { status: "ok" | "warning" | "failed"; message: string } }>>;
  deleteModelEndpoint(userId: string, endpointId: string): Promise<ModelEndpointResult<{ deleted: true }>>;

  // ---- External automation ----
  createAutomationCredential(userId: string, label: string): Promise<{ id: string; secret: string }>;
  listAutomationCredentials(userId: string): Promise<{ id: string; label: string; createdAtMs: number; revoked: boolean }[]>;
  revokeAutomationCredential(userId: string, id: string): Promise<void>;
  verifyAutomationSecret(userId: string, secret: string): Promise<boolean>;
  createAutomatedThread(
    userId: string,
    params: { opId: string; title: string; prompt: string },
  ): Promise<{ threadId: string }>;

  // ---- Uploads: files dropped into the chat input, in R2 under the user's own tenant prefix ----
  saveUpload(
    userId: string,
    params: { readonly name: string; readonly contentType?: string; readonly body: ArrayBuffer },
  ): Promise<UploadRecord>;
  /** Null when the upload does not exist for this user. */
  readUpload(userId: string, uploadId: string): Promise<{ readonly record: UploadRecord; readonly body: ArrayBuffer } | null>;

  // ---- Resources, GitHub ----
  /** Read an attached file from an existing assignment; null when the workspace is asleep. */
  inspectThreadWorkspace(userId: string, threadId: string, target: WorkspaceTarget): Promise<WorkspaceView | null>;
  readThreadFile(userId: string, threadId: string, path: string): Promise<WorkspaceTextFile | null>;
  getThreadResource(userId: string, threadId: string, resourceId: string): Promise<ResourceAssociation | null>;

  handleGitHubWebhook(params: {
    deliveryId: string;
    eventName: string;
    effect: ParsedWebhookEffect;
    rawPayload: Record<string, unknown>;
    targetUserId?: string | null;
  }): Promise<{ deliveredThreads: number; deduplicated: boolean; automatedThreadId?: string }>;

  listGitHubRepos(userId: string): Promise<{
    readonly repos: readonly GitHubRepoSummary[];
    readonly authError?: string | null;
  }>;

  simulateLocalWebhook?(userId: string, input: LocalWebhookSimulationInput): Promise<LocalWebhookSimulationResult>;
  simulateRawWebhook?(
    userId: string,
    input: {
      readonly eventName: "check_run" | "pull_request" | "pull_request_review" | "issues" | "release";
      readonly payload: Record<string, unknown>;
    },
  ): Promise<LocalWebhookSimulationResult>;
}
