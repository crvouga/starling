import type { ReasoningEffort } from "../../domain/types.ts";

export type JsonRpcId = number | string;

export interface JsonRpcRequest {
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcNotification {
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcResponse {
  readonly id: JsonRpcId;
  readonly result?: unknown;
  readonly error?: JsonRpcError;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

/**
 * Official Codex app-server v2 protocol error codes & methods
 * verified directly against `codex app-server generate-ts`.
 */
export const CODEX_OVERLOADED_ERROR_CODE = -32001;

export type CodexClientMethod =
  | "initialize"
  | "account/read"
  | "account/login/start"
  | "account/login/cancel"
  | "account/logout"
  | "account/rateLimits/read"
  | "account/usage/read"
  | "model/list"
  | "thread/start"
  | "thread/resume"
  | "thread/read"
  | "thread/list"
  | "turn/start"
  | "turn/steer"
  | "turn/interrupt";

export type CodexServerNotificationMethod =
  | "thread/started"
  | "thread/status/changed"
  | "thread/tokenUsage/updated"
  | "turn/started"
  | "turn/completed"
  | "turn/diff/updated"
  | "item/started"
  | "item/completed"
  | "item/agentMessage/delta"
  | "item/reasoning/summaryTextDelta"
  | "item/reasoning/textDelta"
  | "item/commandExecution/outputDelta"
  | "item/fileChange/outputDelta"
  | "account/updated"
  | "account/login/completed"
  | "account/rateLimits/updated"
  | "error";

export type CodexServerRequestMethod =
  | "item/commandExecution/requestApproval"
  | "item/fileChange/requestApproval"
  | "item/tool/requestUserInput"
  | "account/chatgptAuthTokens/refresh";

export interface CodexInitializeParams {
  readonly clientInfo: {
    readonly name: string;
    readonly title: string;
    readonly version: string;
  };
  readonly capabilities?: {
    readonly experimentalApi?: boolean;
  };
}

export type CodexLoginParams =
  | { readonly type: "apiKey"; readonly apiKey: string }
  | {
      readonly type: "chatgptAuthTokens";
      readonly accessToken: string;
      readonly chatgptAccountId: string;
      readonly chatgptPlanType?: string | null;
    };

export interface CodexTurnStartParams {
  readonly threadId: string;
  readonly input: readonly { readonly type: "text"; readonly text: string }[];
  readonly model?: string | null;
  readonly effort?: ReasoningEffort | null;
  readonly cwd?: string | null;
  readonly approvalPolicy?: "untrusted" | "on-failure" | "on-request" | "never" | null;
}

export interface CodexTurnSteerParams {
  readonly threadId: string;
  readonly expectedTurnId: string;
  readonly input: readonly { readonly type: "text"; readonly text: string }[];
}

export interface CodexTransport {
  send(message: JsonRpcMessage): Promise<void>;
  onMessage(handler: (message: JsonRpcMessage) => void): () => void;
  onClose(handler: (reason?: string) => void): () => void;
  close(): Promise<void>;
}

export function isJsonRpcResponse(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return "id" in msg && !("method" in msg);
}

export function isJsonRpcServerRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return "id" in msg && "method" in msg;
}

export function isJsonRpcNotification(msg: JsonRpcMessage): msg is JsonRpcNotification {
  return !("id" in msg) && "method" in msg;
}
