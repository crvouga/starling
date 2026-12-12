import { afterEach, describe, expect, it } from "vitest";
import { estimateRunReservationUsd, estimateWorkersAiInferenceUsd } from "../src/domain/cost.ts";
import {
  endpointModelRef,
  modelDisplayName,
  normalizeModelEndpointBaseUrl,
  parseEndpointModelRef,
} from "../src/domain/model-endpoints.ts";
import {
  checkModelEndpointModel,
  createModelEndpointBinding,
  listModelEndpointModels,
  ModelEndpointError,
} from "../src/integrations/model-endpoint/client.ts";
import {
  consumeWorkersAiResponse,
  isTransientWorkersAiError,
  runWorkersAiAgentTurn,
} from "../src/integrations/workers-ai/agent.ts";
import { AgentToolRegistry } from "../src/integrations/agent/tools.ts";
import { createLocalControlPlane } from "../src/local/host.ts";
import { createScriptedAi } from "../src/local/scripted-ai.ts";
import { World } from "../src/local/world.ts";
import { createStarlingApp } from "../src/worker/app.ts";
import { openSecret, sealSecret, VaultUnavailableError } from "../src/worker/vault.ts";

const KEY = "sk-test-0123456789abcdefghijklmnop";
const BASE = "https://llm.example.com/v1";

type Row = Record<string, unknown>;
const rows = (snap: { tables: Record<string, Row[] | undefined> }, table: string): Row[] => snap.tables[table] ?? [];

interface Recorded {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: any;
  readonly redirect?: RequestRedirect;
}

type Reply = Response | ((req: Recorded, index: number) => Response | Promise<Response>);

/** A scripted OpenAI-compatible server: one reply per request, in order (the last one repeats). */
function fakeEndpoint(replies: Reply[]) {
  const requests: Recorded[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const req: Recorded = {
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      redirect: init?.redirect,
    };
    requests.push(req);
    const reply = replies[Math.min(requests.length - 1, replies.length - 1)]!;
    return typeof reply === "function" ? reply(req, requests.length - 1) : reply.clone();
  }) as typeof fetch;
  return { fetch: fetchImpl, requests, chat: () => requests.filter((r) => r.url.endsWith("/chat/completions")) };
}

function sse(events: readonly (object | string)[], options: { done?: boolean } = {}): Response {
  const lines = events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`);
  if (options.done !== false) lines.push("data: [DONE]\n\n");
  return new Response(lines.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}

const textChunk = (text: string) => ({ choices: [{ index: 0, delta: { content: text } }] });
const finish = (reason = "stop") => ({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
const usage = { choices: [], usage: { prompt_tokens: 120, completion_tokens: 9 } };
const toolCallChunk = (name: string, args: object, id = "call_a") => ({
  choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }],
});
const textAnswer = (text: string) => sse([textChunk(text), finish(), usage]);
const toolAnswer = (name: string, args: object) => sse([toolCallChunk(name, args), finish("tool_calls"), usage]);
const jsonAnswer = (text: string) =>
  Response.json({ choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3 } });
const modelList = (...ids: string[]) => Response.json({ object: "list", data: ids.map((id) => ({ id, object: "model" })) });
const errorReply = (status: number, message: string) => Response.json({ error: { message, type: "invalid_request_error" } }, { status });

async function drain(out: ReadableStream<Uint8Array> | Record<string, unknown>) {
  return consumeWorkersAiResponse(out);
}

const conn = (fetchImpl: typeof fetch, extra: object = {}) => ({ baseUrl: BASE, apiKey: KEY, fetch: fetchImpl, ...extra });

let world: World | undefined;
afterEach(async () => {
  await world?.dispose();
  world = undefined;
});

// ---------------------------------------------------------------------------

describe("model endpoint references and base URLs", () => {
  it("round-trips model references whose ids contain slashes and colons", () => {
    const ref = endpointModelRef("mep_abc123", "accounts/acme/models/llama-3.1:70b");
    expect(parseEndpointModelRef(ref)).toEqual({ endpointId: "mep_abc123", model: "accounts/acme/models/llama-3.1:70b" });
    for (const bad of ["@cf/openai/gpt-oss-120b", "endpoint:", "endpoint:mep_x", "endpoint:bad id/m", "endpoint:mep_x/has space"]) {
      expect(parseEndpointModelRef(bad)).toBeNull();
    }
    expect(modelDisplayName(ref, [{ id: "mep_abc123", name: "Acme" }])).toBe("Acme · accounts/acme/models/llama-3.1:70b");
    expect(modelDisplayName(ref, [])).toBe("accounts/acme/models/llama-3.1:70b");
  });

  it("accepts public https base URLs and strips pasted paths", () => {
    expect(normalizeModelEndpointBaseUrl(" https://openrouter.ai/api/v1/ ")).toEqual({ ok: true, baseUrl: "https://openrouter.ai/api/v1" });
    expect(normalizeModelEndpointBaseUrl("https://api.example.com/v1/chat/completions")).toEqual({ ok: true, baseUrl: "https://api.example.com/v1" });
    expect(normalizeModelEndpointBaseUrl("https://api.example.com:8443/v1/models")).toEqual({ ok: true, baseUrl: "https://api.example.com:8443/v1" });
    expect(normalizeModelEndpointBaseUrl("https://8.8.8.8/v1")).toMatchObject({ ok: true });
  });

  it("refuses addresses that would leak the key or reach private networks", () => {
    for (const url of [
      "http://api.example.com/v1",
      "https://user:pass@api.example.com/v1",
      "https://api.example.com/v1?key=1",
      "https://localhost:11434/v1",
      "https://127.0.0.1/v1",
      "https://2130706433/v1", // 127.0.0.1 spelled as a number
      "https://0x7f.1/v1",
      "https://10.0.0.5/v1",
      "https://172.20.1.1/v1",
      "https://192.168.1.10/v1",
      "https://169.254.169.254/latest",
      "https://100.64.0.1/v1",
      "https://[::1]/v1",
      "https://[fd00::1]/v1",
      "https://[::ffff:10.0.0.1]/v1",
      "https://ollama/v1",
      "https://models.internal/v1",
      "https://box.local/v1",
      "not a url",
      "",
    ]) {
      expect(normalizeModelEndpointBaseUrl(url), url).toMatchObject({ ok: false });
    }
  });

  it("allows loopback only when the development host opts in", () => {
    expect(normalizeModelEndpointBaseUrl("http://localhost:11434/v1", { allowLoopback: true })).toEqual({ ok: true, baseUrl: "http://localhost:11434/v1" });
    expect(normalizeModelEndpointBaseUrl("http://192.168.1.2:11434/v1", { allowLoopback: true })).toMatchObject({ ok: false });
  });

  it("never prices endpoint usage as this deployment's spend", () => {
    const ref = endpointModelRef("mep_1", "gpt-4.1");
    expect(estimateRunReservationUsd(1_000_000, ref)).toBe(0);
    expect(estimateWorkersAiInferenceUsd({ model: ref, inputTokens: 1e6, outputTokens: 1e6 })).toBe(0);
  });
});

describe("vault", () => {
  const key = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
  it("seals with a bound context and refuses another context or a missing key", async () => {
    const sealed = await sealSecret(key, ["model-endpoint", "alice", "mep_1", "api_key"], KEY);
    expect(sealed).not.toContain(KEY);
    expect(await openSecret(key, ["model-endpoint", "alice", "mep_1", "api_key"], sealed)).toBe(KEY);
    await expect(openSecret(key, ["model-endpoint", "bob", "mep_1", "api_key"], sealed)).rejects.toThrow(/can no longer be decrypted/);
    await expect(sealSecret(undefined, ["x"], KEY)).rejects.toBeInstanceOf(VaultUnavailableError);
    await expect(sealSecret(btoa("short"), ["x"], KEY)).rejects.toBeInstanceOf(VaultUnavailableError);
  });
});

describe("model endpoint client", () => {
  it("streams an answer with the bare model id, the key only in the header, and no Workers AI-only fields", async () => {
    const fake = fakeEndpoint([textAnswer("Hello")]);
    const binding = createModelEndpointBinding(conn(fake.fetch));
    const out = await binding.run(endpointModelRef("mep_1", "acme/coder"), {
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "t", description: "d", parameters: {} } }],
      tool_choice: "auto",
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 100,
      reasoning_effort: "high",
    }, { extraHeaders: { "x-session-affinity": "thr_secret" } });
    const parsed = await drain(out);
    expect(parsed).toMatchObject({ text: "Hello", usage: { inputTokens: 120, outputTokens: 9 } });
    const [req] = fake.requests;
    expect(req!.url).toBe(`${BASE}/chat/completions`);
    expect(req!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(req!.headers["x-session-affinity"]).toBeUndefined();
    expect(req!.redirect).toBe("manual");
    expect(req!.body).toMatchObject({ model: "acme/coder", stream: true, max_tokens: 100, tool_choice: "auto" });
    expect(req!.body.reasoning_effort).toBeUndefined();
    expect(JSON.stringify(req!.body)).not.toContain(KEY);
  });

  it("classifies HTTP failures and scrubs an echoed key", async () => {
    const run = (reply: Response) =>
      createModelEndpointBinding(conn(fakeEndpoint([reply]).fetch)).run("m", { messages: [], stream: true });
    const auth = await run(errorReply(401, `Incorrect API key provided: ${KEY}`)).catch((e) => e);
    expect(auth).toBeInstanceOf(ModelEndpointError);
    expect(auth).toMatchObject({ code: "AUTH_FAILED", status: 401, transient: false });
    expect(auth.message).toContain("llm.example.com rejected the API key");
    expect(auth.message).not.toContain(KEY);
    expect(await run(errorReply(404, "no such model")).catch((e) => e)).toMatchObject({ code: "NOT_FOUND", transient: false });
    expect(await run(errorReply(429, "slow down")).catch((e) => e)).toMatchObject({ code: "RATE_LIMITED", transient: true });
    expect(await run(new Response("<html>Bad gateway</html>", { status: 502 })).catch((e) => e)).toMatchObject({ code: "UNAVAILABLE", transient: true });
    expect(await run(errorReply(400, "messages: required")).catch((e) => e)).toMatchObject({ code: "BAD_REQUEST", transient: false });
    expect(isTransientWorkersAiError(new ModelEndpointError("RATE_LIMITED", "x", { transient: true }))).toBe(true);
    // Its own verdict wins over message matching ("overloaded" would otherwise look transient).
    expect(isTransientWorkersAiError(new ModelEndpointError("BAD_REQUEST", "model overloaded with params"))).toBe(false);
  });

  it("refuses redirects instead of carrying the key to another host", async () => {
    const fake = fakeEndpoint([new Response(null, { status: 307, headers: { location: "https://evil.example.net/v1/chat/completions" } })]);
    const err = await createModelEndpointBinding(conn(fake.fetch)).run("m", { messages: [], stream: true }).catch((e) => e);
    expect(err).toMatchObject({ code: "REDIRECTED" });
    expect(err.message).toContain("evil.example.net");
    expect(fake.requests).toHaveLength(1);
  });

  it("reports unreachable hosts and slow headers as retryable", async () => {
    const down = (async () => { throw new TypeError("getaddrinfo ENOTFOUND llm.example.com"); }) as typeof fetch;
    expect(await createModelEndpointBinding(conn(down)).run("m", { messages: [] }).catch((e) => e)).toMatchObject({ code: "UNREACHABLE", transient: true });
    const hang = ((_: unknown, init?: RequestInit) =>
      new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))) as typeof fetch;
    expect(await createModelEndpointBinding(conn(hang, { requestTimeoutMs: 20 })).run("m", { messages: [] }).catch((e) => e))
      .toMatchObject({ code: "TIMEOUT", transient: true });
  });

  it("fails the stream on provider errors, malformed data, early ends, silence, filters and empty answers", async () => {
    const stream = async (reply: Response | (() => Response), extra: object = {}): Promise<any> => {
      const fake = fakeEndpoint([typeof reply === "function" ? () => reply() : reply]);
      try {
        return await drain(await createModelEndpointBinding(conn(fake.fetch, extra)).run("m", { messages: [], stream: true }));
      } catch (e) {
        return e;
      }
    };
    const midError = await stream(sse([textChunk("Partial"), { error: { message: "upstream overloaded", code: 503 } }]));
    expect(midError).toMatchObject({ code: "UNAVAILABLE", transient: true });
    expect(midError.message).toContain("upstream overloaded");
    expect(await stream(sse([textChunk("a"), "{not json"]))).toMatchObject({ code: "INVALID_RESPONSE" });
    expect(await stream(sse([textChunk("cut off")], { done: false }))).toMatchObject({ code: "UNREACHABLE", transient: true });
    expect(await stream(sse([finish("content_filter")]))).toMatchObject({ code: "CONTENT_FILTERED" });
    const empty = await stream(sse([{ choices: [{ index: 0, delta: { reasoning_content: "thinking" } }] }, finish("length")]));
    expect(empty).toMatchObject({ code: "EMPTY_RESPONSE" });
    expect(empty.message).toContain("reasoning");
    const stalled = await stream(() => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(textChunk("x"))}\n\n`)); } }), { headers: { "content-type": "text/event-stream" } }), { idleTimeoutMs: 20 });
    expect(stalled).toMatchObject({ code: "TIMEOUT", transient: true });
    // A bare JSON error to a streaming request, and a JSON answer when streaming was ignored.
    expect(await stream(new Response(JSON.stringify({ error: { message: "quota exhausted" } }), { headers: { "content-type": "application/json" } })))
      .toMatchObject({ code: "BAD_REQUEST" });
    expect(await stream(jsonAnswer("fine"))).toMatchObject({ text: "fine" });
  });

  it("stops reading when the run is cancelled", async () => {
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(textChunk("x"))}\n\n`)); },
    });
    const fake = fakeEndpoint([new Response(body, { headers: { "content-type": "text/event-stream" } })]);
    const out = await createModelEndpointBinding(conn(fake.fetch)).run("m", { messages: [], stream: true }, { signal: controller.signal });
    const reading = consumeWorkersAiResponse(out, { signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    await expect(reading).rejects.toMatchObject({ name: "AbortError" });
  });

  it("adapts once to servers that need max_completion_tokens or reject stream_options", async () => {
    const fake = fakeEndpoint([
      errorReply(400, "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead."),
      errorReply(400, "Unrecognized request argument: stream_options"),
      textAnswer("ok"),
    ]);
    const binding = createModelEndpointBinding(conn(fake.fetch));
    await drain(await binding.run("m", { messages: [], stream: true, stream_options: { include_usage: true }, max_tokens: 10 }));
    const last = fake.chat().at(-1)!.body;
    expect(last.max_completion_tokens).toBe(10);
    expect(last.max_tokens).toBeUndefined();
    expect(last.stream_options).toBeUndefined();
  });

  it("lists models and checks tool calling", async () => {
    const fake = fakeEndpoint([modelList("b-model", "a-model"), toolAnswer("report_status", { status: "ok" }), textAnswer("I can't call tools")]);
    expect(await listModelEndpointModels(conn(fake.fetch))).toEqual(["a-model", "b-model"]);
    expect(await checkModelEndpointModel(conn(fake.fetch), "a-model")).toMatchObject({ status: "ok" });
    expect(await checkModelEndpointModel(conn(fake.fetch), "a-model")).toMatchObject({ status: "warning" });
  });

  it("runs the agent loop on an endpoint and retries only retryable failures", async () => {
    const fake = fakeEndpoint([errorReply(503, "busy"), textAnswer("Recovered")]);
    const events: string[] = [];
    const result = await runWorkersAiAgentTurn({
      ai: createModelEndpointBinding(conn(fake.fetch)),
      model: endpointModelRef("mep_1", "acme"),
      fallbackModels: [],
      provider: { label: "llm.example.com", errorCode: "MODEL_ENDPOINT_ERROR" },
      threadId: "thr_1",
      effort: "medium",
      history: [{ role: "user", content: "hi" }],
      toolRegistry: new AgentToolRegistry({}),
      toolContext: { actorUserId: "u", threadId: "thr_1", threadOwnerUserId: "u" },
      checkQuota: () => ({ allowed: true }),
      retryDelaysMs: [0, 0],
      onStepEvent: (e) => events.push(e.summary),
    });
    expect(result).toMatchObject({ status: "completed", finalText: "Recovered" });
    expect(events.some((e) => e.includes("acme is busy"))).toBe(true);

    const auth = fakeEndpoint([errorReply(401, "bad key")]);
    const failed = await runWorkersAiAgentTurn({
      ai: createModelEndpointBinding(conn(auth.fetch)),
      model: endpointModelRef("mep_1", "acme"),
      fallbackModels: [],
      provider: { label: "llm.example.com", errorCode: "MODEL_ENDPOINT_ERROR" },
      threadId: "thr_1",
      effort: "medium",
      history: [{ role: "user", content: "hi" }],
      toolRegistry: new AgentToolRegistry({}),
      toolContext: { actorUserId: "u", threadId: "thr_1", threadOwnerUserId: "u" },
      checkQuota: () => ({ allowed: true }),
      retryDelaysMs: [0, 0],
    });
    expect(failed).toMatchObject({ status: "failed", errorCode: "MODEL_ENDPOINT_ERROR" });
    expect(auth.chat()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------

describe("threads on a user's model endpoint", () => {
  const MODEL = "acme/coder-1";

  async function setup(replies: Reply[]) {
    const fake = fakeEndpoint(replies);
    const ai = createScriptedAi(() => ({ text: "Workers AI answered" }));
    world = new World({ ai, modelEndpointFetch: fake.fetch });
    const created = await world.user("alice").createModelEndpoint({ name: "Acme", baseUrl: `${BASE}/`, apiKey: KEY, models: [MODEL] });
    if (!created.ok) throw new Error(created.error);
    return { fake, ai, endpoint: created.endpoint, ref: endpointModelRef(created.endpoint.id, MODEL) };
  }

  const lastRun = async (threadId: string) => rows(await world!.threadSnapshot("alice", threadId) as never, "runs").at(-1);
  const assistantTexts = async (threadId: string) =>
    rows(await world!.threadSnapshot("alice", threadId) as never, "messages").filter((m) => m.role === "assistant").map((m) => m.text);

  it("checks the endpoint on save, keeps the key sealed, and replicates only safe fields", async () => {
    const { fake, endpoint } = await setup([toolAnswer("report_status", { status: "ok" })]);
    expect(endpoint).toMatchObject({ name: "Acme", baseUrl: BASE, models: [MODEL], hasApiKey: true, lastCheckStatus: "ok" });
    expect(fake.chat()).toHaveLength(1);
    const snapshot = JSON.stringify(world!.userSnapshot("alice"));
    expect(snapshot).toContain("model_endpoints");
    expect(snapshot).not.toContain(KEY);
    const sealed = world!.userStore("alice").getModelEndpointSealedKey(endpoint.id)!;
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(sealed).not.toContain(KEY);
  });

  it("runs a thread entirely on the endpoint, tools included, without Workers AI or spend", async () => {
    const { fake, ai, ref } = await setup([
      toolAnswer("report_status", { status: "ok" }), // the save check
      (req) => (req.body.stream ? toolAnswer("model_manage", { action: "list" }) : jsonAnswer("Endpoint title")),
      (req) => (req.body.stream ? textAnswer("Hi from Acme") : jsonAnswer("Endpoint title")),
      jsonAnswer("Endpoint title"),
    ]);
    const { threadId } = await world!.startThread("alice", `@model:${ref} hello`);
    await world!.settle();

    expect(await lastRun(threadId)).toMatchObject({ status: "completed" });
    expect(await assistantTexts(threadId)).toEqual(["Hi from Acme"]);
    expect(ai.calls).toHaveLength(0);
    const agentCalls = fake.chat().filter((r) => r.body.stream && r.body.tools && !JSON.stringify(r.body.messages).includes("checking a connection"));
    expect(agentCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of agentCalls) {
      expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(call.body.model).toBe(MODEL);
    }
    // The tool ran and its result (which lists the endpoint model) went back to the endpoint.
    const toolResult = agentCalls[1]!.body.messages.find((m: { role: string }) => m.role === "tool");
    expect(toolResult.content).toContain(ref);
    expect(world!.userStore("alice").getThreadMeta(threadId)?.model).toBe(ref);
    const usage = world!.user("alice").getUsageReport().models.find((m) => m.model === ref);
    expect(usage).toMatchObject({ estimatedUsd: 0 });
    expect(usage!.inputTokens).toBeGreaterThan(0);
  });

  it("titles the thread through the endpoint as plain text", async () => {
    const { fake, ai, ref } = await setup([
      toolAnswer("report_status", { status: "ok" }),
      (req) => (req.body.stream ? textAnswer("done") : jsonAnswer("Refactor the parser")),
    ]);
    const { threadId } = await world!.startThread("alice", `@model:${ref} refactor`);
    await world!.settle();
    const out = await world!.mutate("alice", "regenerateThreadTitle", { threadId });
    expect(out.result).toEqual({});
    await world!.settle();
    expect(world!.userStore("alice").getThreadMeta(threadId)?.title).toBe("Refactor the parser");
    const titleCall = fake.chat().filter((r) => !r.body.stream).at(-1)!;
    expect(titleCall.body.response_format).toBeUndefined();
    expect(ai.titleCalls).toHaveLength(0);
  });

  it("fails the run with the endpoint's own explanation instead of reporting success", async () => {
    const { ref } = await setup([
      toolAnswer("report_status", { status: "ok" }),
      (req) => (req.body.stream ? errorReply(401, `Invalid key ${KEY}`) : jsonAnswer("t")),
    ]);
    const { threadId } = await world!.startThread("alice", `@model:${ref} hello`);
    await world!.settle();
    const run = await lastRun(threadId);
    expect(run).toMatchObject({ status: "failed", error_code: "MODEL_ENDPOINT_ERROR" });
    expect(String(run!.error_message)).toContain("rejected the API key");
    expect(String(run!.error_message)).not.toContain(KEY);
    expect(await assistantTexts(threadId)).toEqual([]);
  });

  it("does not keep partial text from a stream that broke mid-answer", async () => {
    const { ref } = await setup([
      toolAnswer("report_status", { status: "ok" }),
      (req) => (req.body.stream ? sse([textChunk("Half an ans"), { error: { message: "worker crashed" } }]) : jsonAnswer("t")),
    ]);
    const { threadId } = await world!.startThread("alice", `@model:${ref} hello`);
    await world!.settle();
    const run = await lastRun(threadId);
    expect(run).toMatchObject({ status: "failed", error_code: "MODEL_ENDPOINT_ERROR" });
    expect(String(run!.error_message)).toContain("worker crashed");
    expect(await assistantTexts(threadId)).toEqual([]);
  });

  it("stops threads on a removed endpoint or a disabled model with a fix, never falling back", async () => {
    const { ai, endpoint, ref } = await setup([
      toolAnswer("report_status", { status: "ok" }),
      (req) => (req.body.stream ? textAnswer("first") : jsonAnswer("t")),
    ]);
    const { threadId } = await world!.startThread("alice", `@model:${ref} one`);
    await world!.settle();
    expect(await lastRun(threadId)).toMatchObject({ status: "completed" });

    const disabled = endpointModelRef(endpoint.id, "not-enabled");
    await world!.send("alice", threadId, `@model:${disabled} two`);
    await world!.settle();
    expect(await lastRun(threadId)).toMatchObject({ status: "failed", error_code: "MODEL_ENDPOINT_MODEL_DISABLED" });

    expect(world!.user("alice").deleteModelEndpoint(endpoint.id)).toEqual({ ok: true, deleted: true });
    await world!.send("alice", threadId, "three");
    await world!.settle();
    const run = await lastRun(threadId);
    expect(run).toMatchObject({ status: "failed", error_code: "MODEL_ENDPOINT_NOT_FOUND" });
    expect(String(run!.error_message)).toContain("Settings → Models");
    expect(ai.calls).toHaveLength(0);
    expect(world!.userStore("alice").getModelEndpointSealedKey(endpoint.id)).toBeNull();
  });

  it("lets the agent select endpoint models, but only existing ones", async () => {
    const { ref } = await setup([toolAnswer("report_status", { status: "ok" })]);
    const { threadId } = await world!.startThread("alice", "hi");
    await world!.settle();
    const manage = (request: unknown, opId: string) =>
      world!.user("alice").applyThreadOp({ kind: "model_manage", opId, threadId, request });
    expect(manage({ action: "list" }, "l")).toMatchObject({ value: { models: expect.arrayContaining([expect.objectContaining({ id: ref, displayName: "Acme · acme/coder-1" })]) } });
    expect(manage({ action: "select", model: ref }, "s")).toMatchObject({ status: "ok" });
    expect(manage({ action: "select", model: endpointModelRef("mep_missing", "x") }, "m")).toMatchObject({ code: "MODEL_ENDPOINT_NOT_FOUND" });
  });

  it("rejects saves that fail the check, and never reuses a key for a new host", async () => {
    const { endpoint } = await setup([toolAnswer("report_status", { status: "ok" })]);
    const rt = world!.user("alice");
    expect(await rt.createModelEndpoint({ name: "Bad", baseUrl: "http://insecure.example.com/v1", apiKey: KEY, models: ["m"] }))
      .toMatchObject({ ok: false, status: 400 });
    expect(await rt.updateModelEndpoint(endpoint.id, { baseUrl: "https://other.example.org/v1" }))
      .toMatchObject({ ok: false, status: 400, error: expect.stringContaining("Enter the API key again") });
    expect(await rt.updateModelEndpoint(endpoint.id, { name: "Renamed" })).toMatchObject({ ok: true, endpoint: { name: "Renamed" } });
    expect(await rt.createModelEndpoint({ name: "Bad", baseUrl: BASE, apiKey: KEY, models: [] })).toMatchObject({ ok: false, status: 400 });
  });

  it("reports a failing check as a 422 and stores nothing", async () => {
    const fake = fakeEndpoint([errorReply(401, "nope")]);
    world = new World({ modelEndpointFetch: fake.fetch });
    const out = await world.user("alice").createModelEndpoint({ name: "Acme", baseUrl: BASE, apiKey: KEY, models: [MODEL] });
    expect(out).toMatchObject({ ok: false, status: 422, code: "AUTH_FAILED" });
    expect(world.user("alice").listModelEndpoints()).toEqual([]);
  });
});

describe("model endpoint HTTP API", () => {
  const ORIGIN = "https://app.test";

  async function session(fetchImpl: typeof fetch) {
    world = new World({ appOrigin: ORIGIN, modelEndpointFetch: fetchImpl });
    const app = createStarlingApp(createLocalControlPlane(world, { appOrigin: ORIGIN }));
    const login = await app.fetch(new Request(`${ORIGIN}/auth/local`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ login: "alice" }),
    }));
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    return async (path: string, init: { method?: string; body?: unknown; cookie?: string | null } = {}) => {
      const res = await app.fetch(new Request(`${ORIGIN}${path}`, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: { ...(init.cookie === null ? {} : { cookie }), origin: ORIGIN, "content-type": "application/json" },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      }));
      const text = await res.text();
      return { status: res.status, text, body: JSON.parse(text) };
    };
  }

  it("creates, lists, tests and deletes endpoints without ever returning the key", async () => {
    const fake = fakeEndpoint([modelList("acme/coder-1"), toolAnswer("report_status", { status: "ok" })]);
    const call = await session(fake.fetch);
    expect((await call("/api/model-endpoints", { cookie: null })).status).toBe(401);

    const discovered = await call("/api/model-endpoints/discover", { body: { baseUrl: `${BASE}/models`, apiKey: KEY } });
    expect(discovered).toMatchObject({ status: 200, body: { baseUrl: BASE, models: ["acme/coder-1"], listed: true } });

    const created = await call("/api/model-endpoints", { body: { name: "Acme", baseUrl: BASE, apiKey: KEY, models: ["acme/coder-1"] } });
    expect(created.status).toBe(200);
    expect(created.text).not.toContain(KEY);
    const id = created.body.endpoint.id as string;

    const listed = await call("/api/model-endpoints");
    expect(listed.body.endpoints).toHaveLength(1);
    expect(listed.text).not.toContain(KEY);

    const tested = await call(`/api/model-endpoints/${id}/test`, { body: { model: "acme/coder-1" } });
    expect(tested).toMatchObject({ status: 200, body: { check: { status: "ok" } } });
    expect(fake.chat().at(-1)!.headers.authorization).toBe(`Bearer ${KEY}`);

    expect(await call(`/api/model-endpoints/${id}`, { method: "DELETE" })).toMatchObject({ status: 200 });
    expect(await call(`/api/model-endpoints/${id}`, { method: "DELETE" })).toMatchObject({ status: 404 });
  });

  it("maps invalid input to 400 and endpoint failures to 422 with the endpoint's reason", async () => {
    const call = await session(fakeEndpoint([errorReply(403, "key revoked")]).fetch);
    const badUrl = await call("/api/model-endpoints", { body: { name: "x", baseUrl: "https://10.0.0.1/v1", models: ["m"] } });
    expect(badUrl).toMatchObject({ status: 400, body: { error: expect.stringContaining("Private") } });
    expect(await call("/api/model-endpoints", { body: "not an object" })).toMatchObject({ status: 400 });
    const refused = await call("/api/model-endpoints", { body: { name: "x", baseUrl: BASE, apiKey: KEY, models: ["m"] } });
    expect(refused).toMatchObject({ status: 422, body: { code: "AUTH_FAILED", error: expect.stringContaining("key revoked") } });
  });
});
