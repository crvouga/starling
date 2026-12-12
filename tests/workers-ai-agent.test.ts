import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  compactionTriggerTokens,
  DEFAULT_WORKERS_AI_MODEL,
  mapReasoningEffortToWorkersAi,
  WORKERS_AI_RUN_LIMITS,
  workersAiModelChain,
} from "../src/domain/ai-config.ts";
import { checkInferenceQuota } from "../src/domain/cost.ts";
import { AgentToolRegistry, type AgentToolContext } from "../src/integrations/agent/tools.ts";
import {
  buildWorkersAiToolSchemas,
  compactConversationMessages,
  consumeWorkersAiResponse,
  createCloudflareRestWorkersAiBinding,
  isTransientWorkersAiError,
  runWorkersAiAgentTurn,
  runWorkersAiStructuredOutput,
  AGENT_SYSTEM_PROMPT,
  type AgentTurnStepEvent,
  type WorkersAiBinding,
  type WorkersAiChatMessage,
  type WorkersAiRunInput,
  type WorkersAiRunOptions,
  type WorkersAiUsage,
} from "../src/integrations/workers-ai/agent.ts";

function createSseStream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

function makeToolContext(overrides?: Partial<AgentToolContext>): AgentToolContext {
  return {
    actorUserId: "user_1",
    threadId: "thr_ai_1",
    threadOwnerUserId: "user_1",
    ...overrides,
  };
}

describe("Workers AI response parsing (consumeWorkersAiResponse)", () => {
  it("parses chunked SSE ReadableStream with mid-JSON chunk splits, tool_calls deltas, usage, and [DONE]", async () => {
    const fullSse = [
      'data: {"choices":[{"delta":{"content":"Inspecting "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"repository..."}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"fs_","arguments":"{\\"sandboxId\\":\\"sbx_1\\","}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"\\"path\\":\\"package.json\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_2","function":{"name":"thread_status","arguments":"{\\"targetThreadId\\":\\"thr_ai_1\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":1420,"completion_tokens":88,"prompt_tokens_details":{"cached_tokens":900}}}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    // Slice into arbitrary 17-byte chunks to verify UTF-8 & line reassembly across boundaries
    const chunks: string[] = [];
    for (let i = 0; i < fullSse.length; i += 17) {
      chunks.push(fullSse.slice(i, i + 17));
    }

    const deltas: string[] = [];
    const parsed = await consumeWorkersAiResponse(createSseStream(chunks), {
      onTextDelta: (d) => deltas.push(d),
    });

    expect(deltas.join("")).toBe("Inspecting repository...");
    expect(parsed.text).toBe("Inspecting repository...");
    expect(parsed.finishReason).toBe("tool_calls");
    expect(parsed.toolCalls).toEqual([
      {
        id: "call_1",
        type: "function",
        function: {
          name: "fs_read",
          arguments: '{"sandboxId":"sbx_1","path":"package.json"}',
        },
      },
      {
        id: "call_2",
        type: "function",
        function: {
          name: "thread_status",
          arguments: '{"targetThreadId":"thr_ai_1"}',
        },
      },
    ]);
    expect(parsed.usage).toEqual({
      inputTokens: 1420,
      cachedInputTokens: 900,
      outputTokens: 88,
    });
  });

  it("parses Cloudflare native { response } SSE chunks and ignores malformed non-JSON lines gracefully", async () => {
    const stream = createSseStream([
      ": heartbeat comment\n",
      'data: {"response":"Hello "}\n',
      "data: {not-valid-json\n",
      'data: {"response":"Starling!"}\n',
      "data: [DONE]\n",
    ]);

    const deltas: string[] = [];
    const parsed = await consumeWorkersAiResponse(stream, {
      onTextDelta: (d) => deltas.push(d),
    });

    expect(deltas).toEqual(["Hello ", "Starling!"]);
    expect(parsed.text).toBe("Hello Starling!");
    expect(parsed.toolCalls).toEqual([]);
    expect(parsed.finishReason).toBe("stop");
    expect(parsed.usage.outputTokens).toBeGreaterThan(0);
  });

  it("parses buffered JSON responses in both OpenAI choices format and native Workers AI format", async () => {
    const openAiDeltas: string[] = [];
    const openAiParsed = await consumeWorkersAiResponse(
      {
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              content: "Checking file",
              tool_calls: [
                {
                  id: "tc_1",
                  type: "function",
                  function: {
                    name: "fs_read",
                    arguments: { sandboxId: "sbx_1", path: "README.md" },
                  },
                },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 500,
          completion_tokens: 40,
          prompt_tokens_details: { cached_tokens: 300 },
        },
      },
      { onTextDelta: (d) => openAiDeltas.push(d) },
    );

    expect(openAiDeltas).toEqual(["Checking file"]);
    expect(openAiParsed.text).toBe("Checking file");
    expect(openAiParsed.finishReason).toBe("tool_calls");
    expect(openAiParsed.toolCalls).toHaveLength(1);
    expect(openAiParsed.toolCalls[0]?.function.name).toBe("fs_read");
    expect(JSON.parse(openAiParsed.toolCalls[0]!.function.arguments)).toEqual({
      sandboxId: "sbx_1",
      path: "README.md",
    });
    expect(openAiParsed.usage).toEqual({
      inputTokens: 500,
      cachedInputTokens: 300,
      outputTokens: 40,
    });

    // Native Workers AI `{ response, tool_calls }` shape
    const nativeParsed = await consumeWorkersAiResponse({
      response: "Done",
      tool_calls: [{ name: "github_repos", arguments: { perPage: 10 } }],
    });
    expect(nativeParsed.text).toBe("Done");
    expect(nativeParsed.finishReason).toBe("tool_calls");
    expect(nativeParsed.toolCalls[0]).toEqual({
      id: "call_1",
      type: "function",
      function: { name: "github_repos", arguments: '{"perPage":10}' },
    });
  });

  it("aborts SSE parsing cleanly when AbortSignal triggers mid-stream", async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();
    let pullCount = 0;

    const slowStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        pullCount += 1;
        if (pullCount === 1) {
          ctrl.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"First"}}]}\n\n'));
          controller.abort();
        } else {
          ctrl.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Second"}}]}\n\n'));
          ctrl.close();
        }
      },
    });

    await expect(
      consumeWorkersAiResponse(slowStream, { signal: controller.signal }),
    ).rejects.toThrow(/cancelled/i);
  });
});

describe("Workers AI deterministic context compaction (compactConversationMessages)", () => {
  it("leaves short histories untouched while bounding oversized tool outputs", () => {
    const messages: WorkersAiChatMessage[] = [
      { role: "system", content: AGENT_SYSTEM_PROMPT },
      { role: "user", content: "Read the build log" },
      {
        role: "tool",
        tool_call_id: "call_1",
        name: "process_logs",
        content: "L".repeat(500),
      },
    ];

    const result = compactConversationMessages(messages, {
      triggerTokens: 10_000,
      keepRecentMessages: 4,
      maxToolOutputChars: 120,
    });

    expect(result.compacted).toBe(false);
    expect(result.droppedCount).toBe(0);
    expect(result.messages).toHaveLength(3);
    const toolMsg = result.messages[2]!;
    expect(toolMsg.role).toBe("tool");
    if (toolMsg.role === "tool") {
      expect(toolMsg.content).toContain("truncated 380 chars");
      expect(toolMsg.content.length).toBeLessThan(200);
    }
  });

  it("preserves stable system prompt prefix and recent messages while summarizing older entries deterministically", () => {
    const messages: WorkersAiChatMessage[] = [
      { role: "system", content: AGENT_SYSTEM_PROMPT },
    ];
    for (let i = 1; i <= 16; i++) {
      messages.push({
        role: "user",
        content: `Step ${i}: inspect module_${i}.ts ${"context ".repeat(35)}`,
      });
      messages.push({
        role: "assistant",
        content: `Checked module_${i}.ts and updated assertions ${"details ".repeat(35)}`,
        tool_calls: [
          {
            id: `call_${i}`,
            type: "function",
            function: {
              name: "fs_read",
              arguments: JSON.stringify({ sandboxId: "sbx_1", path: `src/module_${i}.ts` }),
            },
          },
        ],
      });
      messages.push({
        role: "tool",
        tool_call_id: `call_${i}`,
        name: "fs_read",
        content: `export const value_${i} = ${i}; ${"code ".repeat(40)}`,
      });
    }

    const first = compactConversationMessages(messages, {
      triggerTokens: 800,
      keepRecentMessages: 6,
    });
    const second = compactConversationMessages(messages, {
      triggerTokens: 800,
      keepRecentMessages: 6,
    });

    // Pure determinism
    expect(first).toEqual(second);
    expect(first.compacted).toBe(true);
    expect(first.droppedCount).toBe(48 - 6);
    // System prompt prefix stays verbatim at index 0 for KV prefix cache reuse
    expect(first.messages[0]).toEqual({ role: "system", content: AGENT_SYSTEM_PROMPT });
    // Compacted summary injected right after system prompt
    expect(first.messages[1]?.role).toBe("system");
    const summaryContent = first.messages[1]?.content ?? "";
    expect(summaryContent).toContain("Compacted summary of 42 earlier conversation entries");
    expect(summaryContent).toContain("[tools: fs_read(");
    expect(summaryContent.length).toBeLessThanOrEqual(12_000);
    // Every user request survives compaction.
    for (let i = 1; i <= 14; i++) expect(summaryContent).toContain(`Step ${i}: inspect module_${i}.ts`);
    // Exact 6 most recent non-system messages preserved in order
    expect(first.messages.slice(2)).toEqual(messages.slice(-6));
    expect(first.estimatedTokens).toBeLessThan(
      compactConversationMessages(messages, { triggerTokens: 1_000_000 }).estimatedTokens,
    );
  });
});

describe("compaction keeps what the agent needs to make progress", () => {
  const longHistory = (steps: number): WorkersAiChatMessage[] => {
    const messages: WorkersAiChatMessage[] = [{ role: "system", content: AGENT_SYSTEM_PROMPT }];
    messages.push({ role: "user", content: "Fix the flaky sidebar test and open a PR" });
    for (let i = 1; i <= steps; i++) {
      messages.push({
        role: "assistant",
        content: `Reading file ${i}`,
        tool_calls: [{ id: `c${i}`, type: "function", function: { name: "fs_read", arguments: JSON.stringify({ path: `f${i}.ts` }) } }],
      });
      messages.push({ role: "tool", tool_call_id: `c${i}`, name: "fs_read", content: `contents of f${i} ${"x".repeat(2_000)}` });
    }
    return messages;
  };

  it("keeps the user's request and the newest steps when the summary is over budget", () => {
    const result = compactConversationMessages(longHistory(200), { triggerTokens: 2_000, keepRecentMessages: 4 });
    const summary = result.messages[1]!.content ?? "";
    expect(summary).toContain("Fix the flaky sidebar test and open a PR");
    expect(summary).toContain("older steps omitted");
    expect(summary).toContain("f195.ts");
    expect(summary).not.toContain('"f2.ts"');
    expect(summary.length).toBeLessThanOrEqual(12_000);
  });

  it("never starts the kept window on an orphaned tool result", () => {
    for (const keep of [1, 2, 3, 4, 5]) {
      const result = compactConversationMessages(longHistory(10), { triggerTokens: 500, keepRecentMessages: keep });
      const firstKept = result.messages[2]!;
      expect(firstKept.role).not.toBe("tool");
    }
  });

  it("waits until context is actually scarce for large-context models", () => {
    expect(compactionTriggerTokens("@cf/deepseek-ai/deepseek-v4.1-flash-1017")).toBe(96_000);
    expect(compactionTriggerTokens("@cf/openai/gpt-oss-120b")).toBe(64_000);
    expect(compactionTriggerTokens("@cf/qwen/qwen3-30b-a3b-fp8")).toBe(24_000);
  });
});

describe("long runs stay productive and always answer", () => {
  /** A model that reads the same file forever, but answers in prose when tools are switched off. */
  const loopingAi = (seen: WorkersAiRunInput[]): WorkersAiBinding => ({
    async run(_model, input) {
      seen.push(input);
      if (input.tool_choice === "none") {
        return { choices: [{ finish_reason: "stop", message: { content: "Read index.ts. Not done: the fix. Reply continue." } }] };
      }
      return {
        choices: [{
          finish_reason: "tool_calls",
          message: {
            content: null,
            tool_calls: [{ id: `c${seen.length}`, type: "function", function: { name: "fs_read", arguments: JSON.stringify({ path: "index.ts" }) } }],
          },
        }],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      };
    },
  });

  it("refuses the third identical call and reports progress when the step limit is reached", async () => {
    let reads = 0;
    const registry = new AgentToolRegistry({ async fs_read() { reads += 1; return { content: "ok" }; } });
    const seen: WorkersAiRunInput[] = [];
    const events: AgentTurnStepEvent[] = [];
    const result = await runWorkersAiAgentTurn({
      ai: loopingAi(seen),
      threadId: "thr_loop",
      effort: "medium",
      history: [{ role: "user", content: "Fix index.ts" }],
      toolRegistry: registry,
      toolContext: makeToolContext(),
      checkQuota: () => ({ allowed: true }),
      maxSteps: 5,
      onStepEvent: (e) => events.push(e),
    });
    expect(reads).toBe(2);
    const refused = events.filter((e) => e.kind === "tool_end" && e.ok === false);
    expect(refused).toHaveLength(3);
    expect(refused[0]?.output).toContain("Repeated call not run");

    expect(result.status).toBe("quota_exceeded");
    expect(result.errorCode).toBe("MAX_STEPS_EXCEEDED");
    expect(result.wrappedUp).toBe(true);
    expect(result.finalText).toContain("Reply continue");
    const wrap = seen.at(-1)!;
    expect(wrap.tool_choice).toBe("none");
    expect(String(wrap.messages.at(-1)?.content)).toContain("step limit");
  });

  it("lets an identical read run again after a write may have changed its result", async () => {
    let reads = 0;
    const registry = new AgentToolRegistry({
      async fs_read() { reads += 1; return { content: String(reads) }; },
      async fs_write() { return { written: "index.ts" }; },
    });
    const script = ["fs_read", "fs_read", "fs_write", "fs_read"];
    let i = 0;
    const ai: WorkersAiBinding = {
      async run() {
        const name = script[i++];
        if (!name) return { choices: [{ finish_reason: "stop", message: { content: "done" } }] };
        return { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [
          { id: `c${i}`, type: "function", function: { name, arguments: JSON.stringify({ path: "index.ts" }) } },
        ] } }] };
      },
    };
    const result = await runWorkersAiAgentTurn({
      ai, threadId: "thr_rw", effort: "medium", history: [{ role: "user", content: "edit" }],
      toolRegistry: registry, toolContext: makeToolContext(), checkQuota: () => ({ allowed: true }),
    });
    expect(result.status).toBe("completed");
    expect(reads).toBe(3);
  });

  it("does not spend a wrap-up call when the monthly budget is the reason to stop", async () => {
    const seen: WorkersAiRunInput[] = [];
    const result = await runWorkersAiAgentTurn({
      ai: loopingAi(seen), threadId: "thr_budget", effort: "medium", history: [{ role: "user", content: "go" }],
      toolRegistry: new AgentToolRegistry({ async fs_read() { return { content: "ok" }; } }),
      toolContext: makeToolContext(),
      checkQuota: () => ({ allowed: false, code: "MONTHLY_BUDGET_EXCEEDED", message: "cap" }),
    });
    expect(seen).toHaveLength(0);
    expect(result.wrappedUp).toBeFalsy();
  });
});

describe("Workers AI agent tool-calling loop (runWorkersAiAgentTurn)", () => {
  it("executes multi-step tool loop, forwards tool outputs, streams final text, tracks usage, and passes x-session-affinity", async () => {
    const calls: Array<{
      model: string;
      inputs: WorkersAiRunInput;
      options?: WorkersAiRunOptions;
    }> = [];
    const invokedTools: Array<{ name: string; input: unknown }> = [];

    const ai: WorkersAiBinding = {
      async run(model, inputs, options) {
        calls.push({ model, inputs, options });
        if (calls.length === 1) {
          return createSseStream([
            'data: {"choices":[{"delta":{"content":"Let me inspect package.json. "}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_read_1","function":{"name":"fs_read","arguments":"{\\"sandboxId\\":\\"sbx_1\\",\\"path\\":\\"package.json\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":35,"prompt_tokens_details":{"cached_tokens":400}}}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return createSseStream([
          'data: {"choices":[{"delta":{"content":"The project is "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"starling v1.0.0."},"finish_reason":"stop"}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":1450,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":1100}}}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    };

    const registry = new AgentToolRegistry({
      async fs_read(input) {
        invokedTools.push({ name: "fs_read", input });
        return {
          path: input.path,
          content: '{"name":"starling","version":"1.0.0"}',
          secretHeader: "ghp_1234567890abcdefghijKLMNOPQRST",
        };
      },
    });

    const streamedDeltas: string[] = [];
    const stepEvents: AgentTurnStepEvent[] = [];
    const usageSteps: WorkersAiUsage[] = [];

    const result = await runWorkersAiAgentTurn({
      ai,
      threadId: "thr_cache_42",
      effort: "xhigh",
      history: [{ role: "user", content: "What version is starling?" }],
      toolRegistry: registry,
      toolContext: makeToolContext({ threadId: "thr_cache_42" }),
      checkQuota: () => ({ allowed: true }),
      onTextDelta: (d) => streamedDeltas.push(d),
      onStepEvent: (e) => stepEvents.push(e),
      onUsageStep: (u) => {
        usageSteps.push(u);
      },
    });

    expect(result.status).toBe("completed");
    expect(result.stepsExecuted).toBe(2);
    expect(result.finalText).toBe("Let me inspect package.json. \nThe project is starling v1.0.0.");
    expect(streamedDeltas.join("")).toBe("Let me inspect package.json. The project is starling v1.0.0.");
    expect(result.usage).toEqual({
      inputTokens: 2650,
      cachedInputTokens: 1500,
      outputTokens: 55,
    });
    expect(usageSteps).toEqual([
      { inputTokens: 1200, cachedInputTokens: 400, outputTokens: 35 },
      { inputTokens: 1450, cachedInputTokens: 1100, outputTokens: 20 },
    ]);

    // Verify tool invocation and secret redaction before feeding back to model
    expect(invokedTools).toEqual([
      { name: "fs_read", input: { sandboxId: "sbx_1", path: "package.json" } },
    ]);
    expect(stepEvents.map((e) => `${e.kind}:${e.toolName}:${e.ok ?? ""}`)).toEqual([
      "tool_start:fs_read:",
      "tool_end:fs_read:true",
    ]);

    // Verify x-session-affinity, model default, reasoning effort mapping, and tool result fed into step 2
    expect(calls).toHaveLength(2);
    expect(calls[0]!.model).toBe(DEFAULT_WORKERS_AI_MODEL);
    expect(calls[0]!.options?.extraHeaders?.["x-session-affinity"]).toBe("thr_cache_42");
    expect(calls[1]!.options?.extraHeaders?.["x-session-affinity"]).toBe("thr_cache_42");
    expect(calls[0]!.inputs.reasoning_effort).toBe("max");
    expect(calls[0]!.inputs.stream).toBe(true);
    expect(calls[0]!.inputs.stream_options).toEqual({ include_usage: true });
    expect(calls[0]!.inputs.tools?.length).toBe(buildWorkersAiToolSchemas(registry).length);

    const step2Messages = calls[1]!.inputs.messages;
    const toolMessage = step2Messages.find((m) => m.role === "tool");
    expect(toolMessage).toBeDefined();
    if (toolMessage?.role === "tool") {
      expect(toolMessage.tool_call_id).toBe("tc_read_1");
      expect(toolMessage.name).toBe("fs_read");
      expect(toolMessage.content).toContain("starling");
      expect(toolMessage.content).not.toContain("ghp_1234567890abcdefghijKLMNOPQRST");
      expect(toolMessage.content).toContain("[REDACTED]");
    }
  });

  it("handles cancellation via AbortSignal before inference, mid-stream, and during tool execution", async () => {
    const registry = new AgentToolRegistry({
      async fs_read() {
        return { ok: true };
      },
    });

    // 1. Pre-aborted signal -> cancels immediately without calling ai.run
    const preAborted = new AbortController();
    preAborted.abort();
    let aiCalls = 0;
    const res1 = await runWorkersAiAgentTurn({
      ai: {
        async run() {
          aiCalls += 1;
          return { response: "should not run" };
        },
      },
      threadId: "thr_abort_1",
      effort: "low",
      history: [{ role: "user", content: "Hello" }],
      toolRegistry: registry,
      toolContext: makeToolContext(),
      checkQuota: () => ({ allowed: true }),
      signal: preAborted.signal,
    });
    expect(res1.status).toBe("cancelled");
    expect(res1.stepsExecuted).toBe(0);
    expect(aiCalls).toBe(0);

    // 2. Aborted between two tool calls inside the same model step
    const midToolAbort = new AbortController();
    const executedToolIds: string[] = [];
    const multiToolRegistry = new AgentToolRegistry({
      async fs_read(input) {
        executedToolIds.push(input.path);
        midToolAbort.abort();
        return { ok: true };
      },
    });

    const res2 = await runWorkersAiAgentTurn({
      ai: {
        async run() {
          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "call_a",
                      type: "function",
                      function: {
                        name: "fs_read",
                        arguments: JSON.stringify({ sandboxId: "sbx_1", path: "a.ts" }),
                      },
                    },
                    {
                      id: "call_b",
                      type: "function",
                      function: {
                        name: "fs_read",
                        arguments: JSON.stringify({ sandboxId: "sbx_1", path: "b.ts" }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        },
      },
      threadId: "thr_abort_2",
      effort: "medium",
      history: [{ role: "user", content: "Read both files" }],
      toolRegistry: multiToolRegistry,
      toolContext: makeToolContext(),
      checkQuota: () => ({ allowed: true }),
      signal: midToolAbort.signal,
    });

    expect(res2.status).toBe("cancelled");
    expect(executedToolIds).toEqual(["a.ts"]);
  });

  it("stops waiting for a hung tool when the user presses Stop, or when its deadline passes", async () => {
    const toolCallAi: WorkersAiBinding = {
      async run() {
        return {
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                content: null,
                tool_calls: [
                  { id: "call_hung", type: "function", function: { name: "exec_command", arguments: JSON.stringify({ argv: ["git", "push"] }) } },
                ],
              },
            },
          ],
        };
      },
    };
    const hungRegistry = new AgentToolRegistry({ exec_command: () => new Promise<never>(() => {}) });
    const base = {
      ai: toolCallAi,
      threadId: "thr_hung",
      effort: "medium" as const,
      history: [{ role: "user" as const, content: "push it" }],
      toolRegistry: hungRegistry,
      toolContext: makeToolContext(),
      checkQuota: () => ({ allowed: true as const }),
    };

    // Stop: the run ends as cancelled although the tool never returns.
    const stop = new AbortController();
    const stopped = runWorkersAiAgentTurn({ ...base, signal: stop.signal });
    setTimeout(() => stop.abort(), 20);
    expect((await stopped).status).toBe("cancelled");

    // Deadline: the tool's failure goes back to the model, which can change approach (here it keeps trying and hits the step cap).
    const events: AgentTurnStepEvent[] = [];
    const bounded = await runWorkersAiAgentTurn({ ...base, maxSteps: 1, toolDeadlineMs: 30, onStepEvent: (e) => events.push(e) });
    expect(bounded.status).toBe("quota_exceeded");
    const end = events.find((e) => e.kind === "tool_end");
    expect(end).toMatchObject({ ok: false });
    expect(end?.output).toContain("did not finish");
  });

  it("enforces hard step limits, run token budgets, and monthly USD budget caps via checkQuota", async () => {
    const registry = new AgentToolRegistry({
      async fs_read() {
        return { content: "ok" };
      },
    });

    // Always returns a tool call to test infinite-loop guard
    const endlessToolAi: WorkersAiBinding = {
      async run() {
        return {
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                content: "Looping",
                tool_calls: [
                  {
                    id: "call_loop",
                    type: "function",
                    function: {
                      name: "fs_read",
                      arguments: JSON.stringify({ sandboxId: "sbx_1", path: "index.ts" }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 4_000, completion_tokens: 1_000 },
        };
      },
    };

    // 1. Hard step limit
    const stepLimited = await runWorkersAiAgentTurn({
      ai: endlessToolAi,
      threadId: "thr_steps",
      effort: "medium",
      history: [{ role: "user", content: "Keep reading" }],
      toolRegistry: registry,
      toolContext: makeToolContext(),
      checkQuota: () => ({ allowed: true }),
      maxSteps: 3,
    });
    expect(stepLimited.status).toBe("quota_exceeded");
    expect(stepLimited.errorCode).toBe("MAX_STEPS_EXCEEDED");
    expect(stepLimited.stepsExecuted).toBe(3);

    // 2. Per-run token budget via checkInferenceQuota
    const tokenLimited = await runWorkersAiAgentTurn({
      ai: endlessToolAi,
      threadId: "thr_tokens",
      effort: "medium",
      history: [{ role: "user", content: "Keep reading" }],
      toolRegistry: registry,
      toolContext: makeToolContext(),
      checkQuota: (stepIndex, runTokensUsed) =>
        checkInferenceQuota({
          estimatedMonthlyUsd: 1.0,
          monthlyBudgetUsd: 25.0,
          runTokensUsed,
          maxTotalTokensPerRun: 9_000, // step 1 uses 5k, step 2 uses 10k -> blocked before step 3!
          stepIndex,
          maxStepsPerRun: WORKERS_AI_RUN_LIMITS.maxStepsPerRun,
        }),
    });
    expect(tokenLimited.status).toBe("quota_exceeded");
    expect(tokenLimited.errorCode).toBe("RUN_TOKEN_BUDGET_EXCEEDED");
    expect(tokenLimited.stepsExecuted).toBe(2);

    // 2b. Prefix-cache hits do not count against the per-run budget (only uncached input + output)
    const cachedLoopAi: WorkersAiBinding = {
      async run() {
        const r = (await endlessToolAi.run("m", { messages: [] })) as Record<string, unknown>;
        return { ...r, usage: { prompt_tokens: 50_000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 49_000 } } };
      },
    };
    const cachedRun = await runWorkersAiAgentTurn({
      ai: cachedLoopAi,
      threadId: "thr_cached",
      effort: "medium",
      history: [{ role: "user", content: "Keep reading" }],
      toolRegistry: registry,
      toolContext: makeToolContext(),
      checkQuota: (stepIndex, runTokensUsed) =>
        checkInferenceQuota({
          estimatedMonthlyUsd: 1.0,
          monthlyBudgetUsd: 25.0,
          runTokensUsed,
          maxTotalTokensPerRun: 9_000, // 1.5k billable per step -> 6 steps fit, the 7th is blocked
          stepIndex,
          maxStepsPerRun: WORKERS_AI_RUN_LIMITS.maxStepsPerRun,
        }),
    });
    expect(cachedRun.errorCode).toBe("RUN_TOKEN_BUDGET_EXCEEDED");
    expect(cachedRun.stepsExecuted).toBe(6);

    // 3. Monthly USD budget cap blocks before ANY inference call executes
    let callsOnOverBudget = 0;
    const budgetBlocked = await runWorkersAiAgentTurn({
      ai: {
        async run() {
          callsOnOverBudget += 1;
          return { response: "should never run" };
        },
      },
      threadId: "thr_budget",
      effort: "medium",
      history: [{ role: "user", content: "Expensive request" }],
      toolRegistry: registry,
      toolContext: makeToolContext(),
      checkQuota: (stepIndex, runTokensUsed) =>
        checkInferenceQuota({
          estimatedMonthlyUsd: 25.0,
          monthlyBudgetUsd: 25.0,
          runTokensUsed,
          maxTotalTokensPerRun: WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun,
          stepIndex,
          maxStepsPerRun: WORKERS_AI_RUN_LIMITS.maxStepsPerRun,
        }),
    });
    expect(budgetBlocked.status).toBe("quota_exceeded");
    expect(budgetBlocked.errorCode).toBe("MONTHLY_BUDGET_EXCEEDED");
    expect(budgetBlocked.stepsExecuted).toBe(0);
    expect(callsOnOverBudget).toBe(0);
  });

  it("redacts secrets in provider errors and surfaces failed tool results back to the model cleanly", async () => {
    const registry = new AgentToolRegistry({
      async fs_read() {
        throw new Error("Failed reading with token ghp_1234567890abcdefghijKLMNOPQRST");
      },
    });

    // 1. Provider exception redacts secrets
    const failedTurn = await runWorkersAiAgentTurn({
      ai: {
        async run() {
          throw new Error("Workers AI gateway rejected Bearer eyJhbGciOiJIUzI1NiJ9_abcdefghijklmnopqrstuvwxyz0123456789");
        },
      },
      threadId: "thr_err",
      effort: "low",
      history: [{ role: "user", content: "Hi" }],
      toolRegistry: registry,
      toolContext: makeToolContext(),
      checkQuota: () => ({ allowed: true }),
    });
    expect(failedTurn.status).toBe("failed");
    expect(failedTurn.errorCode).toBe("WORKERS_AI_ERROR");
    expect(failedTurn.errorMessage).toContain("Bearer [REDACTED]");
    expect(failedTurn.errorMessage).not.toContain("eyJhbGciOiJIUzI1NiJ9_");

    // 2. Failing tool call returns redacted error JSON as tool message and lets model recover
    let step = 0;
    const stepEvents: AgentTurnStepEvent[] = [];
    const recoveredTurn = await runWorkersAiAgentTurn({
      ai: {
        async run(_model, inputs) {
          step += 1;
          if (step === 1) {
            return {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_fail",
                        type: "function",
                        function: {
                          name: "fs_read",
                          arguments: JSON.stringify({ sandboxId: "sbx_1", path: "missing.ts" }),
                        },
                      },
                    ],
                  },
                },
              ],
            };
          }
          const toolErr = inputs.messages.find((m) => m.role === "tool");
          expect(toolErr?.content).not.toContain("ghp_1234567890abcdefghijKLMNOPQRST");
          expect(toolErr?.content).toContain("[REDACTED]");
          return { choices: [{ finish_reason: "stop", message: { content: "Recovered cleanly." } }] };
        },
      },
      threadId: "thr_recover",
      effort: "medium",
      history: [{ role: "user", content: "Read missing.ts" }],
      toolRegistry: registry,
      toolContext: makeToolContext(),
      checkQuota: () => ({ allowed: true }),
      onStepEvent: (e) => stepEvents.push(e),
    });

    expect(recoveredTurn.status).toBe("completed");
    expect(recoveredTurn.finalText).toBe("Recovered cleanly.");
    expect(stepEvents.find((e) => e.kind === "tool_end")?.ok).toBe(false);
  });
});

describe("Workers AI transient errors (capacity 3040, rate limits)", () => {
  const CAPACITY = "3040: Capacity temporarily exceeded, please try again.";
  const baseTurn = () => ({
    threadId: "thr_busy",
    effort: "low" as const,
    history: [{ role: "user" as const, content: "Hi" }],
    toolRegistry: new AgentToolRegistry({}),
    toolContext: makeToolContext(),
    checkQuota: () => ({ allowed: true }) as const,
    fallbackModels: [] as string[],
  });

  it("recognises capacity, rate-limit and gateway errors but not other failures", () => {
    expect(isTransientWorkersAiError(new Error(CAPACITY))).toBe(true);
    expect(isTransientWorkersAiError(new Error("Cloudflare Workers AI REST error 429: slow down"))).toBe(true);
    expect(isTransientWorkersAiError(new Error("Cloudflare Workers AI REST error 503: unavailable"))).toBe(true);
    expect(isTransientWorkersAiError(new Error("Cloudflare Workers AI REST error 400: bad input"))).toBe(false);
    expect(isTransientWorkersAiError(new Error("5006: Invalid model"))).toBe(false);
  });

  it("retries a busy model and continues the run, reporting the retries", async () => {
    let calls = 0;
    const events: AgentTurnStepEvent[] = [];
    const result = await runWorkersAiAgentTurn({
      ...baseTurn(),
      ai: {
        async run() {
          calls += 1;
          if (calls < 3) throw new Error(CAPACITY);
          return { choices: [{ finish_reason: "stop", message: { content: "Done." } }] };
        },
      },
      retryDelaysMs: [0, 0, 0],
      onStepEvent: (e) => events.push(e),
    });
    expect(result.status).toBe("completed");
    expect(result.finalText).toBe("Done.");
    expect(calls).toBe(3);
    const retries = events.filter((e) => e.kind === "retrying");
    expect(retries.map((e) => e.ok)).toEqual([undefined, undefined, true]);
    expect(retries[0]!.summary).toContain("attempt 2 of 4");
  });

  it("falls back to the next model when the model stays at capacity, and stays on it for the turn", async () => {
    const calls: string[] = [];
    const events: AgentTurnStepEvent[] = [];
    const usageModels: string[] = [];
    const registry = new AgentToolRegistry({
      async fs_read() {
        return { content: "file" };
      },
    });
    const result = await runWorkersAiAgentTurn({
      ...baseTurn(),
      fallbackModels: ["@cf/openai/gpt-oss-120b", "@cf/qwen/qwen3-30b-a3b-fp8"],
      toolRegistry: registry,
      ai: {
        async run(model) {
          calls.push(model);
          if (model === DEFAULT_WORKERS_AI_MODEL) throw new Error(CAPACITY);
          if (calls.filter((m) => m !== DEFAULT_WORKERS_AI_MODEL).length === 1) {
            return {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_1",
                        type: "function",
                        function: { name: "fs_read", arguments: JSON.stringify({ sandboxId: "sbx_1", path: "a.ts" }) },
                      },
                    ],
                  },
                },
              ],
            };
          }
          return { choices: [{ finish_reason: "stop", message: { content: "Done on fallback." } }] };
        },
      },
      retryDelaysMs: [0],
      onStepEvent: (e) => events.push(e),
      onUsageStep: (_usage, model) => {
        usageModels.push(model);
      },
    });
    expect(result.status).toBe("completed");
    expect(result.finalText).toBe("Done on fallback.");
    // Two tries on the busy model, then the fallback serves both steps (no going back mid-turn).
    expect(calls).toEqual([
      DEFAULT_WORKERS_AI_MODEL,
      DEFAULT_WORKERS_AI_MODEL,
      "@cf/openai/gpt-oss-120b",
      "@cf/openai/gpt-oss-120b",
    ]);
    expect(usageModels).toEqual(["@cf/openai/gpt-oss-120b", "@cf/openai/gpt-oss-120b"]);
    const retries = events.filter((e) => e.kind === "retrying");
    expect(retries.some((e) => e.summary.includes("Switching to GPT-OSS 120B"))).toBe(true);
    expect(retries.at(-1)).toMatchObject({
      ok: true,
      summary: "DeepSeek V4.1 Flash was unavailable; continued with GPT-OSS 120B",
    });
  });

  it("moves to the next model at once when a model has been retired (5028), without retrying it", async () => {
    const calls: string[] = [];
    const events: AgentTurnStepEvent[] = [];
    const result = await runWorkersAiAgentTurn({
      ...baseTurn(),
      model: "@cf/moonshotai/kimi-k2.7-code",
      fallbackModels: [DEFAULT_WORKERS_AI_MODEL, "@cf/openai/gpt-oss-120b"],
      ai: {
        async run(model) {
          calls.push(model);
          if (model === "@cf/moonshotai/kimi-k2.7-code") {
            throw new Error("5028: @cf/moonshotai/kimi-k2.7-code was deprecated on 2026-11-20.");
          }
          return { choices: [{ finish_reason: "stop", message: { content: "Done." } }] };
        },
      },
      retryDelaysMs: [0, 0, 0],
      onStepEvent: (e) => events.push(e),
    });
    expect(result.status).toBe("completed");
    expect(calls).toEqual(["@cf/moonshotai/kimi-k2.7-code", DEFAULT_WORKERS_AI_MODEL]);
    expect(events.some((e) => e.kind === "retrying" && e.summary.includes("no longer available"))).toBe(true);
  });

  it("runs threads that picked a retired model on its replacement", async () => {
    const calls: string[] = [];
    const result = await runWorkersAiAgentTurn({
      ...baseTurn(),
      model: "@cf/zai-org/glm-5.3-flash",
      ai: {
        async run(model) {
          calls.push(model);
          return { choices: [{ finish_reason: "stop", message: { content: "Done." } }] };
        },
      },
    });
    expect(result.status).toBe("completed");
    expect(calls).toEqual([DEFAULT_WORKERS_AI_MODEL]);
    expect(workersAiModelChain("@cf/zai-org/glm-5.3-flash")[0]).toBe(DEFAULT_WORKERS_AI_MODEL);
  });

  it("fails only after every model in the chain stayed busy", async () => {
    const calls: string[] = [];
    const result = await runWorkersAiAgentTurn({
      ...baseTurn(),
      fallbackModels: ["@cf/openai/gpt-oss-120b", "@cf/qwen/qwen3-30b-a3b-fp8"],
      ai: {
        async run(model) {
          calls.push(model);
          throw new Error(CAPACITY);
        },
      },
      retryDelaysMs: [0],
    });
    expect(result.status).toBe("failed");
    expect(new Set(calls)).toEqual(
      new Set([DEFAULT_WORKERS_AI_MODEL, "@cf/openai/gpt-oss-120b", "@cf/qwen/qwen3-30b-a3b-fp8"]),
    );
    expect(calls).toHaveLength(6);
    expect(result.errorMessage).toContain("DeepSeek V4.1 Flash, GPT-OSS 120B, Qwen3 30B A3B FP8");
  });

  it("fails with a clear message once retries run out", async () => {
    let calls = 0;
    const result = await runWorkersAiAgentTurn({
      ...baseTurn(),
      ai: {
        async run() {
          calls += 1;
          throw new Error(CAPACITY);
        },
      },
      retryDelaysMs: [0, 0],
    });
    expect(calls).toBe(3);
    expect(result.status).toBe("failed");
    expect(result.errorCode).toBe("WORKERS_AI_ERROR");
    expect(result.errorMessage).toContain("3040");
    expect(result.errorMessage).toContain("stayed busy on DeepSeek V4.1 Flash");
  });

  it("does not retry non-transient errors or a call that already streamed text", async () => {
    let calls = 0;
    const bad = await runWorkersAiAgentTurn({
      ...baseTurn(),
      ai: {
        async run() {
          calls += 1;
          throw new Error("5006: Invalid model");
        },
      },
      retryDelaysMs: [0, 0],
    });
    expect(bad.status).toBe("failed");
    expect(calls).toBe(1);

    calls = 0;
    const deltas: string[] = [];
    const encoder = new TextEncoder();
    const midStream = await runWorkersAiAgentTurn({
      ...baseTurn(),
      ai: {
        async run() {
          calls += 1;
          let pulls = 0;
          return new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1;
              if (pulls === 1) {
                controller.enqueue(
                  encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "Partial" } }] })}\n\n`),
                );
              } else {
                controller.error(new Error(CAPACITY));
              }
            },
          });
        },
      },
      retryDelaysMs: [0, 0],
      onTextDelta: (d) => deltas.push(d),
    });
    expect(midStream.status).toBe("failed");
    expect(calls).toBe(1);
    expect(deltas).toEqual(["Partial"]);
  });

  it("stops waiting and reports cancelled when the run is cancelled during a retry wait", async () => {
    const abort = new AbortController();
    const started = Date.now();
    const pending = runWorkersAiAgentTurn({
      ...baseTurn(),
      ai: {
        async run() {
          throw new Error(CAPACITY);
        },
      },
      retryDelaysMs: [60_000],
      signal: abort.signal,
    });
    setTimeout(() => abort.abort(), 20);
    const result = await pending;
    expect(result.status).toBe("cancelled");
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("Workers AI structured outputs, effort mapping & REST binding", () => {
  it("runs runWorkersAiStructuredOutput with strict json_schema and validates via Zod", async () => {
    const captured: Array<{ inputs: WorkersAiRunInput; options?: WorkersAiRunOptions }> = [];
    const ai: WorkersAiBinding = {
      async run(_model, inputs, options) {
        captured.push({ inputs, options });
        return {
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  title: "Fix checkout tax rounding",
                  riskLevel: "low",
                  files: ["src/cart.ts", "tests/cart.test.ts"],
                }),
              },
            },
          ],
          usage: {
            prompt_tokens: 300,
            completion_tokens: 45,
            prompt_tokens_details: { cached_tokens: 150 },
          },
        };
      },
    };

    const PlanSchema = z.object({
      title: z.string(),
      riskLevel: z.enum(["low", "medium", "high"]),
      files: z.array(z.string()),
    });

    const out = await runWorkersAiStructuredOutput({
      ai,
      schemaName: "fix_plan",
      schema: PlanSchema,
      threadId: "thr_struct_1",
      messages: [{ role: "user", content: "Plan the tax rounding fix" }],
    });

    expect(out.data).toEqual({
      title: "Fix checkout tax rounding",
      riskLevel: "low",
      files: ["src/cart.ts", "tests/cart.test.ts"],
    });
    expect(out.usage).toEqual({
      inputTokens: 300,
      cachedInputTokens: 150,
      outputTokens: 45,
    });
    expect(captured[0]!.inputs.stream).toBe(false);
    expect(captured[0]!.inputs.response_format).toMatchObject({
      type: "json_schema",
      json_schema: { name: "fix_plan", strict: true },
    });
    expect(captured[0]!.options?.extraHeaders?.["x-session-affinity"]).toBe("thr_struct_1");

    // Invalid schema output is rejected by Zod
    const badAi: WorkersAiBinding = {
      async run() {
        return { response: JSON.stringify({ title: 123, riskLevel: "invalid" }) };
      },
    };
    await expect(
      runWorkersAiStructuredOutput({
        ai: badAi,
        schemaName: "fix_plan",
        schema: PlanSchema,
        messages: [{ role: "user", content: "Invalid response" }],
      }),
    ).rejects.toThrow();
  });

  it("maps reasoning efforts deterministically and invokes Cloudflare REST API cleanly", async () => {
    expect(mapReasoningEffortToWorkersAi("low")).toBe("low");
    expect(mapReasoningEffortToWorkersAi("medium")).toBe("high");
    expect(mapReasoningEffortToWorkersAi("high")).toBe("high");
    expect(mapReasoningEffortToWorkersAi("xhigh")).toBe("max");

    let requestedUrl = "";
    let requestedAuth = "";
    let requestedAffinity = "";
    const binding = createCloudflareRestWorkersAiBinding({
      accountId: "acct_123",
      apiToken: "cf_tok_test",
      fetchImpl: async (input, init) => {
        requestedUrl = String(input);
        const headers = new Headers(init?.headers);
        requestedAuth = headers.get("authorization") ?? "";
        requestedAffinity = headers.get("x-session-affinity") ?? "";
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const raw = await binding.run(
      DEFAULT_WORKERS_AI_MODEL,
      { messages: [{ role: "user", content: "ping" }], stream: false },
      { extraHeaders: { "x-session-affinity": "thr_rest_1" } },
    );
    expect(requestedUrl).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acct_123/ai/v1/chat/completions",
    );
    expect(requestedAuth).toBe("Bearer cf_tok_test");
    expect(requestedAffinity).toBe("thr_rest_1");
    const parsed = await consumeWorkersAiResponse(raw);
    expect(parsed.text).toBe("ok");
  });
});
