import type { WorkersAiBinding, WorkersAiRunInput } from "../integrations/workers-ai/agent.ts";

export interface AiToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface AiTurn {
  readonly text?: string;
  readonly toolCalls?: readonly AiToolCall[];
  readonly usage?: { readonly prompt: number; readonly completion: number; readonly cached?: number };
}

export type AiHandler = (input: WorkersAiRunInput, callIndex: number) => AiTurn | Promise<AiTurn>;

export interface ScriptedAi extends WorkersAiBinding {
  readonly calls: WorkersAiRunInput[];
}

/** A deterministic Workers AI binding that answers with whatever the handler returns (buffered chat-completions JSON). */
export function createScriptedAi(handler: AiHandler): ScriptedAi {
  const calls: WorkersAiRunInput[] = [];
  return {
    calls,
    async run(_model, input) {
      const turn = await handler(input, calls.length);
      calls.push(input);
      return {
        choices: [
          {
            message: {
              role: "assistant",
              content: turn.text ?? "",
              tool_calls: (turn.toolCalls ?? []).map((c, i) => ({
                id: `call_${calls.length}_${i}`,
                type: "function",
                function: { name: c.name, arguments: JSON.stringify(c.args) },
              })),
            },
            finish_reason: turn.toolCalls && turn.toolCalls.length > 0 ? "tool_calls" : "stop",
          },
        ],
        usage: {
          prompt_tokens: turn.usage?.prompt ?? 100,
          completion_tokens: turn.usage?.completion ?? 20,
          prompt_tokens_details: { cached_tokens: turn.usage?.cached ?? 0 },
        },
      };
    },
  };
}

/**
 * Local stand-in for Workers AI. It only reasons ("Simulated reply ...") unless the user message
 * starts with `/exec <shell command>` (calls `exec_command` once) or `/pr owner/repo#7` (calls
 * `github_inspect`, which attaches the pull request as a blocking resource), in which case it
 * reports the tool output. That is enough to exercise lazy sandbox provisioning and webhook
 * auto-settlement end to end without a model.
 */
export function createSimulatedAi(): ScriptedAi {
  return createScriptedAi((input) => {
    const last = input.messages[input.messages.length - 1];
    if (last?.role === "tool") {
      return { text: `Command finished.\n\n${String(last.content).slice(0, 2_000)}` };
    }
    const lastUser = [...input.messages].reverse().find((m) => m.role === "user");
    const text = typeof lastUser?.content === "string" ? lastUser.content : "";
    const exec = /^\/exec\s+(.+)$/s.exec(text.trim());
    const pr = /^\/pr\s+([\w.-]+)\/([\w.-]+)#(\d+)\b/.exec(text.trim());
    if (pr) {
      return { toolCalls: [{ name: "github_inspect", args: { owner: pr[1]!, repo: pr[2]!, kind: "pull_request", numberOrRef: Number(pr[3]) } }] };
    }
    if (exec) return { toolCalls: [{ name: "exec_command", args: { argv: ["sh", "-c", exec[1]!] } }] };
    return { text: `Simulated reply: ${text.slice(0, 200)}` };
  });
}
