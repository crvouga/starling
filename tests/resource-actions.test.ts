import { describe, expect, it } from "vitest";
import { parseMessageMentions } from "../src/domain/mentions.ts";
import {
  resourceMention,
  resourceQuickActions,
  type ResourceQuickAction,
} from "../src/domain/resource-actions.ts";
import type { ResourceAssociation } from "../src/domain/resources.ts";

/** Quick actions: per resource type and state, one list for every surface. */

function resource(overrides: Partial<ResourceAssociation> & Pick<ResourceAssociation, "type">): ResourceAssociation {
  return {
    id: `res:${overrides.type}`,
    displayName: "Resource",
    subtitle: "",
    state: "active",
    resolution: "unresolved",
    role: "informational",
    source: "agent_tool",
    availableActions: [],
    metadata: {},
    lastSyncedAtMs: 0,
    staleAfterMs: null,
    version: 0,
    ...overrides,
  };
}

const PR = resource({
  type: "github_pr",
  displayName: "octo/app#12",
  state: "open_ready_for_review",
  role: "blocking",
  url: "https://github.com/octo/app/pull/12",
  metadata: { owner: "octo", repo: "app", number: 12, branch: "feat/tabs", baseBranch: "main" },
});
const REPO = resource({
  type: "github_repo",
  displayName: "octo/app",
  resolution: "resolved",
  url: "https://github.com/octo/app",
  metadata: { owner: "octo", repo: "app" },
});
const ISSUE = resource({
  type: "github_issue",
  state: "open",
  metadata: { owner: "octo", repo: "app", number: 3 },
});

const ids = (actions: readonly ResourceQuickAction[]) => actions.map((a) => a.id);
const work = (r: ResourceAssociation) => resourceQuickActions(r).filter((a) => a.group === "work");
const askText = (r: ResourceAssociation, id: string) => {
  const action = resourceQuickActions(r).find((a) => a.id === id);
  if (action?.effect.kind !== "ask") throw new Error(`${id} is not an ask action`);
  return action.effect;
};

describe("pull request quick actions", () => {
  it("offers merge, resolve, babysit, stack and view while it is open", () => {
    expect(ids(work(PR))).toEqual(["merge", "resolve", "babysit", "stack_pr", "view"]);
    expect(work(PR).at(-1)!.label).toBe("View on GitHub");
  });

  it("only views a pull request that is merged or closed", () => {
    expect(ids(work({ ...PR, state: "merged", resolution: "resolved" }))).toEqual(["view"]);
    expect(ids(work({ ...PR, state: "closed_unmerged", resolution: "failed" }))).toEqual(["view"]);
  });

  it("tells the agent what is in the way when it resolves", () => {
    expect(askText({ ...PR, state: "merge_conflict", resolution: "failed" }, "resolve").text).toContain(
      "merge conflicts with its base branch",
    );
    expect(askText({ ...PR, state: "checks_failing", resolution: "failed" }, "resolve").text).toContain(
      "checks are failing",
    );
    expect(askText(PR, "resolve").text).toContain("with main");
  });

  it("sends finished instructions and drafts the ones that need the user's words", () => {
    expect(askText(PR, "merge").draft).toBeUndefined();
    expect(askText(PR, "babysit").draft).toBeUndefined();
    const stack = askText(PR, "stack_pr");
    expect(stack.draft).toBe(true);
    expect(stack.text).toContain("feat/tabs");
    expect(stack.text.endsWith(": ")).toBe(true);
  });

  it("never offers to fix a failing pull request twice (Resolve is the fix)", () => {
    const failing = work({ ...PR, state: "checks_failing", resolution: "failed" });
    expect(ids(failing).filter((id) => id === "fix" || id === "resolve")).toEqual(["resolve"]);
  });
});

describe("repository, branch and issue quick actions", () => {
  it("offers new PR, new issue and view on a repository", () => {
    expect(ids(work(REPO))).toEqual(["new_pr", "new_issue", "view"]);
    expect(askText(REPO, "new_issue").draft).toBe(true);
    expect(askText(REPO, "new_pr").draft).toBeUndefined();
  });

  it("opens a pull request from a branch by name", () => {
    const branch = resource({
      type: "github_branch",
      metadata: { owner: "octo", repo: "app", branch: "feat/tabs" },
    });
    expect(ids(work(branch))).toEqual(["new_pr", "view"]);
    expect(askText(branch, "new_pr").text).toContain("from branch feat/tabs");
  });

  it("fixes or closes an open issue, and only views a closed one", () => {
    expect(ids(work(ISSUE))).toEqual(["fix", "close_issue", "view"]);
    expect(ids(work({ ...ISSUE, state: "closed_completed", resolution: "resolved" }))).toEqual(["view"]);
  });
});

describe("every other resource", () => {
  it("can be viewed, and fixed by the agent once it has failed", () => {
    const preview = resource({ type: "preview", metadata: { port: 3000 } });
    expect(ids(work(preview))).toEqual(["view"]);
    expect(work(preview)[0]!.label).toBe("Open in browser");

    const failedCheck = resource({ type: "github_check", state: "failure", resolution: "failed" });
    expect(ids(work(failedCheck))).toEqual(["fix", "view"]);
  });

  it("puts a sandbox to sleep and never sends it to a browser tab", () => {
    expect(ids(work(resource({ type: "sandbox" })))).toEqual(["sleep_sandbox"]);
  });

  it("always ends with the same three ways to manage the association", () => {
    for (const r of [PR, REPO, ISSUE, resource({ type: "url" }), resource({ type: "sandbox" })]) {
      const manage = resourceQuickActions(r).filter((a) => a.group === "manage");
      expect(ids(manage)).toEqual(["copy_link", "toggle_role", "remove"]);
      expect(manage.at(-1)!.danger).toBe(true);
    }
    expect(resourceQuickActions(PR).find((a) => a.id === "toggle_role")!.label).toBe("Make informational");
    expect(resourceQuickActions(REPO).find((a) => a.id === "toggle_role")!.label).toBe("Require for settlement");
  });

  it("gives each action of one resource its own hotkey", () => {
    for (const r of [PR, REPO, ISSUE]) {
      const keys = resourceQuickActions(r).flatMap((a) => (a.hotkey ? [a.hotkey] : []));
      expect(new Set(keys).size).toBe(keys.length);
      // `m` opens the row's menu, `a` adds a resource, `o` / `t` open it, `j` / `k` / `g` move: never reuse those.
      for (const reserved of ["m", "a", "o", "t", "j", "k", "g"]) expect(keys).not.toContain(reserved);
    }
  });
});

describe("instructions name the resource the way the composer does", () => {
  it("builds the @ reference for GitHub resources and nothing for the rest", () => {
    expect(resourceMention(PR)).toBe("@pr:octo/app#12");
    expect(resourceMention(ISSUE)).toBe("@issue:octo/app#3");
    expect(resourceMention(REPO)).toBe("@repo:octo/app");
    expect(resourceMention(resource({ type: "preview" }))).toBeNull();
    expect(resourceMention(resource({ type: "github_pr", metadata: { owner: "octo" } }))).toBeNull();
  });

  it("keeps every reference parseable (never glued to punctuation)", () => {
    for (const r of [PR, { ...PR, metadata: { owner: "octo", repo: "app", number: 12 } }, REPO, ISSUE]) {
      for (const action of resourceQuickActions(r)) {
        if (action.effect.kind !== "ask") continue;
        const parsed = parseMessageMentions(action.effect.text);
        const found =
          r.type === "github_pr" ? parsed.pullRequests : r.type === "github_issue" ? parsed.issues : parsed.repos;
        expect(found, `${r.type} ${action.id}: ${action.effect.text}`).toHaveLength(1);
        expect(found[0]).toMatchObject({ owner: "octo", repo: "app" });
      }
    }
  });

  it("offers nothing to ask about a GitHub resource it cannot name", () => {
    const anonymous = resource({ type: "github_pr", state: "open_ready_for_review" });
    expect(ids(work(anonymous))).toEqual(["view"]);
  });
});
