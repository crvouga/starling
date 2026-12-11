import { describe, expect, it } from "vitest";
import {
  composeIntentInstruction,
  INTENT_SHORTCUTS,
} from "../src/domain/intents.ts";
import {
  buildResourcesFromMentions,
  findActiveMentionAtCursor,
  parseMessageMentions,
  stripMessageMentions,
} from "../src/domain/mentions.ts";
import { discoverProjectEnvironment } from "../src/domain/project-config.ts";
import {
  canonicalResourceId,
  type ResourceAssociation,
} from "../src/domain/resources.ts";
import { AuthorizationError } from "../src/domain/security.ts";
import {
  AGENT_TOOL_DEFINITIONS,
  AgentToolRegistry,
  ASSOCIABLE_RESOURCE_TYPES,
} from "../src/integrations/agent/tools.ts";
import { buildWorkersAiToolSchemas } from "../src/integrations/workers-ai/agent.ts";

describe("Agent-native intent shortcuts & minimal composable tool surface", () => {
  it("generates transparent Emulator-first instructions for every intent shortcut without hidden execution", () => {
    const failingCheck: ResourceAssociation = {
      id: canonicalResourceId({
        type: "github_check",
        owner: "crvouga",
        repo: "starling",
        ref: "abc1234",
        name: "PR Verify",
      }),
      type: "github_check",
      displayName: "PR Verify",
      subtitle: "crvouga/starling @ abc1234",
      state: "failure",
      resolution: "failed",
      role: "blocking",
      source: "webhook",
      availableActions: [],
      metadata: {},
      lastSyncedAtMs: 1_000,
      staleAfterMs: null,
      version: 1_000,
    };

    const addService = INTENT_SHORTCUTS.find((s) => s.id === "add_service");
    expect(addService).toMatchObject({
      id: "add_service",
      label: "Add Emulator",
      description:
        "Configure an emulated service exposing a stable URL in repository config and wire it into the app.",
    });

    const emulatorIntentIds = new Set([
      "add_service",
      "start_preview",
      "configure_environment",
      "add_dependency",
      "reproduce_bug",
      "run_tests",
    ]);

    for (const shortcut of INTENT_SHORTCUTS) {
      expect(shortcut.label).not.toMatch(/mockingbird/i);
      expect(shortcut.description).not.toMatch(/mockingbird/i);

      const composed = composeIntentInstruction({
        intentId: shortcut.id,
        resource: shortcut.id === "fix_ci" ? failingCheck : undefined,
      });
      expect(composed.text.length).toBeGreaterThan(20);
      expect(composed.text).not.toMatch(/mockingbird/i);

      if (emulatorIntentIds.has(shortcut.id)) {
        expect(composed.text.toLowerCase()).toMatch(/emulat/);
        expect(composed.text.toLowerCase()).toContain("stable url");
      }

      if (shortcut.id === "fix_ci") {
        expect(composed.text).toContain("PR Verify");
        expect(composed.attachments).toHaveLength(1);
      }
    }
  });

  it("discovers missing repository capabilities and recommends agent-native intent actions", () => {
    const emptyRepo = discoverProjectEnvironment({
      packageJson: { name: "greenfield", scripts: {}, dependencies: {} },
      workflowFiles: [],
      hasMockingbirdConfig: false,
      hasDeploymentConfig: false,
      hasRunningPreview: false,
    });
    expect(emptyRepo.missingCapabilities.map((m) => m.intentId)).toEqual([
      "add_script",
      "add_service",
      "start_preview",
      "configure_ci",
      "configure_deployment",
    ]);

    const configuredRepo = discoverProjectEnvironment({
      packageJson: {
        name: "lark-goods",
        scripts: { dev: "node src/app.ts", test: "vitest run" },
        dependencies: { pg: "^8.0.0", stripe: "^17.0.0" },
      },
      workflowFiles: [".github/workflows/pr.yml"],
      hasMockingbirdConfig: true,
      hasDeploymentConfig: true,
      hasRunningPreview: true,
    });
    expect(configuredRepo.scripts).toHaveLength(2);
    expect(configuredRepo.missingCapabilities).toHaveLength(0);
  });

  it("enforces tenant authorization, Zod validation, and Workers AI schema generation across the orthogonal tool registry", async () => {
    let executed = false;
    const registry = new AgentToolRegistry({
      thread_status: async (input) => {
        executed = true;
        return { threadId: input.targetThreadId, status: "attention" };
      },
      resource_associate: async (input) => ({ associated: input.id, type: input.type }),
      github_repo_create: async (input) => ({ fullName: `${input.org ?? "octocat"}/${input.name}` }),
      github_branch_create: async (input) => ({
        ref: `refs/heads/${input.branch}`,
        sha: input.fromSha,
      }),
      github_issue_manage: async (input) => ({ action: input.action, issueNumber: input.issueNumber ?? 1 }),
      github_workflow_runs: async (input) => ({
        repo: `${input.owner}/${input.repo}`,
        perPage: input.perPage,
      }),
      github_webhooks: async (input) => ({
        action: input.action,
        status: input.action === "ensure" ? "created" : "listed",
      }),
      github_deployments: async (input) => ({
        repo: `${input.owner}/${input.repo}`,
        kind: input.kind,
      }),
    });

    const categories = new Set(registry.listDefinitions().map((d) => d.category));
    expect(categories).toEqual(
      new Set(["execution", "threads", "resources", "github", "mockingbird"]),
    );
    expect(registry.listDefinitionsByCategory("emulator").map((d) => d.name)).toEqual([
      "mockingbird_discover",
      "mockingbird_fleet_control",
    ]);
    expect(Object.keys(AGENT_TOOL_DEFINITIONS).length).toBeLessThanOrEqual(30);

    // Canonical names & expanded orthogonal GitHub primitives
    expect(AGENT_TOOL_DEFINITIONS.exec_command.name).toBe("exec_command");
    expect(AGENT_TOOL_DEFINITIONS.github_repos.name).toBe("github_repos");
    expect(AGENT_TOOL_DEFINITIONS.github_repo_create.requiresApproval).toBe(true);
    expect(ASSOCIABLE_RESOURCE_TYPES).toContain("url");

    // Every tool schema converts cleanly to a top-level JSON Schema object for Workers AI tool calling.
    const schemas = buildWorkersAiToolSchemas(registry);
    expect(schemas.length).toBe(Object.keys(AGENT_TOOL_DEFINITIONS).length);
    for (const schema of schemas) {
      expect(schema.function.parameters.type).toBe("object");
    }

    const validCtx = { actorUserId: "user_a", threadId: "thr_1", threadOwnerUserId: "user_a" };
    const crossTenantCtx = { actorUserId: "user_b", threadId: "thr_1", threadOwnerUserId: "user_a" };

    // Cross-tenant invocation must fail closed before running any handler.
    await expect(
      registry.invoke("thread_status", { targetThreadId: "thr_1" }, crossTenantCtx),
    ).rejects.toBeInstanceOf(AuthorizationError);
    await expect(
      registry.invoke("github_repo_create", { name: "evil-repo" }, crossTenantCtx),
    ).rejects.toBeInstanceOf(AuthorizationError);
    expect(executed).toBe(false);

    // Invalid schema inputs must fail before running handler.
    await expect(
      registry.invoke("thread_status", { targetThreadId: "" }, validCtx),
    ).rejects.toThrow();
    await expect(
      registry.invoke(
        "github_branch_create",
        { owner: "octocat", repo: "starling", branch: "feat/x", fromSha: "not-a-40-char-sha" },
        validCtx,
      ),
    ).rejects.toThrow();
    await expect(
      registry.invoke(
        "github_issue_manage",
        { owner: "octocat", repo: "starling", action: "create" },
        validCtx,
      ),
    ).rejects.toThrow();
    await expect(
      registry.invoke(
        "github_issue_manage",
        { owner: "octocat", repo: "starling", action: "comment", issueNumber: 1 },
        validCtx,
      ),
    ).rejects.toThrow();
    await expect(
      registry.invoke(
        "github_issue_manage",
        { owner: "octocat", repo: "starling", action: "close" },
        validCtx,
      ),
    ).rejects.toThrow();
    await expect(
      registry.invoke(
        "github_webhooks",
        { owner: "octocat", repo: "starling", action: "ensure" },
        validCtx,
      ),
    ).rejects.toThrow();
    expect(executed).toBe(false);

    // Authorized valid calls succeed cleanly across existing and expanded GitHub + Resource tools.
    expect(
      await registry.invoke("thread_status", { targetThreadId: "thr_1" }, validCtx),
    ).toEqual({ threadId: "thr_1", status: "attention" });
    expect(executed).toBe(true);

    expect(
      await registry.invoke(
        "resource_associate",
        {
          id: "url:https://preview.starling.example",
          type: "url",
          displayName: "preview.starling.example",
          state: "linked",
          url: "https://preview.starling.example",
        },
        validCtx,
      ),
    ).toEqual({ associated: "url:https://preview.starling.example", type: "url" });

    expect(
      await registry.invoke(
        "github_repo_create",
        { name: "commerce-app", org: "starling-org" },
        validCtx,
      ),
    ).toEqual({ fullName: "starling-org/commerce-app" });

    const sha = "a".repeat(40);
    expect(
      await registry.invoke(
        "github_branch_create",
        { owner: "octocat", repo: "starling", branch: "feat/tools", fromSha: sha },
        validCtx,
      ),
    ).toEqual({ ref: "refs/heads/feat/tools", sha });

    expect(
      await registry.invoke(
        "github_issue_manage",
        {
          owner: "octocat",
          repo: "starling",
          action: "create",
          title: "Add emulator healthcheck",
          labels: ["emulator"],
        },
        validCtx,
      ),
    ).toEqual({ action: "create", issueNumber: 1 });

    expect(
      await registry.invoke(
        "github_workflow_runs",
        { owner: "octocat", repo: "starling", branch: "main" },
        validCtx,
      ),
    ).toEqual({ repo: "octocat/starling", perPage: 20 });

    expect(
      await registry.invoke(
        "github_webhooks",
        {
          owner: "octocat",
          repo: "starling",
          action: "ensure",
          callbackUrl: "https://starling.example/webhooks/github",
        },
        validCtx,
      ),
    ).toEqual({ action: "ensure", status: "created" });

    expect(
      await registry.invoke(
        "github_deployments",
        { owner: "octocat", repo: "starling" },
        validCtx,
      ),
    ).toEqual({ repo: "octocat/starling", kind: "both" });
  });

  it("parses @model:, @effort:, @repo:, @pr:, @issue:, @file:, @emulator:, and @url: mentions and builds only stateful resources", () => {
    const prompt =
      "@model:deepseek-v4-flash @effort:high @repo:crvouga/lark-goods @pr:crvouga/lark-goods#12 @issue:crvouga/lark-goods#4 @file:examples/commerce-demo/src/app.ts @emulator:postgres @url:https://larkgoods.example Fix checkout tax";
    const parsed = parseMessageMentions(prompt);
    expect(parsed.model).toBe("@cf/deepseek-ai/deepseek-v4.1-flash-1017");
    expect(parsed.effort).toBe("high");
    expect(parsed.repos).toEqual([{ owner: "crvouga", repo: "lark-goods" }]);
    expect(parsed.pullRequests).toEqual([{ owner: "crvouga", repo: "lark-goods", number: 12 }]);
    expect(parsed.issues).toEqual([{ owner: "crvouga", repo: "lark-goods", number: 4 }]);
    expect(parsed.files).toEqual(["examples/commerce-demo/src/app.ts"]);
    expect(parsed.emulators).toEqual(["postgres"]);
    expect(parsed.urls).toEqual(["https://larkgoods.example"]);

    // Verify @service: remains accepted as a backward-compatible alias for @emulator:
    expect(parseMessageMentions("@service:redis Check cache").emulators).toEqual(["redis"]);

    // Verify mention stripping produces a clean title
    expect(
      stripMessageMentions(
        "@model:glm-5.3-flash @effort:high @repo:crvouga/lark-goods @file:package.json @url:https://larkgoods.example Run tests",
      ),
    ).toBe("Run tests");

    // Verify inline cursor token detection for autocomplete
    const active = findActiveMentionAtCursor("Check @eff", "Check @eff".length);
    expect(active).toEqual({ startIndex: 6, endIndex: 10, query: "eff" });
    expect(findActiveMentionAtCursor("email user@example.com", 22)).toBeNull();

    // Only stateful resources become ResourceAssociations; @model:/@effort: do not.
    const built = buildResourcesFromMentions({
      parsed,
      nowMs: 1_000,
    });
    expect(built.map((r) => r.type)).toEqual(["github_repo", "github_pr", "github_issue", "service", "artifact", "url"]);
    expect(built.some((r) => r.type === "agent_session")).toBe(false);
    expect(built.find((r) => r.type === "github_repo")?.displayName).toBe("crvouga/lark-goods");
    expect(built.find((r) => r.type === "artifact")?.displayName).toBe(
      "examples/commerce-demo/src/app.ts",
    );
    expect(built.find((r) => r.type === "url")?.url).toBe("https://larkgoods.example");
    for (const resource of built) {
      expect("inspection" in resource).toBe(false);
    }
  });
});
