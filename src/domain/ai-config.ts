import type { ReasoningEffort } from "./types.ts";

/**
 * Single centrally configurable Cloudflare Workers AI model for Starling.
 * Upgradeable in one line here or via `WORKERS_AI_MODEL` in `wrangler.jsonc`.
 */
export const DEFAULT_WORKERS_AI_MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1017" as const;

export interface WorkersAiModelSpec {
  readonly id: string;
  readonly displayName: string;
  readonly contextWindowTokens: number;
  readonly inputUsdPerMillion: number;
  readonly cachedInputUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
  readonly supportsToolCalling: boolean;
  readonly supportsPrefixCaching: boolean;
  readonly supportsStructuredOutputs: boolean;
  readonly notes: string;
}

export const WORKERS_AI_DEFAULT_MODEL_SPEC: WorkersAiModelSpec = {
  id: DEFAULT_WORKERS_AI_MODEL,
  displayName: "DeepSeek V4.1 Flash (Workers AI)",
  contextWindowTokens: 1_048_576,
  inputUsdPerMillion: 0.3,
  cachedInputUsdPerMillion: 0.006,
  outputUsdPerMillion: 1.2,
  supportsToolCalling: true,
  supportsPrefixCaching: true,
  supportsStructuredOutputs: true,
  notes:
    "Selected default: 1M context window, native tool calling + streaming + reasoning effort, prefix caching via x-session-affinity, and lowest cost per completed multi-step coding task among frontier Workers AI models.",
};

/**
 * Documented comparison of Workers AI coding candidates verified in `@cloudflare/workers-types`.
 * Starling picks one model per thread; FALLBACK models below are only used when that model is out of
 * capacity (see `workersAiModelChain`).
 */
export const WORKERS_AI_EVALUATED_CANDIDATES: readonly WorkersAiModelSpec[] = [
  WORKERS_AI_DEFAULT_MODEL_SPEC,
  {
    id: "@cf/moonshotai/kimi-k2.7-code",
    displayName: "Kimi K2.7 Code",
    contextWindowTokens: 256_000,
    inputUsdPerMillion: 1.5,
    cachedInputUsdPerMillion: 0.15,
    outputUsdPerMillion: 4.5,
    supportsToolCalling: true,
    supportsPrefixCaching: true,
    supportsStructuredOutputs: true,
    notes: "Specialized coding model with fixed always-on reasoning; higher cost tier.",
  },
  {
    id: "@cf/openai/gpt-oss-120b",
    displayName: "GPT-OSS 120B",
    contextWindowTokens: 128_000,
    inputUsdPerMillion: 0.35,
    cachedInputUsdPerMillion: 0.035,
    outputUsdPerMillion: 0.75,
    supportsToolCalling: true,
    supportsPrefixCaching: false,
    supportsStructuredOutputs: true,
    notes: "Strong open-weight reasoning model, smaller 128K context window.",
  },
  {
    id: "@cf/qwen/qwen3-30b-a3b-fp8",
    displayName: "Qwen3 30B A3B FP8",
    contextWindowTokens: 32_768,
    inputUsdPerMillion: 0.0509,
    cachedInputUsdPerMillion: 0.01,
    outputUsdPerMillion: 0.335,
    supportsToolCalling: true,
    supportsPrefixCaching: false,
    supportsStructuredOutputs: true,
    notes: "Ultra-low cost MoE model, smaller context window for complex multi-file coding.",
  },
];

/**
 * Models a run switches to, in order, when its model keeps failing with a capacity error
 * ("3040: Capacity temporarily exceeded"). All support tool calling and streaming, hold a compacted
 * conversation (compaction starts at 24K tokens), and cost no more per token than the default model,
 * so falling back never makes a run pricier than its budget reservation.
 */
export const WORKERS_AI_FALLBACK_MODELS: readonly string[] = [
  "@cf/openai/gpt-oss-120b",
  "@cf/qwen/qwen3-30b-a3b-fp8",
];

/**
 * Models Cloudflare has retired (calls fail with "5028: … was deprecated"), mapped to what threads
 * that picked them run on now. Threads keep the id they chose; runs use the replacement.
 */
export const RETIRED_WORKERS_AI_MODELS: Readonly<Record<string, string>> = {
  "@cf/zai-org/glm-5.3-flash": DEFAULT_WORKERS_AI_MODEL,
};

/** The model a run should call for `model`: its replacement when Cloudflare has retired it. */
export function currentWorkersAiModel(model: string): string {
  return RETIRED_WORKERS_AI_MODELS[model] ?? model;
}

/**
 * The model to use first, then the fallbacks (without repeats). A thread on a non-default model also
 * falls back to the default model before the cheaper fallbacks.
 */
export function workersAiModelChain(model: string): readonly string[] {
  return [...new Set([currentWorkersAiModel(model), DEFAULT_WORKERS_AI_MODEL, ...WORKERS_AI_FALLBACK_MODELS])];
}

/** Resolves published pricing and context capabilities for a Workers AI model id, defaulting to the primary spec. */
export function resolveWorkersAiModelSpec(modelId?: string | null): WorkersAiModelSpec {
  if (!modelId) return WORKERS_AI_DEFAULT_MODEL_SPEC;
  return (
    WORKERS_AI_EVALUATED_CANDIDATES.find((candidate) => candidate.id === modelId) ??
    WORKERS_AI_DEFAULT_MODEL_SPEC
  );
}

/**
 * Hard server-side execution and inference bounds enforced outside the agent loop.
 *
 * Every step re-sends the whole (compacted, <= ~24k-token) context plus the tool schemas, so a run's
 * token use grows roughly with steps x context. The token budget therefore counts *billable* tokens
 * (uncached input + output; prefix-cache hits are ~50x cheaper) and is sized so the step cap, not the
 * token cap, is what normally ends a long run. The monthly USD budget remains the real spend guard.
 */
export const WORKERS_AI_RUN_LIMITS = {
  maxStepsPerRun: 100,
  maxOutputTokensPerStep: 4_096,
  maxTotalTokensPerRun: 1_000_000,
  /** Floor for small-context models; see `compactionTriggerTokens` for the per-model trigger. */
  compactionTriggerTokens: 24_000,
  /** Upper bound however large the context window: every step re-sends the context. */
  maxCompactionTriggerTokens: 96_000,
  compactionKeepRecentMessages: 24,
  maxToolOutputChars: 12_000,
} as const;

/**
 * When a run starts compacting its history for `modelId`: half its context window, between the
 * floor and the cap. Compacting early makes the agent forget files it already read and re-read them,
 * and rewrites the prompt prefix (defeating prefix caching), so it waits until context is actually
 * scarce.
 */
export function compactionTriggerTokens(modelId: string): number {
  const window = resolveWorkersAiModelSpec(modelId).contextWindowTokens;
  return Math.max(
    WORKERS_AI_RUN_LIMITS.compactionTriggerTokens,
    Math.min(WORKERS_AI_RUN_LIMITS.maxCompactionTriggerTokens, Math.floor(window / 2)),
  );
}

export function mapReasoningEffortToWorkersAi(
  effort: ReasoningEffort,
): "low" | "high" | "max" {
  switch (effort) {
    case "low":
      return "low";
    case "medium":
    case "high":
      return "high";
    case "xhigh":
      return "max";
  }
}
