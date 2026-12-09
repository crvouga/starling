/**
 * Pure policy for GitHub traffic that leaves a managed sandbox through the control plane's `Outbound`
 * entrypoint. The control plane (never the sandbox) holds the user's GitHub token and injects it on the
 * way out, so the policy here is what stops a prompt-injected agent from doing more with that token than
 * the user authorized:
 *
 *  - credentials are injected for four exact hosts only, and on `github.com` only for git smart-HTTP paths;
 *  - writes (git push, REST mutations, release uploads) are tied to one `owner/repo` the caller must check
 *    against the user's authorized repositories and the thread's `github_repo` resources;
 *  - admin-ish endpoints (keys, hooks, collaborators, org/user mutations, repo deletion, ...) are denied;
 *  - GraphQL mutations are allowlisted by operation name, unknown mutations are denied.
 *
 * No I/O here: everything is a function of the request facts.
 */

export type GitHubCredentialScheme = "basic" | "bearer";

/** Exact hostnames that receive an injected credential. Never match by suffix. */
export const GITHUB_CREDENTIAL_HOSTS: Readonly<Record<string, GitHubCredentialScheme>> = {
  "github.com": "basic", // git smart-HTTP: Basic base64("x-access-token:<token>")
  "api.github.com": "bearer",
  "codeload.github.com": "bearer",
  "uploads.github.com": "bearer",
};

export function isGitHubCredentialHost(host: string): boolean {
  return Object.hasOwn(GITHUB_CREDENTIAL_HOSTS, host);
}

/** Builds the `Authorization` header value for a credential host, or null for any other host. */
export function githubAuthorizationHeader(host: string, token: string): string | null {
  if (!isGitHubCredentialHost(host)) return null;
  if (GITHUB_CREDENTIAL_HOSTS[host] === "basic") return `Basic ${btoa(`x-access-token:${token}`)}`;
  return `Bearer ${token}`;
}

export interface GitHubRequestFacts {
  readonly method: string;
  readonly host: string;
  /** URL pathname exactly as sent (still percent-encoded). */
  readonly pathname: string;
  readonly search: string;
  /** Raw body of `POST /graphql`, when the caller read it; null when it was not readable. */
  readonly graphqlBody?: string | null;
}

export type GitHubRequestVerdict =
  | {
      readonly action: "allow";
      /** Inject the user's credential into this request. */
      readonly inject: boolean;
      /** Lower-cased `owner/repo` the request writes to; the caller must verify the user may write there. */
      readonly writeRepo?: string;
    }
  | { readonly action: "deny"; readonly reason: string };

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

const allow = (inject: boolean, writeRepo?: string): GitHubRequestVerdict =>
  writeRepo ? { action: "allow", inject, writeRepo } : { action: "allow", inject };
const deny = (reason: string): GitHubRequestVerdict => ({ action: "deny", reason });

/** Percent-decodes then splits a path. Encoded slashes/dots can never smuggle a path past the rules below. */
function segmentsOf(pathname: string): string[] | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const segments = decoded.split("/").filter((s) => s.length > 0);
  if (segments.some((s) => s === "." || s === "..")) return null;
  return segments;
}

function repoSlug(owner: string | undefined, repo: string | undefined): string | null {
  if (!owner || !repo || !NAME.test(owner) || !NAME.test(repo)) return null;
  return `${owner}/${repo}`.toLowerCase();
}

// ---------------------------------------------------------------------------------------------
// github.com: only git smart-HTTP gets a credential
// ---------------------------------------------------------------------------------------------

function evaluateGitHubDotCom(method: string, segments: string[], search: string): GitHubRequestVerdict {
  // /{owner}/{repo}(.git)/(info/refs | git-upload-pack | git-receive-pack)
  const [owner, rawRepo, ...rest] = segments;
  const repoName = rawRepo?.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
  const tail = rest.join("/");
  const isGit = tail === "info/refs" || tail === "git-upload-pack" || tail === "git-receive-pack";
  if (!isGit) return allow(false); // web pages, release downloads, ...: allowed by the host allowlist, never credentialed
  const slug = repoSlug(owner, repoName);
  if (!slug) return deny("Malformed repository path");
  const service = new URLSearchParams(search).get("service");
  const isWrite = tail === "git-receive-pack" || (tail === "info/refs" && service === "git-receive-pack");
  if (isWrite) {
    if (method !== "POST" && method !== "GET") return deny(`Unsupported git method ${method}`);
    return allow(true, slug);
  }
  if (method !== "POST" && method !== "GET" && method !== "HEAD") return deny(`Unsupported git method ${method}`);
  return allow(true);
}

// ---------------------------------------------------------------------------------------------
// api.github.com REST
// ---------------------------------------------------------------------------------------------

/** Denied for every method: credentials, key material and app/authorization management. */
const DENIED_TOP_LEVEL = new Set(["authorizations", "applications", "admin", "enterprises", "app", "app-manifests", "installation"]);
const DENIED_USER_PREFIXES = ["keys", "gpg_keys", "ssh_signing_keys"];

/**
 * Sub-resources of /repos/{owner}/{repo}/ that agents may mutate (when the repo is authorized).
 * Everything else, including settings and admin surfaces (keys, hooks, collaborators, rulesets,
 * environments, pages, secrets, ...), is denied.
 */
const WRITABLE_REPO_RESOURCES = new Set([
  "git",
  "contents",
  "issues",
  "pulls",
  "comments",
  "labels",
  "milestones",
  "releases",
  "merges",
  "merge-upstream",
  "statuses",
  "check-runs",
  "check-suites",
  "assignees",
  "dispatches",
  "deployments",
  "branches",
  "actions",
  "forks",
  "reactions",
]);
/** Admin-ish endpoints nested inside otherwise writable resources. */
const DENIED_NESTED = new Set(["protection", "secrets", "variables", "permissions", "runners", "oidc", "required_status_checks"]);

function evaluateRestApi(method: string, segments: string[]): GitHubRequestVerdict {
  const [first, second, third, ...rest] = segments;
  if (!first) return allow(true); // GET /
  const top = first.toLowerCase();
  if (DENIED_TOP_LEVEL.has(top)) return deny(`GitHub endpoint /${top} is not available to sandboxes`);
  if (top === "user" && second && DENIED_USER_PREFIXES.includes(second.toLowerCase())) {
    return deny(`GitHub endpoint /user/${second} is not available to sandboxes`);
  }

  if (SAFE_METHODS.has(method)) return allow(true);

  // Mutations: default deny, with explicit allowances.
  if (top === "user" && second?.toLowerCase() === "repos" && !third && method === "POST") return allow(true); // create repo
  if (top === "orgs" && third?.toLowerCase() === "repos" && !rest.length && method === "POST") return allow(true); // create org repo

  if (top === "repos") {
    const slug = repoSlug(second, third);
    if (!slug) return deny("Malformed repository path");
    const resource = rest[0]?.toLowerCase();
    if (!resource) return deny(`${method} on a repository is not available to sandboxes (settings, visibility, deletion)`);
    if (!WRITABLE_REPO_RESOURCES.has(resource)) return deny(`${method} /repos/{owner}/{repo}/${resource} is not available to sandboxes`);
    if (rest.some((s) => DENIED_NESTED.has(s.toLowerCase()))) return deny("Repository admin endpoints are not available to sandboxes");
    // A fork leaves the source repository untouched, so it needs no write access to it.
    if (resource === "forks" && method === "POST" && rest.length === 1) return allow(true);
    return allow(true, slug);
  }

  return deny(`${method} /${top} is not available to sandboxes`);
}

function evaluateUploads(method: string, segments: string[]): GitHubRequestVerdict {
  // POST /repos/{owner}/{repo}/releases/{id}/assets
  const [first, owner, repo, releases, , assets, ...extra] = segments;
  const slug = repoSlug(owner, repo);
  if (method === "POST" && first?.toLowerCase() === "repos" && slug && releases?.toLowerCase() === "releases" && assets?.toLowerCase() === "assets" && extra.length === 0) {
    return allow(true, slug);
  }
  return deny("Only release asset uploads are available on uploads.github.com");
}

function evaluateCodeload(method: string): GitHubRequestVerdict {
  return SAFE_METHODS.has(method) ? allow(true) : deny("codeload.github.com is read-only");
}

// ---------------------------------------------------------------------------------------------
// GraphQL
// ---------------------------------------------------------------------------------------------

/** Mutations `gh` needs for pull request and issue workflows. Anything else (merge, delete, settings, ...) is denied. */
export const ALLOWED_GRAPHQL_MUTATIONS: ReadonlySet<string> = new Set([
  "__typename",
  "createPullRequest",
  "updatePullRequest",
  "closePullRequest",
  "reopenPullRequest",
  "markPullRequestReadyForReview",
  "convertPullRequestToDraft",
  "requestReviews",
  "addPullRequestReview",
  "addPullRequestReviewComment",
  "addPullRequestReviewThread",
  "submitPullRequestReview",
  "resolveReviewThread",
  "unresolveReviewThread",
  "createIssue",
  "updateIssue",
  "closeIssue",
  "reopenIssue",
  "addComment",
  "updateIssueComment",
  "addLabelsToLabelable",
  "removeLabelsFromLabelable",
  "addAssigneesToAssignable",
  "removeAssigneesFromAssignable",
  "addReaction",
  "removeReaction",
]);

type Token = { kind: "punct" | "name" | "other"; value: string };

function lexGraphql(source: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source[i]!;
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "," || c === "﻿") {
      i++;
    } else if (c === "#") {
      while (i < n && source[i] !== "\n" && source[i] !== "\r") i++;
    } else if (c === '"') {
      if (source.startsWith('"""', i)) {
        const end = source.indexOf('"""', i + 3);
        // Block strings may contain \""" escapes; treat an escaped terminator as not terminating.
        let close = end;
        while (close > 0 && source[close - 1] === "\\") close = source.indexOf('"""', close + 3);
        if (close === -1) return null;
        i = close + 3;
      } else {
        i++;
        while (i < n && source[i] !== '"') {
          if (source[i] === "\\") i++;
          if (source[i] === "\n") return null;
          i++;
        }
        if (i >= n) return null;
        i++;
      }
      tokens.push({ kind: "other", value: '"' });
    } else if (c === "." && source.startsWith("...", i)) {
      tokens.push({ kind: "punct", value: "..." });
      i += 3;
    } else if ("{}()[]:=!$@|&".includes(c)) {
      tokens.push({ kind: "punct", value: c });
      i++;
    } else if (/[A-Za-z_]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_]/.test(source[i]!)) i++;
      tokens.push({ kind: "name", value: source.slice(start, i) });
    } else if (/[-0-9]/.test(c)) {
      while (i < n && /[-+0-9.eE]/.test(source[i]!)) i++;
      tokens.push({ kind: "other", value: "0" });
    } else {
      return null; // unknown character: refuse to guess
    }
  }
  return tokens;
}

/**
 * Returns the root fields of every mutation in a GraphQL document, or null when the document cannot be
 * analyzed with confidence (callers must deny). Mutations hidden behind root-level fragments are refused.
 */
export function extractGraphqlMutationFields(document: string): string[] | null {
  const tokens = lexGraphql(document);
  if (!tokens) return null;
  let p = 0;
  const peek = () => tokens[p];
  const isPunct = (t: Token | undefined, v: string) => t?.kind === "punct" && t.value === v;

  const skipBalanced = (open: string, close: string): boolean => {
    if (!isPunct(peek(), open)) return false;
    let depth = 0;
    while (p < tokens.length) {
      const t = tokens[p++]!;
      if (t.kind === "punct" && t.value === open) depth++;
      else if (t.kind === "punct" && t.value === close && --depth === 0) return true;
    }
    return false;
  };
  const skipDirectives = (): boolean => {
    while (isPunct(peek(), "@")) {
      p++;
      if (peek()?.kind !== "name") return false;
      p++;
      if (isPunct(peek(), "(") && !skipBalanced("(", ")")) return false;
    }
    return true;
  };

  const fields: string[] = [];
  const parseMutationRoot = (): boolean => {
    if (!isPunct(peek(), "{")) return false;
    p++;
    while (!isPunct(peek(), "}")) {
      const t = peek();
      if (!t || isPunct(t, "...")) return false; // fragments at the mutation root hide operations
      if (t.kind !== "name") return false;
      p++;
      let field = t.value;
      if (isPunct(peek(), ":")) {
        p++;
        const aliased = peek();
        if (aliased?.kind !== "name") return false;
        field = aliased.value;
        p++;
      }
      fields.push(field);
      if (isPunct(peek(), "(") && !skipBalanced("(", ")")) return false;
      if (!skipDirectives()) return false;
      if (isPunct(peek(), "{") && !skipBalanced("{", "}")) return false;
    }
    p++; // closing brace
    return true;
  };

  while (p < tokens.length) {
    const t = tokens[p]!;
    if (isPunct(t, "{")) {
      if (!skipBalanced("{", "}")) return null; // anonymous query
    } else if (t.kind === "name" && (t.value === "query" || t.value === "subscription" || t.value === "mutation")) {
      p++;
      if (peek()?.kind === "name") p++; // operation name
      if (isPunct(peek(), "(") && !skipBalanced("(", ")")) return null;
      if (!skipDirectives()) return null;
      if (t.value === "mutation") {
        if (!parseMutationRoot()) return null;
      } else if (!skipBalanced("{", "}")) {
        return null;
      }
    } else if (t.kind === "name" && t.value === "fragment") {
      p++;
      if (peek()?.kind !== "name") return null;
      p++;
      const on = peek();
      if (on?.kind !== "name" || on.value !== "on") return null;
      p++;
      const type = peek();
      if (type?.kind !== "name") return null;
      p++;
      if (type.value === "Mutation") return null; // a fragment on the root mutation type can smuggle operations
      if (!skipDirectives() || !skipBalanced("{", "}")) return null;
    } else {
      return null;
    }
  }
  return fields;
}

function evaluateGraphql(method: string, body: string | null | undefined): GitHubRequestVerdict {
  if (method !== "POST") return deny("Only POST is allowed on /graphql");
  if (body == null) return deny("GraphQL request body could not be inspected");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return deny("GraphQL request body is not valid JSON");
  }
  const query = (parsed as { query?: unknown } | null)?.query;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || typeof query !== "string") {
    return deny("GraphQL request must be a single JSON object with a query string");
  }
  const mutations = extractGraphqlMutationFields(query);
  if (mutations === null) return deny("GraphQL document could not be analyzed");
  const blocked = mutations.find((field) => !ALLOWED_GRAPHQL_MUTATIONS.has(field));
  if (blocked) return deny(`GraphQL mutation '${blocked}' is not available to sandboxes`);
  return allow(true);
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

/**
 * Decides one HTTPS request to a GitHub credential host. `host` must already be lower-cased by the caller
 * and be an exact credential host; other hosts are never credentialed (`allow(false)`).
 */
export function evaluateGitHubRequest(facts: GitHubRequestFacts): GitHubRequestVerdict {
  if (!isGitHubCredentialHost(facts.host)) return allow(false);
  const method = facts.method.toUpperCase();
  const segments = segmentsOf(facts.pathname);
  if (!segments) return deny("Ambiguous request path");

  switch (facts.host) {
    case "github.com":
      return evaluateGitHubDotCom(method, segments, facts.search);
    case "api.github.com":
      if (segments[0]?.toLowerCase() === "graphql") return evaluateGraphql(method, facts.graphqlBody);
      return evaluateRestApi(method, segments);
    case "uploads.github.com":
      return evaluateUploads(method, segments);
    case "codeload.github.com":
      return evaluateCodeload(method);
    default:
      return allow(false);
  }
}

/** True when a request to `host`/`pathname` is `POST /graphql` and its body is needed to decide it. */
export function needsGraphqlBody(facts: Pick<GitHubRequestFacts, "method" | "host" | "pathname">): boolean {
  if (facts.host !== "api.github.com" || facts.method.toUpperCase() !== "POST") return false;
  const segments = segmentsOf(facts.pathname);
  return segments?.[0]?.toLowerCase() === "graphql" && segments.length === 1;
}

/** `owner/repo` (lower-case) from a github_repo canonical resource id (`github:repo:owner/repo`). */
export function repoFromResourceId(resourceId: string): string | null {
  const prefix = "github:repo:";
  return resourceId.startsWith(prefix) ? resourceId.slice(prefix.length).toLowerCase() : null;
}
