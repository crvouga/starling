import { describe, expect, it } from "vitest";
import { createRuntime as createGitHubRuntime } from "@crvouga/mockingbird-service-github";
import {
  createCommerceDemoApp,
  createCommerceFleet,
  seedCommerceFleet,
} from "../examples/commerce-demo/src/app.ts";
import {
  checkRunToResource,
  classifyGitHubError,
  deploymentToResource,
  GitHubAuthorizationError,
  GitHubClient,
  issueToResource,
  pullRequestToResource,
  releaseToResource,
} from "../src/integrations/github/client.ts";

function toFetchImpl(
  runtime: { fetch(request: Request): Promise<Response> },
): typeof fetch {
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    return runtime.fetch(req);
  };
}

describe("Dogfooding Starling GitHubClient against @crvouga/mockingbird-service-github in-process", () => {
  const TEST_TOKEN = "ghp_starling_dogfood_token";

  function createDogfoodGitHub() {
    const runtime = createGitHubRuntime({
      seed: 42,
      fixtures: {
        users: [
          {
            login: "octocat",
            name: "The Octocat",
            email: "octocat@starling.test",
          },
        ],
        orgs: [
          {
            login: "starling-org",
            name: "Starling Engineering",
            members: [{ login: "octocat", role: "admin" }],
          },
        ],
        repos: [
          {
            owner: "octocat",
            name: "starling-app",
            description: "Cloud-native thread-first IDE",
            default_branch: "main",
            auto_init: true,
          },
          {
            owner: "octocat",
            name: "billing-service",
            description: "Emulated commerce backend",
            private: true,
            default_branch: "main",
            auto_init: true,
          },
        ],
      },
      tokens: {
        [TEST_TOKEN]: {
          login: "octocat",
          id: 101,
          scopes: ["repo", "read:user", "workflow", "admin:repo_hook"],
        },
      },
    });

    const client = new GitHubClient({
      token: TEST_TOKEN,
      baseUrl: "http://github.local",
      fetchImpl: toFetchImpl(runtime),
    });

    return { runtime, client };
  }

  it("authenticates user and creates/lists personal and organization repositories", async () => {
    const { client } = createDogfoodGitHub();

    const user = await client.getAuthenticatedUser();
    expect(user.login).toBe("octocat");
    expect(user.name).toBe("The Octocat");
    expect(user.avatarUrl).toContain("octocat");

    const initialRepos = await client.listRepositories();
    expect(initialRepos.map((r) => r.fullName).sort()).toEqual([
      "octocat/billing-service",
      "octocat/starling-app",
    ]);
    const billingRepo = initialRepos.find((r) => r.name === "billing-service");
    expect(billingRepo?.private).toBe(true);
    expect(billingRepo?.defaultBranch).toBe("main");

    // Create both a personal repository and an org repository via GitHubClient.createRepository
    const personalRepo = await client.createRepository({
      name: "sandbox-templates",
      description: "Prewarmed Cloudflare Sandbox images",
      private: true,
      autoInit: true,
    });
    expect(personalRepo).toMatchObject({
      owner: "octocat",
      name: "sandbox-templates",
      fullName: "octocat/sandbox-templates",
      private: true,
      defaultBranch: "main",
    });

    const orgRepo = await client.createRepository({
      org: "starling-org",
      name: "commerce-starter",
      description: "Portable emulated commerce template",
      private: false,
      autoInit: true,
    });
    expect(orgRepo).toMatchObject({
      owner: "starling-org",
      name: "commerce-starter",
      fullName: "starling-org/commerce-starter",
      private: false,
    });

    const updatedRepos = await client.listRepositories();
    expect(updatedRepos.some((r) => r.fullName === "octocat/sandbox-templates")).toBe(true);
  });

  it("creates issues, comments, transitions issue state (close/reopen), and maps to Starling resources", async () => {
    const { runtime, client } = createDogfoodGitHub();

    const created1 = await client.createIssue({
      owner: "octocat",
      repo: "starling-app",
      title: "Verify portable emulator archive checksum on wake",
      body: "Ensure tampered archives return HTTP 400 and never overwrite live state.",
      labels: ["reliability", "emulator"],
    });
    const created2 = await client.createIssue({
      owner: "octocat",
      repo: "starling-app",
      title: "Display thread lifecycle badge in sidebar",
      body: "Show attention/working/snoozed/settled status.",
      labels: ["ui"],
    });

    expect(created1).toMatchObject({
      number: 1,
      title: "Verify portable emulator archive checksum on wake",
      state: "open",
      authorLogin: "octocat",
      labels: ["reliability", "emulator"],
    });
    expect(created2.number).toBe(2);

    const openIssues = await client.listIssues("octocat", "starling-app", "open");
    expect(openIssues).toHaveLength(2);

    // Post a comment through Starling's GitHubClient
    await client.createIssueComment(
      "octocat",
      "starling-app",
      1,
      "Verified round-trip SHA-256 integrity with in-process emulator fleet.",
    );

    const commentsRes = await runtime.fetch(
      new Request(
        "http://github.local/repos/octocat/starling-app/issues/1/comments",
        {
          headers: { authorization: `token ${TEST_TOKEN}` },
        },
      ),
    );
    expect(commentsRes.status).toBe(200);
    const comments = (await commentsRes.json()) as Array<{
      body: string;
      user: { login: string };
    }>;
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toBe(
      "Verified round-trip SHA-256 integrity with in-process emulator fleet.",
    );
    expect(comments[0]?.user.login).toBe("octocat");

    // Map open issue into Starling's domain ResourceAssociation (no inspection field)
    const openResource = issueToResource({
      owner: "octocat",
      repo: "starling-app",
      issue: created1,
      role: "blocking",
      source: "agent_tool",
      nowMs: 1_750_000_000_000,
    });
    expect(openResource.id).toBe("github:issue:octocat/starling-app#1");
    expect(openResource.resolution).toBe("unresolved");
    expect(openResource.role).toBe("blocking");
    expect("inspection" in openResource).toBe(false);

    // Close issue as completed and verify resolved resource mapping
    const closed = await client.updateIssueState({
      owner: "octocat",
      repo: "starling-app",
      issueNumber: 1,
      state: "closed",
      stateReason: "completed",
    });
    expect(closed.state).toBe("closed");
    const closedResource = issueToResource({
      owner: "octocat",
      repo: "starling-app",
      issue: closed,
      role: "blocking",
      source: "agent_tool",
      nowMs: 1_750_000_001_000,
    });
    expect(closedResource.state).toBe("closed_completed");
    expect(closedResource.resolution).toBe("resolved");

    // Reopen issue and verify reopened resource mapping
    const reopened = await client.updateIssueState({
      owner: "octocat",
      repo: "starling-app",
      issueNumber: 1,
      state: "open",
      stateReason: "reopened",
    });
    expect(reopened.state).toBe("open");
    const reopenedResource = issueToResource({
      owner: "octocat",
      repo: "starling-app",
      issue: reopened,
      role: "blocking",
      source: "agent_tool",
      nowMs: 1_750_000_002_000,
    });
    expect(reopenedResource.state).toBe("reopened");
    expect(reopenedResource.resolution).toBe("unresolved");
  });

  it("creates branches via createBranch, upserts repository workflow files, opens PRs, and enforces duplicate PR errors", async () => {
    const { runtime, client } = createDogfoodGitHub();

    // Seed a synthetic commit graph & branches via GitHub emulator admin route
    const baseSha = "a".repeat(40);
    const headSha = "b".repeat(40);
    const seedRes = await runtime.fetch(
      new Request("http://github.local/__admin/github/repositories", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          owner: "starling-org",
          name: "core-engine",
          default_branch: "main",
          commits: [
            { sha: baseSha, parents: [] },
            { sha: headSha, parents: [baseSha] },
          ],
          branches: {
            main: baseSha,
          },
        }),
      }),
    );
    expect(seedRes.status).toBe(201);
    await seedRes.text();

    // Create branch through GitHubClient.createBranch
    const createdBranch = await client.createBranch({
      owner: "starling-org",
      repo: "core-engine",
      branch: "feat/deterministic-lifecycle",
      fromSha: headSha,
    });
    expect(createdBranch).toEqual({
      ref: "refs/heads/feat/deterministic-lifecycle",
      sha: headSha,
    });

    // Upsert a GitHub Actions workflow file onto the default branch of octocat/starling-app
    const workflowYamlV1 = "name: CI\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n";
    const firstUpsert = await client.upsertRepositoryFile({
      owner: "octocat",
      repo: "starling-app",
      path: ".github/workflows/ci.yml",
      content: workflowYamlV1,
      message: "ci: add verification workflow",
      branch: "main",
    });
    expect(firstUpsert.path).toBe(".github/workflows/ci.yml");
    expect(firstUpsert.commitSha).toBeTruthy();

    // Update the same workflow file without manually supplying sha
    const secondUpsert = await client.upsertRepositoryFile({
      owner: "octocat",
      repo: "starling-app",
      path: ".github/workflows/ci.yml",
      content: `${workflowYamlV1}    steps:\n      - run: npm test\n`,
      message: "ci: run npm test",
      branch: "main",
    });
    expect(secondUpsert.path).toBe(".github/workflows/ci.yml");
    expect(secondUpsert.commitSha).toBeTruthy();

    // Create PR on the newly created branch
    const createdPr = await client.createPullRequest({
      owner: "starling-org",
      repo: "core-engine",
      title: "Add deterministic thread lifecycle engine",
      body: "Replaces LLM status inference with pure state derivation.",
      head: "feat/deterministic-lifecycle",
      base: "main",
    });

    expect(createdPr).toMatchObject({
      number: 1,
      title: "Add deterministic thread lifecycle engine",
      state: "open",
      merged: false,
      draft: false,
      headRef: "feat/deterministic-lifecycle",
      headSha,
      baseRef: "main",
    });

    const openPrs = await client.listPullRequests(
      "starling-org",
      "core-engine",
      "open",
    );
    expect(openPrs).toHaveLength(1);
    expect(openPrs[0]?.number).toBe(1);

    const fetchedPr = await client.getPullRequest("starling-org", "core-engine", 1);
    expect(fetchedPr.number).toBe(1);
    expect(fetchedPr.headSha).toBe(headSha);

    // Duplicate open PR for the same head/base is rejected by real GitHub validation (422)
    await expect(
      client.createPullRequest({
        owner: "starling-org",
        repo: "core-engine",
        title: "Duplicate PR",
        body: "Should fail with 422",
        head: "feat/deterministic-lifecycle",
        base: "main",
      }),
    ).rejects.toThrow();

    // Map PR into Starling ResourceAssociation
    const prResource = pullRequestToResource({
      owner: "starling-org",
      repo: "core-engine",
      pr: fetchedPr,
      role: "blocking",
      source: "agent_tool",
      checksPending: true,
      nowMs: 1_750_000_000_000,
    });
    expect(prResource.id).toBe("github:pr:starling-org/core-engine#1");
    expect(prResource.state).toBe("checks_pending");
    expect(prResource.resolution).toBe("in_progress");
    expect(
      prResource.availableActions.some((a) => a.kind === "enable_automerge"),
    ).toBe(true);
  });

  it("reads branch protection, CI check runs, workflow runs, releases, and deployments and maps resources accurately", async () => {
    const { runtime, client } = createDogfoodGitHub();

    // Unprotected branch returns protected: false cleanly
    const beforeProt = await client.getBranchProtection(
      "octocat",
      "starling-app",
      "main",
    );
    expect(beforeProt).toEqual({
      protected: false,
      requiredChecks: [],
      requiredReviewCount: 0,
    });

    // Enable branch protection in emulator
    const putProt = await runtime.fetch(
      new Request(
        "http://github.local/repos/octocat/starling-app/branches/main/protection",
        {
          method: "PUT",
          headers: {
            authorization: `token ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            required_status_checks: {
              strict: true,
              contexts: ["ci/vitest", "ci/typecheck"],
            },
            enforce_admins: true,
            required_pull_request_reviews: {
              required_approving_review_count: 2,
            },
            restrictions: null,
          }),
        },
      ),
    );
    expect(putProt.status).toBe(200);
    await putProt.text();

    const afterProt = await client.getBranchProtection(
      "octocat",
      "starling-app",
      "main",
    );
    expect(afterProt).toEqual({
      protected: true,
      requiredChecks: ["ci/vitest", "ci/typecheck"],
      requiredReviewCount: 2,
    });

    // Resolve main commit SHA and record both passing and failing check runs
    const branchesRes = await runtime.fetch(
      new Request("http://github.local/repos/octocat/starling-app/branches", {
        headers: { authorization: `token ${TEST_TOKEN}` },
      }),
    );
    const branches = (await branchesRes.json()) as Array<{
      name: string;
      commit: { sha: string };
    }>;
    const headSha = branches[0]!.commit.sha;

    for (const check of [
      { name: "ci/vitest", status: "completed", conclusion: "success" },
      { name: "ci/typecheck", status: "completed", conclusion: "failure" },
    ]) {
      const res = await runtime.fetch(
        new Request(
          "http://github.local/repos/octocat/starling-app/check-runs",
          {
            method: "POST",
            headers: {
              authorization: `token ${TEST_TOKEN}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ ...check, head_sha: headSha }),
          },
        ),
      );
      expect(res.status).toBe(201);
      await res.text();
    }

    const checks = await client.listCheckRuns("octocat", "starling-app", headSha);
    expect(checks).toHaveLength(2);

    const passRes = checkRunToResource({
      owner: "octocat",
      repo: "starling-app",
      ref: headSha,
      check: checks.find((c) => c.name === "ci/vitest")!,
      role: "blocking",
      source: "webhook",
      nowMs: 1_750_000_000_000,
    });
    const failRes = checkRunToResource({
      owner: "octocat",
      repo: "starling-app",
      ref: headSha,
      check: checks.find((c) => c.name === "ci/typecheck")!,
      role: "blocking",
      source: "webhook",
      nowMs: 1_750_000_000_000,
    });

    expect(passRes.resolution).toBe("resolved");
    expect(failRes.resolution).toBe("failed");
    expect(
      failRes.availableActions.some((a) => a.kind === "rerun_checks"),
    ).toBe(true);

    // List workflow runs via official Octokit Actions endpoint on the GitHub emulator
    const workflowRuns = await client.listWorkflowRuns({
      owner: "octocat",
      repo: "starling-app",
      branch: "main",
    });
    expect(Array.isArray(workflowRuns)).toBe(true);

    // Create a GitHub release in the emulator and inspect via listReleases + releaseToResource
    const releaseRes = await runtime.fetch(
      new Request("http://github.local/repos/octocat/starling-app/releases", {
        method: "POST",
        headers: {
          authorization: `token ${TEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          tag_name: "v1.4.0",
          name: "Starling v1.4.0",
          body: "Cloudflare Workers AI + SQLite sync release",
          target_commitish: "main",
          draft: false,
          prerelease: false,
        }),
      }),
    );
    expect(releaseRes.status).toBe(201);
    await releaseRes.text();

    const releases = await client.listReleases("octocat", "starling-app");
    expect(releases).toHaveLength(1);
    expect(releases[0]?.tagName).toBe("v1.4.0");

    const relResource = releaseToResource({
      owner: "octocat",
      repo: "starling-app",
      release: releases[0]!,
      role: "informational",
      source: "agent_tool",
      nowMs: 1_750_000_000_000,
    });
    expect(relResource.id).toBe("github:release:octocat/starling-app@v1.4.0");
    expect(relResource.type).toBe("github_release");
    expect(relResource.state).toBe("published");
    expect(relResource.resolution).toBe("resolved");
    expect("inspection" in relResource).toBe(false);

    // Exercise listDeployments + deploymentToResource against REST endpoints layered over emulator
    const deploymentClient = new GitHubClient({
      token: TEST_TOKEN,
      baseUrl: "http://github.local",
      fetchImpl: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (url.pathname === "/repos/octocat/starling-app/deployments") {
          return Response.json([
            {
              id: 901,
              environment: "production",
              ref: "main",
              sha: headSha,
              description: "Deploy Starling Worker",
              creator: { login: "octocat" },
              created_at: "2026-12-09T00:00:00Z",
              updated_at: "2026-12-09T00:01:00Z",
            },
          ]);
        }
        if (url.pathname === "/repos/octocat/starling-app/deployments/901/statuses") {
          return Response.json([
            {
              id: 5001,
              state: "success",
              environment_url: "https://starling.workers.dev",
              log_url: "https://github.com/octocat/starling-app/actions/runs/901",
            },
          ]);
        }
        return runtime.fetch(req);
      },
    });

    const deployments = await deploymentClient.listDeployments("octocat", "starling-app");
    expect(deployments).toHaveLength(1);
    expect(deployments[0]).toMatchObject({
      id: 901,
      environment: "production",
      state: "success",
      environmentUrl: "https://starling.workers.dev",
    });

    const depResource = deploymentToResource({
      owner: "octocat",
      repo: "starling-app",
      deployment: deployments[0]!,
      role: "blocking",
      source: "agent_tool",
      nowMs: 1_750_000_000_000,
    });
    expect(depResource.type).toBe("github_release");
    expect(depResource.state).toBe("success");
    expect(depResource.resolution).toBe("resolved");
    expect(depResource.url).toBe("https://starling.workers.dev");
    expect(depResource.metadata.environment).toBe("production");
    expect("inspection" in depResource).toBe(false);
  });

  it("ensures repository webhooks idempotently and falls back cleanly on 403/404 without crashing", async () => {
    const { runtime, client } = createDogfoodGitHub();

    const callbackUrl = "https://starling.example/webhooks/github";
    const first = await client.ensureRepositoryWebhook({
      owner: "octocat",
      repo: "starling-app",
      callbackUrl,
      secret: "whsec_starling_test_secret",
    });
    expect(first.status).toBe("created");
    expect(typeof first.hookId).toBe("number");

    const second = await client.ensureRepositoryWebhook({
      owner: "octocat",
      repo: "starling-app",
      callbackUrl,
      secret: "whsec_starling_test_secret",
    });
    expect(second).toEqual({ status: "existing", hookId: first.hookId });

    const hooks = await client.listWebhooks("octocat", "starling-app");
    expect(hooks).toHaveLength(1);
    expect(hooks[0]?.url).toBe(callbackUrl);

    // 403 directly from @crvouga/mockingbird-service-github when caller lacks repo admin rights
    const nonAdminClient = new GitHubClient({
      token: "ghp_non_collaborator_token",
      baseUrl: "http://github.local",
      fetchImpl: toFetchImpl(runtime),
    });
    const emulator403Fallback = await nonAdminClient.ensureRepositoryWebhook({
      owner: "octocat",
      repo: "starling-app",
      callbackUrl,
      secret: "whsec_starling_test_secret",
    });
    expect(emulator403Fallback.status).toBe("unavailable");
    expect(emulator403Fallback.reason).toBeTruthy();

    // 403 missing admin:repo_hook scope -> graceful unavailable fallback for bounded reconciliation
    const restrictedClient = new GitHubClient({
      token: TEST_TOKEN,
      baseUrl: "http://github.local",
      fetchImpl: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        if (new URL(req.url).pathname.endsWith("/hooks")) {
          return new Response(
            JSON.stringify({ message: "Must have admin rights to Repository." }),
            {
              status: 403,
              headers: {
                "content-type": "application/json",
                "x-oauth-scopes": "repo, read:user",
                "x-accepted-oauth-scopes": "admin:repo_hook",
              },
            },
          );
        }
        return runtime.fetch(req);
      },
    });

    const fallback403 = await restrictedClient.ensureRepositoryWebhook({
      owner: "octocat",
      repo: "starling-app",
      callbackUrl,
      secret: "whsec_starling_test_secret",
    });
    expect(fallback403.status).toBe("unavailable");
    expect(fallback403.reason).toContain("admin rights");

    // 404 repo/hooks inaccessible -> graceful unavailable fallback
    const missingRepoFallback = await client.ensureRepositoryWebhook({
      owner: "octocat",
      repo: "nonexistent-repo",
      callbackUrl,
      secret: "whsec_starling_test_secret",
    });
    expect(missingRepoFallback.status).toBe("unavailable");
    expect(missingRepoFallback.reason).toBeTruthy();

    // 401 revoked token must STILL throw GitHubAuthorizationError (not silently degrade)
    const revokedClient = new GitHubClient({
      token: "ghp_revoked_invalid_token",
      baseUrl: "http://github.local",
      fetchImpl: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        if (req.headers.get("authorization")?.includes("ghp_revoked_invalid_token")) {
          return new Response(JSON.stringify({ message: "Bad credentials" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        return runtime.fetch(req);
      },
    });
    await expect(
      revokedClient.ensureRepositoryWebhook({
        owner: "octocat",
        repo: "starling-app",
        callbackUrl,
        secret: "whsec_starling_test_secret",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof GitHubAuthorizationError && err.code === "revoked" && err.status === 401,
    );
  });

  it("classifies GitHub 401/403 authorization failures accurately (revoked, expired, missing_scope, org_restricted)", async () => {
    const { runtime } = createDogfoodGitHub();

    // 1. 401 Bad credentials -> revoked (strict OAuth token gate layered in front of emulator)
    const badTokenClient = new GitHubClient({
      token: "ghp_invalid_or_revoked",
      baseUrl: "http://github.local",
      fetchImpl: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const auth = req.headers.get("authorization") ?? "";
        if (!auth.includes(TEST_TOKEN)) {
          return new Response(JSON.stringify({ message: "Bad credentials" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        return runtime.fetch(req);
      },
    });
    await expect(badTokenClient.getAuthenticatedUser()).rejects.toSatisfy((err: unknown) => {
      return err instanceof GitHubAuthorizationError && err.code === "revoked" && err.status === 401;
    });

    // 2. Expired 401
    const expiredClient = new GitHubClient({
      token: "ghp_expired",
      baseUrl: "http://github.local",
      fetchImpl: async () =>
        new Response(JSON.stringify({ message: "Token expired" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    });
    await expect(expiredClient.listRepositories()).rejects.toSatisfy((err: unknown) => {
      return err instanceof GitHubAuthorizationError && err.code === "expired" && err.status === 401;
    });

    // 3. 403 SAML SSO / org_restricted with x-github-sso header
    const ssoUrl = "https://github.com/orgs/starling-org/sso?authorization_request=req_123";
    const ssoClient = new GitHubClient({
      token: TEST_TOKEN,
      baseUrl: "http://github.local",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            message: "Resource protected by organization SAML enforcement.",
          }),
          {
            status: 403,
            headers: {
              "content-type": "application/json",
              "x-github-sso": `required; url=${ssoUrl}`,
            },
          },
        ),
    });
    await expect(ssoClient.listIssues("starling-org", "core-engine")).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof GitHubAuthorizationError &&
        err.code === "org_restricted" &&
        err.status === 403 &&
        err.ssoUrl === ssoUrl,
    );

    // 4. 403 missing OAuth scope (x-oauth-scopes vs x-accepted-oauth-scopes)
    const missingScopeClient = new GitHubClient({
      token: TEST_TOKEN,
      baseUrl: "http://github.local",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            message: "Refusing to allow an OAuth App to create or update workflow without workflow scope",
          }),
          {
            status: 403,
            headers: {
              "content-type": "application/json",
              "x-oauth-scopes": "repo, read:user",
              "x-accepted-oauth-scopes": "repo, workflow",
            },
          },
        ),
    });
    await expect(
      missingScopeClient.upsertRepositoryFile({
        owner: "octocat",
        repo: "starling-app",
        path: ".github/workflows/deploy.yml",
        content: "name: Deploy\n",
        message: "ci: deploy",
        branch: "main",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof GitHubAuthorizationError &&
        err.code === "missing_scope" &&
        err.status === 403 &&
        err.grantedScopes?.includes("repo") === true &&
        err.requiredScopes?.includes("workflow") === true,
    );

    // 5. 403 rate limit must NOT be misclassified as an authorization failure
    const rateLimitClassification = classifyGitHubError({
      status: 403,
      message: "API rate limit exceeded",
      response: {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-oauth-scopes": "repo",
          "x-accepted-oauth-scopes": "repo",
        },
      },
    });
    expect(rateLimitClassification).toBeNull();
  });
});

describe("Dogfooding real 4-service Commerce Fleet (Postgres + S3 + Stripe + Resend) alongside GitHub delivery lifecycle", () => {
  it("runs a real 4-service checkout, archive restore, and tracks the verified release via GitHubClient", async () => {
    const fleet = createCommerceFleet();
    const githubRuntime = createGitHubRuntime({
      seed: 99,
      fixtures: {
        users: [{ login: "octocat", name: "The Octocat", email: "octocat@starling.test" }],
        repos: [
          {
            owner: "octocat",
            name: "lark-goods",
            description: "4-service Commerce Demo backed by Emulators",
            default_branch: "main",
            auto_init: true,
          },
        ],
      },
      tokens: {
        ghp_commerce_dogfood: {
          login: "octocat",
          id: 202,
          scopes: ["repo", "read:user", "workflow", "admin:repo_hook"],
        },
      },
    });

    const gh = new GitHubClient({
      token: "ghp_commerce_dogfood",
      baseUrl: "http://github.local",
      fetchImpl: toFetchImpl(githubRuntime),
    });

    try {
      await seedCommerceFleet(fleet);
      const app = createCommerceDemoApp(fleet);
      const notifications = await fleet.dashboard({ title: "Lark Goods Dogfood" });

      // 1. Execute real 4-service checkout (PostgreSQL + Stripe + S3 + Resend)
      const checkoutRes = await app.request("http://lark.test/api/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          customerEmail: "grace@larkgoods.example",
          sku: "LARK-LAMP",
          quantity: 1,
        }),
      });
      expect(checkoutRes.status).toBe(201);
      const { order } = (await checkoutRes.json()) as {
        order: {
          id: string;
          amountCents: number;
          stripePaymentIntentId: string;
          receiptS3Key: string;
        };
      };
      expect(order.amountCents).toBe(14800);
      expect(order.stripePaymentIntentId).toMatch(/^pi_/);

      // 2. Verify S3 receipt & Resend email capture
      const receiptRes = await app.request(`http://lark.test/api/receipts/${order.id}`);
      expect(receiptRes.status).toBe(200);
      const captured = await notifications.list();
      expect(captured.some((n: { to?: string }) => n.to === "grace@larkgoods.example")).toBe(true);

      // 3. Round-trip portable fleet archive across full reset
      const archive = await fleet.export();
      await fleet.control(
        new Request("http://fleet.test/__admin/fleet/namespaces/default/reset", {
          method: "POST",
        }),
      );
      await fleet.import(archive);

      const ordersAfterRestore = await app.request("http://lark.test/api/orders");
      const restored = (await ordersAfterRestore.json()) as { orders: Array<{ id: string }> };
      expect(restored.orders.some((o) => o.id === order.id)).toBe(true);

      // 4. Record verification on GitHub issue & ensure webhook via GitHubClient
      const issue = await gh.createIssue({
        owner: "octocat",
        repo: "lark-goods",
        title: "Verify 4-service checkout & archive persistence",
        body: `Verified order ${order.id} across Postgres, S3, Stripe, and Resend.`,
        labels: ["verified", "emulator"],
      });
      const closedIssue = await gh.updateIssueState({
        owner: "octocat",
        repo: "lark-goods",
        issueNumber: issue.number,
        state: "closed",
        stateReason: "completed",
      });
      const resource = issueToResource({
        owner: "octocat",
        repo: "lark-goods",
        issue: closedIssue,
        role: "blocking",
        source: "agent_tool",
        nowMs: 1_750_000_000_000,
      });
      expect(resource.resolution).toBe("resolved");
      expect("inspection" in resource).toBe(false);
    } finally {
      await fleet.dispose();
    }
  });
});
