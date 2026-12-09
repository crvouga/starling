import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../src/integrations/agent/port.ts";
import {
  CODEX_DEFAULT_MODELS,
  CodexAppServerClient,
  CodexProtocolError,
} from "../src/integrations/codex/client.ts";
import {
  CODEX_OVERLOADED_ERROR_CODE,
  isJsonRpcNotification,
  isJsonRpcResponse,
  isJsonRpcServerRequest,
  type CodexTransport,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "../src/integrations/codex/protocol.ts";
import {
  buildCodexSiwcProviderArgs,
  buildSiwcAuthorizationUrl,
  createSiwcTransaction,
  exchangeSiwcCode,
  getSiwcFeatureStatus,
  OPENAI_SIWC_PARTNER_WAITLIST_URL,
  OPENAI_SIWC_SCOPES,
  refreshSiwcToken,
  type SiwcConfig,
} from "../src/integrations/openai/siwc.ts";

class MockCodexTransport implements CodexTransport {
  readonly sent: JsonRpcMessage[] = [];
  closed = false;
  sendError: Error | null = null;
  onRequest?: (req: JsonRpcRequest) => JsonRpcResponse | Promise<JsonRpcResponse> | null;

  readonly #messageListeners = new Set<(msg: JsonRpcMessage) => void>();
  readonly #closeListeners = new Set<(reason?: string) => void>();

  async send(message: JsonRpcMessage): Promise<void> {
    if (this.sendError) {
      const err = this.sendError;
      this.sendError = null;
      throw err;
    }
    this.sent.push(message);
    if ("id" in message && "method" in message && this.onRequest) {
      const reply = await this.onRequest(message);
      if (reply) {
        queueMicrotask(() => this.emitIncoming(reply));
      }
    }
  }

  onMessage(handler: (message: JsonRpcMessage) => void): () => void {
    this.#messageListeners.add(handler);
    return () => this.#messageListeners.delete(handler);
  }

  onClose(handler: (reason?: string) => void): () => void {
    this.#closeListeners.add(handler);
    return () => this.#closeListeners.delete(handler);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  emitIncoming(message: JsonRpcMessage): void {
    for (const listener of this.#messageListeners) {
      listener(message);
    }
  }

  simulateDisconnect(reason?: string): void {
    this.closed = true;
    for (const listener of this.#closeListeners) {
      listener(reason);
    }
  }
}

async function computeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const bytes = new Uint8Array(digest);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

describe("Codex app-server JSON-RPC protocol contract", () => {
  it("completes initialize + initialized handshake and RPC lifecycle (model/list, thread/start, thread/resume, turn/start, turn/steer, turn/interrupt)", async () => {
    const transport = new MockCodexTransport();
    transport.onRequest = (req) => {
      switch (req.method) {
        case "initialize":
          return {
            id: req.id,
            result: { serverInfo: { name: "codex-app-server", version: "2.4.0" } },
          };
        case "model/list":
          return {
            id: req.id,
            result: {
              data: [
                {
                  id: "gpt-5.3-codex",
                  displayName: "GPT-5.3 Codex",
                  defaultReasoningEffort: "high",
                  supportedReasoningEfforts: [
                    { reasoningEffort: "low" },
                    { reasoningEffort: "medium" },
                    { reasoningEffort: "high" },
                  ],
                  isDefault: true,
                },
              ],
            },
          };
        case "thread/start":
          return { id: req.id, result: { thread: { id: "codex_thr_100" } } };
        case "thread/resume":
          return {
            id: req.id,
            result: { thread: { id: (req.params as { threadId: string }).threadId } },
          };
        case "turn/start":
          return { id: req.id, result: { turn: { id: "turn_001" } } };
        case "turn/steer":
          return {
            id: req.id,
            result: { turnId: (req.params as { expectedTurnId: string }).expectedTurnId },
          };
        case "turn/interrupt":
          return { id: req.id, result: {} };
        case "account/login/start":
          return { id: req.id, result: { status: "ok" } };
        case "account/read":
          return { id: req.id, result: { account: { email: "dev@starling.codes" } } };
        case "account/rateLimits/read":
          return {
            id: req.id,
            result: {
              rateLimits: {
                primary: { usedPercent: 42, resetsAt: 1_700_005_000 },
                planType: "pro",
              },
            },
          };
        default:
          return { id: req.id, error: { code: -32601, message: `Unknown method ${req.method}` } };
      }
    };

    const client = new CodexAppServerClient({
      transport,
      clientName: "starling-test",
      clientTitle: "Starling Test Suite",
      clientVersion: "1.2.3",
    });

    // 1. Handshake: initialize request followed strictly by initialized notification (no id)
    const initRes = await client.initialize();
    expect(initRes).toEqual({ serverName: "codex-app-server", version: "2.4.0" });
    expect(transport.sent).toHaveLength(2);
    expect(isJsonRpcServerRequest(transport.sent[0]!)).toBe(true);
    expect(transport.sent[0]).toMatchObject({
      method: "initialize",
      params: {
        clientInfo: { name: "starling-test", title: "Starling Test Suite", version: "1.2.3" },
        capabilities: { experimentalApi: true },
      },
    });
    expect(isJsonRpcNotification(transport.sent[1]!)).toBe(true);
    expect(transport.sent[1]).toEqual({ method: "initialized", params: {} });

    // Second initialize is idempotent (no additional traffic)
    await client.initialize();
    expect(transport.sent).toHaveLength(2);

    // 2. model/list
    const models = await client.listModels();
    expect(models).toEqual([
      {
        id: "gpt-5.3-codex",
        label: "GPT-5.3 Codex",
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "high",
        isDefault: true,
      },
    ]);

    // 3. thread/start & thread/resume
    const started = await client.startThread({
      cwd: "/workspace",
      model: "gpt-5.3-codex",
      approvalPolicy: "on-request",
    });
    expect(started).toEqual({ externalThreadId: "codex_thr_100" });

    const resumed = await client.resumeThread("codex_thr_100");
    expect(resumed).toEqual({ externalThreadId: "codex_thr_100" });

    // 4. turn/start
    const turn = await client.startTurn({
      externalThreadId: "codex_thr_100",
      text: "Implement checkout discount code",
      model: "gpt-5.3-codex",
      effort: "high",
      cwd: "/workspace",
      approvalPolicy: "on-request",
    });
    expect(turn).toEqual({ turnId: "turn_001" });

    // 5. turn/steer — MUST pass expectedTurnId!
    const steered = await client.steerTurn({
      externalThreadId: "codex_thr_100",
      expectedTurnId: "turn_001",
      text: "Also cover expired promo codes",
    });
    expect(steered).toEqual({ turnId: "turn_001" });
    const steerMsg = transport.sent.find(
      (m) => "method" in m && m.method === "turn/steer",
    ) as JsonRpcRequest | undefined;
    expect(steerMsg?.params).toEqual({
      threadId: "codex_thr_100",
      expectedTurnId: "turn_001",
      input: [{ type: "text", text: "Also cover expired promo codes" }],
    });

    // 6. turn/interrupt
    await client.interruptTurn("codex_thr_100", "turn_001");
    const interruptMsg = transport.sent.find(
      (m) => "method" in m && m.method === "turn/interrupt",
    ) as JsonRpcRequest | undefined;
    expect(interruptMsg?.params).toEqual({ threadId: "codex_thr_100", turnId: "turn_001" });

    // 7. account helpers (login, readAccount, readRateLimits)
    await client.login({ type: "apiKey", apiKey: "sk-test-placeholder" });
    await client.readAccount();
    const rateLimits = await client.readRateLimits();
    expect(rateLimits).toEqual({
      primaryUsedPercent: 42,
      resetAtMs: 1_700_005_000_000,
      planType: "pro",
    });

    await client.close();
    expect(transport.closed).toBe(true);
  });

  it("falls back to CODEX_DEFAULT_MODELS when model/list returns empty data", async () => {
    const transport = new MockCodexTransport();
    transport.onRequest = (req) => ({ id: req.id, result: { data: [] } });
    const client = new CodexAppServerClient({ transport });
    expect(await client.listModels()).toEqual(CODEX_DEFAULT_MODELS);
  });

  it("translates all streaming server notifications into typed AgentEvents", () => {
    const transport = new MockCodexTransport();
    const client = new CodexAppServerClient({ transport });
    const events: AgentEvent[] = [];
    client.onEvent((ev) => events.push(ev));

    transport.emitIncoming({
      method: "turn/started",
      params: { threadId: "t1", turn: { id: "turn_1" } },
    });
    transport.emitIncoming({
      method: "item/started",
      params: { threadId: "t1", turnId: "turn_1", item: { id: "i1", type: "commandExecution", command: "npm test" } },
    });
    transport.emitIncoming({
      method: "item/agentMessage/delta",
      params: { threadId: "t1", turnId: "turn_1", itemId: "m1", delta: "Running tests..." },
    });
    transport.emitIncoming({
      method: "item/reasoning/summaryTextDelta",
      params: { threadId: "t1", turnId: "turn_1", itemId: "r1", delta: "Checking edge cases" },
    });
    transport.emitIncoming({
      method: "item/commandExecution/outputDelta",
      params: { threadId: "t1", turnId: "turn_1", itemId: "i1", command: "npm test", delta: "PASS tests/app.test.ts\n" },
    });
    transport.emitIncoming({
      method: "item/fileChange/outputDelta",
      params: { threadId: "t1", turnId: "turn_1", itemId: "f1", delta: "+export const ok = true;\n" },
    });
    transport.emitIncoming({
      method: "turn/diff/updated",
      params: { threadId: "t1", turnId: "turn_1", diff: "diff --git a/x.ts b/x.ts\n" },
    });
    transport.emitIncoming({
      method: "item/completed",
      params: { threadId: "t1", turnId: "turn_1", item: { id: "i1", type: "commandExecution", status: "completed", aggregatedOutput: "All green" } },
    });
    transport.emitIncoming({
      method: "thread/tokenUsage/updated",
      params: { threadId: "t1", tokenUsage: { last: { inputTokens: 820, outputTokens: 215 } } },
    });
    transport.emitIncoming({
      method: "account/rateLimits/updated",
      params: { rateLimits: { primary: { usedPercent: 78, resetsAt: 1_700_010_000 }, planType: "plus" } },
    });
    transport.emitIncoming({
      method: "error",
      params: { error: { code: "QUOTA_HIT", message: "ChatGPT usage limit / allowance reached" }, willRetry: false },
    });
    transport.emitIncoming({
      method: "error",
      params: { error: { code: "HTTP_429", message: "Rate limit exceeded (429)" }, willRetry: true },
    });
    transport.emitIncoming({
      method: "error",
      params: { error: { code: "HTTP_401", message: "Auth token expired" }, willRetry: false },
    });
    transport.emitIncoming({
      method: "turn/completed",
      params: { threadId: "t1", turn: { id: "turn_1", status: "completed" } },
    });

    expect(events).toEqual([
      { type: "turn_started", threadId: "t1", turnId: "turn_1" },
      { type: "item_started", threadId: "t1", turnId: "turn_1", itemId: "i1", itemType: "commandExecution", title: "npm test" },
      { type: "message_delta", threadId: "t1", turnId: "turn_1", itemId: "m1", delta: "Running tests..." },
      { type: "reasoning_delta", threadId: "t1", turnId: "turn_1", itemId: "r1", delta: "Checking edge cases" },
      { type: "command_output_delta", threadId: "t1", turnId: "turn_1", itemId: "i1", command: "npm test", delta: "PASS tests/app.test.ts\n" },
      { type: "file_change_delta", threadId: "t1", turnId: "turn_1", itemId: "f1", diff: "+export const ok = true;\n" },
      { type: "turn_diff_updated", threadId: "t1", turnId: "turn_1", diff: "diff --git a/x.ts b/x.ts\n" },
      { type: "item_completed", threadId: "t1", turnId: "turn_1", itemId: "i1", itemType: "commandExecution", status: "completed", output: "All green" },
      { type: "token_usage_updated", threadId: "t1", inputTokens: 820, outputTokens: 215 },
      { type: "rate_limits_updated", primaryUsedPercent: 78, resetAtMs: 1_700_010_000_000, planType: "plus" },
      { type: "provider_error", code: "QUOTA_HIT", message: "ChatGPT usage limit / allowance reached", kind: "quota", recoverable: false },
      { type: "provider_error", code: "HTTP_429", message: "Rate limit exceeded (429)", kind: "rate_limit", recoverable: true },
      { type: "provider_error", code: "HTTP_401", message: "Auth token expired", kind: "auth", recoverable: false },
      { type: "turn_completed", threadId: "t1", turnId: "turn_1", status: "completed", error: undefined },
    ]);
  });

  it("handles bidirectional server requests (command approval, file change approval, auth refresh, and unknown methods)", async () => {
    const transport = new MockCodexTransport();
    const client = new CodexAppServerClient({ transport });
    const events: AgentEvent[] = [];
    client.onEvent((ev) => events.push(ev));

    // 1. Command execution approval
    transport.emitIncoming({
      id: "srv_req_1",
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "t1",
        turnId: "turn_1",
        command: "rm -rf dist && npm run build",
        reason: "Clean build directory",
      },
    });
    expect(events[0]).toEqual({
      type: "approval_requested",
      requestId: "srv_req_1",
      threadId: "t1",
      turnId: "turn_1",
      kind: "command_execution",
      title: "Approve command execution",
      description: "Clean build directory",
      command: "rm -rf dist && npm run build",
    });

    await client.respondToApproval("srv_req_1", "accept");
    expect(isJsonRpcResponse(transport.sent[0]!)).toBe(true);
    expect(transport.sent[0]).toEqual({ id: "srv_req_1", result: { decision: "accept" } });

    // 2. File change approval
    transport.emitIncoming({
      id: "srv_req_2",
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "t1",
        turnId: "turn_1",
        reason: "Update wrangler.jsonc",
        filePaths: ["wrangler.jsonc", "src/worker/index.ts"],
      },
    });
    expect(events[1]).toEqual({
      type: "approval_requested",
      requestId: "srv_req_2",
      threadId: "t1",
      turnId: "turn_1",
      kind: "file_change",
      title: "Approve file modifications",
      description: "Update wrangler.jsonc",
      filePaths: ["wrangler.jsonc", "src/worker/index.ts"],
    });

    await client.respondToApproval("srv_req_2", "decline");
    expect(transport.sent[1]).toEqual({ id: "srv_req_2", result: { decision: "decline" } });

    // 3. ChatGPT auth token refresh server request
    transport.emitIncoming({
      id: 99,
      method: "account/chatgptAuthTokens/refresh",
      params: { reason: "token_expired", previousAccountId: "acct_123" },
    });
    expect(events[2]).toEqual({
      type: "auth_refresh_requested",
      requestId: 99,
      reason: "token_expired",
      previousAccountId: "acct_123",
    });

    await client.respondToAuthRefresh(99, {
      accessToken: "fresh_proxy_sentinel",
      chatgptAccountId: "acct_123",
      chatgptPlanType: "plus",
    });
    expect(transport.sent[2]).toEqual({
      id: 99,
      result: {
        accessToken: "fresh_proxy_sentinel",
        chatgptAccountId: "acct_123",
        chatgptPlanType: "plus",
      },
    });

    // 4. Unknown server request cleanly replies with JSON-RPC -32601 Method Not Found
    transport.emitIncoming({
      id: "srv_unknown",
      method: "experimental/unsupportedMethod",
      params: {},
    });
    await Promise.resolve();
    expect(transport.sent[3]).toMatchObject({
      id: "srv_unknown",
      error: { code: -32601 },
    });
  });

  it("retries overload (-32001) errors with exponential backoff and fails immediately on non-overload errors", async () => {
    const sleepDelays: number[] = [];
    const transport = new MockCodexTransport();
    let attempts = 0;

    transport.onRequest = (req) => {
      attempts += 1;
      if (attempts <= 2) {
        return {
          id: req.id,
          error: { code: CODEX_OVERLOADED_ERROR_CODE, message: "Server overloaded" },
        };
      }
      return { id: req.id, result: { thread: { id: "thr_recovered" } } };
    };

    const client = new CodexAppServerClient({
      transport,
      maxRetriesOnOverload: 3,
      baseRetryDelayMs: 100,
      sleep: async (ms) => {
        sleepDelays.push(ms);
      },
    });

    const result = await client.startThread({ cwd: "/workspace" });
    expect(result).toEqual({ externalThreadId: "thr_recovered" });
    expect(attempts).toBe(3);
    expect(sleepDelays).toEqual([100, 200]);

    // Exhausting all overload retries rejects with CodexProtocolError(-32001) after 3 exponential waits
    sleepDelays.length = 0;
    transport.onRequest = (req) => ({
      id: req.id,
      error: { code: CODEX_OVERLOADED_ERROR_CODE, message: "Still overloaded" },
    });
    await expect(client.startThread({ cwd: "/workspace" })).rejects.toSatisfy(
      (err: unknown) => err instanceof CodexProtocolError && err.code === CODEX_OVERLOADED_ERROR_CODE,
    );
    expect(sleepDelays).toEqual([100, 200, 400]);

    // Non-overload error (-32602) fails immediately with ZERO retries
    sleepDelays.length = 0;
    transport.onRequest = (req) => ({
      id: req.id,
      error: { code: -32602, message: "Invalid turnId" },
    });
    await expect(client.interruptTurn("t1", "bad")).rejects.toSatisfy(
      (err: unknown) => err instanceof CodexProtocolError && err.code === -32602,
    );
    expect(sleepDelays).toEqual([]);
  });

  it("rejects in-flight requests on disconnect, emits TRANSPORT_DISCONNECTED, and resumes cleanly after reconnect", async () => {
    const transport1 = new MockCodexTransport();
    const client1 = new CodexAppServerClient({ transport: transport1 });
    const events: AgentEvent[] = [];
    client1.onEvent((ev) => events.push(ev));

    // Request with no server reply stays in flight
    const pendingTurn = client1.startTurn({
      externalThreadId: "thr_live",
      text: "Refactor checkout",
    });

    // Simulate sudden socket drop
    transport1.simulateDisconnect("ECONNRESET: sandbox container restarted");

    await expect(pendingTurn).rejects.toThrow("ECONNRESET: sandbox container restarted");
    expect(events).toContainEqual({
      type: "provider_error",
      code: "TRANSPORT_DISCONNECTED",
      message: "ECONNRESET: sandbox container restarted",
      kind: "provider_error",
      recoverable: true,
    });

    // Reconnect on a fresh transport and resume the same thread
    const transport2 = new MockCodexTransport();
    transport2.onRequest = (req) => {
      if (req.method === "initialize") {
        return { id: req.id, result: { serverInfo: { name: "codex-app-server", version: "2.4.0" } } };
      }
      if (req.method === "thread/resume") {
        return { id: req.id, result: { thread: { id: "thr_live" } } };
      }
      return null;
    };

    const client2 = new CodexAppServerClient({ transport: transport2 });
    await client2.initialize();
    const resumed = await client2.resumeThread("thr_live");
    expect(resumed).toEqual({ externalThreadId: "thr_live" });
  });
});

describe("OpenAI Sign in with ChatGPT (SIWC) OAuth 2.0 + PKCE contract", () => {
  const configuredSiwc: SiwcConfig = {
    issuer: "https://auth.openai.com",
    clientId: "client_starling_approved_123",
    clientSecret: "secret_starling_456",
    redirectUri: "https://starling.codes/auth/openai/callback",
  };

  it("reports explicit feature-gate blocker when OPENAI_SIWC_CLIENT_ID is absent and refuses OAuth calls", async () => {
    const disabledConfig: SiwcConfig = {
      issuer: "https://auth.openai.com",
      clientId: null,
      redirectUri: "https://starling.codes/auth/openai/callback",
    };

    const status = getSiwcFeatureStatus(disabledConfig);
    expect(status.enabled).toBe(false);
    expect(status.blocker).toContain("OPENAI_SIWC_CLIENT_ID");
    expect(status.partnerApplicationUrl).toBe(OPENAI_SIWC_PARTNER_WAITLIST_URL);

    // Whitespace-only clientId is also disabled
    expect(getSiwcFeatureStatus({ ...disabledConfig, clientId: "   " }).enabled).toBe(false);

    const tx = await createSiwcTransaction(disabledConfig.redirectUri, 1_700_000_000_000);
    expect(() => buildSiwcAuthorizationUrl(disabledConfig, tx)).toThrow(/OPENAI_SIWC_CLIENT_ID/);
    await expect(
      exchangeSiwcCode({ config: disabledConfig, code: "abc", codeVerifier: tx.codeVerifier }),
    ).rejects.toThrow(/OPENAI_SIWC_CLIENT_ID/);
    await expect(
      refreshSiwcToken({ config: disabledConfig, refreshToken: "rt_1" }),
    ).rejects.toThrow(/OPENAI_SIWC_CLIENT_ID/);

    // Configured clientId enables feature cleanly
    expect(getSiwcFeatureStatus(configuredSiwc)).toEqual({
      enabled: true,
      issuer: "https://auth.openai.com",
      blocker: null,
      partnerApplicationUrl: OPENAI_SIWC_PARTNER_WAITLIST_URL,
    });
  });

  it("creates PKCE transactions with valid RFC 7636 S256 challenge and builds exact authorization URL", async () => {
    const nowMs = 1_700_000_000_000;
    const tx1 = await createSiwcTransaction(configuredSiwc.redirectUri, nowMs);
    const tx2 = await createSiwcTransaction(configuredSiwc.redirectUri, nowMs);

    // Unique random values per transaction
    expect(tx1.state).not.toBe(tx2.state);
    expect(tx1.codeVerifier).not.toBe(tx2.codeVerifier);
    expect(tx1.nonce).not.toBe(tx2.nonce);
    expect(tx1.expiresAtMs).toBe(nowMs + 10 * 60 * 1_000);

    // Cryptographically verify S256 challenge == base64url(SHA-256(codeVerifier))
    const expectedChallenge = await computeS256(tx1.codeVerifier);
    expect(tx1.codeChallenge).toBe(expectedChallenge);
    expect(tx1.codeChallenge).not.toMatch(/[+/=]/);

    // Verify OAuth authorization URL parameters
    const authUrl = new URL(buildSiwcAuthorizationUrl(configuredSiwc, tx1));
    expect(authUrl.origin).toBe("https://auth.openai.com");
    expect(authUrl.pathname).toBe("/oauth/authorize");
    expect(authUrl.searchParams.get("response_type")).toBe("code");
    expect(authUrl.searchParams.get("client_id")).toBe(configuredSiwc.clientId);
    expect(authUrl.searchParams.get("redirect_uri")).toBe(configuredSiwc.redirectUri);
    expect(authUrl.searchParams.get("scope")).toBe(OPENAI_SIWC_SCOPES.join(" "));
    expect(authUrl.searchParams.get("state")).toBe(tx1.state);
    expect(authUrl.searchParams.get("nonce")).toBe(tx1.nonce);
    expect(authUrl.searchParams.get("code_challenge")).toBe(tx1.codeChallenge);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("audience")).toBe("https://api.openai.com/v1");
  });

  it("exchanges authorization code and refreshes tokens using x-www-form-urlencoded POST", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          access_token: "siwc_access_tok",
          refresh_token: "siwc_refresh_tok",
          token_type: "Bearer",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const exchanged = await exchangeSiwcCode({
      config: configuredSiwc,
      code: "auth_code_xyz",
      codeVerifier: "pkce_verifier_abc",
      fetchImpl: mockFetch,
    });
    expect(exchanged.access_token).toBe("siwc_access_tok");
    expect(calls[0]?.url).toBe("https://auth.openai.com/oauth/token");
    const exchangeBody = new URLSearchParams(String(calls[0]?.init?.body));
    expect(exchangeBody.get("grant_type")).toBe("authorization_code");
    expect(exchangeBody.get("client_id")).toBe(configuredSiwc.clientId);
    expect(exchangeBody.get("client_secret")).toBe(configuredSiwc.clientSecret);
    expect(exchangeBody.get("code")).toBe("auth_code_xyz");
    expect(exchangeBody.get("code_verifier")).toBe("pkce_verifier_abc");

    const refreshed = await refreshSiwcToken({
      config: configuredSiwc,
      refreshToken: "siwc_refresh_tok",
      fetchImpl: mockFetch,
    });
    expect(refreshed.access_token).toBe("siwc_access_tok");
    const refreshBody = new URLSearchParams(String(calls[1]?.init?.body));
    expect(refreshBody.get("grant_type")).toBe("refresh_token");
    expect(refreshBody.get("refresh_token")).toBe("siwc_refresh_tok");

    // Non-OK status throws cleanly
    const failingFetch: typeof fetch = async () => new Response("invalid_grant", { status: 400 });
    await expect(
      exchangeSiwcCode({
        config: configuredSiwc,
        code: "bad",
        codeVerifier: "v",
        fetchImpl: failingFetch,
      }),
    ).rejects.toThrow(/400/);
  });

  it("builds official Codex openai_chatgpt_plan provider CLI args", () => {
    const defaultArgs = buildCodexSiwcProviderArgs();
    expect(defaultArgs).toEqual([
      "-c",
      'model_provider="openai_chatgpt_plan"',
      "-c",
      'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
      "-c",
      'model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1"',
      "-c",
      'model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"',
      "-c",
      'model_providers.openai_chatgpt_plan.wire_api="responses"',
      "-c",
      "model_providers.openai_chatgpt_plan.requires_openai_auth=false",
      "-c",
      "model_providers.openai_chatgpt_plan.supports_websockets=false",
    ]);

    const customArgs = buildCodexSiwcProviderArgs("http://127.0.0.1:4100/v1");
    expect(customArgs).toContain(
      'model_providers.openai_chatgpt_plan.base_url="http://127.0.0.1:4100/v1"',
    );
  });
});
