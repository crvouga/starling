import type { GitHubClient, GitHubPullRequestSummary } from "../integrations/github/client.ts";

/**
 * A GitHub stand-in for local development: any pull request exists and is open, so a thread can be
 * given a blocking PR (`/pr owner/repo#7` to the simulated model) and then auto-settled by the
 * simulated merge webhook. Everything else fails loudly: local development never reaches GitHub.
 */
export function createFakeGitHub(): GitHubClient {
  const unsupported = (name: string) => async (): Promise<never> => {
    throw new Error(`GitHub is not available in local development (${name})`);
  };
  const overrides: Record<string, unknown> = {
    async getPullRequest(owner: string, repo: string, number: number): Promise<GitHubPullRequestSummary> {
      return {
        number,
        title: `Pull request #${number}`,
        body: null,
        state: "open",
        merged: false,
        draft: false,
        headRef: `fix/${repo}-${number}`,
        headSha: "2222222222222222222222222222222222222222",
        baseRef: "main",
        htmlUrl: `https://github.com/${owner}/${repo}/pull/${number}`,
        mergeable: true,
        mergeableState: "clean",
        autoMergeEnabled: false,
        reviewDecision: "REVIEW_REQUIRED",
      };
    },
  };
  return new Proxy({} as GitHubClient, {
    // `then` must stay undefined or `await client` would treat the proxy as a promise.
    get: (_t, prop) => (typeof prop === "string" && prop !== "then" ? (overrides[prop] ?? unsupported(prop)) : undefined),
  });
}
