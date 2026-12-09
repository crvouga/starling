import { describe, expect, it } from "vitest";
import { createRuntime as createGitHubRuntime } from "@crvouga/mockingbird-service-github";
import {
  createRuntime as createOpenAIRuntime,
  DEFAULT_TOKEN as OPENAI_DEFAULT_TOKEN,
} from "@crvouga/mockingbird-service-openai";
import {
  checkRunToResource,
  GitHubClient,
  issueToResource,
  pullRequestToResource,
} from "../src/integrations/github/client.ts";
import {
  buildCodexSiwcProviderArgs,
  getSiwcFeatureStatus,
} from "../src/integrations/openai/siwc.ts";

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
            description: "Mockingbird-emulated commerce backend",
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
          scopes: ["repo", "read:user", "workflow"],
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

  it("authenticates user and lists seeded plus newly created repositories", async () => {
    const { runtime, client } = createDogfoodGitHub();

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

    // Create a new repo directly against the GitHub emulator and verify GitHubClient sees it
    const createRepoRes = await runtime.fetch(
      new Request("http://github.local/user/repos", {
        method: "POST",
        headers: {
          authorization: `token ${TEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "sandbox-templates",
          description: "Prewarmed Cloudflare Sandbox images",
          auto_init: true,
        }),
      }),
    );
    expect(createRepoRes.status).toBe(201);
    await createRepoRes.text();

    const updatedRepos = await client.listRepositories();
    expect(updatedRepos.some((r) => r.fullName === "octocat/sandbox-templates")).toBe(
      true,
    );
  });

  it("lists issues, posts comments via GitHubClient, and maps issues to Starling resources", async () => {
    const { runtime, client } = createDogfoodGitHub();

    // Seed two issues in the emulator
    for (const issue of [
      {
        title: "Verify Mockingbird portable archive checksum on wake",
        body: "Ensure tampered archives return HTTP 400 and never overwrite live state.",
        labels: ["reliability", "mockingbird"],
      },
      {
        title: "Display thread lifecycle badge in sidebar",
        body: "Show ready/working/snoozed/settled status.",
        labels: ["ui"],
      },
    ]) {
      const res = await runtime.fetch(
        new Request("http://github.local/repos/octocat/starling-app/issues", {
          method: "POST",
          headers: {
            authorization: `token ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(issue),
        }),
      );
      expect(res.status).toBe(201);
      await res.text();
    }

    const openIssues = await client.listIssues("octocat", "starling-app", "open");
    expect(openIssues).toHaveLength(2);
    const issue1 = openIssues.find((item) => item.number === 1);
    const issue2 = openIssues.find((item) => item.number === 2);
    expect(issue1).toMatchObject({
      number: 1,
      title: "Verify Mockingbird portable archive checksum on wake",
      state: "open",
      authorLogin: "octocat",
      labels: ["reliability", "mockingbird"],
    });
    expect(issue2).toMatchObject({
      number: 2,
      title: "Display thread lifecycle badge in sidebar",
      state: "open",
      labels: ["ui"],
    });

    // Post a comment through Starling's GitHubClient
    await client.createIssueComment(
      "octocat",
      "starling-app",
      1,
      "Verified round-trip SHA-256 integrity with Mockingbird in-process fleet.",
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
      "Verified round-trip SHA-256 integrity with Mockingbird in-process fleet.",
    );
    expect(comments[0]?.user.login).toBe("octocat");

    // Map into Starling's domain ResourceAssociation
    const resource = issueToResource({
      owner: "octocat",
      repo: "starling-app",
      issue: issue1!,
      role: "blocking",
      source: "agent_tool",
      nowMs: 1_750_000_000_000,
    });
    expect(resource.id).toBe("github:issue:octocat/starling-app#1");
    expect(resource.resolution).toBe("unresolved");
    expect(resource.role).toBe("blocking");
  });

  it("creates, lists, and fetches pull requests, enforces duplicate PR errors, and maps to Starling resources", async () => {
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
            "feat/deterministic-lifecycle": headSha,
          },
        }),
      }),
    );
    expect(seedRes.status).toBe(201);
    await seedRes.text();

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

  it("reads branch protection and CI check runs via GitHubClient and maps check outcomes accurately", async () => {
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
  });
});

describe("Dogfooding OpenAI endpoints against @crvouga/mockingbird-service-openai in-process", () => {
  it("serves scripted chat completions, tool-calling loops, stored retrieval, and exact usage accounting", async () => {
    const openai = createOpenAIRuntime({
      seed: 17,
      models: [
        { id: "fixture-chat", kind: "chat", owned_by: "mockingbird" },
        { id: "gpt-5.4-fixture", kind: "chat", owned_by: "mockingbird" },
        {
          id: "fixture-embedding",
          kind: "embedding",
          dimensions: 3,
          owned_by: "mockingbird",
        },
      ],
      scripts: [
        {
          kind: "chat",
          match: { contentIncludes: "check PR" },
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_gh_pr_1",
                type: "function",
                function: {
                  name: "inspect_github_pr",
                  arguments: JSON.stringify({
                    owner: "starling-org",
                    repo: "core-engine",
                    number: 1,
                  }),
                },
              },
            ],
          },
          finish_reason: "tool_calls",
          usage: {
            prompt_tokens: 64,
            completion_tokens: 18,
            cached_tokens: 32,
          },
        },
        {
          kind: "chat",
          match: { lastRole: "tool", toolCallId: "call_gh_pr_1" },
          message: {
            role: "assistant",
            content:
              "PR #1 is open with checks pending; thread remains in the working section.",
          },
          finish_reason: "stop",
          usage: {
            prompt_tokens: 96,
            completion_tokens: 15,
            cached_tokens: 64,
          },
        },
      ],
    });

    const authHeaders = {
      authorization: `Bearer ${OPENAI_DEFAULT_TOKEN}`,
      "content-type": "application/json",
    };

    // 1. Model discovery
    const modelsRes = await openai.fetch(
      new Request("http://openai.local/v1/models", {
        headers: { authorization: `Bearer ${OPENAI_DEFAULT_TOKEN}` },
      }),
    );
    expect(modelsRes.status).toBe(200);
    const models = (await modelsRes.json()) as {
      data: Array<{ id: string }>;
    };
    expect(models.data.map((m) => m.id)).toContain("gpt-5.4-fixture");

    // 2. First turn triggers a structured function tool call
    const turn1Res = await openai.fetch(
      new Request("http://openai.local/v1/chat/completions", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          model: "gpt-5.4-fixture",
          store: true,
          messages: [
            {
              role: "user",
              content: "Please check PR #1 on starling-org/core-engine",
            },
          ],
        }),
      }),
    );
    expect(turn1Res.status).toBe(200);
    const turn1 = (await turn1Res.json()) as {
      id: string;
      choices: Array<{
        finish_reason: string;
        message: {
          role: string;
          content: string | null;
          tool_calls?: Array<{
            id: string;
            type: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
      usage: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
        prompt_tokens_details?: { cached_tokens: number };
      };
    };

    expect(turn1.choices[0]?.finish_reason).toBe("tool_calls");
    expect(turn1.choices[0]?.message.content).toBeNull();
    const toolCall = turn1.choices[0]?.message.tool_calls?.[0];
    expect(toolCall?.id).toBe("call_gh_pr_1");
    expect(toolCall?.function.name).toBe("inspect_github_pr");
    expect(JSON.parse(toolCall!.function.arguments)).toEqual({
      owner: "starling-org",
      repo: "core-engine",
      number: 1,
    });
    expect(turn1.usage).toMatchObject({
      prompt_tokens: 64,
      completion_tokens: 18,
      total_tokens: 82,
      prompt_tokens_details: { cached_tokens: 32 },
    });

    // 3. Second turn delivers the tool output and receives the final assistant message
    const turn2Res = await openai.fetch(
      new Request("http://openai.local/v1/chat/completions", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          model: "gpt-5.4-fixture",
          store: true,
          messages: [
            {
              role: "user",
              content: "Please check PR #1 on starling-org/core-engine",
            },
            turn1.choices[0]!.message,
            {
              role: "tool",
              tool_call_id: "call_gh_pr_1",
              content: JSON.stringify({ state: "open", checksPending: true }),
            },
          ],
        }),
      }),
    );
    expect(turn2Res.status).toBe(200);
    const turn2 = (await turn2Res.json()) as {
      id: string;
      choices: Array<{
        finish_reason: string;
        message: { role: string; content: string };
      }>;
      usage: { total_tokens: number };
    };
    expect(turn2.choices[0]?.finish_reason).toBe("stop");
    expect(turn2.choices[0]?.message.content).toContain("working section");
    expect(turn2.usage.total_tokens).toBe(111);

    // 4. Verify stored completions can be retrieved and listed
    const storedRes = await openai.fetch(
      new Request(`http://openai.local/v1/chat/completions/${turn2.id}`, {
        headers: { authorization: `Bearer ${OPENAI_DEFAULT_TOKEN}` },
      }),
    );
    expect(storedRes.status).toBe(200);
    const stored = (await storedRes.json()) as { id: string };
    expect(stored.id).toBe(turn2.id);

    const listRes = await openai.fetch(
      new Request(
        "http://openai.local/v1/chat/completions?model=gpt-5.4-fixture",
        {
          headers: { authorization: `Bearer ${OPENAI_DEFAULT_TOKEN}` },
        },
      ),
    );
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as { data: Array<{ id: string }> };
    expect(list.data.map((c) => c.id)).toEqual([turn1.id, turn2.id]);
  });

  it("streams Chat SSE chunks with final usage frame and [DONE] sentinel, plus embeddings", async () => {
    const openai = createOpenAIRuntime({
      seed: 23,
      scripts: [
        {
          kind: "chat",
          message: {
            role: "assistant",
            content: "Streaming from Mockingbird OpenAI!",
          },
          chunk_size: 10,
          usage: { prompt_tokens: 14, completion_tokens: 6, cached_tokens: 4 },
        },
        {
          kind: "embedding",
          vectors: [[0.25, 0.5, 0.75]],
          usage: { prompt_tokens: 5 },
        },
      ],
    });

    const sseRes = await openai.fetch(
      new Request("http://openai.local/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${OPENAI_DEFAULT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "fixture-chat",
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: "user", content: "Stream a status update" }],
        }),
      }),
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");

    const sseText = await sseRes.text();
    const dataLines = sseText
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice("data: ".length).trim());

    expect(dataLines[dataLines.length - 1]).toBe("[DONE]");
    const frames = dataLines
      .slice(0, -1)
      .map((raw) => JSON.parse(raw) as {
        choices: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
        usage?: { total_tokens: number } | null;
      });

    const reassembled = frames
      .flatMap((f) => f.choices.map((c) => c.delta?.content ?? ""))
      .join("");
    expect(reassembled).toBe("Streaming from Mockingbird OpenAI!");
    const usageFrame = frames.find((f) => f.usage != null);
    expect(usageFrame?.usage?.total_tokens).toBe(20);

    // Deterministic scripted embeddings
    const embRes = await openai.fetch(
      new Request("http://openai.local/v1/embeddings", {
        method: "POST",
        headers: {
          authorization: `Bearer ${OPENAI_DEFAULT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "fixture-embedding",
          input: "starling thread lifecycle",
        }),
      }),
    );
    expect(embRes.status).toBe(200);
    const emb = (await embRes.json()) as {
      data: Array<{ embedding: number[] }>;
      usage: { prompt_tokens: number; total_tokens: number };
    };
    expect(emb.data[0]?.embedding).toEqual([0.25, 0.5, 0.75]);
    expect(emb.usage.total_tokens).toBe(5);
  });

  it("enforces bearer auth (401), model-scope restrictions (403), and honest unsupported-route errors alongside Starling SIWC boundary", async () => {
    const openai = createOpenAIRuntime({
      tokens: [
        { token: "sk-scoped-chat-only", models: ["fixture-chat"] },
      ],
    });

    // Missing/invalid credentials -> 401
    const unauthRes = await openai.fetch(
      new Request("http://openai.local/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer sk-invalid-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "fixture-chat",
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
    );
    expect(unauthRes.status).toBe(401);
    const unauthBody = (await unauthRes.json()) as {
      error: { type: string; message: string };
    };
    expect(unauthBody.error.message).toBeTruthy();

    // Model outside token scope -> 403
    const forbiddenRes = await openai.fetch(
      new Request("http://openai.local/v1/embeddings", {
        method: "POST",
        headers: {
          authorization: "Bearer sk-scoped-chat-only",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "fixture-embedding",
          input: "denied",
        }),
      }),
    );
    expect(forbiddenRes.status).toBe(403);
    await forbiddenRes.text();

    // /v1/responses is not yet implemented by @crvouga/mockingbird-service-openai@1.22.1;
    // verify it fails honestly with structured 404 rather than silently succeeding.
    const responsesRes = await openai.fetch(
      new Request("http://openai.local/v1/responses", {
        method: "POST",
        headers: {
          authorization: "Bearer sk-scoped-chat-only",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "fixture-chat",
          input: "hello",
        }),
      }),
    );
    expect(responsesRes.status).toBe(404);
    const responsesErr = (await responsesRes.json()) as {
      error: { code: string; type: string };
    };
    expect(responsesErr.error.code).toBe("not_found");

    // Starling's SIWC configuration boundary cleanly gates commercial ChatGPT OAuth when clientId is absent
    const siwcStatus = getSiwcFeatureStatus({
      issuer: "https://auth.openai.com",
      clientId: null,
      redirectUri: "https://starling.example/auth/openai/callback",
    });
    expect(siwcStatus.enabled).toBe(false);
    expect(siwcStatus.blocker).toContain("OPENAI_SIWC_CLIENT_ID");

    const codexArgs = buildCodexSiwcProviderArgs("http://openai.local/v1");
    expect(codexArgs).toContain(
      'model_providers.openai_chatgpt_plan.base_url="http://openai.local/v1"',
    );
    expect(codexArgs).toContain(
      'model_providers.openai_chatgpt_plan.wire_api="responses"',
    );
  });
});
