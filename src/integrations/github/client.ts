import { Octokit } from "@octokit/rest";
import {
  canonicalResourceId,
  defaultInspectionForType,
  deriveCheckResolution,
  deriveIssueResolution,
  derivePullRequestResolution,
  type ResourceAssociation,
} from "../../domain/resources.ts";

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

export interface GitHubClientOptions {
  readonly token: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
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

  async getAuthenticatedUser(): Promise<{ id: number; login: string; name: string | null; avatarUrl: string }> {
    const { data } = await this.#octokit.users.getAuthenticated();
    return {
      id: data.id,
      login: data.login,
      name: data.name ?? null,
      avatarUrl: data.avatar_url,
    };
  }

  async listRepositories(perPage = 30): Promise<readonly GitHubRepoSummary[]> {
    const { data } = await this.#octokit.repos.listForAuthenticatedUser({
      sort: "updated",
      per_page: perPage,
      affiliation: "owner,collaborator,organization_member",
    });
    return data.map((r) => ({
      id: r.id,
      owner: r.owner.login,
      name: r.name,
      fullName: r.full_name,
      private: Boolean(r.private),
      defaultBranch: r.default_branch ?? "main",
      htmlUrl: r.html_url,
      description: r.description ?? null,
    }));
  }

  async listIssues(owner: string, repo: string, state: "open" | "closed" | "all" = "open"): Promise<readonly GitHubIssueSummary[]> {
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
  }

  async listPullRequests(owner: string, repo: string, state: "open" | "closed" | "all" = "open"): Promise<readonly GitHubPullRequestSummary[]> {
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
  }

  async getPullRequest(owner: string, repo: string, pullNumber: number): Promise<GitHubPullRequestSummary> {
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
    if (!res.ok) throw new Error(`Failed to fetch PR diff (${res.status})`);
    return res.text();
  }

  async listCheckRuns(owner: string, repo: string, ref: string): Promise<readonly GitHubCheckRunSummary[]> {
    const { data } = await this.#octokit.checks.listForRef({ owner, repo, ref });
    return data.check_runs.map((c) => ({
      id: c.id,
      name: c.name,
      status: (c.status as GitHubCheckRunSummary["status"]) ?? "queued",
      conclusion: c.conclusion ?? null,
      htmlUrl: c.html_url ?? null,
    }));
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
    } catch {
      return { protected: false, requiredChecks: [], requiredReviewCount: 0 };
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
    const { data: pr } = await this.#octokit.pulls.get({
      owner: params.owner,
      repo: params.repo,
      pull_number: params.pullNumber,
    });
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
      return { enabled: false, reason: `GitHub GraphQL returned HTTP ${res.status}` };
    }
    const json = (await res.json()) as { errors?: Array<{ message: string }> };
    if (json.errors?.length) {
      return { enabled: false, reason: json.errors.map((e) => e.message).join("; ") };
    }
    return { enabled: true };
  }

  async createIssueComment(owner: string, repo: string, issueNumber: number, body: string): Promise<void> {
    await this.#octokit.issues.createComment({ owner, repo, issue_number: issueNumber, body });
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
      { kind: "inspect", label: "Inspect PR" },
      { kind: "open_external", label: "Open on GitHub" },
      ...(params.pr.state === "open" && !params.pr.autoMergeEnabled
        ? [{ kind: "enable_automerge" as const, label: "Enable auto-merge", requiresApproval: true }]
        : []),
      { kind: "toggle_role", label: params.role === "blocking" ? "Make informational" : "Require for settlement" },
    ],
    inspection: defaultInspectionForType("github_pr"),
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
      { kind: "inspect", label: "Inspect issue" },
      { kind: "open_external", label: "Open on GitHub" },
      { kind: "toggle_role", label: params.role === "blocking" ? "Make informational" : "Require for settlement" },
    ],
    inspection: defaultInspectionForType("github_issue"),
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
      { kind: "inspect", label: "Inspect check" },
      ...(derived.resolution === "failed"
        ? [{ kind: "rerun_checks" as const, label: "Re-run failed checks" }]
        : []),
    ],
    inspection: defaultInspectionForType("github_check"),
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
