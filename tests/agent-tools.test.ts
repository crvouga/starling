import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  composeIntentInstruction,
  INTENT_SHORTCUTS,
} from "../src/domain/intents.ts";
import {
  buildResourcesFromMentions,
  findActiveMentionAtCursor,
  parseMessageMentions,
} from "../src/domain/mentions.ts";
import { discoverProjectEnvironment } from "../src/domain/project-config.ts";
import {
  canonicalResourceId,
  defaultInspectionForType,
  type ResourceAssociation,
} from "../src/domain/resources.ts";
import { AuthorizationError } from "../src/domain/security.ts";
import { createDeterministicIdGenerator } from "../src/domain/types.ts";
import {
  AGENT_TOOL_DEFINITIONS,
  AgentToolRegistry,
} from "../src/integrations/agent/tools.ts";
import type { SqlCursor, SqlStoragePort } from "../src/worker/storage.ts";
import { ThreadCore } from "../src/worker/thread-core.ts";

function wrapNodeSqlite(db: DatabaseSync): SqlStoragePort {
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T> {
      const trimmed = query.trim();
      const nonEmptyStatements = trimmed
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      if (bindings.length === 0 && nonEmptyStatements.length > 1) {
        db.exec(trimmed);
        return {
          toArray: () => [],
          one: () => {
            throw new Error("DDL statement returned no rows");
          },
        };
      }
      const stmt = db.prepare(query);
      const bound = bindings as SQLInputValue[];
      if (/^(SELECT|WITH|PRAGMA)\b/i.test(trimmed)) {
        const rows = stmt.all(...bound) as T[];
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length === 0) throw new Error("Expected at least one row");
            return rows[0]!;
          },
        };
      }
      stmt.run(...bound);
      return {
        toArray: () => [],
        one: () => {
          throw new Error("Non-SELECT statement returned no rows");
        },
      };
    },
  };
}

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
        return { threadId: input.targetThreadId, status: "attention" };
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
    expect(result).toEqual({ threadId: "thr_1", status: "attention" });
    expect(executed).toBe(true);
  });

  it("parses @agent:, @effort:, @repo:, @pr:, @issue:, @file:, and @service: mentions and attaches them as resources", () => {
    const prompt =
      "@agent:gpt-5.3-codex-spark @effort:high @repo:crvouga/lark-goods @pr:crvouga/lark-goods#12 @issue:crvouga/lark-goods#4 @file:examples/commerce-demo/src/app.ts @service:postgres Fix checkout tax";
    const parsed = parseMessageMentions(prompt);
    expect(parsed.agentId).toBe("gpt-5.3-codex-spark");
    expect(parsed.model).toBe("gpt-5.3-codex-spark");
    expect(parsed.effort).toBe("high");
    expect(parsed.repos).toEqual([{ owner: "crvouga", repo: "lark-goods" }]);
    expect(parsed.pullRequests).toEqual([{ owner: "crvouga", repo: "lark-goods", number: 12 }]);
    expect(parsed.issues).toEqual([{ owner: "crvouga", repo: "lark-goods", number: 4 }]);
    expect(parsed.files).toEqual(["examples/commerce-demo/src/app.ts"]);
    expect(parsed.services).toEqual(["postgres"]);

    // Verify @agent:codex alias maps cleanly to default Codex model
    expect(parseMessageMentions("@agent:codex Check tests").model).toBe("gpt-5.3-codex");

    // Verify inline cursor token detection for autocomplete
    const active = findActiveMentionAtCursor("Check @eff", "Check @eff".length);
    expect(active).toEqual({ startIndex: 6, endIndex: 10, query: "eff" });
    expect(findActiveMentionAtCursor("email user@example.com", 22)).toBeNull();

    // Verify ResourceAssociation generation from mentions
    const built = buildResourcesFromMentions({
      parsed,
      activeModel: "gpt-5.3-codex",
      activeEffort: "medium",
      nowMs: 1_000,
    });
    expect(built.map((r) => r.type)).toEqual(["agent_session", "github_repo", "artifact"]);

    // Verify ThreadCore.submitMessage applies @agent: / @effort: and attaches Agent, Repo, and File resources
    const db = new DatabaseSync(":memory:");
    const thread = new ThreadCore(wrapNodeSqlite(db), {
      clock: { now: () => 10_000 },
      ids: createDeterministicIdGenerator(1),
    });
    thread.create({
      threadId: "thr_mentions",
      userId: "user_a",
      title: "New thread",
      model: "gpt-5.3-codex",
      effort: "medium",
    });

    const submitted = thread.submitMessage({
      actorUserId: "user_a",
      commandId: "cmd_mentions_1",
      text: "@agent:gpt-5.3-codex-spark @effort:high @repo:crvouga/lark-goods @file:package.json Run tests",
    });
    expect(submitted.snapshot.title).toBe("Run tests");
    expect(submitted.snapshot.model).toBe("gpt-5.3-codex-spark");
    expect(submitted.snapshot.effort).toBe("high");
    expect(submitted.snapshot.resources.some((r) => r.type === "agent_session")).toBe(true);
    expect(
      submitted.snapshot.resources.some(
        (r) => r.type === "github_repo" && r.displayName === "crvouga/lark-goods",
      ),
    ).toBe(true);
    expect(
      submitted.snapshot.resources.some(
        (r) => r.type === "artifact" && r.displayName === "package.json",
      ),
    ).toBe(true);
    expect(submitted.snapshot.messages[0]?.inlineResourceIds?.length).toBe(3);
  });
});
