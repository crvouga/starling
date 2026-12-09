import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GitHubClient } from "../src/integrations/github/client.ts";
import { createScriptedAi } from "../src/local/scripted-ai.ts";
import { World } from "../src/local/world.ts";
import { parseRawDiff, resolveRepoDir } from "../src/worker/git-broker.ts";

const ALICE = "user_alice";
const TOKEN = "ghp_SUPERSECRETTOKEN0123456789abcdefABCD";
const BASE_SHA = "a".repeat(40);
const PUSHED_SHA = "b".repeat(40);

type Row = Record<string, unknown>;
const rows = (snap: { tables: Record<string, Row[] | undefined> }, table: string): Row[] => snap.tables[table] ?? [];

let world: World;
const cleanup: string[] = [];
afterEach(async () => {
  await world?.dispose();
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A real `.tar.gz` of a tiny repository, shaped like GitHub's tarball (single top-level directory). */
function makeTarball(): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), "starling-broker-"));
  cleanup.push(dir);
  const top = join(dir, "acme-shop-aaaaaaa");
  mkdirSync(join(top, "src"), { recursive: true });
  writeFileSync(join(top, "README.md"), "# shop\n");
  writeFileSync(join(top, "src", "cart.ts"), "export const total = 1;\n");
  writeFileSync(join(top, "obsolete.txt"), "remove me\n");
  const out = join(dir, "repo.tgz");
  const r = spawnSync("tar", ["-czf", out, "-C", dir, "acme-shop-aaaaaaa"]);
  if (r.status !== 0) throw new Error(`tar failed: ${String(r.stderr)}`);
  return new Uint8Array(readFileSync(out));
}

interface Commit {
  owner: string;
  repo: string;
  branch: string;
  parentSha: string;
  message: string;
  files: { path: string; contentBase64: string | null; executable?: boolean }[];
}

/**
 * A GitHub client held by the control plane. It owns the token; the tests prove nothing derived from
 * it ever reaches a sandbox.
 */
function fakeGitHub() {
  const commits: Commit[] = [];
  const downloads: string[] = [];
  let head = BASE_SHA;
  const client = {
    token: TOKEN,
    getBranchHead: async (_o: string, _r: string, branch = "main") => ({ branch, sha: head }),
    downloadTarball: async (_o: string, _r: string, ref: string) => {
      downloads.push(ref);
      return makeTarball();
    },
    commitFilesToBranch: async (params: Commit) => {
      commits.push(params);
      head = PUSHED_SHA;
      return { commitSha: PUSHED_SHA, branch: params.branch };
    },
    createPullRequest: async () => {
      throw new Error("not used");
    },
  };
  return { client: client as unknown as GitHubClient, commits, downloads };
}

/** `/tool <name> <json>` makes the scripted model call exactly that tool once; it then answers "done". */
function toolDriver() {
  return createScriptedAi((input) => {
    const last = input.messages[input.messages.length - 1];
    if (last?.role === "tool") return { text: "done" };
    const lastUser = [...input.messages].reverse().find((m) => m.role === "user");
    const m = /^\/tool\s+(\S+)\s*(.*)$/s.exec(String(lastUser?.content ?? "").trim());
    if (!m) return { text: "no-op" };
    return { toolCalls: [{ name: m[1]!, args: m[2] ? (JSON.parse(m[2]) as Record<string, unknown>) : {} }] };
  });
}

async function run(threadId: string, tool: string, args: Record<string, unknown> = {}) {
  await world.send(ALICE, threadId, `/tool ${tool} ${JSON.stringify(args)}`);
  await world.settle();
}
const toolItems = async (threadId: string, title: string) =>
  rows((await world.threadSnapshot(ALICE, threadId)) as never, "timeline_items").filter((t) => t.title === title);

function allFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...allFiles(p));
    else out.push(p);
  }
  return out;
}

describe("brokered Git: no credentials in sandboxes", () => {
  it("clones through the control plane, and nothing derived from the token ever exists in the sandbox", async () => {
    const gh = fakeGitHub();
    world = new World({ ai: toolDriver(), github: async () => gh.client });
    await world.mutate(ALICE, "createThread", { threadId: "thr_1" });

    await run("thr_1", "github_clone", { owner: "acme", repo: "shop" });
    expect(gh.downloads).toEqual([BASE_SHA]); // fetched by the control plane, pinned to the resolved commit
    const env = [...world.environments.values()][0]!;
    expect(env.read("shop/README.md")).toBe("# shop\n");
    expect(env.read("shop/src/cart.ts")).toContain("total");

    // No file anywhere in the environment (including .git config) contains the token.
    for (const file of allFiles(env.root)) {
      expect(readFileSync(file).includes(TOKEN), file).toBe(false);
    }
    // Neither does any command the sandbox was asked to run, nor the git remote it was configured with.
    expect(JSON.stringify(env.execLog)).not.toContain(TOKEN);
    expect(env.read("shop/.git/config")).toContain("https://github.com/acme/shop.git");
    expect(env.read("shop/.git/config")).not.toMatch(/token|extraheader|credential|@github\.com/i);

    // The sandbox's own environment has no GitHub credentials to inherit either.
    await run("thr_1", "exec_command", { argv: ["sh", "-c", `env | grep -F '${TOKEN}' || echo clean`] });
    const exec = (await toolItems("thr_1", "exec_command")).at(-1)!;
    expect(String(exec.output)).toContain("clean");

    // The repo shows up as a resource of the thread (user metadata lives in the User DO).
    expect(rows(world.userSnapshot(ALICE) as never, "resources").some((r) => r.type === "github_repo")).toBe(true);
  });

  it("cloning the same repo twice into the same directory succeeds (origin already exists)", async () => {
    const gh = fakeGitHub();
    world = new World({ ai: toolDriver(), github: async () => gh.client });
    await world.mutate(ALICE, "createThread", { threadId: "thr_1" });

    await run("thr_1", "github_clone", { owner: "acme", repo: "shop" });
    await run("thr_1", "github_clone", { owner: "acme", repo: "shop" });
    const last = (await toolItems("thr_1", "github_clone")).at(-1)!;
    expect(JSON.stringify(last)).not.toContain("already exists");
    const env = [...world.environments.values()][0]!;
    expect(env.read("shop/.git/config")).toContain("https://github.com/acme/shop.git");
  });

  it("pushes only the diff against the cloned base through the Git Data API, and a second push is incremental", async () => {
    const gh = fakeGitHub();
    world = new World({ ai: toolDriver(), github: async () => gh.client });
    await world.mutate(ALICE, "createThread", { threadId: "thr_1" });
    await run("thr_1", "github_clone", { owner: "acme", repo: "shop" });
    const env = [...world.environments.values()][0]!;

    env.write("shop/src/cart.ts", "export const total = 2;\n");
    env.write("shop/src/new.sh", "#!/bin/sh\necho hi\n", 0o755);
    await run("thr_1", "exec_command", { argv: ["rm", "shop/obsolete.txt"], cwd: "/workspace" });

    await run("thr_1", "github_push", { owner: "acme", repo: "shop", branch: "agent/fix-cart", message: "Fix cart total" });
    expect(gh.commits).toHaveLength(1);
    const first = gh.commits[0]!;
    expect(first).toMatchObject({ owner: "acme", repo: "shop", branch: "agent/fix-cart", parentSha: BASE_SHA, message: "Fix cart total" });
    const byPath = new Map(first.files.map((f) => [f.path, f]));
    expect([...byPath.keys()].sort()).toEqual(["obsolete.txt", "src/cart.ts", "src/new.sh"]);
    expect(Buffer.from(byPath.get("src/cart.ts")!.contentBase64!, "base64").toString()).toBe("export const total = 2;\n");
    expect(byPath.get("obsolete.txt")!.contentBase64).toBeNull(); // deletion
    expect(byPath.get("src/new.sh")!.executable).toBe(true);
    expect(byPath.has("README.md")).toBe(false); // untouched files are never re-sent

    // Incremental: the next push is based on the pushed commit and contains only newer changes.
    env.write("shop/README.md", "# shop v2\n");
    await run("thr_1", "github_push", { owner: "acme", repo: "shop", branch: "agent/fix-cart", message: "Docs" });
    expect(gh.commits).toHaveLength(2);
    expect(gh.commits[1]!.parentSha).toBe(PUSHED_SHA);
    expect(gh.commits[1]!.files.map((f) => f.path)).toEqual(["README.md"]);

    // Nothing to push is an error the agent sees, not a silent empty commit.
    await run("thr_1", "github_push", { owner: "acme", repo: "shop", branch: "agent/fix-cart", message: "Nothing" });
    expect(gh.commits).toHaveLength(2);
    const pushes = await toolItems("thr_1", "github_push");
    expect(pushes.at(-1)!.status).toBe("failed");
    expect(String(pushes.at(-1)!.output)).toMatch(/No changes to push/);
  });

  it("uncommitted work survives moving to fresh compute and is still pushable afterwards", async () => {
    const gh = fakeGitHub();
    world = new World({ ai: toolDriver(), github: async () => gh.client });
    await world.mutate(ALICE, "createThread", { threadId: "thr_1" });
    await run("thr_1", "github_clone", { owner: "acme", repo: "shop" });
    // Edited by the agent (a mutating tool call), so the session knows the workspace is dirty.
    await run("thr_1", "exec_command", { argv: ["sh", "-c", "echo 'export const total = 99; // uncommitted' > src/cart.ts"], cwd: "/workspace/shop" });

    // Checkpoint and release the compute; the next tool call lands on a brand-new environment.
    await world.thread(ALICE, "thr_1").sleepSandbox({ userId: ALICE, threadId: "thr_1" });
    await world.settle();
    const before = world.allocations.length;
    await run("thr_1", "github_push", { owner: "acme", repo: "shop", branch: "agent/b", message: "Resume" });
    expect(world.allocations.length).toBe(before + 1);

    const pushItem = (await toolItems("thr_1", "github_push")).at(-1)!;
    expect(pushItem.status, String(pushItem.output)).toBe("completed");
    const commit = gh.commits.at(-1)!;
    expect(commit.parentSha).toBe(BASE_SHA); // remote bookkeeping travelled in the checkpoint
    expect(commit.files.map((f) => f.path)).toEqual(["src/cart.ts"]);
    expect(Buffer.from(commit.files[0]!.contentBase64!, "base64").toString()).toContain("uncommitted");
    for (const env of world.environments.values()) {
      if (env.gone) continue;
      for (const file of allFiles(env.root)) expect(readFileSync(file).includes(TOKEN), file).toBe(false);
    }
  });

  it("refuses paths outside /workspace, invalid owners, and pushes from a directory cloned from another repository", async () => {
    const gh = fakeGitHub();
    world = new World({ ai: toolDriver(), github: async () => gh.client });
    await world.mutate(ALICE, "createThread", { threadId: "thr_1" });

    await run("thr_1", "github_clone", { owner: "acme", repo: "shop", targetDir: "/etc/shop" });
    await run("thr_1", "github_clone", { owner: "../evil", repo: "shop" });
    const clones = await toolItems("thr_1", "github_clone");
    expect(clones.map((c) => c.status)).toEqual(["failed", "failed"]);
    expect(String(clones[0]!.output)).toMatch(/inside \/workspace/);
    expect(String(clones[1]!.output)).toMatch(/Invalid repository owner/);
    expect(gh.downloads).toEqual([]); // rejected before any network use

    await run("thr_1", "github_clone", { owner: "acme", repo: "shop" });
    await run("thr_1", "github_push", { owner: "other", repo: "shop", branch: "x", message: "m" });
    const push = (await toolItems("thr_1", "github_push")).at(-1)!;
    expect(push.status).toBe("failed");
    expect(String(push.output)).toMatch(/different repository/);
    expect(gh.commits).toEqual([]);
  });
});

describe("git broker helpers", () => {
  it("only allows repository directories inside /workspace", () => {
    expect(resolveRepoDir("shop")).toBe("/workspace/shop");
    expect(resolveRepoDir("shop", "/workspace/a/b/")).toBe("/workspace/a/b");
    for (const bad of ["/etc/passwd", "/workspace/../etc", "/workspace/./x", "relative/dir", "/workspace2/x"]) {
      expect(() => resolveRepoDir("shop", bad), bad).toThrow(/inside \/workspace/);
    }
    expect(() => resolveRepoDir("../shop")).toThrow(/Invalid repository name/);
  });

  it("parses `git diff --raw -z` output including executable bits and deletions", () => {
    const raw = [
      ":100644 100755 aaaa bbbb A\0run.sh\0",
      ":100644 100644 aaaa bbbb M\0src/a.ts\0",
      ":100644 000000 aaaa 0000 D\0old.txt\0",
      ":160000 160000 aaaa bbbb U\0weird\0", // unmerged/other statuses are ignored
    ].join("");
    expect(parseRawDiff(raw)).toEqual([
      { status: "A", path: "run.sh", executable: true },
      { status: "M", path: "src/a.ts", executable: false },
      { status: "D", path: "old.txt", executable: false },
    ]);
  });
});
