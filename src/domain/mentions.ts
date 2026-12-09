import {
  canonicalResourceId,
  defaultInspectionForType,
  type ResourceAssociation,
} from "./resources.ts";
import type { ReasoningEffort } from "./types.ts";

export type MentionKind = "agent" | "effort" | "repo" | "pr" | "issue" | "file" | "service";

export interface ParsedMention {
  readonly raw: string;
  readonly kind: MentionKind;
  readonly value: string;
}

export interface ParsedMessageDirectives {
  readonly mentions: readonly ParsedMention[];
  readonly agentId?: string;
  readonly model?: string;
  readonly effort?: ReasoningEffort;
  readonly repos: readonly { readonly owner: string; readonly repo: string }[];
  readonly pullRequests: readonly {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
  }[];
  readonly issues: readonly {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
  }[];
  readonly files: readonly string[];
  readonly services: readonly string[];
}

const VALID_EFFORTS = new Set<ReasoningEffort>(["low", "medium", "high", "xhigh"]);

const AGENT_MODEL_ALIASES: Record<string, string> = {
  codex: "gpt-5.3-codex",
  "codex-spark": "gpt-5.3-codex-spark",
  "gpt-5.3-codex": "gpt-5.3-codex",
  "gpt-5.3-codex-spark": "gpt-5.3-codex-spark",
  "gpt-5.2-codex": "gpt-5.2-codex",
};

const MENTION_REGEX =
  /(?:^|[\s(])@(agent|effort|repo|pr|issue|file|service):([A-Za-z0-9._/#-]+)/g;

/**
 * Strips typed `@kind:value` directives to derive clean, readable titles from messages
 * without losing the original message text.
 */
export function stripMessageMentions(text: string): string {
  return text
    .replace(/(?:^|[\s(])@(?:agent|effort|repo|pr|issue|file|service):[A-Za-z0-9._/#-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Pure deterministic parser for typed `@` resource references in chat messages:
 * - `@agent:codex`, `@agent:gpt-5.3-codex-spark`
 * - `@effort:low|medium|high|xhigh`
 * - `@repo:owner/name`
 * - `@pr:owner/name#12`
 * - `@issue:owner/name#7`
 * - `@file:path/to/file.ts`
 * - `@service:postgres|stripe|aws|resend|redis`
 */
export function parseMessageMentions(text: string): ParsedMessageDirectives {
  const mentions: ParsedMention[] = [];
  const repos: { owner: string; repo: string }[] = [];
  const pullRequests: { owner: string; repo: string; number: number }[] = [];
  const issues: { owner: string; repo: string; number: number }[] = [];
  const files: string[] = [];
  const services: string[] = [];

  let agentId: string | undefined;
  let model: string | undefined;
  let effort: ReasoningEffort | undefined;

  MENTION_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_REGEX.exec(text)) !== null) {
    const kind = match[1] as MentionKind;
    const rawValue = (match[2] ?? "").replace(/[.,;:!?)]+$/, "");
    if (!rawValue) continue;
    const raw = `@${kind}:${rawValue}`;
    mentions.push({ raw, kind, value: rawValue });

    switch (kind) {
      case "agent": {
        const lower = rawValue.toLowerCase();
        agentId = lower;
        model = AGENT_MODEL_ALIASES[lower] ?? rawValue;
        break;
      }
      case "effort": {
        const lower = rawValue.toLowerCase() as ReasoningEffort;
        if (VALID_EFFORTS.has(lower)) {
          effort = lower;
        }
        break;
      }
      case "repo": {
        const parts = rawValue.split("/");
        if (parts.length === 2 && parts[0] && parts[1]) {
          repos.push({ owner: parts[0], repo: parts[1] });
        }
        break;
      }
      case "pr": {
        const prMatch = /^([^/#]+)\/([^/#]+)#(\d+)$/.exec(rawValue);
        if (prMatch) {
          pullRequests.push({
            owner: prMatch[1]!,
            repo: prMatch[2]!,
            number: Number(prMatch[3]),
          });
        }
        break;
      }
      case "issue": {
        const issueMatch = /^([^/#]+)\/([^/#]+)#(\d+)$/.exec(rawValue);
        if (issueMatch) {
          issues.push({
            owner: issueMatch[1]!,
            repo: issueMatch[2]!,
            number: Number(issueMatch[3]),
          });
        }
        break;
      }
      case "file": {
        if (!files.includes(rawValue)) files.push(rawValue);
        break;
      }
      case "service": {
        const lower = rawValue.toLowerCase();
        if (!services.includes(lower)) services.push(lower);
        break;
      }
    }
  }

  return {
    mentions,
    agentId,
    model,
    effort,
    repos,
    pullRequests,
    issues,
    files,
    services,
  };
}

/**
 * Turns parsed `@agent:`, `@effort:`, `@repo:`, `@file:` directives into typed
 * ResourceAssociation entries so agents and files live uniformly alongside all
 * other thread resources.
 */
export function buildResourcesFromMentions(params: {
  parsed: ParsedMessageDirectives;
  activeModel: string;
  activeEffort: ReasoningEffort;
  nowMs: number;
}): ResourceAssociation[] {
  const resources: ResourceAssociation[] = [];
  const { parsed, nowMs } = params;

  if (parsed.agentId || parsed.effort) {
    const model = parsed.model ?? params.activeModel;
    const effort = parsed.effort ?? params.activeEffort;
    resources.push({
      id: canonicalResourceId({
        type: "agent_session",
        provider: "codex",
        sessionId: model,
      }),
      type: "agent_session",
      displayName: `Codex (${model})`,
      subtitle: `Agent · effort: ${effort}`,
      state: `effort:${effort}`,
      resolution: "resolved",
      role: "informational",
      source: "user",
      availableActions: [{ kind: "inspect", label: "Open Agent logs" }],
      inspection: defaultInspectionForType("agent_session"),
      metadata: {},
      lastSyncedAtMs: nowMs,
      staleAfterMs: null,
      version: nowMs,
    });
  }

  for (const repo of parsed.repos) {
    resources.push({
      id: canonicalResourceId({ type: "github_repo", owner: repo.owner, repo: repo.repo }),
      type: "github_repo",
      displayName: `${repo.owner}/${repo.repo}`,
      subtitle: "Repository",
      state: "linked",
      resolution: "resolved",
      role: "informational",
      source: "user",
      url: `https://github.com/${repo.owner}/${repo.repo}`,
      availableActions: [{ kind: "inspect", label: "Inspect changes" }],
      inspection: defaultInspectionForType("github_repo"),
      metadata: { owner: repo.owner, repo: repo.repo },
      lastSyncedAtMs: nowMs,
      staleAfterMs: null,
      version: nowMs,
    });
  }

  for (const filePath of parsed.files) {
    const normalized = filePath.replace(/^\/+/, "");
    resources.push({
      id: canonicalResourceId({ type: "artifact", artifactId: `file:${normalized}` }),
      type: "artifact",
      displayName: normalized,
      subtitle: "File",
      state: "attached",
      resolution: "resolved",
      role: "informational",
      source: "user",
      availableActions: [{ kind: "inspect", label: "Inspect file" }],
      inspection: defaultInspectionForType("artifact"),
      metadata: { artifactKey: normalized },
      lastSyncedAtMs: nowMs,
      staleAfterMs: null,
      version: nowMs,
    });
  }

  return resources;
}

export interface ActiveMentionToken {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly query: string;
}

/**
 * Detects an active `@...` token immediately preceding the textarea cursor
 * to drive lightweight inline autocomplete.
 */
export function findActiveMentionAtCursor(
  text: string,
  cursorPos: number,
): ActiveMentionToken | null {
  const before = text.slice(0, cursorPos);
  const match = /(?:^|[\s(])(@[A-Za-z0-9._:/#-]*)$/.exec(before);
  if (!match) return null;
  const token = match[1]!;
  const startIndex = cursorPos - token.length;
  return {
    startIndex,
    endIndex: cursorPos,
    query: token.slice(1).toLowerCase(),
  };
}
