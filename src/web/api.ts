import { MAX_UPLOAD_BYTES, type UploadRecord } from "../domain/uploads.ts";
import type { GitHubRepoSummary } from "../integrations/github/client.ts";
import type {
  LocalWebhookSimulationInput,
  LocalWebhookSimulationResult,
} from "../worker/control-plane.ts";
import type { ModelEndpointView } from "../domain/model-endpoints.ts";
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
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      // A proxy or platform error page instead of our JSON: report the status, not a parse error.
      throw new Error(res.ok ? "The server sent an unreadable response." : `Request failed (${res.status} ${res.statusText}).`);
    }
  }
  if (!res.ok) {
    const errMsg =
      typeof data === "object" && data && "error" in data
        ? String((data as { error: unknown }).error)
        : `Request failed (${res.status})`;
    throw new Error(errMsg);
  }
  return data as T;
}

export interface MachineEnrollment {
  readonly machineId: string;
  /** The generated `curl … | docker compose …` command. Shown once; never stored by the client. */
  readonly command: string;
  readonly expiresAtMs: number;
}

export interface MachineVerification {
  readonly ok: boolean;
  readonly reason?: string;
}

export interface AutomationCredentialSummary {
  readonly id: string;
  readonly label: string;
  readonly createdAtMs: number;
  readonly revoked: boolean;
}

/**
 * Minimal non-domain HTTP client for authentication bootstrap, private usage reports,
 * GitHub repo discovery, and privileged compute / automation controls.
 * All domain reads and writes flow exclusively through local SQLite (`useQuery` / `useMutation`).
 */
/**
 * Uploads one file to the signed-in user's own tenant prefix in R2 (raw body, name in the query).
 * Rejects with the server's message (too large, empty, signed out).
 */
async function uploadFile(file: File): Promise<UploadRecord> {
  const headers: Record<string, string> = { "content-type": file.type || "application/octet-stream" };
  if (authTokenProvider) {
    const token = await authTokenProvider().catch(() => null);
    if (token) headers.authorization = `Bearer ${token}`;
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error(`${file.name} is larger than ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB`);
  }
  const res = await fetch(`/api/uploads?name=${encodeURIComponent(file.name || "file")}`, {
    method: "POST",
    credentials: "same-origin",
    headers,
    body: file,
  });
  const text = await res.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    /* not JSON: fall through to the status message */
  }
  if (!res.ok) {
    const message = typeof data === "object" && data && "error" in data ? String((data as { error: unknown }).error) : `Upload failed (${res.status})`;
    throw new Error(message);
  }
  return data as UploadRecord;
}

export const api = {
  sheetAction: (input: import("../domain/sheets.ts").SheetClientRequest) =>
    requestJson<import("../domain/sheets.ts").SheetResult>("/api/sheets", {
      method:"POST", body:JSON.stringify(input), redirect:"error", cache:"no-store",
    }),
  uploadFile,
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

  // ---- Compute (Settings → Compute) ----
  beginMachineEnrollment: (name: string) =>
    requestJson<MachineEnrollment>("/api/compute/machines", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  verifyMachine: (machineId: string) =>
    requestJson<MachineVerification>(`/api/compute/machines/${encodeURIComponent(machineId)}/verify`, {
      method: "POST",
    }),
  revokeMachine: (machineId: string) =>
    requestJson<{ ok: true; infraCleanup: "complete" | "incomplete" }>(
      `/api/compute/machines/${encodeURIComponent(machineId)}`,
      { method: "DELETE" },
    ),

  // ---- Thread workspace ----
  /** "Checkpoint & sleep": saves the workspace and releases the compute. The conversation is unaffected. */
  sleepThreadSandbox: (threadId: string) =>
    requestJson<{ released: boolean }>(`/api/threads/${encodeURIComponent(threadId)}/sandbox/sleep`, {
      method: "POST",
    }),
  /** A short-lived signed preview URL; open it in a NEW browser tab. */
  createThreadPreview: (threadId: string, port: number) =>
    requestJson<{ url: string; expiresAtMs: number }>(
      `/api/threads/${encodeURIComponent(threadId)}/preview`,
      { method: "POST", body: JSON.stringify({ port }) },
    ),

  /** Whether a web page allows being shown in the resource viewer (its frame headers, checked server-side). */
  frameCheck: (url: string) =>
    requestJson<{ embeddable: boolean; reason?: string }>(`/api/frame-check?url=${encodeURIComponent(url)}`),

  // ---- Model endpoints (Settings → Models). Keys are sent, never received. ----
  discoverModelEndpointModels: (params: { baseUrl: string; apiKey?: string | null; endpointId?: string }) =>
    requestJson<{ ok: true; baseUrl: string; models: string[]; listed: boolean; message?: string }>("/api/model-endpoints/discover", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  createModelEndpoint: (params: { name: string; baseUrl: string; apiKey?: string | null; models: string[]; contextWindowTokens?: number }) =>
    requestJson<{ ok: true; endpoint: ModelEndpointView }>("/api/model-endpoints", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  updateModelEndpoint: (
    id: string,
    params: { name?: string; baseUrl?: string; apiKey?: string | null; models?: string[]; contextWindowTokens?: number },
  ) =>
    requestJson<{ ok: true; endpoint: ModelEndpointView }>(`/api/model-endpoints/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(params),
    }),
  testModelEndpoint: (id: string, model: string) =>
    requestJson<{ ok: true; check: { status: "ok" | "warning" | "failed"; message: string } }>(
      `/api/model-endpoints/${encodeURIComponent(id)}/test`,
      { method: "POST", body: JSON.stringify({ model }) },
    ),
  deleteModelEndpoint: (id: string) =>
    requestJson<{ ok: true }>(`/api/model-endpoints/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // ---- External automation ----
  listAutomationCredentials: () =>
    requestJson<{ credentials: AutomationCredentialSummary[] }>("/api/automation/credentials"),
  /** The secret is returned exactly once. */
  createAutomationCredential: (label: string) =>
    requestJson<{ id: string; secret: string }>("/api/automation/credentials", {
      method: "POST",
      body: JSON.stringify({ label }),
    }),
  revokeAutomationCredential: (id: string) =>
    requestJson<{ ok: true }>(`/api/automation/credentials/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  simulateWebhook: (params: LocalWebhookSimulationInput) =>
    requestJson<LocalWebhookSimulationResult>("/api/dev/simulate-webhook", {
      method: "POST",
      body: JSON.stringify(params),
    }),
};

export type SimulateWebhookParams = LocalWebhookSimulationInput;
