import { describe, expect, it } from "vitest";
import {
  composeIntentInstruction,
  INTENT_SHORTCUTS,
} from "../src/domain/intents.ts";
import { discoverProjectEnvironment } from "../src/domain/project-config.ts";
import {
  canonicalResourceId,
  defaultInspectionForType,
  type ResourceAssociation,
} from "../src/domain/resources.ts";
import { AuthorizationError } from "../src/domain/security.ts";
import {
  AGENT_TOOL_DEFINITIONS,
  AgentToolRegistry,
} from "../src/integrations/agent/tools.ts";

describe("Agent-native intent shortcuts & minimal composable tool surface", () => {
  it("generates transparent, visible instructions for every intent shortcut without hidden execution", () => {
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
      inspection: defaultInspectionForType("github_check"),
      metadata: {},
      lastSyncedAtMs: 1_000,
      staleAfterMs: null,
      version: 1_000,
    };

    for (const shortcut of INTENT_SHORTCUTS) {
      const composed = composeIntentInstruction({
        intentId: shortcut.id,
        resource: shortcut.id === "fix_ci" ? failingCheck : undefined,
      });
      expect(composed.text.length).toBeGreaterThan(20);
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

  it("enforces tenant authorization and Zod validation across the minimal orthogonal tool registry", async () => {
    let executed = false;
    const registry = new AgentToolRegistry({
      thread_status: async (input) => {
        executed = true;
        return { threadId: input.targetThreadId, status: "ready" };
      },
    });

    const categories = new Set(registry.listDefinitions().map((d) => d.category));
    expect(categories).toEqual(
      new Set(["execution", "threads", "resources", "github", "mockingbird"]),
    );
    expect(Object.keys(AGENT_TOOL_DEFINITIONS).length).toBeLessThanOrEqual(20);

    // Cross-tenant invocation must fail closed before running handler.
    await expect(
      registry.invoke(
        "thread_status",
        { targetThreadId: "thr_1" },
        { actorUserId: "user_b", threadId: "thr_1", threadOwnerUserId: "user_a" },
      ),
    ).rejects.toBeInstanceOf(AuthorizationError);
    expect(executed).toBe(false);

    // Invalid schema input must fail before running handler.
    await expect(
      registry.invoke(
        "thread_status",
        { targetThreadId: "" },
        { actorUserId: "user_a", threadId: "thr_1", threadOwnerUserId: "user_a" },
      ),
    ).rejects.toThrow();
    expect(executed).toBe(false);

    // Authorized valid call succeeds cleanly.
    const result = await registry.invoke(
      "thread_status",
      { targetThreadId: "thr_1" },
      { actorUserId: "user_a", threadId: "thr_1", threadOwnerUserId: "user_a" },
    );
    expect(result).toEqual({ threadId: "thr_1", status: "ready" });
    expect(executed).toBe(true);
  });
});
