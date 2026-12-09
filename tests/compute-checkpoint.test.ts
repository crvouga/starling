import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/compute/execution-port.ts";
import type { ExecutionPort, ExportResult } from "../src/compute/port.ts";
import {
  CHECKPOINT_LIMITS,
  CheckpointFormatError,
  checkpointBlobKey,
  checkpointManifestKey,
  diffFileIndex,
  type CheckpointFileEntry,
  type CheckpointManifest,
  type FileIndexEntry,
} from "../src/domain/checkpoint.ts";
import { InMemoryObjectStore } from "../src/worker/storage.ts";
import { LocalDirRawPort, SUPERVISOR_PATH } from "./helpers/local-port.ts";

const USER = "user_1";
const SANDBOX = "sbx_1";

const ports: LocalDirRawPort[] = [];
function env(backend: "cloudflare" | "opensandbox" = "cloudflare"): LocalDirRawPort {
  const p = new LocalDirRawPort(backend);
  ports.push(p);
  return p;
}
afterEach(async () => {
  await Promise.all(ports.splice(0).map((p) => p.destroy()));
});

type Written = Extract<ExportResult, { kind: "written" }>;

async function checkpoint(
  port: ExecutionPort,
  store: InMemoryObjectStore,
  parent: Written | null,
  generation = 1,
): Promise<ExportResult> {
  return port.exportState({
    userId: USER,
    sandboxId: SANDBOX,
    generation,
    store,
    now: () => 1_700_000_000_000,
    parent: parent ? { key: parent.manifestKey, manifest: parent.manifest } : null,
  });
}

async function written(
  port: ExecutionPort,
  store: InMemoryObjectStore,
  parent: Written | null = null,
  generation = 1,
): Promise<Written> {
  const result = await checkpoint(port, store, parent, generation);
  if (result.kind !== "written") throw new Error("expected a written checkpoint");
  return result;
}

const restore = (port: ExecutionPort, store: InMemoryObjectStore, manifestKey: string) =>
  port.restoreState({ userId: USER, store }, manifestKey);

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
}

describe("checkpoint round trip", () => {
  it("restores files, modes and symlinks onto a different environment", async () => {
    const a = env("cloudflare");
    const b = env("opensandbox");
    const store = new InMemoryObjectStore();
    a.write("src/index.ts", "export const a = 1;\n");
    a.write("bin/run.sh", "#!/bin/sh\necho hi\n", 0o755);
    a.write("docs/space name [1]*.md", "weird name\n");
    a.write("empty.txt", "");
    symlinkSync("src/index.ts", a.path("link"));

    const cp = await written(a.port(), store);
    expect(cp.manifest.files.map((f) => f.path)).toEqual([
      "bin/run.sh",
      "docs/space name [1]*.md",
      "empty.txt",
      "link",
      "src/index.ts",
    ]);
    expect(cp.manifest.layers).toHaveLength(1);
    expect(cp.manifest.seq).toBe(1);
    expect(cp.manifestKey).toBe(checkpointManifestKey(USER, SANDBOX, 1, 1));

    const report = await restore(b.port(), store, cp.manifestKey);
    expect(report.filesRestored).toBe(5);
    expect(b.read("src/index.ts")).toBe("export const a = 1;\n");
    expect(b.read("docs/space name [1]*.md")).toBe("weird name\n");
    expect(statSync(b.path("bin/run.sh")).mode & 0o777).toBe(0o755);
    expect(lstatSync(b.path("link")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(b.path("link"))).toBe("src/index.ts");
  });

  it("is portable in every direction: cloud to machine, machine to cloud, machine to machine", async () => {
    const cloud = env("cloudflare");
    const machine1 = env("opensandbox");
    const machine2 = env("opensandbox");
    const cloud2 = env("cloudflare");
    const store = new InMemoryObjectStore();

    cloud.write("a.txt", "one");
    const cp1 = await written(cloud.port(), store);

    await restore(machine1.port(), store, cp1.manifestKey);
    machine1.write("b.txt", "two");
    const cp2 = await written(machine1.port(), store, cp1, 2);

    await restore(machine2.port(), store, cp2.manifestKey);
    machine2.write("a.txt", "one-edited");
    const cp3 = await written(machine2.port(), store, cp2, 3);

    await restore(cloud2.port(), store, cp3.manifestKey);
    expect(cloud2.read("a.txt")).toBe("one-edited");
    expect(cloud2.read("b.txt")).toBe("two");
    expect(cp3.manifest.seq).toBe(3);
    expect(cp3.manifest.parentKey).toBe(cp2.manifestKey);
  });
});

describe("git repositories", () => {
  it("preserves history plus staged, modified and untracked changes", async () => {
    const a = env();
    const b = env();
    const store = new InMemoryObjectStore();
    const repo = a.path("project");
    a.write("project/tracked.txt", "v1\n");
    a.write("project/other.txt", "o1\n");
    a.write("project/.gitignore", "ignored.log\nbuild/\n");
    git(a.workspaceDir, "init", "-q", "project");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "first");
    a.write("project/tracked.txt", "v1\nmodified\n"); // tracked, modified (unstaged)
    a.write("project/staged.txt", "staged\n");
    git(repo, "add", "staged.txt"); // staged new file
    a.write("project/untracked.txt", "untracked\n");
    a.write("project/ignored.log", "noise\n");

    const cp = await written(a.port(), store);
    const paths = cp.manifest.files.map((f) => f.path);
    expect(paths).toContain("project/.git/HEAD");
    expect(paths).toContain("project/untracked.txt");
    expect(paths).not.toContain("project/ignored.log");

    await restore(b.port(), store, cp.manifestKey);
    const restored = b.path("project");
    expect(git(restored, "log", "--oneline")).toContain("first");
    expect(git(restored, "status", "--porcelain=v1")).toBe(git(repo, "status", "--porcelain=v1"));
    expect(git(restored, "status", "--porcelain=v1")).toContain("A  staged.txt");
    expect(git(restored, "status", "--porcelain=v1")).toContain(" M tracked.txt");
    expect(git(restored, "status", "--porcelain=v1")).toContain("?? untracked.txt");
    expect(git(restored, "diff")).toBe(git(repo, "diff"));
    expect(b.read("project/untracked.txt")).toBe("untracked\n");
    expect(existsSync(b.path("project/ignored.log"))).toBe(false);
  });

  it("captures a deleted tracked file as deleted", async () => {
    const a = env();
    const b = env();
    const store = new InMemoryObjectStore();
    a.write("r/f.txt", "x\n");
    git(a.workspaceDir, "init", "-q", "r");
    git(a.path("r"), "add", ".");
    git(a.path("r"), "commit", "-qm", "c");
    execFileSync("rm", [a.path("r/f.txt")]);
    const cp = await written(a.port(), store);
    await restore(b.port(), store, cp.manifestKey);
    expect(existsSync(b.path("r/f.txt"))).toBe(false);
    expect(git(b.path("r"), "status", "--porcelain=v1")).toContain(" D f.txt");
  });
});

describe("what is (not) captured", () => {
  it("skips reconstructible directories and reports a needed dependency install", async () => {
    const a = env();
    const b = env();
    const store = new InMemoryObjectStore();
    a.write("package.json", "{}");
    a.write("node_modules/dep/index.js", "x");
    a.write("sub/dist/out.js", "x");
    a.write("sub/.cache/c", "x");
    a.write("sub/keep.ts", "x");

    const cp = await written(a.port(), store);
    expect(cp.manifest.files.map((f) => f.path)).toEqual(["package.json", "sub/keep.ts"]);

    const report = await restore(b.port(), store, cp.manifestKey);
    expect(report.needsDependencyInstall).toBe(true);
    expect(existsSync(b.path("node_modules"))).toBe(false);
  });

  it("reports no install needed when dependencies exist", async () => {
    const a = env();
    const b = env();
    const store = new InMemoryObjectStore();
    a.write("package.json", "{}");
    const cp = await written(a.port(), store);
    b.write("node_modules/.keep", "");
    expect((await restore(b.port(), store, cp.manifestKey)).needsDependencyInstall).toBe(false);
  });
});

describe("incremental checkpoints", () => {
  it("uploads only the changed layer, then reports unchanged", async () => {
    const a = env();
    const store = new InMemoryObjectStore();
    a.write("big.txt", "x".repeat(50_000));
    a.write("small.txt", "s1");
    const cp1 = await written(a.port(), store);
    expect(cp1.uploadedObjects).toBe(2); // layer + manifest

    expect((await checkpoint(a.port(), store, cp1)).kind).toBe("unchanged");

    a.write("small.txt", "s2-changed");
    const cp2 = await written(a.port(), store, cp1);
    expect(cp2.uploadedObjects).toBe(2); // new layer + manifest, big.txt is not re-uploaded
    expect(cp2.uploadedBytes).toBeLessThan(2_000);
    expect(cp2.manifest.layers).toHaveLength(2);
    const byPath = new Map(cp2.manifest.files.map((f) => [f.path, f]));
    expect(byPath.get("big.txt")!.layer).toBe(cp1.manifest.layers[0]!.sha256);
    expect(byPath.get("small.txt")!.layer).toBe(cp2.manifest.layers[1]!.sha256);
    expect(cp2.manifest.seq).toBe(2);
  });

  it("keeps deleted files deleted after restore", async () => {
    const a = env();
    const b = env();
    const store = new InMemoryObjectStore();
    a.write("keep.txt", "k");
    a.write("gone.txt", "g");
    const cp1 = await written(a.port(), store);
    execFileSync("rm", [a.path("gone.txt")]);
    const cp2 = await written(a.port(), store, cp1);
    expect(cp2.manifest.files.map((f) => f.path)).toEqual(["keep.txt"]);
    expect(cp2.uploadedObjects).toBe(1); // nothing to pack: only the manifest

    await restore(b.port(), store, cp2.manifestKey);
    expect(existsSync(b.path("gone.txt"))).toBe(false);
    expect(b.read("keep.txt")).toBe("k");
  });

  it("compacts into a single full layer when the chain would exceed the cap", async () => {
    const a = env();
    const b = env();
    const store = new InMemoryObjectStore();
    a.write("stable.txt", "stable");
    let cp = await written(a.port(), store);
    let compacted = false;
    for (let i = 0; i < CHECKPOINT_LIMITS.maxLayerChain + 1; i++) {
      a.write(`f${i}.txt`, `content ${i}`);
      cp = await written(a.port(), store, cp);
      expect(cp.manifest.layers.length).toBeLessThanOrEqual(CHECKPOINT_LIMITS.maxLayerChain);
      compacted ||= cp.manifest.layers.length === 1;
    }
    expect(compacted).toBe(true);
    await restore(b.port(), store, cp.manifestKey);
    expect(b.read("stable.txt")).toBe("stable");
    expect(b.read(`f${CHECKPOINT_LIMITS.maxLayerChain}.txt`)).toBe(`content ${CHECKPOINT_LIMITS.maxLayerChain}`);
  });

  it("does not rehash files whose mtime and size are unchanged", async () => {
    const a = env();
    a.write("one.txt", "1");
    a.write("two.txt", "2");
    const past = new Date(Date.now() - 60_000);
    for (const f of ["one.txt", "two.txt"]) utimesSync(a.path(f), past, past);
    const index = async () => {
      const res = await a.exec(
        [
          "node", SUPERVISOR_PATH, "state", "index", `--out=${join(a.root, "idx.jsonl")}`,
          "--exclude-json=[]", "--max-files=100", "--max-file-bytes=1000000", "--max-total-bytes=1000000",
        ],
        { env: a.supervisorEnv() },
      );
      return JSON.parse(res.stdout) as { hashed: number; cached: number };
    };
    expect(await index()).toMatchObject({ hashed: 2, cached: 0 });
    expect(await index()).toMatchObject({ hashed: 0, cached: 2 });
    a.write("one.txt", "changed");
    expect(await index()).toMatchObject({ hashed: 1, cached: 1 });
  });
});

describe("integrity and untrusted input", () => {
  async function seeded() {
    const a = env();
    const store = new InMemoryObjectStore();
    a.write("a.txt", "hello");
    const cp = await written(a.port(), store);
    return { store, cp };
  }

  it("rejects a layer whose bytes do not match its digest", async () => {
    const { store, cp } = await seeded();
    const layer = cp.manifest.layers[0]!;
    await store.put(checkpointBlobKey(USER, layer.sha256), new Uint8Array(layer.size).fill(7));
    await expect(restore(env().port(), store, cp.manifestKey)).rejects.toThrow(/integrity/);
  });

  it("rejects a missing layer", async () => {
    const { store, cp } = await seeded();
    await store.delete(checkpointBlobKey(USER, cp.manifest.layers[0]!.sha256));
    await expect(restore(env().port(), store, cp.manifestKey)).rejects.toThrow(CheckpointFormatError);
  });

  async function withMutatedManifest(mutate: (m: Record<string, unknown> & CheckpointManifest) => void) {
    const { store, cp } = await seeded();
    const manifest = JSON.parse(JSON.stringify(cp.manifest));
    mutate(manifest);
    const key = checkpointManifestKey(USER, SANDBOX, 1, 99);
    await store.put(key, JSON.stringify(manifest));
    return { store, key, target: env() };
  }

  it.each(["../evil", "/etc/passwd", "a/../../b", "a//b", "./a.txt", "a\\b"])("rejects unsafe path %s", async (bad) => {
    const { store, key, target } = await withMutatedManifest((m) => {
      (m.files as CheckpointFileEntry[])[0] = { ...m.files[0]!, path: bad };
    });
    await expect(restore(target.port(), store, key)).rejects.toThrow(CheckpointFormatError);
    expect(readdirSync(target.workspaceDir)).toEqual([]);
  });

  it("rejects entries nested below another entry (symlink escape)", async () => {
    const { store, key, target } = await withMutatedManifest((m) => {
      const base = m.files[0]!;
      (m.files as CheckpointFileEntry[]).push({ ...base, path: "a.txt/inner" });
    });
    await expect(restore(target.port(), store, key)).rejects.toThrow(/below another entry/);
  });

  it("rejects a manifest outside the caller's tenant and a wrong format version", async () => {
    const { store, cp } = await seeded();
    await expect(
      restore(env().port(), store, cp.manifestKey.replace(`tenants/${USER}`, "tenants/other")),
    ).rejects.toThrow(/tenant/);
    const { store: s2, key } = await withMutatedManifest((m) => {
      (m as { version: number }).version = 2;
    });
    await expect(restore(env().port(), s2, key)).rejects.toThrow(CheckpointFormatError);
  });

  it("refuses to checkpoint oversized files with a clear error", async () => {
    const a = env();
    a.write("huge.bin", "");
    truncateSync(a.path("huge.bin"), CHECKPOINT_LIMITS.maxFileBytes + 1);
    await expect(checkpoint(a.port(), new InMemoryObjectStore(), null)).rejects.toThrow(/Checkpoint limit exceeded.*huge\.bin/);
  });

  it("never persists processes whose command was altered by secret redaction", async () => {
    const a = env();
    const port = a.port();
    await port.startProcess({ name: "leaky", command: "sleep 300 # ghp_abcdefghijklmnopqrstuvwxyz0123456789" });
    await port.startProcess({ name: "clean", command: "sleep 301" });
    const cp = await written(port, new InMemoryObjectStore());
    expect(cp.manifest.processes.map((p) => p.name)).toEqual(["clean"]);
  });
});

describe("Mockingbird and processes", () => {
  it("round-trips the emulator archive as a content-addressed blob", async () => {
    const a = env();
    const b = env();
    const store = new InMemoryObjectStore();
    a.mockingbird.running = true;
    a.mockingbird.archive = '{"services":{"stripe":{"customers":1}}}';
    a.write("mockingbird.json", "{}");
    const cp1 = await written(a.port(), store);
    expect(cp1.manifest.mockingbird).toEqual({
      sha256: await sha256Hex(new TextEncoder().encode(a.mockingbird.archive)),
      size: a.mockingbird.archive.length,
    });

    expect((await checkpoint(a.port(), store, cp1)).kind).toBe("unchanged");

    a.mockingbird.archive = '{"services":{"stripe":{"customers":2}}}';
    const cp2 = await written(a.port(), store, cp1);
    expect(cp2.uploadedObjects).toBe(2); // archive blob + manifest, no new layer
    expect(cp2.manifest.mockingbird!.sha256).not.toBe(cp1.manifest.mockingbird!.sha256);

    const report = await restore(b.port(), store, cp2.manifestKey);
    expect(report.mockingbirdRestored).toBe(true);
    expect(b.mockingbird.archive).toBe(a.mockingbird.archive);
  });

  it("carries the last archive forward when the fleet is not running", async () => {
    const a = env();
    const store = new InMemoryObjectStore();
    a.mockingbird.running = true;
    a.mockingbird.archive = '{"v":1}';
    const cp1 = await written(a.port(), store);
    a.mockingbird.running = false;
    expect((await checkpoint(a.port(), store, cp1)).kind).toBe("unchanged");
  });

  it("restarts recorded processes on the new environment without live migration", async () => {
    const a = env();
    const b = env("opensandbox");
    const store = new InMemoryObjectStore();
    a.write("app/server.js", "");
    const portA = a.port();
    const appPort = 43_000 + Math.floor(Math.random() * 1000);
    const command = `node -e "require('http').createServer((q, r) => r.end('ok')).listen(${appPort})"`;
    await portA.startProcess({ name: "web", command, cwd: a.path("app"), port: appPort });
    const cp = await written(portA, store);
    expect(cp.manifest.processes).toEqual([{ name: "web", command, cwd: "/workspace/app", port: appPort }]);
    await portA.stopProcess("web"); // the lease moves: the old environment goes away

    const portB = b.port();
    const report = await restore(portB, store, cp.manifestKey);
    expect(report.processesRestarted).toBe(1);
    const running = await portB.listProcesses();
    expect(running).toMatchObject([{ name: "web", running: true, command, cwd: b.path("app") }]);
    expect(await portB.processLogs("web")).toBe("");
    await portB.stopProcess("web");
    expect((await portB.listProcesses())).toEqual([]);
  });

  it("rejects invalid process names before touching the sandbox", async () => {
    const a = env();
    await expect(a.port().startProcess({ name: "../x", command: "true" })).rejects.toThrow(/Invalid process name/);
    expect(a.execLog).toEqual([]);
  });
});

describe("properties", () => {
  const indexEntry = fc.record({
    path: fc.constantFrom("a", "b", "c", "d/e", "f/g/h"),
    kind: fc.constantFrom("file" as const, "symlink" as const),
    size: fc.nat(100),
    mode: fc.constantFrom(0o644, 0o755),
    sha256: fc.constantFrom("a".repeat(64), "b".repeat(64), "c".repeat(64)),
  });
  const uniqueByPath = (entries: FileIndexEntry[]) => [...new Map(entries.map((e) => [e.path, e])).values()];

  it("diffFileIndex partitions the current index and finds exactly the deleted paths", () => {
    fc.assert(
      fc.property(fc.array(indexEntry), fc.array(indexEntry), (parentRaw, currentRaw) => {
        const parent: CheckpointFileEntry[] = uniqueByPath(parentRaw).map((e) => ({ ...e, layer: "l".repeat(64) }));
        const current = uniqueByPath(currentRaw);
        const { changed, unchanged, deleted } = diffFileIndex(parent, current);
        expect(changed.length + unchanged.length).toBe(current.length);
        expect(new Set([...changed, ...unchanged].map((e) => e.path))).toEqual(new Set(current.map((e) => e.path)));
        const currentPaths = new Set(current.map((e) => e.path));
        expect(deleted).toEqual(parent.map((e) => e.path).filter((p) => !currentPaths.has(p)).sort());
        for (const u of unchanged) {
          const c = current.find((e) => e.path === u.path)!;
          expect([u.sha256, u.mode, u.kind]).toEqual([c.sha256, c.mode, c.kind]);
        }
        expect(diffFileIndex(parent, parent).changed).toEqual([]);
        expect(diffFileIndex(null, current).changed).toHaveLength(current.length);
      }),
    );
  });

  const segment = fc.stringMatching(/^[a-zA-Z0-9 _\-[\]*?é\n]{1,6}$/);
  const tree = fc
    .uniqueArray(
      fc.record({
        dirs: fc.array(segment.map((s) => `d${s}`), { maxLength: 2 }),
        name: segment.map((s) => `f${s}`),
        content: fc.uint8Array({ maxLength: 64 }),
        exec: fc.boolean(),
      }),
      { maxLength: 8, selector: (f) => [...f.dirs, f.name].join("/") },
    );

  it("round-trips arbitrary file trees byte for byte", async () => {
    await fc.assert(
      fc.asyncProperty(tree, async (files) => {
        const a = env();
        const b = env();
        const store = new InMemoryObjectStore();
        const want = new Map<string, Buffer>();
        for (const f of files) {
          const rel = [...f.dirs, f.name].join("/");
          a.write(rel, f.content, f.exec ? 0o755 : 0o644);
          chmodSync(a.path(rel), f.exec ? 0o755 : 0o644);
          want.set(rel, Buffer.from(f.content));
        }
        const result = await written(a.port(), store);
        await restore(b.port(), store, result.manifestKey);
        for (const [rel, bytes] of want) {
          expect(readFileSync(b.path(rel))).toEqual(bytes);
          expect(statSync(b.path(rel)).mode & 0o777).toBe(statSync(a.path(rel)).mode & 0o777);
        }
      }),
      { numRuns: 6 },
    );
  });
});
