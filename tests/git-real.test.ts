/**
 * Ordinary `git` through the execution port, against a real (local, bare) remote. This is what an agent does
 * once GitHub credentials are injected on the way out: plain `git clone/commit/push`, with a plain remote URL and
 * no secret anywhere in the sandbox. The test World's environment runs commands locally, so TLS and the
 * credential injection itself are covered by the `Outbound` unit tests and the live probe, not here.
 */
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutionPort } from "../src/compute/port.ts";
import { InMemoryObjectStore } from "../src/worker/storage.ts";
import { LocalDirRawPort } from "./helpers/local-port.ts";

const TOKEN = "gho_REALTOKEN0123456789abcdefghijklmnop";
const ports: LocalDirRawPort[] = [];
function env(): LocalDirRawPort {
  const p = new LocalDirRawPort("cloudflare");
  ports.push(p);
  return p;
}
afterEach(async () => {
  await Promise.all(ports.splice(0).map((p) => p.destroy()));
});

const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0", GH_TOKEN: "starling-egress-placeholder" };
async function git(port: ExecutionPort, cwd: string, ...args: string[]): Promise<string> {
  const r = await port.exec(["git", "-c", "user.name=Starling", "-c", "user.email=agent@starling.invalid", ...args], { cwd, env: GIT_ENV });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed (${r.exitCode}): ${r.stderr}`);
  return r.stdout;
}

async function remote(sandbox: LocalDirRawPort): Promise<string> {
  const dir = join(sandbox.root, "origin.git");
  await git(sandbox.port(), "/workspace", "init", "-q", "--bare", "-b", "main", dir);
  return dir;
}

describe("real git in the sandbox", () => {
  it("clones, commits and pushes with plain git, and a second clone sees the work", async () => {
    const sandbox = env();
    const port = sandbox.port();
    const origin = await remote(sandbox);

    await git(port, "/workspace", "clone", "-q", origin, "app");
    sandbox.write("app/hello.txt", "hello\n");
    await git(port, "/workspace/app", "add", "-A");
    await git(port, "/workspace/app", "commit", "-q", "-m", "first");
    await git(port, "/workspace/app", "push", "-q", "origin", "HEAD:main");

    await git(port, "/workspace", "clone", "-q", origin, "again");
    expect(sandbox.read("again/hello.txt")).toBe("hello\n");

    // A branch + a second push is incremental, exactly what `git push` does for a PR branch.
    await git(port, "/workspace/again", "switch", "-q", "-c", "feature");
    sandbox.write("again/feature.txt", "x\n");
    await git(port, "/workspace/again", "add", "-A");
    await git(port, "/workspace/again", "commit", "-q", "-m", "feature");
    await git(port, "/workspace/again", "push", "-q", "-u", "origin", "feature");
    expect((await git(port, "/workspace/app", "ls-remote", "--heads", "origin")).split("\n").filter(Boolean)).toHaveLength(2);
  });

  it("keeps the remote a plain URL and the sandbox free of any token", async () => {
    const sandbox = env();
    const port = sandbox.port();
    await git(port, "/workspace", "init", "-q", "-b", "main", "repo");
    await git(port, "/workspace/repo", "remote", "add", "origin", "https://github.com/acme/app.git");
    await git(port, "/workspace/repo", "remote", "set-url", "origin", "https://github.com/acme/app.git"); // idempotent re-clone path
    const config = sandbox.read("repo/.git/config");
    expect(config).toContain("https://github.com/acme/app.git");
    expect(config).not.toMatch(/token|extraheader|credential|@github\.com|x-access-token/i);
    expect(JSON.stringify(sandbox.execLog)).not.toContain(TOKEN);
  });

  it("survives checkpoint and restore on fresh compute: real .git state, uncommitted work, and a working push", async () => {
    const first = env();
    const second = env();
    const store = new InMemoryObjectStore();
    const origin = await remote(first);

    await git(first.port(), "/workspace", "clone", "-q", origin, "app");
    first.write("app/a.txt", "a\n");
    await git(first.port(), "/workspace/app", "add", "-A");
    await git(first.port(), "/workspace/app", "commit", "-q", "-m", "one");
    await git(first.port(), "/workspace/app", "push", "-q", "origin", "HEAD:main");
    first.write("app/wip.txt", "uncommitted\n");

    const exported = await first.port().exportState({
      userId: "user_1",
      sandboxId: "sbx_1",
      generation: 1,
      store,
      now: () => 1_700_000_000_000,
      parent: null,
    });
    if (exported.kind !== "written") throw new Error("expected a written checkpoint");
    await second.port().restoreState({ userId: "user_1", store }, exported.manifestKey);

    const port = second.port();
    expect(await git(port, "/workspace/app", "status", "--porcelain")).toContain("wip.txt");
    expect(await git(port, "/workspace/app", "log", "--format=%s")).toBe("one\n");
    expect(await git(port, "/workspace/app", "remote", "get-url", "origin")).toBe(`${origin}\n`);

    await git(port, "/workspace/app", "add", "-A");
    await git(port, "/workspace/app", "commit", "-q", "-m", "two");
    await git(port, "/workspace/app", "push", "-q", "origin", "HEAD:main");
    expect((await git(port, "/workspace/app", "ls-remote", "origin", "main")).trim()).toMatch(/^[0-9a-f]{40}\trefs\/heads\/main$/);
    expect(await git(port, "/workspace/app", "rev-list", "--count", "origin/main")).toBe("2\n");
  });

  it("shallow clones push too, which keeps checkpoints small", async () => {
    const sandbox = env();
    const port = sandbox.port();
    const origin = await remote(sandbox);
    await git(port, "/workspace", "clone", "-q", origin, "seed");
    for (const n of ["1", "2", "3"]) {
      sandbox.write(`seed/f${n}.txt`, n);
      await git(port, "/workspace/seed", "add", "-A");
      await git(port, "/workspace/seed", "commit", "-q", "-m", n);
    }
    await git(port, "/workspace/seed", "push", "-q", "origin", "HEAD:main");

    await git(port, "/workspace", "clone", "-q", "--depth", "1", `file://${origin}`, "shallow");
    expect((await git(port, "/workspace/shallow", "rev-list", "--count", "HEAD")).trim()).toBe("1");
    sandbox.write("shallow/new.txt", "n");
    await git(port, "/workspace/shallow", "add", "-A");
    await git(port, "/workspace/shallow", "commit", "-q", "-m", "from shallow");
    await git(port, "/workspace/shallow", "push", "-q", "origin", "HEAD:main");
    const head = (await git(port, "/workspace/shallow", "rev-parse", "HEAD")).trim();
    expect((await git(port, "/workspace/seed", "ls-remote", "origin", "main")).trim()).toBe(`${head}\trefs/heads/main`);
  });
});
