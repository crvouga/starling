import { DEFAULT_WORKERS_AI_MODEL } from "./ai-config.ts";
import { canonicalResourceId, type ResourceAssociation } from "./resources.ts";
import type { ReasoningEffort } from "./types.ts";
import { parseUploadRef } from "./uploads.ts";

/**
 * Typed `@` chat directives:
 * - Execution parameters (NOT stateful resources): `@model:`, `@effort:`
 * - Stateful resources (associated in the `resources` table & Resources pane):
 *   `@repo:`, `@pr:`, `@issue:`, `@file:`, `@upload:`, `@emulator:`, `@service:`, `@url:`
 */
export type MentionKind =
  | "thread"
  | "ref"
  | "model"
  | "effort"
  | "repo"
  | "pr"
  | "issue"
  | "folder"
  | "process"
  | "resource"
  | "file"
  | "upload"
  | "emulator"
  | "service"
  | "url";

export interface ParsedMention {
  readonly raw: string;
  readonly kind: MentionKind;
  readonly value: string;
}

export interface ParsedMessageDirectives {
  readonly mentions: readonly ParsedMention[];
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
  /** Files dropped into the chat input: `@upload:<id>/<name>`. */
  readonly uploads: readonly { readonly id: string; readonly name: string }[];
  readonly emulators: readonly string[];
  readonly urls: readonly string[];
}

const VALID_EFFORTS = new Set<ReasoningEffort>(["low", "medium", "high", "xhigh"]);

const WORKERS_AI_MODEL_ALIASES: Record<string, string> = {
  default: DEFAULT_WORKERS_AI_MODEL,
  "deepseek-v4-flash": "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
  // Retired by Cloudflare (2026-11-20); kept so old messages still parse. Runs use the default model.
  "glm-5.3-flash": "@cf/zai-org/glm-5.3-flash",
  "kimi-k2.7-code": "@cf/moonshotai/kimi-k2.7-code",
  "gpt-oss-120b": "@cf/openai/gpt-oss-120b",
  "qwen3-30b": "@cf/qwen/qwen3-30b-a3b-fp8",
};

/** Quote references containing spaces or punctuation without changing ordinary @ tokens. */
export function formatReference(kind: MentionKind, name: string): string {
  const value = /[\s()"]|[.,;:!?]$/.test(name) ? JSON.stringify(name) : name;
  return "@" + kind + ":" + value;
}

const MENTION_REGEX =
  /(?:^|[\s(])@(thread|ref|model|effort|repo|pr|issue|folder|process|resource|file|upload|emulator|service|url):("(?:[^"\\]|\\.)*"|[^\s)]+)/g;

/**
 * Strips typed `@kind:value` directives to derive clean, readable titles from messages
 * without losing the original message text.
 */
export function stripMessageMentions(text: string): string {
  return text
    .replace(MENTION_REGEX, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Pure deterministic parser for typed `@` directives in chat messages:
 * - `@model:deepseek-v4-flash` (execution parameter — like `@effort`, not a stateful resource)
 * - `@effort:low|medium|high|xhigh` (execution parameter)
 * - `@repo:owner/name` (stateful repository resource)
 * - `@pr:owner/name#12` (stateful PR resource)
 * - `@issue:owner/name#7` (stateful issue resource)
 * - `@file:path/to/file.ts` (stateful file resource)
 * - `@upload:upl_…/name.pdf` (a file the user dropped into the composer, stored in R2)
 * - `@emulator:postgres` / `@service:postgres` (emulated service reference)
 * - `@url:https://...` (external URL resource)
 */
export function parseMessageMentions(text: string): ParsedMessageDirectives {
  const mentions: ParsedMention[] = [];
  const repos: { owner: string; repo: string }[] = [];
  const pullRequests: { owner: string; repo: string; number: number }[] = [];
  const issues: { owner: string; repo: string; number: number }[] = [];
  const files: string[] = [];
  const uploads: { id: string; name: string }[] = [];
  const emulators: string[] = [];
  const urls: string[] = [];

  let model: string | undefined;
  let effort: ReasoningEffort | undefined;

  MENTION_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_REGEX.exec(text)) !== null) {
    const kind = match[1] as MentionKind;
    const token = (match[2] ?? "").replace(/[.,;:!?)]+$/, "");
    let rawValue = token;
    if (token.startsWith('"')) {
      try { rawValue = JSON.parse(token); } catch { continue; }
    }
    if (!rawValue || /[\u0000-\u001f]/.test(rawValue)) continue;
    const raw = `@${kind}:${token}`;
    mentions.push({ raw, kind, value: rawValue });

    switch (kind) {
      case "model": {
        const lower = rawValue.toLowerCase();
        model = WORKERS_AI_MODEL_ALIASES[lower] ?? rawValue;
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
      case "upload": {
        const ref = parseUploadRef(rawValue);
        if (ref && !uploads.some((u) => u.id === ref.id)) uploads.push(ref);
        break;
      }
      case "emulator":
      case "service": {
        const lower = rawValue.toLowerCase();
        if (!emulators.includes(lower)) emulators.push(lower);
        break;
      }
      case "url": {
        if (/^https?:\/\//i.test(rawValue) && !urls.includes(rawValue)) {
          urls.push(rawValue);
        }
        break;
      }
    }
  }

  return {
    mentions,
    model,
    effort,
    repos,
    pullRequests,
    issues,
    files,
    uploads,
    emulators,
    urls,
  };
}

/**
 * Turns stateful `@` references into ResourceAssociations.
 * `@model:` and `@effort:` are execution parameters and NEVER create stateful resources.
 */
export function buildResourcesFromMentions(params: {
  parsed: ParsedMessageDirectives;
  nowMs: number;
}): ResourceAssociation[] {
  const resources: ResourceAssociation[] = [];
  const { parsed, nowMs } = params;

  for (const repo of parsed.repos) {
    resources.push({
      id: canonicalResourceId({ type: "github_repo", owner: repo.owner, repo: repo.repo }),
      type: "github_repo",
      displayName: `${repo.owner}/${repo.repo}`,
      subtitle: "GitHub Repository",
      state: "linked",
      resolution: "resolved",
      role: "informational",
      source: "user",
      url: `https://github.com/${repo.owner}/${repo.repo}`,
      availableActions: [{ kind: "open_external", label: "Open on GitHub" }],
      metadata: { owner: repo.owner, repo: repo.repo },
      lastSyncedAtMs: nowMs,
      staleAfterMs: null,
      version: nowMs,
    });
  }

  // References carry no observed status until the agent or a webhook inspects them.
  const linked = {
    state: "linked", resolution: "unknown", role: "informational", source: "user",
    availableActions: [], lastSyncedAtMs: nowMs, staleAfterMs: null, version: nowMs,
  } as const;
  for (const type of ["github_pr", "github_issue"] as const) {
    for (const item of type === "github_pr" ? parsed.pullRequests : parsed.issues) {
      const { owner, repo, number } = item;
      if (![owner, repo].every((v) => /^[a-z0-9][a-z0-9._-]*$/i.test(v)) || !Number.isSafeInteger(number) || number < 1) continue;
      resources.push({
        ...linked, type, id: canonicalResourceId({ type, ...item }),
        displayName: `${owner}/${repo}#${number}`, subtitle: type === "github_pr" ? "Pull request" : "Issue",
        url: `https://github.com/${owner}/${repo}/${type === "github_pr" ? "pull" : "issues"}/${number}`,
        metadata: item,
      });
    }
  }
  for (const { kind, value } of parsed.mentions) {
    if (kind !== "folder" && kind !== "process" && kind !== "service" && kind !== "emulator" && kind !== "resource") continue;
    const type = kind === "resource" ? "custom" : kind === "emulator" ? "service" : kind;
    const name = type === "service" ? value.toLowerCase() : value;
    if (resources.some((r) => r.id === type + ":" + name)) continue;
    resources.push({
      ...linked, type, id: type + ":" + name, displayName: name,
      subtitle: type === "folder" ? "Workspace folder" : type === "service" ? "Emulated service" : type === "process" ? "Workspace process" : "Reference",
      metadata: type === "folder" ? { artifactKey: name } : type === "service" ? { services: [name] } : {},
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
      availableActions: [{ kind: "open_external", label: "Open file in new tab" }],
      metadata: { artifactKey: normalized },
      lastSyncedAtMs: nowMs,
      staleAfterMs: null,
      version: nowMs,
    });
  }

  for (const upload of parsed.uploads) {
    resources.push({
      id: canonicalResourceId({ type: "artifact", artifactId: `upload:${upload.id}` }),
      type: "artifact",
      displayName: upload.name,
      subtitle: "Uploaded file",
      state: "attached",
      resolution: "resolved",
      role: "informational",
      source: "user",
      // No `url`: it opens on the standalone resource page, which previews text and links the download.
      availableActions: [{ kind: "open_external", label: "Download file" }],
      metadata: { artifactKey: `upload:${upload.id}` },
      lastSyncedAtMs: nowMs,
      staleAfterMs: null,
      version: nowMs,
    });
  }

  for (const url of parsed.urls) {
    let host = url;
    try {
      host = new URL(url).host;
    } catch {}
    resources.push({
      id: canonicalResourceId({ type: "url", url }),
      type: "url",
      displayName: host,
      subtitle: url,
      state: "linked",
      resolution: "resolved",
      role: "informational",
      source: "user",
      url,
      availableActions: [{ kind: "open_external", label: "Open URL" }],
      metadata: {},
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

/**
 * The issue or pull request number in what an agent passes as one: `12`, `"12"`, `"#12"`,
 * `"owner/repo#12"`, or a GitHub URL ending in `/pull/12` or `/issues/12`. Null for anything else
 * (a branch name, say), so the caller never sends GitHub a request for `pulls/NaN`.
 */
export function parseIssueNumber(value: number | string): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  const match = /^(?:[^/#\s]+\/[^/#\s]+)?#?(\d+)$/.exec(value.trim()) ?? /\/(?:pull|pulls|issues)\/(\d+)(?:[/?#].*)?$/.exec(value.trim());
  const n = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
