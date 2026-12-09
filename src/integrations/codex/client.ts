import type { ReasoningEffort } from "../../domain/types.ts";
import type {
  AgentApprovalDecision,
  AgentEvent,
  AgentModelOption,
  CodingAgentProvider,
  StartAgentTurnParams,
  SteerAgentTurnParams,
} from "../agent/port.ts";
import {
  CODEX_OVERLOADED_ERROR_CODE,
  isJsonRpcNotification,
  isJsonRpcResponse,
  isJsonRpcServerRequest,
  type CodexLoginParams,
  type CodexTransport,
  type JsonRpcError,
  type JsonRpcId,
  type JsonRpcMessage,
} from "./protocol.ts";

export interface CodexClientOptions {
  readonly transport: CodexTransport;
  readonly clientName?: string;
  readonly clientTitle?: string;
  readonly clientVersion?: string;
  readonly maxRetriesOnOverload?: number;
  readonly baseRetryDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export const CODEX_DEFAULT_MODELS: readonly AgentModelOption[] = [
  {
    id: "gpt-5.3-codex",
    label: "GPT-5.3 Codex",
    supportedEfforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "medium",
    isDefault: true,
  },
  {
    id: "gpt-5.3-codex-spark",
    label: "GPT-5.3 Codex Spark",
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "low",
  },
  {
    id: "gpt-5.2-codex",
    label: "GPT-5.2 Codex",
    supportedEfforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "medium",
  },
];

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
}

export class CodexProtocolError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(error: JsonRpcError) {
    super(error.message);
    this.name = "CodexProtocolError";
    this.code = error.code;
    this.data = error.data;
  }
}

export class CodexAppServerClient implements CodingAgentProvider {
  readonly providerId = "codex" as const;
  readonly #transport: CodexTransport;
  readonly #clientName: string;
  readonly #clientTitle: string;
  readonly #clientVersion: string;
  readonly #maxRetriesOnOverload: number;
  readonly #baseRetryDelayMs: number;
  readonly #sleep: (ms: number) => Promise<void>;

  #nextId = 1;
  #pending = new Map<JsonRpcId, PendingRequest>();
  #listeners = new Set<(event: AgentEvent) => void>();
  #unsubMessage: () => void;
  #unsubClose: () => void;
  #initialized = false;

  constructor(options: CodexClientOptions) {
    this.#transport = options.transport;
    this.#clientName = options.clientName ?? "starling";
    this.#clientTitle = options.clientTitle ?? "Starling Cloud IDE";
    this.#clientVersion = options.clientVersion ?? "1.0.0";
    this.#maxRetriesOnOverload = options.maxRetriesOnOverload ?? 3;
    this.#baseRetryDelayMs = options.baseRetryDelayMs ?? 150;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

    this.#unsubMessage = this.#transport.onMessage((msg) => this.#handleIncoming(msg));
    this.#unsubClose = this.#transport.onClose((reason) => {
      const error = new Error(reason ?? "Codex app-server transport disconnected");
      for (const pending of this.#pending.values()) {
        pending.reject(error);
      }
      this.#pending.clear();
      this.#emit({
        type: "provider_error",
        code: "TRANSPORT_DISCONNECTED",
        message: error.message,
        kind: "provider_error",
        recoverable: true,
      });
    });
  }

  async initialize(): Promise<{ serverName: string; version: string }> {
    if (this.#initialized) {
      return { serverName: "codex-app-server", version: this.#clientVersion };
    }
    const result = (await this.request("initialize", {
      clientInfo: {
        name: this.#clientName,
        title: this.#clientTitle,
        version: this.#clientVersion,
      },
      capabilities: {
        experimentalApi: true,
      },
    })) as { userAgent?: string; serverInfo?: { name?: string; version?: string } } | undefined;

    await this.#transport.send({ method: "initialized", params: {} });
    this.#initialized = true;
    return {
      serverName: result?.serverInfo?.name ?? "codex-app-server",
      version: result?.serverInfo?.version ?? result?.userAgent ?? "v2",
    };
  }

  async login(params: CodexLoginParams): Promise<unknown> {
    return this.request("account/login/start", params);
  }

  async readAccount(): Promise<unknown> {
    return this.request("account/read", { refreshToken: false });
  }

  async readRateLimits(): Promise<{
    primaryUsedPercent: number | null;
    resetAtMs: number | null;
    planType: string | null;
  }> {
    const res = (await this.request("account/rateLimits/read", {})) as
      | {
          rateLimits?: {
            primary?: { usedPercent?: number; resetsAt?: number };
            planType?: string | null;
          };
        }
      | undefined;
    return {
      primaryUsedPercent: res?.rateLimits?.primary?.usedPercent ?? null,
      resetAtMs:
        res?.rateLimits?.primary?.resetsAt !== undefined
          ? res.rateLimits.primary.resetsAt * 1000
          : null,
      planType: res?.rateLimits?.planType ?? null,
    };
  }

  async listModels(): Promise<readonly AgentModelOption[]> {
    const res = (await this.request("model/list", {})) as
      | {
          data?: Array<{
            id: string;
            displayName?: string;
            defaultReasoningEffort?: ReasoningEffort;
            supportedReasoningEfforts?: Array<{ reasoningEffort: ReasoningEffort }>;
            isDefault?: boolean;
          }>;
        }
      | undefined;

    if (!res?.data || res.data.length === 0) return CODEX_DEFAULT_MODELS;
    return res.data.map((m) => ({
      id: m.id,
      label: m.displayName ?? m.id,
      supportedEfforts:
        m.supportedReasoningEfforts?.map((e) => e.reasoningEffort) ?? [
          "low",
          "medium",
          "high",
          "xhigh",
        ],
      defaultEffort: m.defaultReasoningEffort ?? "medium",
      isDefault: m.isDefault,
    }));
  }

  async startThread(params: {
    cwd?: string;
    model?: string;
    approvalPolicy?: string;
  }): Promise<{ externalThreadId: string }> {
    const res = (await this.request("thread/start", {
      cwd: params.cwd ?? null,
      model: params.model ?? null,
      approvalPolicy: params.approvalPolicy ?? "on-request",
    })) as { thread: { id: string } };
    return { externalThreadId: res.thread.id };
  }

  async resumeThread(externalThreadId: string): Promise<{ externalThreadId: string }> {
    const res = (await this.request("thread/resume", {
      threadId: externalThreadId,
    })) as { thread: { id: string } };
    return { externalThreadId: res.thread.id };
  }

  async startTurn(params: StartAgentTurnParams): Promise<{ turnId: string }> {
    const res = (await this.request("turn/start", {
      threadId: params.externalThreadId,
      input: [{ type: "text", text: params.text }],
      model: params.model ?? null,
      effort: params.effort ?? null,
      cwd: params.cwd ?? null,
      approvalPolicy: params.approvalPolicy ?? "on-request",
    })) as { turn: { id: string } };
    return { turnId: res.turn.id };
  }

  async steerTurn(params: SteerAgentTurnParams): Promise<{ turnId: string }> {
    const res = (await this.request("turn/steer", {
      threadId: params.externalThreadId,
      expectedTurnId: params.expectedTurnId,
      input: [{ type: "text", text: params.text }],
    })) as { turnId?: string; turn?: { id: string } };
    return { turnId: res.turnId ?? res.turn?.id ?? params.expectedTurnId };
  }

  async interruptTurn(externalThreadId: string, turnId: string): Promise<void> {
    await this.request("turn/interrupt", {
      threadId: externalThreadId,
      turnId,
    });
  }

  async respondToApproval(
    requestId: string | number,
    decision: AgentApprovalDecision,
  ): Promise<void> {
    await this.#transport.send({
      id: requestId,
      result: { decision },
    });
  }

  async respondToAuthRefresh(
    requestId: string | number,
    tokens: { accessToken: string; chatgptAccountId: string; chatgptPlanType: string | null },
  ): Promise<void> {
    await this.#transport.send({
      id: requestId,
      result: tokens,
    });
  }

  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.#unsubMessage();
    this.#unsubClose();
    await this.#transport.close();
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    let attempt = 0;
    while (true) {
      const id = this.#nextId++;
      try {
        return await this.#sendSingleRequest(id, method, params);
      } catch (err) {
        if (
          err instanceof CodexProtocolError &&
          err.code === CODEX_OVERLOADED_ERROR_CODE &&
          attempt < this.#maxRetriesOnOverload
        ) {
          const delay = this.#baseRetryDelayMs * 2 ** attempt;
          attempt += 1;
          await this.#sleep(delay);
          continue;
        }
        throw err;
      }
    }
  }

  #sendSingleRequest(id: JsonRpcId, method: string, params?: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      void this.#transport.send({ id, method, params }).catch((err: unknown) => {
        this.#pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  #handleIncoming(message: JsonRpcMessage): void {
    if (isJsonRpcResponse(message)) {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error) {
        pending.reject(new CodexProtocolError(message.error));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (isJsonRpcServerRequest(message)) {
      this.#handleServerRequest(message.id, message.method, message.params);
      return;
    }

    if (isJsonRpcNotification(message)) {
      this.#handleNotification(message.method, message.params);
    }
  }

  #handleServerRequest(id: JsonRpcId, method: string, rawParams: unknown): void {
    const p = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "item/commandExecution/requestApproval":
        this.#emit({
          type: "approval_requested",
          requestId: id,
          threadId: String(p.threadId ?? ""),
          turnId: String(p.turnId ?? ""),
          kind: "command_execution",
          title: "Approve command execution",
          description: String(p.reason ?? p.command ?? "Codex wants to run a shell command"),
          command: typeof p.command === "string" ? p.command : undefined,
        });
        break;

      case "item/fileChange/requestApproval":
        this.#emit({
          type: "approval_requested",
          requestId: id,
          threadId: String(p.threadId ?? ""),
          turnId: String(p.turnId ?? ""),
          kind: "file_change",
          title: "Approve file modifications",
          description: String(p.reason ?? "Codex wants to modify workspace files"),
          filePaths: Array.isArray(p.filePaths)
            ? p.filePaths.map((x) => String(x))
            : undefined,
        });
        break;

      case "item/tool/requestUserInput":
        this.#emit({
          type: "approval_requested",
          requestId: id,
          threadId: String(p.threadId ?? ""),
          turnId: String(p.turnId ?? ""),
          kind: "user_input",
          title: "Agent requested input",
          description: String(p.prompt ?? "Clarification needed to continue"),
        });
        break;

      case "account/chatgptAuthTokens/refresh":
        this.#emit({
          type: "auth_refresh_requested",
          requestId: id,
          reason: String(p.reason ?? "unauthorized"),
          previousAccountId:
            typeof p.previousAccountId === "string" ? p.previousAccountId : null,
        });
        break;

      default:
        // Unknown server request: reject cleanly instead of hanging.
        void this.#transport.send({
          id,
          error: { code: -32601, message: `Unsupported server request '${method}'` },
        });
    }
  }

  #handleNotification(method: string, rawParams: unknown): void {
    const p = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "turn/started": {
        const turn = (p.turn ?? {}) as Record<string, unknown>;
        this.#emit({
          type: "turn_started",
          threadId: String(p.threadId ?? ""),
          turnId: String(turn.id ?? ""),
        });
        break;
      }
      case "turn/completed": {
        const turn = (p.turn ?? {}) as Record<string, unknown>;
        const err = turn.error as { code?: string; message?: string } | undefined;
        const status =
          turn.status === "failed"
            ? "failed"
            : turn.status === "interrupted"
              ? "interrupted"
              : "completed";
        this.#emit({
          type: "turn_completed",
          threadId: String(p.threadId ?? ""),
          turnId: String(turn.id ?? ""),
          status,
          error: err ? { code: err.code ?? "TURN_ERROR", message: err.message ?? "Turn failed" } : undefined,
        });
        break;
      }
      case "item/agentMessage/delta":
        this.#emit({
          type: "message_delta",
          threadId: String(p.threadId ?? ""),
          turnId: String(p.turnId ?? ""),
          itemId: String(p.itemId ?? ""),
          delta: String(p.delta ?? ""),
        });
        break;
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        this.#emit({
          type: "reasoning_delta",
          threadId: String(p.threadId ?? ""),
          turnId: String(p.turnId ?? ""),
          itemId: String(p.itemId ?? ""),
          delta: String(p.delta ?? ""),
        });
        break;
      case "item/commandExecution/outputDelta":
        this.#emit({
          type: "command_output_delta",
          threadId: String(p.threadId ?? ""),
          turnId: String(p.turnId ?? ""),
          itemId: String(p.itemId ?? ""),
          command: typeof p.command === "string" ? p.command : undefined,
          delta: String(p.delta ?? ""),
        });
        break;
      case "item/fileChange/outputDelta":
        this.#emit({
          type: "file_change_delta",
          threadId: String(p.threadId ?? ""),
          turnId: String(p.turnId ?? ""),
          itemId: String(p.itemId ?? ""),
          diff: String(p.delta ?? ""),
        });
        break;
      case "turn/diff/updated":
        this.#emit({
          type: "turn_diff_updated",
          threadId: String(p.threadId ?? ""),
          turnId: String(p.turnId ?? ""),
          diff: String(p.diff ?? ""),
        });
        break;
      case "item/started": {
        const item = (p.item ?? {}) as Record<string, unknown>;
        this.#emit({
          type: "item_started",
          threadId: String(p.threadId ?? ""),
          turnId: String(p.turnId ?? ""),
          itemId: String(item.id ?? ""),
          itemType: String(item.type ?? "unknown"),
          title: String(item.command ?? item.title ?? item.type ?? "Tool step"),
        });
        break;
      }
      case "item/completed": {
        const item = (p.item ?? {}) as Record<string, unknown>;
        this.#emit({
          type: "item_completed",
          threadId: String(p.threadId ?? ""),
          turnId: String(p.turnId ?? ""),
          itemId: String(item.id ?? ""),
          itemType: String(item.type ?? "unknown"),
          status: item.status === "failed" ? "failed" : "completed",
          output: typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : undefined,
        });
        break;
      }
      case "thread/tokenUsage/updated": {
        const usage = (p.tokenUsage ?? p.usage ?? {}) as Record<string, unknown>;
        const last = (usage.last ?? usage) as Record<string, unknown>;
        this.#emit({
          type: "token_usage_updated",
          threadId: String(p.threadId ?? ""),
          inputTokens: Number(last.inputTokens ?? last.input_tokens ?? 0),
          outputTokens: Number(last.outputTokens ?? last.output_tokens ?? 0),
        });
        break;
      }
      case "account/rateLimits/updated": {
        const rl = (p.rateLimits ?? {}) as Record<string, unknown>;
        const primary = (rl.primary ?? {}) as Record<string, unknown>;
        this.#emit({
          type: "rate_limits_updated",
          primaryUsedPercent:
            typeof primary.usedPercent === "number" ? primary.usedPercent : null,
          resetAtMs: typeof primary.resetsAt === "number" ? primary.resetsAt * 1000 : null,
          planType: typeof rl.planType === "string" ? rl.planType : null,
        });
        break;
      }
      case "error": {
        const errObj = (p.error ?? p) as Record<string, unknown>;
        const msg = String(errObj.message ?? "Codex provider error");
        const lower = msg.toLowerCase();
        const kind = lower.includes("rate limit") || lower.includes("429")
          ? "rate_limit"
          : lower.includes("quota") || lower.includes("allowance") || lower.includes("usage limit")
            ? "quota"
            : lower.includes("auth") || lower.includes("401") || lower.includes("token")
              ? "auth"
              : "provider_error";
        this.#emit({
          type: "provider_error",
          code: String(errObj.code ?? kind.toUpperCase()),
          message: msg,
          kind,
          recoverable: p.willRetry !== false,
        });
        break;
      }
      default:
        break;
    }
  }

  #emit(event: AgentEvent): void {
    for (const listener of this.#listeners) {
      listener(event);
    }
  }
}
