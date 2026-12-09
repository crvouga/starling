import type { SandboxLifecycleSnapshot } from "../domain/sandbox.ts";
import type { GitHubRepoSummary } from "../integrations/github/client.ts";
import type {
  LocalWebhookSimulationInput,
  LocalWebhookSimulationResult,
} from "../worker/control-plane.ts";
import type { UserProfile, UserUsageReport } from "../worker/user-store.ts";

export interface MeResponse {
  readonly authenticated: boolean;
  readonly profile?: UserProfile;
  readonly workersAiModel?: string;
  readonly authMode: "clerk" | "local_dev" | "unconfigured";
  readonly authError?: string | null;
  readonly clerkPublishableKey?: string | null;
  readonly allowLocalDevLogin: boolean;
  readonly emulatorMode?: boolean;
  readonly githubOAuthScopes?: readonly string[];
  readonly missingGitHubScopes?: readonly string[];
  readonly githubAuthError?: string | null;
}

let authTokenProvider: (() => Promise<string | null>) | null = null;

export function setAuthTokenProvider(provider: (() => Promise<string | null>) | null): void {
  authTokenProvider = provider;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };
  if (authTokenProvider && !headers.authorization && !headers.Authorization) {
    const token = await authTokenProvider().catch(() => null);
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }
  }
  const res = await fetch(url, {
    credentials: "same-origin",
    ...init,
    headers,
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : {};
  if (!res.ok) {
    const errMsg =
      typeof data === "object" && data && "error" in data
        ? String((data as { error: unknown }).error)
        : `Request failed (${res.status})`;
    throw new Error(errMsg);
  }
  return data as T;
}

/**
 * Minimal non-domain HTTP client for authentication bootstrap, private usage reports,
 * GitHub repo discovery, and privileged sandbox/emulator controls.
 * All domain reads and writes flow exclusively through local SQLite (`useQuery` / `useMutation`).
 */
export const api = {
  getMe: () => requestJson<MeResponse>("/api/me"),
  loginLocal: (login = "developer", name = "Local Developer") =>
    requestJson<{ ok: true; profile: UserProfile }>("/auth/local", {
      method: "POST",
      body: JSON.stringify({ login, name }),
    }),
  logout: () => requestJson<{ ok: true }>("/auth/logout", { method: "POST" }),
  getUsage: () => requestJson<UserUsageReport>("/api/usage"),
  listGitHubRepos: () =>
    requestJson<{ repos: GitHubRepoSummary[]; authError?: string | null }>("/api/github/repos"),
  controlEmulator: (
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
      `/api/threads/${encodeURIComponent(threadId)}/emulator`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  controlSandbox: (sandboxId: string, action: "wake" | "sleep" | "checkpoint" | "status") =>
    requestJson<{ sandbox: SandboxLifecycleSnapshot }>(
      `/api/sandboxes/${encodeURIComponent(sandboxId)}/${action}`,
      { method: "POST" },
    ),
  simulateWebhook: (params: LocalWebhookSimulationInput) =>
    requestJson<LocalWebhookSimulationResult>("/api/dev/simulate-webhook", {
      method: "POST",
      body: JSON.stringify(params),
    }),
};

export type SimulateWebhookParams = LocalWebhookSimulationInput;
