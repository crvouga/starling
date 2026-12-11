import { Octokit } from "@octokit/rest";
import {
  canonicalResourceId,
  deriveCheckResolution,
  deriveIssueResolution,
  derivePullRequestResolution,
  type ResourceAssociation,
} from "../../domain/resources.ts";

export type GitHubAuthorizationErrorCode =
  | "revoked"
  | "expired"
  | "missing_scope"
  | "org_restricted";

export interface GitHubAuthorizationErrorOptions {
  readonly code: GitHubAuthorizationErrorCode;
  readonly status: number;
  readonly message: string;
  readonly requiredScopes?: readonly string[];
  readonly grantedScopes?: readonly string[];
  readonly ssoUrl?: string;
  readonly cause?: unknown;
}

export class GitHubAuthorizationError extends Error {
  readonly code: GitHubAuthorizationErrorCode;
  readonly status: number;
  readonly requiredScopes?: readonly string[];
  readonly grantedScopes?: readonly string[];
  readonly ssoUrl?: string;

  constructor(options: GitHubAuthorizationErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "GitHubAuthorizationError";
    this.code = options.code;
    this.status = options.status;
    this.requiredScopes = options.requiredScopes;
    this.grantedScopes = options.grantedScopes;
    this.ssoUrl = options.ssoUrl;
  }
}

const REPO_SUBSCOPES = new Set([
  "repo",
  "public_repo",
  "repo:status",
  "repo_deployment",
  "repo:invite",
  "security_events",
]);

function extractErrorStatus(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const obj = err as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
  };
  if (typeof obj.status === "number") return obj.status;
  if (typeof obj.response?.status === "number") return obj.response.status;
  if (typeof obj.statusCode === "number") return obj.statusCode;
  return null;
}

function extractErrorHeaders(
  err: unknown,
): Headers | Record<string, string | number | undefined> | null {
  if (!err || typeof err !== "object") return null;
  const obj = err as {
    headers?: Headers | Record<string, string | number | undefined>;
    response?: { headers?: Headers | Record<string, string | number | undefined> };
  };
  return obj.response?.headers ?? obj.headers ?? null;
}

function getErrorHeader(
  headers: Headers | Record<string, string | number | undefined> | null,
  name: string,
): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name);
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && value !== undefined) {
      return String(value);
    }
  }
  return null;
}

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === "object") {
    const obj = err as {
      message?: unknown;
      response?: { data?: { message?: unknown } };
    };
    if (typeof obj.response?.data?.message === "string" && obj.response.data.message.trim()) {
      return obj.response.data.message.trim();
    }
    if (typeof obj.message === "string" && obj.message.trim()) {
      return obj.message.trim();
    }
  }
  return fallback;
}

function parseScopes(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Classifies Octokit / HTTP GitHub API errors into typed authorization failures.
 * Returns `null` for non-authorization errors (e.g. 404, 422, 500, or 403 rate limits).
 */
export function classifyGitHubError(err: unknown): GitHubAuthorizationError | null {
  if (err instanceof GitHubAuthorizationError) return err;

  const status = extractErrorStatus(err);
  if (status !== 401 && status !== 403) return null;

  const headers = extractErrorHeaders(err);
  const message = extractErrorMessage(err, `GitHub API authorization error (HTTP ${status})`);

  if (status === 401) {
    const code: GitHubAuthorizationErrorCode = /expir/i.test(message) ? "expired" : "revoked";
    return new GitHubAuthorizationError({
      code,
      status: 401,
      message,
      cause: err,
    });
  }

  // 403: Do not misclassify rate limits as authorization failures.
  const rateRemaining = getErrorHeader(headers, "x-ratelimit-remaining");
  if (rateRemaining === "0" || /rate limit exceeded/i.test(message)) {
    return null;
  }

  // 403: SAML SSO / organization OAuth App restriction.
  const ssoHeader = getErrorHeader(headers, "x-github-sso");
  if (
    ssoHeader ||
    /SAML|organization has enabled OAuth App access restrictions|org.*restrict/i.test(message)
  ) {
    const urlMatch = ssoHeader ? /url=([^;\s,]+)/i.exec(ssoHeader) : null;
    return new GitHubAuthorizationError({
      code: "org_restricted",
      status: 403,
      message,
      ssoUrl: urlMatch?.[1],
      cause: err,
    });
  }

  // 403: Missing OAuth scopes (`x-oauth-scopes` vs `x-accepted-oauth-scopes`).
  const grantedRaw = getErrorHeader(headers, "x-oauth-scopes");
  const acceptedRaw = getErrorHeader(headers, "x-accepted-oauth-scopes");
  const grantedScopes = parseScopes(grantedRaw);
  const acceptedScopes = parseScopes(acceptedRaw);

  if (acceptedScopes.length > 0) {
    const grantedSet = new Set(grantedScopes);
    const coveredByGrant = (scope: string) =>
      grantedSet.has(scope) || (grantedSet.has("repo") && REPO_SUBSCOPES.has(scope));
    const missing = acceptedScopes.filter((scope) => !coveredByGrant(scope));
    if (missing.length > 0) {
      return new GitHubAuthorizationError({
        code: "missing_scope",
        status: 403,
        message,
        requiredScopes: acceptedScopes,
        grantedScopes,
        cause: err,
      });
    }
  }

  if (
    /resource not accessible by integration|insufficient.*scope|missing.*scope/i.test(message)
  ) {
    return new GitHubAuthorizationError({
      code: "missing_scope",
      status: 403,
      message,
      requiredScopes: acceptedScopes.length > 0 ? acceptedScopes : undefined,
      grantedScopes: grantedRaw !== null ? grantedScopes : undefined,
      cause: err,
    });
  }

  return null;
}

function encodeUtf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

const DEFAULT_WEBHOOK_EVENTS: readonly string[] = [
  "pull_request",
  "pull_request_review",
  "issues",
  "check_run",
  "release",
];

export interface GitHubRepoSummary {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
  readonly fullName: string;
  readonly private: boolean;
  readonly defaultBranch: string;
  readonly htmlUrl: string;
  readonly description: string | null;
}

export interface GitHubPullRequestSummary {
  readonly number: number;
  readonly title: string;
  readonly body: string | null;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  readonly draft: boolean;
  readonly headRef: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly htmlUrl: string;
  readonly mergeable: boolean | null;
  readonly mergeableState: string | null;
  readonly autoMergeEnabled: boolean;
  readonly reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | "NONE";
}

export interface GitHubIssueSummary {
  readonly number: number;
  readonly title: string;
  readonly body: string | null;
  readonly state: "open" | "closed";
  readonly stateReason: "completed" | "not_planned" | "reopened" | null;
  readonly htmlUrl: string;
  readonly authorLogin: string;
  readonly labels: readonly string[];
}

export interface GitHubCheckRunSummary {
  readonly id: number;
  readonly name: string;
  readonly status: "queued" | "in_progress" | "completed" | "waiting" | "pending";
  readonly conclusion: string | null;
  readonly htmlUrl: string | null;
}

export interface GitHubWorkflowRunSummary {
  readonly id: number;
  readonly name: string;
  readonly workflowId: number;
  readonly headBranch: string | null;
  readonly headSha: string;
  readonly status: "queued" | "in_progress" | "completed" | "waiting" | "pending" | "requested";
  readonly conclusion: string | null;
  readonly event: string;
  readonly runNumber: number;
  readonly htmlUrl: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface GitHubWebhookSummary {
  readonly id: number;
  readonly name: string;
  readonly active: boolean;
  readonly events: readonly string[];
  readonly url: string | null;
  readonly contentType: string | null;
}

export interface GitHubDeploymentSummary {
  readonly id: number;
  readonly environment: string;
  readonly ref: string;
  readonly sha: string;
  readonly description: string | null;
  readonly creatorLogin: string | null;
  readonly state:
    | "error"
    | "failure"
    | "inactive"
    | "in_progress"
    | "queued"
    | "pending"
    | "success"
    | "unknown";
  readonly environmentUrl: string | null;
  readonly logUrl: string | null;
  readonly htmlUrl: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface GitHubReleaseSummary {
  readonly id: number;
  readonly tagName: string;
  readonly name: string | null;
  readonly body: string | null;
  readonly draft: boolean;
  readonly prerelease: boolean;
  readonly htmlUrl: string;
  readonly targetCommitish: string;
  readonly publishedAt: string | null;
  readonly createdAt: string;
}

export interface GitHubClientOptions {
  readonly token: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

function toRepoSummary(r: {
  id: number;
  owner: { login: string };
  name: string;
  full_name: string;
  private?: boolean | null;
  default_branch?: string | null;
  html_url: string;
  description?: string | null;
}): GitHubRepoSummary {
  return {
    id: r.id,
    owner: r.owner.login,
    name: r.name,
    fullName: r.full_name,
    private: Boolean(r.private),
    defaultBranch: r.default_branch ?? "main",
    htmlUrl: r.html_url,
    description: r.description ?? null,
  };
}

export class GitHubClient {
  readonly #octokit: Octokit;
  readonly #token: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;

  constructor(options: GitHubClientOptions) {
    this.#token = options.token;
    this.#baseUrl = (options.baseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.#fetch = options.fetchImpl ?? fetch;
    this.#octokit = new Octokit({
      auth: options.token,
      baseUrl: this.#baseUrl,
      request: { fetch: this.#fetch },
    });
  }

  async #run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const authErr = classifyGitHubError(err);
      if (authErr) throw authErr;
      throw err;
    }
  }

  async getAuthenticatedUser(): Promise<{ id: number; login: string; name: string | null; avatarUrl: string }> {
    return this.#run(async () => {
      const { data } = await this.#octokit.users.getAuthenticated();
      return {
        id: data.id,
        login: data.login,
        name: data.name ?? null,
        avatarUrl: data.avatar_url,
      };
    });
  }

  async listRepositories(perPage = 30): Promise<readonly GitHubRepoSummary[]> {
    return this.#run(async () => {
      const { data } = await this.#octokit.repos.listForAuthenticatedUser({
        sort: "updated",
        per_page: perPage,
        affiliation: "owner,collaborator,organization_member",
      });
      return data.map(toRepoSummary);
    });
  }

  /**
   * Every repository the user can reach, following pagination (100 per page) up to `maxRepos`.
   * Used to scope what a sandbox may write to; `listRepositories` stays a single bounded page for the agent.
   */
  async listAllRepositories(maxRepos = 2000): Promise<readonly GitHubRepoSummary[]> {
    return this.#run(async () => {
      const out: GitHubRepoSummary[] = [];
      const pages = this.#octokit.paginate.iterator(this.#octokit.repos.listForAuthenticatedUser, {
        sort: "updated",
        per_page: 100,
        affiliation: "owner,collaborator,organization_member",
      });
      for await (const page of pages) {
        for (const r of page.data) {
          out.push(toRepoSummary(r));
          if (out.length >= maxRepos) return out;
        }
      }
      return out;
    });
  }

  async createRepository(params: {
    name: string;
    description?: string;
    private?: boolean;
    org?: string;
    autoInit?: boolean;
  }): Promise<GitHubRepoSummary> {
    return this.#run(async () => {
      const { data } = params.org
        ? await this.#octokit.repos.createInOrg({
            org: params.org,
            name: params.name,
            description: params.description,
            private: params.private ?? false,
            auto_init: params.autoInit ?? false,
          })
        : await this.#octokit.repos.createForAuthenticatedUser({
            name: params.name,
            description: params.description,
            private: params.private ?? false,
            auto_init: params.autoInit ?? false,
          });
      return {
        id: data.id,
        owner: data.owner?.login ?? params.org ?? "",
        name: data.name,
        fullName: data.full_name,
        private: Boolean(data.private),
        defaultBranch: data.default_branch ?? "main",
        htmlUrl: data.html_url,
        description: data.description ?? null,
      };
    });
  }

  async createBranch(params: {
    owner: string;
    repo: string;
    branch: string;
    fromSha: string;
  }): Promise<{ ref: string; sha: string }> {
    return this.#run(async () => {
      const ref = params.branch.startsWith("refs/heads/")
        ? params.branch
        : `refs/heads/${params.branch}`;
      const { data } = await this.#octokit.git.createRef({
        owner: params.owner,
        repo: params.repo,
        ref,
        sha: params.fromSha,
      });
      return {
        ref: data.ref,
        sha: data.object.sha,
      };
    });
  }

  /** Head commit SHA of a branch (or the default branch when `branch` is omitted). */
  async getBranchHead(owner: string, repo: string, branch?: string): Promise<{ branch: string; sha: string }> {
    return this.#run(async () => {
      const name =
        branch ?? (await this.#octokit.repos.get({ owner, repo })).data.default_branch;
      const { data } = await this.#octokit.repos.getBranch({ owner, repo, branch: name });
      return { branch: name, sha: data.commit.sha };
    });
  }

  /**
   * Repository tarball at `ref`, fetched by the control plane so no GitHub credential ever
   * enters a sandbox (identical behaviour on every compute backend).
   */
  async downloadTarball(owner: string, repo: string, ref: string): Promise<Uint8Array> {
    return this.#run(async () => {
      const res = await this.#octokit.repos.downloadTarballArchive({ owner, repo, ref });
      return new Uint8Array(res.data as ArrayBuffer);
    });
  }

  /**
   * Creates one commit on `branch` (created from `parentSha` when it doesn't exist) containing
   * the given file changes, via the Git Data API. `content: null` deletes the path.
   */
  async commitFilesToBranch(params: {
    owner: string;
    repo: string;
    branch: string;
    parentSha: string;
    message: string;
    files: readonly { path: string; contentBase64: string | null; executable?: boolean }[];
  }): Promise<{ commitSha: string; branch: string }> {
    return this.#run(async () => {
      const { owner, repo } = params;
      const parent = await this.#octokit.git.getCommit({ owner, repo, commit_sha: params.parentSha });
      const tree = await this.#octokit.git.createTree({
        owner,
        repo,
        base_tree: parent.data.tree.sha,
        tree: await Promise.all(
          params.files.map(async (f) => {
            const path = f.path.replace(/^\/+/, "");
            if (f.contentBase64 === null) {
              return { path, mode: "100644" as const, type: "blob" as const, sha: null };
            }
            const blob = await this.#octokit.git.createBlob({
              owner,
              repo,
              content: f.contentBase64,
              encoding: "base64",
            });
            return {
              path,
              mode: (f.executable ? "100755" : "100644") as "100755" | "100644",
              type: "blob" as const,
              sha: blob.data.sha,
            };
          }),
        ),
      });
      const commit = await this.#octokit.git.createCommit({
        owner,
        repo,
        message: params.message,
        tree: tree.data.sha,
        parents: [params.parentSha],
      });
      const ref = `heads/${params.branch.replace(/^refs\/heads\//, "")}`;
      try {
        await this.#octokit.git.updateRef({ owner, repo, ref, sha: commit.data.sha, force: false });
      } catch (err) {
        if (extractErrorStatus(err) !== 404 && extractErrorStatus(err) !== 422) throw err;
        try {
          await this.#octokit.git.createRef({ owner, repo, ref: `refs/${ref}`, sha: commit.data.sha });
        } catch (createErr) {
          if (extractErrorStatus(createErr) !== 422) throw createErr;
          // updateRef refused (not a fast-forward) and the branch exists: it has history this checkout lacks.
          throw new Error(
            `Branch '${params.branch}' already exists on GitHub with commits that are not in this checkout. Push to a different branch name (for example '${params.branch}-2'), or clone that branch first.`,
          );
        }
      }
      return { commitSha: commit.data.sha, branch: params.branch };
    });
  }

  async listWorkflowRuns(params: {
    owner: string;
    repo: string;
    branch?: string;
    perPage?: number;
  }): Promise<readonly GitHubWorkflowRunSummary[]> {
    return this.#run(async () => {
      const { data } = await this.#octokit.actions.listWorkflowRunsForRepo({
        owner: params.owner,
        repo: params.repo,
        branch: params.branch,
        per_page: params.perPage ?? 20,
      });
      return data.workflow_runs.map((run) => ({
        id: run.id,
        name: run.name ?? `Workflow #${run.workflow_id}`,
        workflowId: run.workflow_id,
        headBranch: run.head_branch ?? null,
        headSha: run.head_sha,
        status: (run.status as GitHubWorkflowRunSummary["status"]) ?? "queued",
        conclusion: run.conclusion ?? null,
        event: run.event,
        runNumber: run.run_number,
        htmlUrl: run.html_url,
        createdAt: run.created_at,
        updatedAt: run.updated_at,
      }));
    });
  }

  async upsertRepositoryFile(params: {
    owner: string;
    repo: string;
    path: string;
    content: string;
    message: string;
    branch: string;
    sha?: string;
  }): Promise<{ path: string; commitSha: string; htmlUrl: string }> {
    return this.#run(async () => {
      const normalizedPath = params.path.replace(/^\/+/, "");
      let existingSha = params.sha;
      if (!existingSha) {
        try {
          const existing = await this.#octokit.repos.getContent({
            owner: params.owner,
            repo: params.repo,
            path: normalizedPath,
            ref: params.branch,
          });
          if (!Array.isArray(existing.data) && "sha" in existing.data) {
            existingSha = existing.data.sha;
          }
        } catch (err) {
          const authErr = classifyGitHubError(err);
          if (authErr) throw authErr;
          if (extractErrorStatus(err) !== 404) throw err;
        }
      }

      const { data } = await this.#octokit.repos.createOrUpdateFileContents({
        owner: params.owner,
        repo: params.repo,
        path: normalizedPath,
        message: params.message,
        content: encodeUtf8ToBase64(params.content),
        branch: params.branch,
        ...(existingSha ? { sha: existingSha } : {}),
      });

      return {
        path: data.content?.path ?? normalizedPath,
        commitSha: data.commit.sha ?? "",
        htmlUrl: data.content?.html_url ?? data.commit.html_url ?? "",
      };
    });
  }

  async listWebhooks(owner: string, repo: string): Promise<readonly GitHubWebhookSummary[]> {
    return this.#run(async () => {
      const { data } = await this.#octokit.repos.listWebhooks({
        owner,
        repo,
        per_page: 100,
      });
      return data.map((hook) => ({
        id: hook.id,
        name: hook.name,
        active: Boolean(hook.active),
        events: hook.events ?? [],
        url: hook.config?.url ?? null,
        contentType: hook.config?.content_type ?? null,
      }));
    });
  }

  async ensureRepositoryWebhook(params: {
    owner: string;
    repo: string;
    callbackUrl: string;
    secret: string;
    events?: readonly string[];
  }): Promise<{ status: "created" | "existing" | "unavailable"; hookId?: number; reason?: string }> {
    try {
      const existingHooks = await this.listWebhooks(params.owner, params.repo);
      const match = existingHooks.find((h) => h.url === params.callbackUrl);
      if (match) {
        return { status: "existing", hookId: match.id };
      }

      const { data } = await this.#octokit.repos.createWebhook({
        owner: params.owner,
        repo: params.repo,
        name: "web",
        active: true,
        events: [...(params.events ?? DEFAULT_WEBHOOK_EVENTS)],
        config: {
          url: params.callbackUrl,
          content_type: "json",
          secret: params.secret,
          insecure_ssl: "0",
        },
      });
      return { status: "created", hookId: data.id };
    } catch (err) {
      const authErr = classifyGitHubError(err);
      if (authErr && authErr.status === 401) {
        throw authErr;
      }
      const status = authErr?.status ?? extractErrorStatus(err);
      if (status === 403 || status === 404) {
        const reason =
          authErr?.message ??
          extractErrorMessage(
            err,
            `Repository webhooks unavailable (HTTP ${status}); falling back to bounded reconciliation`,
          );
        return { status: "unavailable", reason };
      }
      throw err;
    }
  }

  async listDeployments(
    owner: string,
    repo: string,
    perPage = 20,
  ): Promise<readonly GitHubDeploymentSummary[]> {
    return this.#run(async () => {
      const { data } = await this.#octokit.repos.listDeployments({
        owner,
        repo,
        per_page: perPage,
      });
      const results = await Promise.all(
        data.map(async (dep) => {
          let state: GitHubDeploymentSummary["state"] = "pending";
          let environmentUrl: string | null = null;
          let logUrl: string | null = null;
          try {
            const { data: statuses } = await this.#octokit.repos.listDeploymentStatuses({
              owner,
              repo,
              deployment_id: dep.id,
              per_page: 1,
            });
            const latest = statuses[0];
            if (latest) {
              state = (latest.state as GitHubDeploymentSummary["state"]) ?? "unknown";
              environmentUrl = latest.environment_url ?? null;
              logUrl = latest.log_url ?? null;
            }
          } catch {
            // Leave status as pending if status endpoint is absent or restricted.
          }
          return {
            id: dep.id,
            environment: dep.environment,
            ref: dep.ref,
            sha: dep.sha,
            description: dep.description ?? null,
            creatorLogin: dep.creator?.login ?? null,
            state,
            environmentUrl,
            logUrl,
            htmlUrl:
              environmentUrl ??
              logUrl ??
              `https://github.com/${owner}/${repo}/deployments/${encodeURIComponent(dep.environment)}`,
            createdAt: dep.created_at,
            updatedAt: dep.updated_at,
          } satisfies GitHubDeploymentSummary;
        }),
      );
      return results;
    });
  }

  async listReleases(
    owner: string,
    repo: string,
    perPage = 20,
  ): Promise<readonly GitHubReleaseSummary[]> {
    return this.#run(async () => {
      const { data } = await this.#octokit.repos.listReleases({
        owner,
        repo,
        per_page: perPage,
      });
      return data.map((rel) => ({
        id: rel.id,
        tagName: rel.tag_name,
        name: rel.name ?? null,
        body: rel.body ?? null,
        draft: Boolean(rel.draft),
        prerelease: Boolean(rel.prerelease),
        htmlUrl: rel.html_url,
        targetCommitish: rel.target_commitish,
        publishedAt: rel.published_at ?? null,
        createdAt: rel.created_at,
      }));
    });
  }

  async listIssues(owner: string, repo: string, state: "open" | "closed" | "all" = "open"): Promise<readonly GitHubIssueSummary[]> {
    return this.#run(async () => {
      const { data } = await this.#octokit.issues.listForRepo({
        owner,
        repo,
        state,
        per_page: 30,
      });
      return data
        .filter((item) => !item.pull_request)
        .map((item) => ({
          number: item.number,
          title: item.title,
          body: item.body ?? null,
          state: item.state === "closed" ? "closed" : "open",
          stateReason: (item.state_reason as GitHubIssueSummary["stateReason"]) ?? null,
          htmlUrl: item.html_url,
          authorLogin: item.user?.login ?? "unknown",
          labels: item.labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter(Boolean),
        }));
    });
  }

  /** Direct lookup: an issue number must work regardless of its age or the repository's size. */
  async getIssue(owner: string, repo: string, issueNumber: number): Promise<GitHubIssueSummary> {
    if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) throw new Error(`Invalid issue number: ${issueNumber}`);
    return this.#run(async () => {
      const { data: item } = await this.#octokit.issues.get({ owner, repo, issue_number: issueNumber });
      if (item.pull_request) throw new Error(`#${issueNumber} is a pull request; inspect it as a pull request.`);
      return {
        number: item.number, title: item.title, body: item.body ?? null,
        state: item.state === "closed" ? "closed" : "open",
        stateReason: (item.state_reason as GitHubIssueSummary["stateReason"]) ?? null,
        htmlUrl: item.html_url, authorLogin: item.user?.login ?? "unknown",
        labels: item.labels.map((label) => typeof label === "string" ? label : label.name ?? "").filter(Boolean),
      };
    });
  }

  async createIssue(params: {
    owner: string;
    repo: string;
    title: string;
    body?: string;
    labels?: readonly string[];
  }): Promise<GitHubIssueSummary> {
    return this.#run(async () => {
      const { data: item } = await this.#octokit.issues.create({
        owner: params.owner,
        repo: params.repo,
        title: params.title,
        body: params.body,
        labels: params.labels ? [...params.labels] : undefined,
      });
      return {
        number: item.number,
        title: item.title,
        body: item.body ?? null,
        state: item.state === "closed" ? "closed" : "open",
        stateReason: (item.state_reason as GitHubIssueSummary["stateReason"]) ?? null,
        htmlUrl: item.html_url,
        authorLogin: item.user?.login ?? "unknown",
        labels: item.labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter(Boolean),
      };
    });
  }

  async updateIssueState(params: {
    owner: string;
    repo: string;
    issueNumber: number;
    state: "open" | "closed";
    stateReason?: "completed" | "not_planned" | "reopened";
  }): Promise<GitHubIssueSummary> {
    return this.#run(async () => {
      const { data: item } = await this.#octokit.issues.update({
        owner: params.owner,
        repo: params.repo,
        issue_number: params.issueNumber,
        state: params.state,
        ...(params.stateReason ? { state_reason: params.stateReason } : {}),
      });
      return {
        number: item.number,
        title: item.title,
        body: item.body ?? null,
        state: item.state === "closed" ? "closed" : "open",
        stateReason:
          (item.state_reason as GitHubIssueSummary["stateReason"]) ??
          params.stateReason ??
          null,
        htmlUrl: item.html_url,
        authorLogin: item.user?.login ?? "unknown",
        labels: item.labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter(Boolean),
      };
    });
  }

  async listPullRequests(owner: string, repo: string, state: "open" | "closed" | "all" = "open"): Promise<readonly GitHubPullRequestSummary[]> {
    return this.#run(async () => {
      const { data } = await this.#octokit.pulls.list({ owner, repo, state, per_page: 30 });
      return data.map((pr) => ({
        number: pr.number,
        title: pr.title,
        body: pr.body ?? null,
        state: pr.state === "closed" ? "closed" : "open",
        merged: Boolean(pr.merged_at),
        draft: Boolean(pr.draft),
        headRef: pr.head.ref,
        headSha: pr.head.sha,
        baseRef: pr.base.ref,
        htmlUrl: pr.html_url,
        mergeable: null,
        mergeableState: null,
        autoMergeEnabled: Boolean(pr.auto_merge),
        reviewDecision: "NONE",
      }));
    });
  }

  async getPullRequest(owner: string, repo: string, pullNumber: number): Promise<GitHubPullRequestSummary> {
    if (!Number.isSafeInteger(pullNumber) || pullNumber <= 0) throw new Error(`Invalid pull request number: ${pullNumber}`);
    return this.#run(async () => {
      const [{ data: pr }, { data: reviews }] = await Promise.all([
        this.#octokit.pulls.get({ owner, repo, pull_number: pullNumber }),
        this.#octokit.pulls.listReviews({ owner, repo, pull_number: pullNumber }).catch(() => ({ data: [] })),
      ]);

      let reviewDecision: GitHubPullRequestSummary["reviewDecision"] = "NONE";
      for (const review of reviews) {
        if (review.state === "CHANGES_REQUESTED") reviewDecision = "CHANGES_REQUESTED";
        else if (review.state === "APPROVED" && reviewDecision !== "CHANGES_REQUESTED") {
          reviewDecision = "APPROVED";
        }
      }

      return {
        number: pr.number,
        title: pr.title,
        body: pr.body ?? null,
        state: pr.state === "closed" ? "closed" : "open",
        merged: Boolean(pr.merged),
        draft: Boolean(pr.draft),
        headRef: pr.head.ref,
        headSha: pr.head.sha,
        baseRef: pr.base.ref,
        htmlUrl: pr.html_url,
        mergeable: pr.mergeable ?? null,
        mergeableState: pr.mergeable_state ?? null,
        autoMergeEnabled: Boolean(pr.auto_merge),
        reviewDecision,
      };
    });
  }

  async createPullRequest(params: {
    owner: string;
    repo: string;
    title: string;
    body: string;
    head: string;
    base: string;
    draft?: boolean;
  }): Promise<GitHubPullRequestSummary> {
    return this.#run(async () => {
      const { data: pr } = await this.#octokit.pulls.create({
        owner: params.owner,
        repo: params.repo,
        title: params.title,
        body: params.body,
        head: params.head,
        base: params.base,
        draft: params.draft ?? false,
      });
      return {
        number: pr.number,
        title: pr.title,
        body: pr.body ?? null,
        state: pr.state === "closed" ? "closed" : "open",
        merged: Boolean(pr.merged),
        draft: Boolean(pr.draft),
        headRef: pr.head.ref,
        headSha: pr.head.sha,
        baseRef: pr.base.ref,
        htmlUrl: pr.html_url,
        mergeable: pr.mergeable ?? null,
        mergeableState: pr.mergeable_state ?? null,
        autoMergeEnabled: Boolean(pr.auto_merge),
        reviewDecision: "NONE",
      };
    });
  }

  async getPullRequestDiff(owner: string, repo: string, pullNumber: number): Promise<string> {
    const res = await this.#fetch(
      `${this.#baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}`,
      {
        headers: {
          authorization: `Bearer ${this.#token}`,
          accept: "application/vnd.github.v3.diff",
          "user-agent": "starling-ide/1.0",
        },
      },
    );
    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      const authErr = classifyGitHubError({
        status: res.status,
        headers: res.headers,
        message: bodyText || `Failed to fetch PR diff (${res.status})`,
      });
      if (authErr) throw authErr;
      throw new Error(`Failed to fetch PR diff (${res.status})`);
    }
    return res.text();
  }

  async listCheckRuns(owner: string, repo: string, ref: string): Promise<readonly GitHubCheckRunSummary[]> {
    return this.#run(async () => {
      const { data } = await this.#octokit.checks.listForRef({ owner, repo, ref });
      return data.check_runs.map((c) => ({
        id: c.id,
        name: c.name,
        status: (c.status as GitHubCheckRunSummary["status"]) ?? "queued",
        conclusion: c.conclusion ?? null,
        htmlUrl: c.html_url ?? null,
      }));
    });
  }

  async getBranchProtection(owner: string, repo: string, branch: string): Promise<{
    protected: boolean;
    requiredChecks: readonly string[];
    requiredReviewCount: number;
  }> {
    try {
      const { data } = await this.#octokit.repos.getBranchProtection({ owner, repo, branch });
      return {
        protected: true,
        requiredChecks: data.required_status_checks?.contexts ?? [],
        requiredReviewCount:
          data.required_pull_request_reviews?.required_approving_review_count ?? 0,
      };
    } catch (err) {
      const authErr = classifyGitHubError(err);
      if (authErr && authErr.status === 401) throw authErr;
      return { protected: false, requiredChecks: [], requiredReviewCount: 0 };
    }
  }

  /**
   * Merges a pull request the way the merge button does. GitHub refuses when branch protection is not
   * satisfied (pending or failing checks, a missing review, conflicts); that refusal is the answer,
   * never something to work around.
   */
  async mergePullRequest(params: {
    owner: string;
    repo: string;
    pullNumber: number;
    method?: "squash" | "merge" | "rebase";
  }): Promise<{ merged: boolean; sha?: string; reason?: string }> {
    try {
      const { data } = await this.#run(() =>
        this.#octokit.pulls.merge({
          owner: params.owner,
          repo: params.repo,
          pull_number: params.pullNumber,
          merge_method: params.method ?? "squash",
        }),
      );
      return data.merged ? { merged: true, sha: data.sha } : { merged: false, reason: data.message };
    } catch (error) {
      // 405 not mergeable, 409 head changed, 422 validation (e.g. merge method not allowed).
      const status = (error as { status?: number } | null)?.status;
      if (status === 405 || status === 409 || status === 422) {
        return { merged: false, reason: error instanceof Error ? error.message : String(error) };
      }
      throw error;
    }
  }

  /**
   * Enables GitHub native auto-merge via GraphQL without ever bypassing branch protection.
   */
  async enableAutoMerge(params: {
    owner: string;
    repo: string;
    pullNumber: number;
    mergeMethod?: "SQUASH" | "MERGE" | "REBASE";
  }): Promise<{ enabled: boolean; reason?: string }> {
    const { data: pr } = await this.#run(() =>
      this.#octokit.pulls.get({
        owner: params.owner,
        repo: params.repo,
        pull_number: params.pullNumber,
      }),
    );
    const graphqlUrl = this.#baseUrl.endsWith("/api/v3")
      ? this.#baseUrl.replace(/\/api\/v3$/, "/api/graphql")
      : `${this.#baseUrl}/graphql`;
    const res = await this.#fetch(graphqlUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.#token}`,
        "content-type": "application/json",
        "user-agent": "starling-ide/1.0",
      },
      body: JSON.stringify({
        query: `mutation EnableAutoMerge($prId: ID!, $method: PullRequestMergeMethod!) {
          enablePullRequestAutoMerge(input: { pullRequestId: $prId, mergeMethod: $method }) {
            pullRequest { id autoMergeRequest { enabledAt } }
          }
        }`,
        variables: {
          prId: pr.node_id,
          method: params.mergeMethod ?? "SQUASH",
        },
      }),
    });
    if (!res.ok) {
      const authErr = classifyGitHubError({
        status: res.status,
        headers: res.headers,
        message: `GitHub GraphQL returned HTTP ${res.status}`,
      });
      if (authErr) throw authErr;
      return { enabled: false, reason: `GitHub GraphQL returned HTTP ${res.status}` };
    }
    const json = (await res.json()) as { errors?: Array<{ message: string }> };
    if (json.errors?.length) {
      return { enabled: false, reason: json.errors.map((e) => e.message).join("; ") };
    }
    return { enabled: true };
  }

  async createIssueComment(owner: string, repo: string, issueNumber: number, body: string): Promise<void> {
    await this.#run(() =>
      this.#octokit.issues.createComment({ owner, repo, issue_number: issueNumber, body }),
    );
  }
}

export function pullRequestToResource(params: {
  owner: string;
  repo: string;
  pr: GitHubPullRequestSummary;
  role: "blocking" | "informational";
  source: "user" | "agent_tool" | "webhook" | "system";
  checksPending?: boolean;
  checksFailed?: boolean;
  nowMs: number;
  version?: number;
  deliveryId?: string;
}): ResourceAssociation {
  const derived = derivePullRequestResolution({
    state: params.pr.state,
    merged: params.pr.merged,
    draft: params.pr.draft,
    mergeable: params.pr.mergeable,
    reviewDecision: params.pr.reviewDecision,
    autoMergeEnabled: params.pr.autoMergeEnabled,
    checksPending: params.checksPending,
    checksFailed: params.checksFailed,
  });

  return {
    id: canonicalResourceId({
      type: "github_pr",
      owner: params.owner,
      repo: params.repo,
      number: params.pr.number,
    }),
    type: "github_pr",
    displayName: `${params.owner}/${params.repo}#${params.pr.number}`,
    subtitle: params.pr.title,
    state: derived.state,
    resolution: derived.resolution,
    role: params.role,
    source: params.source,
    url: params.pr.htmlUrl,
    availableActions: [
      { kind: "open_external", label: "Open on GitHub" },
      ...(params.pr.state === "open" && !params.pr.autoMergeEnabled
        ? [{ kind: "enable_automerge" as const, label: "Enable auto-merge", requiresApproval: true }]
        : []),
      { kind: "toggle_role", label: params.role === "blocking" ? "Make informational" : "Require for settlement" },
    ],
    metadata: {
      owner: params.owner,
      repo: params.repo,
      number: params.pr.number,
      branch: params.pr.headRef,
      baseBranch: params.pr.baseRef,
      sha: params.pr.headSha,
      mergeable: params.pr.mergeable,
      mergeableState: params.pr.mergeableState ?? undefined,
      autoMergeEnabled: params.pr.autoMergeEnabled,
      reviewDecision: params.pr.reviewDecision,
    },
    lastSyncedAtMs: params.nowMs,
    staleAfterMs: 30 * 60 * 1_000,
    version: params.version ?? params.nowMs,
    lastDeliveryId: params.deliveryId,
  };
}

export function issueToResource(params: {
  owner: string;
  repo: string;
  issue: GitHubIssueSummary;
  role: "blocking" | "informational";
  source: "user" | "agent_tool" | "webhook" | "system";
  nowMs: number;
  version?: number;
  deliveryId?: string;
}): ResourceAssociation {
  const derived = deriveIssueResolution({
    state: params.issue.state,
    stateReason: params.issue.stateReason,
  });
  return {
    id: canonicalResourceId({
      type: "github_issue",
      owner: params.owner,
      repo: params.repo,
      number: params.issue.number,
    }),
    type: "github_issue",
    displayName: `${params.owner}/${params.repo}#${params.issue.number}`,
    subtitle: params.issue.title,
    state: derived.state,
    resolution: derived.resolution,
    role: params.role,
    source: params.source,
    url: params.issue.htmlUrl,
    availableActions: [
      { kind: "open_external", label: "Open on GitHub" },
      { kind: "toggle_role", label: params.role === "blocking" ? "Make informational" : "Require for settlement" },
    ],
    metadata: {
      owner: params.owner,
      repo: params.repo,
      number: params.issue.number,
    },
    lastSyncedAtMs: params.nowMs,
    staleAfterMs: 60 * 60 * 1_000,
    version: params.version ?? params.nowMs,
    lastDeliveryId: params.deliveryId,
  };
}

export function checkRunToResource(params: {
  owner: string;
  repo: string;
  ref: string;
  check: GitHubCheckRunSummary;
  role: "blocking" | "informational";
  source: "user" | "agent_tool" | "webhook" | "system";
  nowMs: number;
  version?: number;
  deliveryId?: string;
}): ResourceAssociation {
  const derived = deriveCheckResolution({
    status: params.check.status,
    conclusion: params.check.conclusion,
  });
  return {
    id: canonicalResourceId({
      type: "github_check",
      owner: params.owner,
      repo: params.repo,
      ref: params.ref,
      name: params.check.name,
    }),
    type: "github_check",
    displayName: params.check.name,
    subtitle: `${params.owner}/${params.repo} @ ${params.ref.slice(0, 7)}`,
    state: derived.state,
    resolution: derived.resolution,
    role: params.role,
    source: params.source,
    url: params.check.htmlUrl ?? undefined,
    availableActions: [
      { kind: "open_external", label: "Open on GitHub" },
      ...(derived.resolution === "failed"
        ? [{ kind: "rerun_checks" as const, label: "Re-run failed checks" }]
        : []),
    ],
    metadata: {
      owner: params.owner,
      repo: params.repo,
      sha: params.ref,
      checkName: params.check.name,
      conclusion: params.check.conclusion,
      workflowUrl: params.check.htmlUrl ?? undefined,
    },
    lastSyncedAtMs: params.nowMs,
    staleAfterMs: 15 * 60 * 1_000,
    version: params.version ?? params.nowMs,
    lastDeliveryId: params.deliveryId,
  };
}

export function releaseToResource(params: {
  owner: string;
  repo: string;
  release: GitHubReleaseSummary;
  role: "blocking" | "informational";
  source: "user" | "agent_tool" | "webhook" | "system";
  nowMs: number;
  version?: number;
  deliveryId?: string;
}): ResourceAssociation {
  const state = params.release.draft
    ? "draft"
    : params.release.prerelease
      ? "prerelease"
      : "published";
  const resolution = params.release.draft ? "in_progress" : "resolved";

  return {
    id: canonicalResourceId({
      type: "github_release",
      owner: params.owner,
      repo: params.repo,
      tag: params.release.tagName,
    }),
    type: "github_release",
    displayName: `${params.owner}/${params.repo} ${params.release.tagName}`,
    subtitle: params.release.name ?? params.release.tagName,
    state,
    resolution,
    role: params.role,
    source: params.source,
    url: params.release.htmlUrl,
    availableActions: [
      { kind: "open_external", label: "Open on GitHub" },
      {
        kind: "toggle_role",
        label: params.role === "blocking" ? "Make informational" : "Require for settlement",
      },
    ],
    metadata: {
      owner: params.owner,
      repo: params.repo,
      releaseTag: params.release.tagName,
      branch: params.release.targetCommitish,
    },
    lastSyncedAtMs: params.nowMs,
    staleAfterMs: null,
    version: params.version ?? params.nowMs,
    lastDeliveryId: params.deliveryId,
  };
}

export function deploymentToResource(params: {
  owner: string;
  repo: string;
  deployment: GitHubDeploymentSummary;
  role: "blocking" | "informational";
  source: "user" | "agent_tool" | "webhook" | "system";
  nowMs: number;
  version?: number;
  deliveryId?: string;
}): ResourceAssociation {
  const { deployment } = params;
  const resolution: ResourceAssociation["resolution"] =
    deployment.state === "success" || deployment.state === "inactive"
      ? "resolved"
      : deployment.state === "failure" || deployment.state === "error"
        ? "failed"
        : deployment.state === "queued" ||
            deployment.state === "in_progress" ||
            deployment.state === "pending"
          ? "in_progress"
          : "unknown";
  const url =
    deployment.environmentUrl ??
    deployment.logUrl ??
    deployment.htmlUrl ??
    `https://github.com/${params.owner}/${params.repo}/deployments`;
  const deploymentTag = `deployment:${deployment.environment}:${deployment.id}`;

  return {
    id: canonicalResourceId({
      type: "github_release",
      owner: params.owner,
      repo: params.repo,
      tag: deploymentTag,
    }),
    type: "github_release",
    displayName: `${params.owner}/${params.repo} (${deployment.environment})`,
    subtitle: deployment.description ?? `${deployment.ref} @ ${deployment.sha.slice(0, 7)}`,
    state: deployment.state,
    resolution,
    role: params.role,
    source: params.source,
    url,
    availableActions: [
      { kind: "open_external", label: "Open deployment" },
      {
        kind: "toggle_role",
        label: params.role === "blocking" ? "Make informational" : "Require for settlement",
      },
    ],
    metadata: {
      owner: params.owner,
      repo: params.repo,
      branch: deployment.ref,
      sha: deployment.sha,
      environment: deployment.environment,
      releaseTag: deploymentTag,
    },
    lastSyncedAtMs: params.nowMs,
    staleAfterMs: 30 * 60 * 1_000,
    version: params.version ?? params.nowMs,
    lastDeliveryId: params.deliveryId,
  };
}
