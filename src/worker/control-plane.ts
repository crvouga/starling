import type { SandboxLifecycleSnapshot } from "../domain/sandbox.ts";
import type { ThreadSnapshot } from "../domain/thread.ts";
import type { GitHubRepoSummary } from "../integrations/github/client.ts";
import type { ParsedWebhookEffect } from "../integrations/github/webhooks.ts";
import type { SyncMutationName } from "../sync/mutations.ts";
import type { SyncPatch, SyncSnapshot } from "../sync/schema.ts";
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

/**
 * Minimal control-plane port backed by:
 * 1. Authoritative Cloudflare UserDO + SandboxDO + Workers AI + Clerk (`src/worker/index.ts`)
 * 2. Local SQLite + Emulator runtime (`scripts/dev-server.ts`)
 */
export interface StarlingControlPlane {
  readonly appOrigin: string;
  /** Extra trusted browser origins (CSRF + Clerk authorized parties), e.g. workers.dev. */
  readonly additionalOrigins?: readonly string[];
  readonly previewOrigin: string;
  readonly workersAiModel: string;
  readonly previewSigningSecret: string;
  readonly githubWebhookSecret: string;
  readonly clerkPublishableKey: string | null;
  readonly clerkSecretKey: string | null;
  readonly allowLocalDevLogin: boolean;
  readonly emulatorMode?: boolean;

  /**
   * Authenticates an incoming HTTP or WebSocket request before any Durable Object access.
   * Uses Clerk (`@clerk/backend`) in production; allows local dev cookie fallback only when
   * `allowLocalDevLogin === true` and Clerk is not configured.
   */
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

  // ---- Single SQLite-to-SQLite Sync Protocol ----
  getSyncSnapshot(userId: string): Promise<SyncSnapshot>;
  pullSyncSince(
    userId: string,
    sinceRev: number,
  ): Promise<
    | { readonly mode: "patches"; readonly currentRev: number; readonly patches: SyncPatch[] }
    | { readonly mode: "snapshot"; readonly snapshot: SyncSnapshot }
  >;
  executeSyncMutation(params: {
    userId: string;
    mutationId: string;
    name: SyncMutationName;
    input: unknown;
    clientNowMs?: number;
  }): Promise<{
    deduplicated: boolean;
    patch: SyncPatch | null;
    result: Record<string, unknown>;
  }>;
  connectSyncWebSocket?(userId: string, request: Request): Promise<Response>;

  // ---- Standalone Resource Tab / External Integrations ----
  getThread(userId: string, threadId: string): Promise<ThreadSnapshot | null>;
  readStandaloneResource?(
    userId: string,
    threadId: string,
    resourceId: string,
  ): Promise<
    | { kind: "redirect"; url: string }
    | { kind: "page"; title: string; subtitle: string; content: string }
    | null
  >;

  controlEmulator(
    userId: string,
    threadId: string,
    action:
      | { type: "reset" }
      | { type: "clock_advance"; value: string | number }
      | { type: "clock_freeze"; frozen: boolean }
      | { type: "clock_set"; value: string }
      | { type: "snapshot_export" }
      | { type: "inject_fault"; service: string; status: number; path?: string },
  ): Promise<{ ok: true; detail?: unknown }>;

  controlSandbox(
    userId: string,
    sandboxId: string,
    action: "wake" | "sleep" | "checkpoint" | "status",
  ): Promise<SandboxLifecycleSnapshot>;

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

  proxyPreviewRequest?(
    sandboxId: string,
    port: number,
    request: Request,
  ): Promise<Response>;

  simulateLocalWebhook?(
    userId: string,
    input: LocalWebhookSimulationInput,
  ): Promise<LocalWebhookSimulationResult>;

  simulateRawWebhook?(
    userId: string,
    input: {
      readonly eventName: "check_run" | "pull_request" | "pull_request_review" | "issues" | "release";
      readonly payload: Record<string, unknown>;
    },
  ): Promise<LocalWebhookSimulationResult>;
}
