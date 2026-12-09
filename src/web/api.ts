import type { SnoozeRuleInput } from "../domain/lifecycle.ts";
import type { ResourceRole } from "../domain/resources.ts";
import type { SandboxLifecycleSnapshot } from "../domain/sandbox.ts";
import type { MessageAttachment, ThreadSnapshot, ThreadSummary } from "../domain/thread.ts";
import type { ReasoningEffort, UserPreferences } from "../domain/types.ts";
import type {
  GitHubIssueSummary,
  GitHubPullRequestSummary,
  GitHubRepoSummary,
} from "../integrations/github/client.ts";
import type { SiwcFeatureStatus } from "../integrations/openai/siwc.ts";
import type { InspectionPayload } from "../worker/control-plane.ts";
import type { UserProfile, UserUsageReport } from "../worker/user-core.ts";

export interface MeResponse {
  readonly authenticated: boolean;
  readonly profile?: UserProfile;
  readonly allowLocalDevLogin: boolean;
  readonly emulatorMode?: boolean;
  readonly githubOAuthConfigured: boolean;
  readonly openaiSiwc: SiwcFeatureStatus;
}

export interface ThreadListResponse {
  readonly attention: ThreadSummary[];
  readonly working: ThreadSummary[];
  readonly snoozed: ThreadSummary[];
  readonly settled: ThreadSummary[];
  readonly total: number;
}

export interface SimulateWebhookParams {
  readonly eventName: "check_run" | "pull_request" | "pull_request_review" | "issues" | "release";
  readonly payload: Record<string, unknown>;
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({ error: res.statusText }))) as {
      error?: string | Record<string, unknown>;
    };
    const msg =
      typeof body.error === "string"
        ? body.error
        : body.error
          ? JSON.stringify(body.error)
          : `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export const api = {
  getMe: () => requestJson<MeResponse>("/api/me"),
  loginLocal: (login?: string, name?: string) =>
    requestJson<{ authenticated: true; profile: UserProfile }>("/auth/local", {
      method: "POST",
      body: JSON.stringify({ login, name }),
    }),
  logout: () => requestJson<{ ok: true }>("/auth/logout", { method: "POST" }),
  updateSettings: (patch: Partial<UserPreferences>) =>
    requestJson<{ profile: UserProfile }>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  saveOpenAiApiKey: (apiKey: string) =>
    requestJson<{ profile: UserProfile }>("/api/providers/openai/api-key", {
      method: "POST",
      body: JSON.stringify({ apiKey }),
    }),
  disconnectOpenAi: () =>
    requestJson<{ profile: UserProfile }>("/api/providers/openai", { method: "DELETE" }),
  getUsage: () => requestJson<UserUsageReport>("/api/usage"),

  listThreads: async (search?: string): Promise<ThreadListResponse> => {
    const raw = await requestJson<
      Partial<ThreadListResponse> & { ready?: ThreadSummary[] }
    >(search ? `/api/threads?q=${encodeURIComponent(search)}` : "/api/threads");
    const attention = (raw.attention ?? raw.ready ?? []).map((t) =>
      (t.section as string) === "ready" ? { ...t, section: "attention" as const } : t,
    );
    return {
      attention,
      working: raw.working ?? [],
      snoozed: raw.snoozed ?? [],
      settled: raw.settled ?? [],
      total: raw.total ?? attention.length + (raw.working?.length ?? 0) + (raw.snoozed?.length ?? 0) + (raw.settled?.length ?? 0),
    };
  },
  createThread: (params: {
    title?: string;
    initialMessage?: string;
    commandId?: string;
    model?: string;
    effort?: ReasoningEffort;
    attachments?: readonly MessageAttachment[];
  }) =>
    requestJson<{ thread: ThreadSnapshot }>("/api/threads", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  getThread: (threadId: string) =>
    requestJson<{ thread: ThreadSnapshot }>(`/api/threads/${encodeURIComponent(threadId)}`),
  sendMessage: (
    threadId: string,
    params: {
      commandId: string;
      text: string;
      model?: string;
      effort?: ReasoningEffort;
      mode?: "send" | "queue" | "steer";
      attachments?: readonly MessageAttachment[];
    },
  ) =>
    requestJson<{ snapshot: ThreadSnapshot; action: string; runId?: string; messageId: string }>(
      `/api/threads/${encodeURIComponent(threadId)}/messages`,
      { method: "POST", body: JSON.stringify(params) },
    ),
  interruptThread: (threadId: string) =>
    requestJson<{ thread: ThreadSnapshot }>(
      `/api/threads/${encodeURIComponent(threadId)}/interrupt`,
      { method: "POST" },
    ),
  resolveApproval: (threadId: string, approvalId: string, decision: "approved" | "denied") =>
    requestJson<{ thread: ThreadSnapshot }>(
      `/api/threads/${encodeURIComponent(threadId)}/approvals/${encodeURIComponent(approvalId)}`,
      { method: "POST", body: JSON.stringify({ decision }) },
    ),
  snoozeThread: (threadId: string, rule: SnoozeRuleInput) =>
    requestJson<{ thread: ThreadSnapshot }>(
      `/api/threads/${encodeURIComponent(threadId)}/snooze`,
      { method: "POST", body: JSON.stringify(rule) },
    ),
  unsnoozeThread: (threadId: string) =>
    requestJson<{ thread: ThreadSnapshot }>(
      `/api/threads/${encodeURIComponent(threadId)}/snooze`,
      { method: "DELETE" },
    ),
  settleThread: (threadId: string, acknowledgedObligations: readonly string[], note?: string) =>
    requestJson<{ thread: ThreadSnapshot }>(
      `/api/threads/${encodeURIComponent(threadId)}/settle`,
      { method: "POST", body: JSON.stringify({ acknowledgedObligations, note }) },
    ),
  reactivateThread: (threadId: string) =>
    requestJson<{ thread: ThreadSnapshot }>(
      `/api/threads/${encodeURIComponent(threadId)}/reactivate`,
      { method: "POST" },
    ),
  setResourceRole: (threadId: string, resourceId: string, role: ResourceRole) =>
    requestJson<{ thread: ThreadSnapshot }>(
      `/api/threads/${encodeURIComponent(threadId)}/resources/${encodeURIComponent(resourceId)}/role`,
      { method: "PATCH", body: JSON.stringify({ role }) },
    ),
  viewResourceSurface: (threadId: string, surface: string) =>
    requestJson<InspectionPayload>(
      `/api/threads/${encodeURIComponent(threadId)}/inspect/${encodeURIComponent(surface)}`,
    ),
  controlMockingbird: (
    threadId: string,
    payload:
      | { type: "reset" }
      | { type: "clock_advance"; value: string | number }
      | { type: "clock_freeze"; frozen: boolean }
      | { type: "clock_set"; value: string }
      | { type: "snapshot_export" }
      | { type: "inject_fault"; service: string; status: number; path?: string },
  ) =>
    requestJson<{ ok: true; detail?: unknown }>(
      `/api/threads/${encodeURIComponent(threadId)}/mockingbird`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  controlSandbox: (sandboxId: string, action: "wake" | "sleep" | "checkpoint" | "status") =>
    requestJson<{ sandbox: SandboxLifecycleSnapshot }>(
      `/api/sandboxes/${encodeURIComponent(sandboxId)}/${action}`,
      { method: "POST" },
    ),
  listGitHubRepos: () => requestJson<{ repos: GitHubRepoSummary[] }>("/api/github/repos"),
  listGitHubIssues: (owner: string, repo: string) =>
    requestJson<{ issues: GitHubIssueSummary[] }>(
      `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
    ),
  listGitHubPulls: (owner: string, repo: string) =>
    requestJson<{ pulls: GitHubPullRequestSummary[] }>(
      `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
    ),
  simulateWebhook: (params: SimulateWebhookParams) =>
    requestJson<{ ok: true; deliveredThreads?: number; summary?: string }>(
      "/api/emulator/webhook",
      {
        method: "POST",
        body: JSON.stringify(params),
      },
    ),
  connectMockGitHub: () =>
    requestJson<{ ok: true; profile?: UserProfile }>("/api/emulator/github/connect", {
      method: "POST",
    }),
};
