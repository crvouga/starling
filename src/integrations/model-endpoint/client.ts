import { endpointHost, parseEndpointModelRef } from "../../domain/model-endpoints.ts";
import { redactSecrets } from "../../domain/security.ts";

/**
 * Client for a user-supplied OpenAI-compatible endpoint (`POST {baseUrl}/chat/completions`,
 * `GET {baseUrl}/models`). It speaks the same chat-completions wire format the agent loop already
 * uses with Workers AI, so `createModelEndpointBinding` is a drop-in `WorkersAiBinding`.
 *
 * Every failure becomes a `ModelEndpointError` with a message a person can act on, an HTTP status
 * when there is one, and whether retrying can help. Nothing here swallows an error: a provider
 * error inside a stream, malformed stream data, a stream that stalls or ends early, an empty answer
 * and a content-filter stop all fail the call.
 *
 * The API key is sent only to the configured host: redirects are refused (a redirect would carry
 * the key to whatever address the response names), and the key is scrubbed from every message.
 */

export type ModelEndpointErrorCode =
  | "AUTH_FAILED"
  | "NOT_FOUND"
  | "BAD_REQUEST"
  | "RATE_LIMITED"
  | "UNAVAILABLE"
  | "UNREACHABLE"
  | "TIMEOUT"
  | "REDIRECTED"
  | "INVALID_RESPONSE"
  | "EMPTY_RESPONSE"
  | "CONTENT_FILTERED"
  | "TOO_LARGE";

export class ModelEndpointError extends Error {
  readonly code: ModelEndpointErrorCode;
  readonly status: number | null;
  /** True when the same request may succeed later (rate limits, outages, timeouts, dropped connections). */
  readonly transient: boolean;
  constructor(code: ModelEndpointErrorCode, message: string, options: { status?: number | null; transient?: boolean } = {}) {
    super(message);
    this.name = "ModelEndpointError";
    this.code = code;
    this.status = options.status ?? null;
    this.transient = options.transient ?? false;
  }
}

export interface ModelEndpointConnection {
  readonly baseUrl: string;
  readonly apiKey: string | null;
  readonly fetch?: typeof fetch;
  /** Longest wait for response headers (default 120 s). */
  readonly requestTimeoutMs?: number;
  /** Longest silence between stream chunks (default 300 s: reasoning models can think quietly). */
  readonly idleTimeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;
const MAX_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_LISTED_MODELS = 1_000;

function host(conn: ModelEndpointConnection): string {
  return endpointHost(conn.baseUrl);
}

function scrub(conn: ModelEndpointConnection, text: string): string {
  return redactSecrets(text, conn.apiKey ? [conn.apiKey] : []);
}

function headers(conn: ModelEndpointConnection, extra: Record<string, string> = {}): Record<string, string> {
  return {
    accept: "application/json, text/event-stream",
    ...(conn.apiKey ? { authorization: `Bearer ${conn.apiKey}` } : {}),
    ...extra,
  };
}

/** Reads at most `limit` bytes of a body; throws TOO_LARGE past it. */
async function readBounded(conn: ModelEndpointConnection, body: ReadableStream<Uint8Array> | null, limit: number): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw new ModelEndpointError("TOO_LARGE", `${host(conn)} sent a response larger than ${Math.round(limit / 1024)} KiB.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** The provider's own explanation from an error body: `{error:{message}}`, `{error:"…"}`, `{message}`, or text. */
function providerMessage(conn: ModelEndpointConnection, body: string): string {
  let message = body.trim();
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown; detail?: unknown };
    const err = parsed.error;
    if (typeof err === "string") message = err;
    else if (err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string") {
      message = (err as { message: string }).message;
    } else if (typeof parsed.message === "string") message = parsed.message;
    else if (typeof parsed.detail === "string") message = parsed.detail;
  } catch {
    // Not JSON: keep the text (HTML error pages are cut short below).
  }
  message = message.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return scrub(conn, message.length > 300 ? `${message.slice(0, 300)}…` : message);
}

function statusError(conn: ModelEndpointConnection, status: number, path: string, detail: string): ModelEndpointError {
  const h = host(conn);
  const suffix = detail ? `: ${detail}` : "";
  if (status === 401 || status === 403) {
    return new ModelEndpointError("AUTH_FAILED", `${h} rejected the API key (HTTP ${status})${suffix}. Update the key in Settings → Models.`, { status });
  }
  if (status === 404) {
    return new ModelEndpointError("NOT_FOUND", `${h} returned HTTP 404 for ${path}${suffix}. Check the base URL (it usually ends in /v1) and the model name.`, { status });
  }
  if (status === 408 || status === 409 || status === 425 || status === 429) {
    return new ModelEndpointError("RATE_LIMITED", `${h} is rate limiting or busy (HTTP ${status})${suffix}`, { status, transient: true });
  }
  if (status >= 500) {
    return new ModelEndpointError("UNAVAILABLE", `${h} failed (HTTP ${status})${suffix}`, { status, transient: true });
  }
  return new ModelEndpointError("BAD_REQUEST", `${h} rejected the request (HTTP ${status})${suffix}`, { status });
}

function combineSignals(signals: readonly (AbortSignal | undefined)[]): AbortSignal {
  const live = signals.filter((s): s is AbortSignal => s !== undefined);
  return live.length === 1 ? live[0]! : AbortSignal.any(live);
}

function isAbort(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

/**
 * One HTTP request to the endpoint. Returns only 2xx responses; everything else throws a
 * classified `ModelEndpointError`. A caller abort is rethrown as an `AbortError`.
 */
async function send(
  conn: ModelEndpointConnection,
  path: "/chat/completions" | "/models",
  init: { method: "GET" | "POST"; body?: string },
  signal?: AbortSignal,
): Promise<Response> {
  const timeoutMs = conn.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  // Bounds the wait for headers only: a streamed body is bounded by the idle timeout instead.
  const headersDeadline = new AbortController();
  const timer = setTimeout(() => headersDeadline.abort(), timeoutMs);
  const fetcher = conn.fetch ?? fetch;
  let res: Response;
  try {
    res = await fetcher(`${conn.baseUrl}${path}`, {
      method: init.method,
      headers: headers(conn, init.body ? { "content-type": "application/json" } : {}),
      body: init.body,
      redirect: "manual",
      signal: combineSignals([signal, headersDeadline.signal]),
    });
  } catch (err) {
    if (signal?.aborted) throw new DOMException("Model endpoint request cancelled", "AbortError");
    if (headersDeadline.signal.aborted || isAbort(err)) {
      throw new ModelEndpointError("TIMEOUT", `${host(conn)} did not respond within ${Math.round(timeoutMs / 1000)}s.`, { transient: true });
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new ModelEndpointError("UNREACHABLE", `Could not reach ${host(conn)}: ${scrub(conn, reason)}`, { transient: true });
  } finally {
    clearTimeout(timer);
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    const location = res.headers.get("location");
    let where = "";
    try {
      if (location) where = ` to ${new URL(location, conn.baseUrl).host}`;
    } catch {
      // An unparseable Location is still a redirect we refuse.
    }
    throw new ModelEndpointError(
      "REDIRECTED",
      `${host(conn)} redirected the request${where} (HTTP ${res.status}). Starling does not follow redirects with your API key; enter the final URL as the base URL.`,
      { status: res.status },
    );
  }
  if (!res.ok) {
    let detail = "";
    try {
      detail = providerMessage(conn, await readBounded(conn, res.body, MAX_ERROR_BODY_BYTES));
    } catch {
      await res.body?.cancel().catch(() => undefined);
    }
    throw statusError(conn, res.status, path, detail);
  }
  return res;
}

// ---------------------------------------------------------------------------
// Model listing
// ---------------------------------------------------------------------------

/**
 * The models the endpoint lists (`GET /models`, `{ data: [{ id }] }`), sorted. Throws NOT_FOUND
 * when the endpoint has no listing, which some providers omit; callers may then fall back to a
 * chat check.
 */
export async function listModelEndpointModels(conn: ModelEndpointConnection, signal?: AbortSignal): Promise<string[]> {
  const res = await send(conn, "/models", { method: "GET" }, signal);
  const text = await readBounded(conn, res.body, MAX_JSON_BODY_BYTES);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ModelEndpointError("INVALID_RESPONSE", `${host(conn)} returned a model list that is not JSON. Check the base URL (it usually ends in /v1).`);
  }
  const data = Array.isArray(parsed) ? parsed : (parsed as { data?: unknown; models?: unknown })?.data ?? (parsed as { models?: unknown })?.models;
  if (!Array.isArray(data)) {
    throw new ModelEndpointError("INVALID_RESPONSE", `${host(conn)} returned a model list in an unexpected format. Check the base URL (it usually ends in /v1).`);
  }
  const ids = new Set<string>();
  for (const entry of data) {
    const id = typeof entry === "string" ? entry : (entry as { id?: unknown; name?: unknown })?.id ?? (entry as { name?: unknown })?.name;
    if (typeof id === "string" && /^[^\s\u0000-\u001f\u007f]{1,200}$/.test(id)) ids.add(id);
    if (ids.size >= MAX_LISTED_MODELS) break;
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

// ---------------------------------------------------------------------------
// Chat completions
// ---------------------------------------------------------------------------

/** The chat-completions request the agent loop sends (the Workers AI input shape). */
export interface EndpointChatInput {
  readonly messages: readonly unknown[];
  readonly tools?: readonly unknown[];
  readonly tool_choice?: "auto" | "none";
  readonly stream?: boolean;
  readonly stream_options?: { readonly include_usage: boolean };
  readonly max_tokens?: number;
  readonly temperature?: number;
  readonly reasoning_effort?: string;
  readonly response_format?: unknown;
}

export interface EndpointRunOptions {
  readonly extraHeaders?: Record<string, string>;
  readonly signal?: AbortSignal;
}

/** Facts gathered while a stream is checked; `checkModelEndpointModel` reports them. */
export interface StreamSummary {
  text: string;
  toolCalls: number;
  finishReason: string | null;
  sawUsage: boolean;
}

type ChoiceDelta = {
  finish_reason?: string | null;
  delta?: { content?: unknown; tool_calls?: unknown; reasoning_content?: unknown; reasoning?: unknown };
  message?: { content?: unknown; tool_calls?: unknown };
};

function streamErrorFromEvent(conn: ModelEndpointConnection, error: unknown): ModelEndpointError {
  const obj = (error && typeof error === "object" ? error : { message: String(error) }) as {
    message?: unknown;
    code?: unknown;
    status?: unknown;
    type?: unknown;
  };
  const message = scrub(conn, typeof obj.message === "string" ? obj.message : JSON.stringify(error)).slice(0, 300);
  const status = typeof obj.status === "number" ? obj.status : typeof obj.code === "number" ? obj.code : null;
  const kind = `${String(obj.code ?? "")} ${String(obj.type ?? "")} ${message}`;
  const transient =
    (status !== null && (status === 429 || status >= 500)) ||
    /rate.?limit|overloaded|capacity|timeout|temporar|unavailable|server_error|internal/i.test(kind);
  return new ModelEndpointError(
    transient ? "UNAVAILABLE" : "BAD_REQUEST",
    `${host(conn)} reported an error mid-response${status ? ` (${status})` : ""}: ${message}`,
    { status, transient },
  );
}

/**
 * Re-emits an SSE chat stream line by line after checking each event. Errors the stream (so the
 * agent loop's reader rejects) on: a provider `error` event, malformed `data:` JSON, a content
 * filter stop, silence longer than the idle timeout, more than `MAX_STREAM_BYTES`, an end before
 * `[DONE]` or a finish reason, and a finished answer with neither text nor tool calls.
 */
export function validateChatStream(
  conn: ModelEndpointConnection,
  upstream: ReadableStream<Uint8Array>,
  options: { signal?: AbortSignal; summary?: StreamSummary } = {},
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const idleMs = conn.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const summary: StreamSummary = options.summary ?? { text: "", toolCalls: 0, finishReason: null, sawUsage: false };
  const toolIndexes = new Set<number>();
  let buffer = "";
  let bytes = 0;
  let sawDone = false;
  let sawReasoning = false;

  const check = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) {
      if (trimmed.startsWith("{")) {
        // Some gateways answer a streaming request with a bare JSON error.
        let obj: { error?: unknown } | null = null;
        try {
          obj = JSON.parse(trimmed);
        } catch {
          /* not JSON either: ignore like any other non-data SSE line */
        }
        if (obj?.error) throw streamErrorFromEvent(conn, obj.error);
      }
      return;
    }
    const payload = trimmed.slice(5).trim();
    if (!payload) return;
    if (payload === "[DONE]") {
      sawDone = true;
      return;
    }
    let event: { error?: unknown; choices?: ChoiceDelta[]; usage?: unknown };
    try {
      event = JSON.parse(payload);
    } catch {
      throw new ModelEndpointError("INVALID_RESPONSE", `${host(conn)} sent malformed streaming data: ${scrub(conn, payload.slice(0, 120))}`);
    }
    if (event.error) throw streamErrorFromEvent(conn, event.error);
    if (event.usage && typeof event.usage === "object") summary.sawUsage = true;
    for (const choice of event.choices ?? []) {
      const delta = choice.delta ?? choice.message;
      if (typeof delta?.content === "string") summary.text += delta.content;
      const d = choice.delta;
      if (d && (typeof d.reasoning_content === "string" || typeof d.reasoning === "string")) sawReasoning = true;
      if (Array.isArray(delta?.tool_calls)) {
        for (const [i, tc] of (delta.tool_calls as { index?: unknown }[]).entries()) {
          toolIndexes.add(typeof tc?.index === "number" ? tc.index : i);
        }
        summary.toolCalls = toolIndexes.size;
      }
      if (choice.finish_reason) {
        summary.finishReason = choice.finish_reason;
        if (choice.finish_reason === "content_filter") {
          throw new ModelEndpointError("CONTENT_FILTERED", `${host(conn)} stopped the answer with its content filter.`);
        }
      }
    }
  };

  const readWithIdleTimeout = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const signal = options.signal;
    const stop = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new ModelEndpointError("TIMEOUT", `${host(conn)} stopped sending data for ${Math.round(idleMs / 1000)}s.`, { transient: true })),
        idleMs,
      );
      // A cancelled run must not wait for the provider's next byte.
      onAbort = () => reject(new DOMException("Model endpoint request cancelled", "AbortError"));
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([reader.read(), stop]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  };

  const fail = async (controller: ReadableStreamDefaultController<Uint8Array>, err: unknown) => {
    controller.error(err);
    // Release the upstream connection; don't wait on a provider that has gone silent.
    void reader.cancel().catch(() => undefined);
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (options.signal?.aborted) {
          await fail(controller, new DOMException("Model endpoint request cancelled", "AbortError"));
          return;
        }
        let read: ReadableStreamReadResult<Uint8Array>;
        try {
          read = await readWithIdleTimeout();
        } catch (err) {
          if (err instanceof ModelEndpointError || isAbort(err)) throw err;
          if (options.signal?.aborted) throw new DOMException("Model endpoint request cancelled", "AbortError");
          throw new ModelEndpointError(
            "UNREACHABLE",
            `The connection to ${host(conn)} dropped mid-response: ${scrub(conn, err instanceof Error ? err.message : String(err))}`,
            { transient: true },
          );
        }
        if (read.done) {
          buffer += decoder.decode();
          for (const line of buffer.split("\n")) {
            check(line);
            if (line.trim()) controller.enqueue(encoder.encode(`${line}\n`));
          }
          buffer = "";
          if (!sawDone && summary.finishReason === null) {
            throw new ModelEndpointError("UNREACHABLE", `${host(conn)} closed the stream before the answer finished.`, { transient: true });
          }
          if (!summary.text.trim() && summary.toolCalls === 0) {
            const why = summary.finishReason === "length"
              ? sawReasoning
                ? " It used the whole output allowance on reasoning."
                : " It hit its output token limit."
              : "";
            throw new ModelEndpointError(
              "EMPTY_RESPONSE",
              `${host(conn)} returned an empty answer (finish reason: ${summary.finishReason ?? "none"}).${why}`,
            );
          }
          controller.close();
          return;
        }
        bytes += read.value.byteLength;
        if (bytes > MAX_STREAM_BYTES) {
          throw new ModelEndpointError("TOO_LARGE", `${host(conn)} streamed more than ${MAX_STREAM_BYTES / (1024 * 1024)} MiB for one answer.`);
        }
        buffer += decoder.decode(read.value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          check(line);
          if (line.trim()) controller.enqueue(encoder.encode(`${line}\n`));
        }
      } catch (err) {
        await fail(controller, err);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

/** Checks a non-streaming chat completion and returns it for `consumeWorkersAiResponse`. */
function checkJsonCompletion(conn: ModelEndpointConnection, text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ModelEndpointError("INVALID_RESPONSE", `${host(conn)} returned a response that is not JSON: ${scrub(conn, text.slice(0, 120))}`);
  }
  const obj = parsed as { error?: unknown; choices?: ChoiceDelta[] };
  if (obj?.error) throw streamErrorFromEvent(conn, obj.error);
  const choice = Array.isArray(obj?.choices) ? obj.choices[0] : undefined;
  if (!choice) throw new ModelEndpointError("INVALID_RESPONSE", `${host(conn)} returned no choices.`);
  if (choice.finish_reason === "content_filter") {
    throw new ModelEndpointError("CONTENT_FILTERED", `${host(conn)} stopped the answer with its content filter.`);
  }
  const content = choice.message?.content;
  const calls = choice.message?.tool_calls;
  if (!(typeof content === "string" && content.trim()) && !(Array.isArray(calls) && calls.length > 0)) {
    throw new ModelEndpointError("EMPTY_RESPONSE", `${host(conn)} returned an empty answer (finish reason: ${choice.finish_reason ?? "none"}).`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * The request body for an OpenAI-compatible server. Workers AI-only fields are dropped:
 * `reasoning_effort` uses Workers AI's own levels and many models reject the field outright.
 */
function requestBody(model: string, input: EndpointChatInput, compat: { maxCompletionTokens: boolean; streamUsage: boolean }): string {
  const body: Record<string, unknown> = { model, messages: input.messages };
  if (input.tools && input.tools.length > 0) {
    body.tools = input.tools;
    if (input.tool_choice) body.tool_choice = input.tool_choice;
  }
  if (input.stream) {
    body.stream = true;
    if (compat.streamUsage && input.stream_options) body.stream_options = input.stream_options;
  }
  if (input.max_tokens !== undefined) body[compat.maxCompletionTokens ? "max_completion_tokens" : "max_tokens"] = input.max_tokens;
  if (input.temperature !== undefined) body.temperature = input.temperature;
  if (input.response_format !== undefined) body.response_format = input.response_format;
  return JSON.stringify(body);
}

/**
 * A `WorkersAiBinding` for one endpoint. `model` may be a full `endpoint:<id>/<model>` reference
 * or a bare provider model id. Two common incompatibilities are adapted to once and remembered for
 * the binding's lifetime: servers that require `max_completion_tokens` instead of `max_tokens`
 * (newer OpenAI reasoning models), and servers that reject `stream_options`.
 */
export function createModelEndpointBinding(conn: ModelEndpointConnection, observe?: { summary?: StreamSummary }) {
  const compat = { maxCompletionTokens: false, streamUsage: true };
  return {
    async run(model: string, inputs: EndpointChatInput, options?: EndpointRunOptions): Promise<ReadableStream<Uint8Array> | Record<string, unknown>> {
      const providerModel = parseEndpointModelRef(model)?.model ?? model;
      const signal = options?.signal;
      let res: Response | null = null;
      for (let attempt = 0; attempt < 3 && !res; attempt++) {
        try {
          res = await send(conn, "/chat/completions", { method: "POST", body: requestBody(providerModel, inputs, compat) }, signal);
        } catch (err) {
          if (!(err instanceof ModelEndpointError) || err.code !== "BAD_REQUEST") throw err;
          const text = err.message.toLowerCase();
          if (!compat.maxCompletionTokens && inputs.max_tokens !== undefined && text.includes("max_completion_tokens")) {
            compat.maxCompletionTokens = true;
          } else if (compat.streamUsage && inputs.stream && text.includes("stream_options")) {
            compat.streamUsage = false;
          } else {
            throw err;
          }
        }
      }
      if (!res) throw new ModelEndpointError("BAD_REQUEST", `${host(conn)} rejected the request.`);
      const type = (res.headers.get("content-type") ?? "").toLowerCase();
      if (inputs.stream && res.body && !type.includes("application/json")) {
        return validateChatStream(conn, res.body, { signal, summary: observe?.summary });
      }
      // Not streamed (requested, or the server ignored `stream: true`): validate the whole answer.
      return checkJsonCompletion(conn, await readBounded(conn, res.body, MAX_JSON_BODY_BYTES));
    },
  };
}

export type ModelEndpointBinding = ReturnType<typeof createModelEndpointBinding>;

// ---------------------------------------------------------------------------
// Connection check
// ---------------------------------------------------------------------------

export interface ModelEndpointCheck {
  readonly status: "ok" | "warning";
  readonly message: string;
  readonly latencyMs: number;
}

const CHECK_TOOL = {
  type: "function",
  function: {
    name: "report_status",
    description: "Report that the connection works.",
    parameters: { type: "object", properties: { status: { type: "string", enum: ["ok"] } }, required: ["status"] },
  },
};

/**
 * Sends one small streamed request with a tool, exactly as the agent loop does. Throws a
 * `ModelEndpointError` when the call fails; returns `warning` when the model answers but does not
 * call the tool (the agent needs tool calling for files, commands and GitHub).
 */
export async function checkModelEndpointModel(
  conn: ModelEndpointConnection,
  model: string,
  signal?: AbortSignal,
): Promise<ModelEndpointCheck> {
  const startedAt = Date.now();
  const summary: StreamSummary = { text: "", toolCalls: 0, finishReason: null, sawUsage: false };
  const binding = createModelEndpointBinding({ ...conn, requestTimeoutMs: conn.requestTimeoutMs ?? 60_000, idleTimeoutMs: conn.idleTimeoutMs ?? 60_000 }, { summary });
  const out = await binding.run(
    model,
    {
      messages: [
        { role: "system", content: "You are checking a connection. Call the report_status tool with status \"ok\". Do not reply with text." },
        { role: "user", content: "Check the connection." },
      ],
      tools: [CHECK_TOOL],
      tool_choice: "auto",
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 1_024,
    },
    { signal },
  );
  if (out instanceof ReadableStream) {
    const reader = out.getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  } else {
    const calls = (out as { choices?: { message?: { tool_calls?: unknown[]; content?: unknown } }[] }).choices?.[0]?.message;
    summary.toolCalls = Array.isArray(calls?.tool_calls) ? calls.tool_calls.length : 0;
    summary.text = typeof calls?.content === "string" ? calls.content : "";
  }
  const latencyMs = Date.now() - startedAt;
  if (summary.toolCalls === 0) {
    return {
      status: "warning",
      latencyMs,
      message: `${model} answered but did not call a tool. Starling's agent uses tools for files, commands and GitHub, so this model may not complete tasks. Choose a model that supports function calling.`,
    };
  }
  return { status: "ok", latencyMs, message: `${model} streamed a tool call in ${(latencyMs / 1000).toFixed(1)}s.` };
}
