import { publicationFixture } from "./publication-fixtures.ts";
import type { WorkersAiBinding, WorkersAiRunInput } from "../integrations/workers-ai/agent.ts";
import { THREAD_TITLE_SCHEMA_NAME } from "../integrations/workers-ai/thread-title.ts";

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
  /** Agent turns only: thread-title requests are answered separately and recorded in `titleCalls`. */
  readonly calls: WorkersAiRunInput[];
  readonly titleCalls: WorkersAiRunInput[];
}

/**
 * The simulation's thread title: the first request's opening line, as the model would shorten it.
 * Deterministic, so tests can name a thread by what they sent.
 */
function simulatedTitle(input: WorkersAiRunInput): string {
  const prompt = String(input.messages.at(-1)?.content ?? "");
  const firstRequest = /^User: (.*)$/m.exec(prompt)?.[1] ?? "";
  return firstRequest.trim().slice(0, 60) || "Untitled thread";
}

/** A deterministic Workers AI binding that answers with whatever the handler returns (buffered chat-completions JSON). */
export function createScriptedAi(
  handler: AiHandler,
  options: { readonly title?: (input: WorkersAiRunInput, callIndex: number) => string | Promise<string> } = {},
): ScriptedAi {
  const calls: WorkersAiRunInput[] = [];
  const titleCalls: WorkersAiRunInput[] = [];
  return {
    calls,
    titleCalls,
    async run(_model, input) {
      if (input.response_format?.type === "json_schema" && input.response_format.json_schema.name === THREAD_TITLE_SCHEMA_NAME) {
        titleCalls.push(input);
        const title = await (options.title ?? simulatedTitle)(input, titleCalls.length - 1);
        return {
          choices: [{ message: { role: "assistant", content: JSON.stringify({ title }) }, finish_reason: "stop" }],
          usage: { prompt_tokens: 50, completion_tokens: 8 },
        };
      }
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

/** Sample A2UI surface the simulated agent renders for `/ui`. */
const SAMPLE_A2UI = [
  '{"surfaceUpdate":{"surfaceId":"deploy","components":[',
  '{"id":"root","component":{"Column":{"children":{"explicitList":["title","env","notes","dry","actions"]}}}},',
  '{"id":"title","component":{"Text":{"text":{"literalString":"Deploy preview"},"usageHint":"h3"}}},',
  '{"id":"env","component":{"MultipleChoice":{"selections":{"path":"/form/env"},"maxAllowedSelections":1,"options":[{"label":{"literalString":"Staging"},"value":"staging"},{"label":{"literalString":"Production"},"value":"production"}]}}},',
  '{"id":"notes","component":{"TextField":{"label":{"literalString":"Release notes"},"text":{"path":"/form/notes"}}}},',
  '{"id":"dry","component":{"CheckBox":{"label":{"literalString":"Dry run"},"value":{"path":"/form/dry"}}}},',
  '{"id":"actions","component":{"Row":{"children":{"explicitList":["go","cancel"]}}}},',
  '{"id":"go","component":{"Button":{"primary":true,"child":"go_label","action":{"name":"deploy","context":[{"key":"env","value":{"path":"/form/env"}},{"key":"notes","value":{"path":"/form/notes"}},{"key":"dry","value":{"path":"/form/dry"}}]}}}},',
  '{"id":"go_label","component":{"Text":{"text":{"literalString":"Deploy"}}}},',
  '{"id":"cancel","component":{"Button":{"child":"cancel_label","action":{"name":"cancel"}}}},',
  '{"id":"cancel_label","component":{"Text":{"text":{"literalString":"Cancel"}}}}]}}',
  '{"dataModelUpdate":{"surfaceId":"deploy","path":"/form","contents":[{"key":"env","valueString":"staging"},{"key":"notes","valueString":""},{"key":"dry","valueBoolean":true}]}}',
  '{"beginRendering":{"surfaceId":"deploy","root":"root"}}',
].join("\n");

/**
 * Local stand-in for Workers AI. It only reasons ("Simulated reply ...") unless the user message
 * starts with a command:
 * - `/exec <shell command>` calls `exec_command` once and reports the output;
 * - `/pr owner/repo#7` calls `github_inspect` (attaches the PR as a blocking resource);
 * - `/delegate <instruction>` spawns a sub-agent with `thread_create_child`; the child's result
 *   comes back as a `<sub_agent_result>` message, which is acknowledged;
 * - `/ui` replies with an interactive A2UI surface; its actions come back as `a2ui-action` messages;
 * - `/fail` makes the model call fail, so the run fails and its error shows inline.
 * That is enough to exercise lazy sandbox provisioning, webhook auto-settlement, sub-agents and
 * A2UI end to end without a model.
 */
export function createSimulatedAi(): ScriptedAi {
  return createScriptedAi((input) => {
    const last = input.messages[input.messages.length - 1];
    const lastUser = [...input.messages].reverse().find((m) => m.role === "user");
    const text = typeof lastUser?.content === "string" ? lastUser.content : "";
    const trimmed = text.trim();
    const fixture = publicationFixture(input, trimmed);
    if (fixture) return fixture;
    if (last?.role === "tool") {
      if (last.name === "thread_create_child") return { text: "Delegated to a sub-agent. I will continue when it reports back." };
      return { text: `Command finished.\n\n${String(last.content).slice(0, 2_000)}` };
    }
    const exec = /^\/exec\s+(.+)$/s.exec(trimmed);
    const pr = /^\/pr\s+([\w.-]+)\/([\w.-]+)#(\d+)\b/.exec(trimmed);
    const delegate = /^\/delegate\s+(.+)$/s.exec(trimmed);
    if (pr) {
      return { toolCalls: [{ name: "github_inspect", args: { owner: pr[1]!, repo: pr[2]!, kind: "pull_request", numberOrRef: Number(pr[3]) } }] };
    }
    if (exec) return { toolCalls: [{ name: "exec_command", args: { argv: ["sh", "-c", exec[1]!] } }] };
    if (delegate) {
      return { toolCalls: [{ name: "thread_create_child", args: { title: delegate[1]!.slice(0, 60), instruction: delegate[1]! } }] };
    }
    if (trimmed.startsWith("<sub_agent_result")) {
      const body = /<sub_agent_result[^>]*>\n?([\s\S]*?)\n?<\/sub_agent_result>/.exec(trimmed)?.[1] ?? "";
      return { text: `The sub-agent reported back:\n\n> ${body.slice(0, 400)}` };
    }
    if (trimmed === "/fail") throw new Error("Simulated model failure (503 Service Unavailable)");
    if (trimmed === "/ui") return { text: `Pick where to deploy:\n\n\`\`\`a2ui\n${SAMPLE_A2UI}\n\`\`\`` };
    if (trimmed.startsWith("```a2ui-action")) {
      const json = /\n([\s\S]*?)\n```/.exec(trimmed)?.[1] ?? "{}";
      return { text: `Received your choice:\n\n\`\`\`json\n${json}\n\`\`\`` };
    }
    return { text: `Simulated reply: ${text.slice(0, 200)}` };
  });
}
