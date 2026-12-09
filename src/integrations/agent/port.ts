import type { ReasoningEffort } from "../../domain/types.ts";

export interface AgentModelOption {
  readonly id: string;
  readonly label: string;
  readonly supportedEfforts: readonly ReasoningEffort[];
  readonly defaultEffort: ReasoningEffort;
  readonly isDefault?: boolean;
}

export type AgentApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

export type AgentEvent =
  | { readonly type: "turn_started"; readonly threadId: string; readonly turnId: string }
  | {
      readonly type: "turn_completed";
      readonly threadId: string;
      readonly turnId: string;
      readonly status: "completed" | "failed" | "interrupted";
      readonly error?: { readonly code: string; readonly message: string };
    }
  | {
      readonly type: "message_delta";
      readonly threadId: string;
      readonly turnId: string;
      readonly itemId: string;
      readonly delta: string;
    }
  | {
      readonly type: "reasoning_delta";
      readonly threadId: string;
      readonly turnId: string;
      readonly itemId: string;
      readonly delta: string;
    }
  | {
      readonly type: "command_output_delta";
      readonly threadId: string;
      readonly turnId: string;
      readonly itemId: string;
      readonly command?: string;
      readonly delta: string;
    }
  | {
      readonly type: "file_change_delta";
      readonly threadId: string;
      readonly turnId: string;
      readonly itemId: string;
      readonly diff: string;
    }
  | {
      readonly type: "turn_diff_updated";
      readonly threadId: string;
      readonly turnId: string;
      readonly diff: string;
    }
  | {
      readonly type: "item_started";
      readonly threadId: string;
      readonly turnId: string;
      readonly itemId: string;
      readonly itemType: string;
      readonly title: string;
    }
  | {
      readonly type: "item_completed";
      readonly threadId: string;
      readonly turnId: string;
      readonly itemId: string;
      readonly itemType: string;
      readonly status: "completed" | "failed";
      readonly output?: string;
    }
  | {
      readonly type: "approval_requested";
      readonly requestId: string | number;
      readonly threadId: string;
      readonly turnId: string;
      readonly kind: "command_execution" | "file_change" | "user_input";
      readonly title: string;
      readonly description: string;
      readonly command?: string;
      readonly filePaths?: readonly string[];
    }
  | {
      readonly type: "token_usage_updated";
      readonly threadId: string;
      readonly inputTokens: number;
      readonly outputTokens: number;
    }
  | {
      readonly type: "rate_limits_updated";
      readonly primaryUsedPercent: number | null;
      readonly resetAtMs: number | null;
      readonly planType: string | null;
    }
  | {
      readonly type: "auth_refresh_requested";
      readonly requestId: string | number;
      readonly reason: string;
      readonly previousAccountId: string | null;
    }
  | {
      readonly type: "provider_error";
      readonly code: string;
      readonly message: string;
      readonly kind: "auth" | "rate_limit" | "quota" | "provider_error";
      readonly recoverable: boolean;
    };

export interface StartAgentTurnParams {
  readonly externalThreadId: string;
  readonly text: string;
  readonly model?: string;
  readonly effort?: ReasoningEffort;
  readonly cwd?: string;
  readonly approvalPolicy?: "untrusted" | "on-failure" | "on-request" | "never";
}

export interface SteerAgentTurnParams {
  readonly externalThreadId: string;
  readonly expectedTurnId: string;
  readonly text: string;
}

/**
 * Minimal provider abstraction so additional agents can be integrated later
 * without sacrificing Codex app-server protocol capabilities.
 */
export interface CodingAgentProvider {
  readonly providerId: "codex";
  initialize(): Promise<{ serverName: string; version: string }>;
  listModels(): Promise<readonly AgentModelOption[]>;
  startThread(params: { cwd?: string; model?: string; approvalPolicy?: string }): Promise<{
    externalThreadId: string;
  }>;
  resumeThread(externalThreadId: string): Promise<{ externalThreadId: string }>;
  startTurn(params: StartAgentTurnParams): Promise<{ turnId: string }>;
  steerTurn(params: SteerAgentTurnParams): Promise<{ turnId: string }>;
  interruptTurn(externalThreadId: string, turnId: string): Promise<void>;
  respondToApproval(
    requestId: string | number,
    decision: AgentApprovalDecision,
  ): Promise<void>;
  respondToAuthRefresh(
    requestId: string | number,
    tokens: { accessToken: string; chatgptAccountId: string; chatgptPlanType: string | null },
  ): Promise<void>;
  onEvent(listener: (event: AgentEvent) => void): () => void;
  close(): Promise<void>;
}
