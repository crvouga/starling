import { describe, expect, it } from "vitest";
import type { ThreadToUserOp } from "../src/domain/ops.ts";
import { AGENT_TOOL_DEFINITIONS } from "../src/integrations/agent/tools.ts";
import { GitHubClient } from "../src/integrations/github/client.ts";
import { createThreadToolRegistry } from "../src/worker/agent-runtime.ts";
import { InMemoryObjectStore } from "../src/worker/storage.ts";

/**
 * The "Merge" and "Babysit" quick actions ask the agent to merge a pull request, so the agent has one
 * tool for it. GitHub's branch protection decides; a refusal is reported, never worked around.
 */

interface FakeGitHub {
  readonly requests: string[];
  /** What `PUT …/merge` answers: merged, or GitHub's refusal. */
  mergeAnswer: { status: number; body: Record<string, unknown> };
  merged: boolean;
}

function fakeGitHub(): { state: FakeGitHub; fetchImpl: typeof fetch } {
  const state: FakeGitHub = {
    requests: [],
    mergeAnswer: { status: 200, body: { merged: true, sha: "c".repeat(40), message: "Pull Request successfully merged" } },
    merged: false,
  };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const { pathname } = new URL(request.url);
    state.requests.push(`${request.method} ${pathname}`);
    if (request.method === "PUT" && pathname === "/repos/octo/app/pulls/7/merge") {
      const body = (await request.json()) as { merge_method?: string };
      state.requests.push(`method=${body.merge_method}`);
      if (state.mergeAnswer.status === 200) state.merged = true;
      return json(state.mergeAnswer.status, state.mergeAnswer.body);
    }
    if (request.method === "GET" && pathname === "/repos/octo/app/pulls/7/reviews") return json(200, []);
    if (request.method === "GET" && pathname === "/repos/octo/app/pulls/7") {
      return json(200, {
        number: 7,
        node_id: "PR_node",
        title: "Tabs in the viewer",
        body: null,
        state: state.merged ? "closed" : "open",
        merged: state.merged,
        draft: false,
        head: { ref: "feat/tabs", sha: "b".repeat(40) },
        base: { ref: "main" },
        html_url: "https://github.com/octo/app/pull/7",
        mergeable: true,
        mergeable_state: "clean",
        auto_merge: null,
      });
    }
    if (request.method === "POST" && pathname === "/graphql") {
      return json(200, { data: { enablePullRequestAutoMerge: { pullRequest: { id: "PR_node" } } } });
    }
    return json(404, { message: `Unexpected ${request.method} ${pathname}` });
  }) as typeof fetch;
  return { state, fetchImpl };
}

function registryFor(fetchImpl: typeof fetch) {
  const ops: ThreadToUserOp[] = [];
  const client = new GitHubClient({ token: "gho_test", fetchImpl });
  let n = 0;
  const registry = createThreadToolRegistry({
    userId: "user_a",
    threadId: "thr_1",
    session: {} as never,
    objects: new InMemoryObjectStore(),
    callUser: async (op) => {
      ops.push(op);
      return {} as never;
    },
    resources: async () => [],
    threadStatus: async (threadId) => ({ threadId }),
    github: async () => client,
    newId: (prefix) => `${prefix}_${(n += 1)}`,
    now: () => 1_700_000_000_000,
    webhookSecret: "secret",
    appOrigin: "https://app.test",
  });
  return { registry, ops };
}

const CTX = { actorUserId: "user_a", threadId: "thr_1", threadOwnerUserId: "user_a" };
const PR = { owner: "octo", repo: "app", pullNumber: 7 };

function associatedState(ops: readonly ThreadToUserOp[]): string | undefined {
  const op = ops.find((o) => o.kind === "associate_resource");
  return op && op.kind === "associate_resource" ? op.resource.state : undefined;
}

describe("github_pr_merge", () => {
  it("is declared as needing approval and squashes by default", () => {
    const def = AGENT_TOOL_DEFINITIONS.github_pr_merge;
    expect(def.requiresApproval).toBe(true);
    expect(def.inputSchema.parse(PR)).toEqual({ ...PR, method: "squash", auto: false });
    expect(() => def.inputSchema.parse({ ...PR, method: "force" })).toThrow();
    expect(() => def.inputSchema.parse({ ...PR, pullNumber: 0 })).toThrow();
  });

  it("merges and shows the pull request as merged on the thread", async () => {
    const { state, fetchImpl } = fakeGitHub();
    const { registry, ops } = registryFor(fetchImpl);
    const result = await registry.invoke("github_pr_merge", { ...PR, method: "rebase" }, CTX);
    expect(result).toEqual({ merged: true, sha: "c".repeat(40) });
    expect(state.requests).toContain("PUT /repos/octo/app/pulls/7/merge");
    expect(state.requests).toContain("method=rebase");
    expect(associatedState(ops)).toBe("merged");
  });

  it("reports GitHub's refusal instead of failing or working around it", async () => {
    const { state, fetchImpl } = fakeGitHub();
    state.mergeAnswer = { status: 405, body: { message: 'Required status check "ci" is expected.' } };
    const { registry, ops } = registryFor(fetchImpl);
    const result = (await registry.invoke("github_pr_merge", PR, CTX)) as { merged: boolean; reason?: string };
    expect(result.merged).toBe(false);
    expect(result.reason).toContain("Required status check");
    // Still open on the thread.
    expect(associatedState(ops)).toBe("open_ready_for_review");
    // One attempt: no retry with another method, no other write.
    expect(state.requests.filter((r) => r.startsWith("PUT") || r.startsWith("POST") || r.startsWith("DELETE"))).toEqual([
      "PUT /repos/octo/app/pulls/7/merge",
    ]);
  });

  it("turns on auto-merge instead of merging when asked to", async () => {
    const { state, fetchImpl } = fakeGitHub();
    const { registry } = registryFor(fetchImpl);
    const result = await registry.invoke("github_pr_merge", { ...PR, auto: true }, CTX);
    expect(result).toEqual({ enabled: true });
    expect(state.requests).toContain("POST /graphql");
    expect(state.requests).not.toContain("PUT /repos/octo/app/pulls/7/merge");
  });

  it("refuses another user's thread before anything reaches GitHub", async () => {
    const { state, fetchImpl } = fakeGitHub();
    const { registry } = registryFor(fetchImpl);
    await expect(
      registry.invoke("github_pr_merge", PR, { ...CTX, actorUserId: "user_b" }),
    ).rejects.toThrow();
    expect(state.requests).toEqual([]);
  });
});
