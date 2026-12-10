import type { ExecutionPort } from "../compute/port.ts";

/**
 * Control-plane brokered Git.
 *
 * Sandboxes (on ANY backend) never receive GitHub credentials. Cloning fetches a tarball with the
 * user's token inside the Worker and unpacks it into the sandbox; pushing reads the sandbox's
 * changes and commits them through the GitHub Git Data API. The agent sees identical behaviour
 * whether it runs on a Cloudflare container or on the user's own machine.
 */

export interface GitHubPort {
  getBranchHead(owner: string, repo: string, branch?: string): Promise<{ branch: string; sha: string }>;
  downloadTarball(owner: string, repo: string, ref: string): Promise<Uint8Array>;
  commitFilesToBranch(params: {
    owner: string;
    repo: string;
    branch: string;
    parentSha: string;
    message: string;
    files: readonly { path: string; contentBase64: string | null; executable?: boolean }[];
  }): Promise<{ commitSha: string; branch: string }>;
}

const WORKSPACE = "/workspace";
const STATE_DIR = "/var/run/starling";
const MAX_PUSH_FILES = 300;
const MAX_PUSH_FILE_BYTES = 5 * 1024 * 1024;
const SLUG = /^[A-Za-z0-9._-]{1,100}$/;

interface RemoteState {
  readonly owner: string;
  readonly repo: string;
  /** Remote commit whose tree equals the local `refs/starling/base` tree. */
  readonly remoteSha: string;
}

export function resolveRepoDir(repo: string, dir?: string): string {
  if (!SLUG.test(repo)) throw new Error("Invalid repository name");
  const candidate = dir ?? `${WORKSPACE}/${repo}`;
  const segs = candidate.split("/");
  if (!candidate.startsWith(`${WORKSPACE}/`) || segs.some((s) => s === ".." || s === ".") || candidate.includes("\0")) {
    throw new Error(`Repository directory must be inside ${WORKSPACE}`);
  }
  return candidate.replace(/\/+$/, "");
}

async function run(port: ExecutionPort, argv: string[], cwd?: string): Promise<string> {
  const r = await port.exec(argv, { cwd, timeoutMs: 120_000 });
  if (r.exitCode !== 0) {
    throw new Error(`${argv[0]} ${argv[1] ?? ""} failed (${r.exitCode}): ${r.stderr.slice(0, 400)}`);
  }
  return r.stdout;
}

export async function cloneIntoSandbox(
  port: ExecutionPort,
  gh: GitHubPort,
  params: { owner: string; repo: string; branch?: string; targetDir?: string },
): Promise<{ dir: string; branch: string; sha: string }> {
  if (!SLUG.test(params.owner)) throw new Error("Invalid repository owner");
  const dir = resolveRepoDir(params.repo, params.targetDir);
  const head = await gh.getBranchHead(params.owner, params.repo, params.branch);
  const tarball = await gh.downloadTarball(params.owner, params.repo, head.sha);

  const archive = `${STATE_DIR}/clone-${head.sha.slice(0, 12)}.tgz`;
  // A fresh sandbox (or a restored checkpoint) may not have the staging directory yet.
  await run(port, ["mkdir", "-p", STATE_DIR]);
  await port.writeFile(archive, tarball);
  await run(port, ["mkdir", "-p", dir]);
  await run(port, ["tar", "-xzf", archive, "--strip-components=1", "-C", dir]);
  await run(port, ["rm", "-f", archive]);

  await run(port, ["git", "init", "-q", "-b", head.branch], dir);
  await run(port, ["git", "config", "user.name", "Starling"], dir);
  await run(port, ["git", "config", "user.email", "agent@starling.invalid"], dir);
  // Re-cloning into an existing checkout must be idempotent: `remote add` fails if origin already exists.
  const remoteUrl = `https://github.com/${params.owner}/${params.repo}.git`;
  const hasOrigin = (await port.exec(["git", "remote", "get-url", "origin"], { cwd: dir, timeoutMs: 120_000 })).exitCode === 0;
  await run(port, ["git", "remote", hasOrigin ? "set-url" : "add", "origin", remoteUrl], dir);
  await run(port, ["git", "add", "-A"], dir);
  await run(port, ["git", "commit", "-q", "--allow-empty", "-m", `Import ${params.owner}/${params.repo}@${head.sha.slice(0, 12)}`], dir);
  await run(port, ["git", "update-ref", "refs/starling/base", "HEAD"], dir);
  const state: RemoteState = { owner: params.owner, repo: params.repo, remoteSha: head.sha };
  await port.writeFile(`${dir}/.git/starling-remote.json`, JSON.stringify(state));
  return { dir, branch: head.branch, sha: head.sha };
}

interface RawChange {
  readonly status: "A" | "M" | "D" | "T";
  readonly path: string;
  readonly executable: boolean;
}

/** Parses `git diff --raw -z --no-renames` output. */
export function parseRawDiff(raw: string): RawChange[] {
  const parts = raw.split("\0").filter((p) => p.length > 0);
  const out: RawChange[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i]!.split(/\s+/);
    const dstMode = meta[1] ?? "";
    const status = (meta[4] ?? "").charAt(0) as RawChange["status"];
    const path = parts[i + 1]!;
    if (!["A", "M", "D", "T"].includes(status)) continue;
    out.push({ status, path, executable: dstMode === "100755" });
  }
  return out;
}

export async function pushFromSandbox(
  port: ExecutionPort,
  gh: GitHubPort,
  params: { owner: string; repo: string; branch: string; message: string; repoDir?: string },
): Promise<{ commitSha: string; branch: string; files: number }> {
  const dir = resolveRepoDir(params.repo, params.repoDir);
  const stateRaw = new TextDecoder().decode(await port.readFile(`${dir}/.git/starling-remote.json`));
  const state = JSON.parse(stateRaw) as RemoteState;
  if (state.owner !== params.owner || state.repo !== params.repo) {
    throw new Error("This directory was cloned from a different repository");
  }

  await run(port, ["git", "add", "-A"], dir);
  const raw = await run(port, ["git", "diff", "--cached", "--raw", "-z", "--no-renames", "refs/starling/base"], dir);
  const changes = parseRawDiff(raw);
  if (changes.length === 0) throw new Error("No changes to push");
  if (changes.length > MAX_PUSH_FILES) throw new Error(`Too many changed files (${changes.length} > ${MAX_PUSH_FILES})`);

  const files: { path: string; contentBase64: string | null; executable?: boolean }[] = [];
  for (const c of changes) {
    if (c.path.includes("\0") || c.path.startsWith("/") || c.path.split("/").includes("..")) {
      throw new Error(`Refusing unsafe path '${c.path}'`);
    }
    if (c.status === "D") {
      files.push({ path: c.path, contentBase64: null });
      continue;
    }
    const bytes = await port.readFile(`${dir}/${c.path}`);
    if (bytes.byteLength > MAX_PUSH_FILE_BYTES) throw new Error(`'${c.path}' exceeds ${MAX_PUSH_FILE_BYTES} bytes`);
    files.push({ path: c.path, contentBase64: toBase64(bytes), executable: c.executable });
  }

  const pushed = await gh.commitFilesToBranch({
    owner: params.owner,
    repo: params.repo,
    branch: params.branch,
    parentSha: state.remoteSha,
    message: params.message,
    files,
  });

  // The pushed tree now equals the local index: advance the base so the next push is incremental.
  await run(port, ["git", "commit", "-q", "--allow-empty", "-m", params.message], dir);
  await run(port, ["git", "update-ref", "refs/starling/base", "HEAD"], dir);
  const next: RemoteState = { owner: state.owner, repo: state.repo, remoteSha: pushed.commitSha };
  await port.writeFile(`${dir}/.git/starling-remote.json`, JSON.stringify(next));
  return { commitSha: pushed.commitSha, branch: pushed.branch, files: files.length };
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}
