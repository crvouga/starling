import { CHECKPOINT_LIMITS, CHECKPOINT_WORKSPACE_DIR } from "../domain/checkpoint.ts";
import type { CpuArch } from "../domain/compute.ts";
import { CappedOutput, DEFAULT_MAX_OUTPUT_BYTES, readBounded } from "./output-cap.ts";
import {
  ComputeUnavailableError,
  type EnvironmentSpec,
  type ExecOptions,
  type ExecResult,
  type RawExecutionPort,
} from "./port.ts";

/**
 * OpenSandbox (github.com/alibaba/OpenSandbox) adapter over plain `fetch` (the TS SDK's Workers
 * compatibility is unverified). The Worker reaches a user's machine only through that machine's
 * Cloudflare Tunnel, authenticated by a Cloudflare Access service token plus the per-machine
 * OpenSandbox API key.
 *
 * Reaching sandbox ports (execd on 44772 and user previews) through the single tunneled server port
 * uses `/v1/sandboxes/{id}/proxy/{port}/...`. That route is deprecated (maintenance mode) upstream
 * but is the only single-port data path in Docker mode.
 */
export interface OpenSandboxConfig {
  /** Public URL of the machine's OpenSandbox lifecycle server (its Cloudflare Tunnel hostname). */
  readonly endpoint: string;
  readonly apiKey: string;
  readonly accessClientId?: string;
  readonly accessClientSecret?: string;
  /** Physical environment name; idempotency key for sandbox creation. */
  readonly environmentId: string;
  /** Runtime image reference to run (digest-pinned in production). */
  readonly image: string;
  readonly fetchImpl?: typeof fetch;
  /** Delay between readiness polls (default 1s). */
  readonly pollIntervalMs?: number;
}

export const OPENSANDBOX_DEFAULT_CPU = "1";
export const OPENSANDBOX_DEFAULT_MEMORY = "2Gi";
export const OPENSANDBOX_DEFAULT_DISK = "8Gi";
export const OPENSANDBOX_METADATA_KEY = "starlingEnvironment";
const EXECD_PORT = 44772;
const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
const EXEC_GRACE_MS = 15_000;
const READY_ATTEMPTS = 60;
const MIN_TTL_SECONDS = 60;
const DEAD_STATES = new Set(["Failed", "Terminated", "Stopping"]);

interface SandboxRecord {
  readonly id: string;
  readonly state: string;
}

export class OpenSandboxRawPort implements RawExecutionPort {
  readonly backend = "opensandbox" as const;
  readonly #config: OpenSandboxConfig;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #execdHeaders = new Map<number, Record<string, string>>();
  #sandboxId: string | null = null;

  constructor(config: OpenSandboxConfig) {
    this.#config = config;
    this.#base = config.endpoint.replace(/\/+$/, "");
    this.#fetch = config.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  /** Idempotent: finds the environment's sandbox by metadata, creates it if absent, renews its expiry. */
  async create(spec: EnvironmentSpec): Promise<void> {
    const ttlSeconds = Math.max(MIN_TTL_SECONDS, Math.ceil(spec.ttlMs / 1000));
    const previousId = this.#sandboxId;
    let record = await this.#lookup();
    if (record) {
      await this.#json("POST", `/v1/sandboxes/${record.id}/renew-expiration`, {
        expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
      });
    } else {
      const created = await this.#json<{ id: string; status?: { state?: string } }>("POST", "/v1/sandboxes", {
        image: { uri: spec.image ?? this.#config.image },
        entrypoint: ["sleep", "infinity"],
        timeout: ttlSeconds,
        resourceLimits: {
          cpu: spec.cpu ? `${Math.round(spec.cpu * 1000)}m` : OPENSANDBOX_DEFAULT_CPU,
          memory: spec.memoryMiB ? `${spec.memoryMiB}Mi` : OPENSANDBOX_DEFAULT_MEMORY,
          disk: spec.diskMiB ? `${spec.diskMiB}Mi` : OPENSANDBOX_DEFAULT_DISK,
        },
        metadata: { [OPENSANDBOX_METADATA_KEY]: this.#config.environmentId },
      });
      record = { id: created.id, state: created.status?.state ?? "Pending" };
    }
    if (previousId !== record.id) this.#execdHeaders.clear();
    this.#sandboxId = record.id;
    await this.#waitUntilRunning(record);
    await this.#waitForExecd();
  }

  async destroy(): Promise<void> {
    const record = await this.#lookup();
    this.#sandboxId = null;
    this.#execdHeaders.clear();
    if (!record) return;
    const response = await this.#request("DELETE", `/v1/sandboxes/${record.id}`);
    if (!response.ok && response.status !== 404) throw await this.#failure("DELETE", response);
  }

  async isRunning(): Promise<boolean> {
    return (await this.#lookup())?.state === "Running";
  }

  async exec(argv: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const response = await this.#execd(
      "POST",
      "/command",
      {
        argv,
        cwd: options.cwd ?? CHECKPOINT_WORKSPACE_DIR,
        timeout: timeoutMs,
        ...(options.env ? { envs: options.env } : {}),
      },
      { accept: "text/event-stream" },
      timeoutMs + EXEC_GRACE_MS,
    );
    if (response.status === 404) throw this.#gone();
    if (!response.ok || !response.body) throw await this.#failure("POST /command", response);
    return this.#collectCommand(response.body, options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  }

  async readFile(path: string): Promise<Uint8Array> {
    const response = await this.#execd("GET", `/files/download?path=${encodeURIComponent(path)}`);
    if (response.status === 404) {
      if (!(await this.#lookup())) throw this.#gone();
      throw new Error(`File not found: ${path}`);
    }
    if (!response.ok || !response.body) throw await this.#failure("GET /files/download", response);
    return readBounded(response.body, CHECKPOINT_LIMITS.maxTotalBytes);
  }

  async writeFile(path: string, content: Uint8Array | string): Promise<void> {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    const upload = () => {
      const form = new FormData(); // execd reads the metadata part first, then the file part
      // execd reads metadata as a multipart *file*, not a regular text field.
      form.append("metadata", new Blob([JSON.stringify({ path })], { type: "application/json" }), "metadata.json");
      form.append("file", new Blob([bytes as BlobPart], { type: "application/octet-stream" }), "file");
      return this.#execd("POST", "/files/upload", form);
    };
    let response = await upload();
    if (!response.ok && response.status !== 404) {
      // The parent directory may not exist yet.
      const dir = path.slice(0, path.lastIndexOf("/")) || "/";
      await this.exec(["mkdir", "-p", dir]);
      response = await upload();
    }
    if (response.status === 404) throw this.#gone();
    if (!response.ok) throw await this.#failure("POST /files/upload", response);
  }

  /** Forwards one HTTP request or WebSocket upgrade through the server's single-port proxy route. */
  async fetchPort(port: number, request: Request): Promise<Response> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return new Response("Invalid port", { status: 400 });
    const id = await this.#requireId();
    const source = new URL(request.url);
    const target = `${this.#base}/v1/sandboxes/${id}/proxy/${port}${source.pathname}${source.search}`;
    const headers = new Headers(request.headers);
    headers.delete("host");
    for (const [name, value] of Object.entries({ ...(await this.#portHeaders(port)), ...this.#authHeaders() })) {
      headers.set(name, value);
    }
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    return this.#send(
      `proxy:${port}`,
      target,
      {
        method: request.method,
        headers,
        body: hasBody ? request.body : undefined,
        redirect: "manual",
        ...(hasBody ? { duplex: "half" } : {}),
      } as RequestInit,
      true,
    );
  }

  // --- lifecycle helpers ---------------------------------------------------------------------

  async #lookup(): Promise<SandboxRecord | null> {
    const filter = encodeURIComponent(`${OPENSANDBOX_METADATA_KEY}=${this.#config.environmentId}`);
    const list = await this.#json<{ items?: Array<{ id: string; status?: { state?: string } }> }>(
      "GET",
      `/v1/sandboxes?metadata=${filter}&pageSize=20`,
    );
    const live = (list.items ?? [])
      .map((item) => ({ id: item.id, state: item.status?.state ?? "Pending" }))
      .find((item) => !DEAD_STATES.has(item.state));
    this.#sandboxId = live?.id ?? null;
    return live ?? null;
  }

  async #waitUntilRunning(initial: SandboxRecord): Promise<void> {
    let state = initial.state;
    for (let attempt = 0; attempt < READY_ATTEMPTS; attempt++) {
      if (state === "Running") return;
      if (DEAD_STATES.has(state)) throw this.#gone(`OpenSandbox sandbox entered state ${state}`);
      await new Promise((resolve) => setTimeout(resolve, this.#config.pollIntervalMs ?? 1000));
      const current = await this.#json<{ status?: { state?: string } }>("GET", `/v1/sandboxes/${initial.id}`);
      state = current.status?.state ?? "Pending";
    }
    throw new ComputeUnavailableError("Timed out waiting for the sandbox to start", "TIMEOUT");
  }

  async #requireId(): Promise<string> {
    if (this.#sandboxId) return this.#sandboxId;
    const record = await this.#lookup();
    if (!record) throw this.#gone();
    return record.id;
  }

  /** Docker reports Running before execd listens. Retry only the read-only readiness probe. */
  async #waitForExecd(): Promise<void> {
    const deadline = Date.now() + 60_000;
    for (let attempt = 0; attempt < READY_ATTEMPTS && Date.now() < deadline; attempt++) {
      try {
        const response = await this.#execd("GET", "/ping", undefined, {}, 5_000);
        if (response.ok) {
          await response.body?.cancel();
          return;
        }
        if (response.status === 404) throw this.#gone();
        throw await this.#failure("GET /ping", response);
      } catch (error) {
        if (!(error instanceof ComputeUnavailableError) || !["MACHINE_UNREACHABLE", "TIMEOUT"].includes(error.code)) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, this.#config.pollIntervalMs ?? 1000));
    }
    throw new ComputeUnavailableError("Timed out waiting for the sandbox execution daemon", "TIMEOUT");
  }

  // --- HTTP plumbing -------------------------------------------------------------------------

  #authHeaders(): Record<string, string> {
    const { apiKey, accessClientId, accessClientSecret } = this.#config;
    return {
      "OPEN-SANDBOX-API-KEY": apiKey,
      ...(accessClientId && accessClientSecret
        ? { "CF-Access-Client-Id": accessClientId, "CF-Access-Client-Secret": accessClientSecret }
        : {}),
    };
  }

  /** Headers the endpoints API says a request to this sandbox port must carry (e.g. execd's token). */
  async #portHeaders(port: number): Promise<Record<string, string>> {
    const cached = this.#execdHeaders.get(port);
    if (cached) return cached;
    const id = await this.#requireId();
    const info = await this.#json<{ headers?: Record<string, string> }>(
      "GET",
      `/v1/sandboxes/${id}/endpoints/${port}?use_server_proxy=true`,
    );
    const headers = info.headers ?? {};
    this.#execdHeaders.set(port, headers);
    return headers;
  }

  async #execd(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<Response> {
    const id = await this.#requireId();
    const headers = new Headers({ ...(await this.#portHeaders(EXECD_PORT)), ...this.#authHeaders(), ...extraHeaders });
    let payload: BodyInit | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers.set("content-type", "application/json");
      payload = JSON.stringify(body);
    }
    return this.#send(`${method} ${path.split("?")[0]}`, `${this.#base}/v1/sandboxes/${id}/proxy/${EXECD_PORT}${path}`, {
      method,
      headers,
      body: payload,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  #request(method: string, path: string, body?: unknown): Promise<Response> {
    const headers = new Headers(this.#authHeaders());
    if (body !== undefined) headers.set("content-type", "application/json");
    return this.#send(`${method} ${path.split("?")[0]}`, `${this.#base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }

  async #json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.#request(method, path, body);
    if (response.status === 404 && this.#sandboxId && path.includes(this.#sandboxId)) throw this.#gone();
    if (!response.ok) throw await this.#failure(`${method} ${path.split("?")[0]}`, response);
    return (await response.json()) as T;
  }

  /** The single place network failures and gateway/Access statuses become `ComputeUnavailableError`. */
  async #send(label: string, url: string, init: RequestInit, appTraffic = false): Promise<Response> {
    let response: Response;
    try {
      response = await this.#fetch(url, init);
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new ComputeUnavailableError(`OpenSandbox ${label} timed out`, "TIMEOUT");
      }
      throw new ComputeUnavailableError(`Machine unreachable (${label})`, "MACHINE_UNREACHABLE");
    }
    // Preview traffic belongs to the user's app: its 401/403/3xx/5xx are not infrastructure failures.
    if (appTraffic) {
      if (response.status === 530) throw new ComputeUnavailableError(`Machine tunnel is down (${label})`, "MACHINE_UNREACHABLE");
      return response;
    }
    if (response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400)) {
      throw new ComputeUnavailableError(`Machine rejected credentials (${label}, ${response.status})`, "UNAUTHORIZED");
    }
    if ([502, 503, 504, 530].includes(response.status)) {
      throw new ComputeUnavailableError(`Machine unreachable (${label}, ${response.status})`, "MACHINE_UNREACHABLE");
    }
    return response;
  }

  async #failure(label: string, response: Response): Promise<Error> {
    const detail = (await response.text().catch(() => "")).slice(0, 200).split(this.#config.apiKey).join("[REDACTED]");
    return new Error(`OpenSandbox ${label} failed (${response.status})${detail ? `: ${detail}` : ""}`);
  }

  #gone(message = "OpenSandbox sandbox no longer exists"): ComputeUnavailableError {
    this.#sandboxId = null;
    this.#execdHeaders.clear();
    return new ComputeUnavailableError(message, "ENVIRONMENT_GONE");
  }

  // --- execd SSE -----------------------------------------------------------------------------

  async #collectCommand(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<ExecResult> {
    const stdout = new CappedOutput(maxBytes);
    const stderr = new CappedOutput(maxBytes);
    const encoder = new TextEncoder();
    let exitCode: number | null = null;
    const handle = (line: string): void => {
      const payload = line.startsWith("data:") ? line.slice(5).trim() : line.startsWith("{") ? line : "";
      if (!payload) return;
      let event: ExecdEvent;
      try {
        event = JSON.parse(payload) as ExecdEvent;
      } catch {
        return;
      }
      if (event.type === "stdout") stdout.push(encoder.encode(event.text ?? ""));
      else if (event.type === "stderr") stderr.push(encoder.encode(event.text ?? ""));
      else if (event.type === "execution_complete") exitCode = event.exit_code ?? 0;
      else if (event.type === "error") {
        if (event.error?.ename === "CommandTimeout") {
          exitCode = 124;
          stderr.push(encoder.encode("\n[command timed out]"));
        } else if (typeof event.error?.exit_code === "number") {
          exitCode = event.error.exit_code;
        } else {
          exitCode = 127; // the process never started
          stderr.push(encoder.encode(event.error?.evalue ?? "command failed to start"));
        }
      }
    };

    const decoder = new TextDecoder();
    let pending = "";
    try {
      for await (const chunk of body) {
        pending += decoder.decode(chunk, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) handle(line.trimEnd());
      }
      handle((pending + decoder.decode()).trimEnd());
    } catch {
      throw new ComputeUnavailableError("Command stream was interrupted", "MACHINE_UNREACHABLE");
    }
    if (exitCode === null) throw new ComputeUnavailableError("Command stream ended without a result", "MACHINE_UNREACHABLE");
    return { exitCode, stdout: stdout.text(), stderr: stderr.text(), truncated: stdout.truncated || stderr.truncated };
  }
}

interface ExecdEvent {
  readonly type?: string;
  readonly text?: string;
  readonly exit_code?: number;
  readonly error?: { readonly ename?: string; readonly evalue?: string; readonly exit_code?: number };
}

export interface OpenSandboxProbe {
  readonly ok: boolean;
  readonly arch?: CpuArch;
  readonly version?: string;
  readonly reason?: string;
}

/**
 * Authenticated connectivity check: listing one sandbox proves the tunnel, the Access token and the
 * API key all work without creating anything. OpenSandbox does not report the host CPU
 * architecture, so `arch` is a flagged default.
 */
export async function probeOpenSandbox(
  config: Pick<OpenSandboxConfig, "endpoint" | "apiKey" | "accessClientId" | "accessClientSecret" | "fetchImpl">,
): Promise<OpenSandboxProbe> {
  const doFetch = config.fetchImpl ?? ((input, init) => fetch(input, init));
  const base = config.endpoint.replace(/\/+$/, "");
  const headers: Record<string, string> = { "OPEN-SANDBOX-API-KEY": config.apiKey };
  if (config.accessClientId && config.accessClientSecret) {
    headers["CF-Access-Client-Id"] = config.accessClientId;
    headers["CF-Access-Client-Secret"] = config.accessClientSecret;
  }
  let response: Response;
  try {
    response = await doFetch(`${base}/v1/sandboxes?pageSize=1`, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { ok: false, reason: "Machine unreachable through its tunnel" };
  }
  if (response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400)) {
    return { ok: false, reason: "Credentials rejected (check the Access service token and the OpenSandbox API key)" };
  }
  if (!response.ok) return { ok: false, reason: `OpenSandbox server returned ${response.status}` };

  let version: string | undefined;
  try {
    const { "OPEN-SANDBOX-API-KEY": _apiKey, ...accessOnly } = headers; // /version is unauthenticated
    const info = await doFetch(`${base}/version`, {
      headers: accessOnly,
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    const parsed = info.ok ? ((await info.json()) as { version?: unknown }) : null;
    if (typeof parsed?.version === "string") version = parsed.version;
  } catch {
    // version is informational only
  }
  return {
    ok: true,
    arch: "amd64",
    ...(version ? { version } : {}),
    reason: "CPU architecture is not reported by OpenSandbox; defaulting to amd64 (unverified)",
  };
}
