import {
  CHECKPOINT_EXCLUDED_DIRS,
  CHECKPOINT_FORMAT_VERSION,
  CHECKPOINT_LIMITS,
  CHECKPOINT_WORKSPACE_DIR,
  CheckpointFormatError,
  checkpointBlobKey,
  checkpointManifestKey,
  diffFileIndex,
  isSafeRelativePath,
  parseCheckpointManifest,
  type CheckpointBlobRef,
  type CheckpointFileEntry,
  type CheckpointManifest,
  type CheckpointProcessSpec,
  type FileIndexEntry,
} from "../domain/checkpoint.ts";
import { RUNTIME_CONTRACT_VERSION, type CpuArch } from "../domain/compute.ts";
import { redactSecrets, tenantR2Key } from "../domain/security.ts";
import type { ObjectStorePort } from "../worker/storage.ts";
import type {
  ExecOptions,
  ExecResult,
  ExecutionPort,
  ExportContext,
  ExportResult,
  ProcessInfo,
  RawExecutionPort,
  RestoreReport,
  StartProcessSpec,
} from "./port.ts";

export interface ExecutionPortOptions {
  /** Directory whose contents are checkpointed (default `/workspace`). */
  readonly workspaceDir?: string;
  /** In-sandbox supervisor script (default `/usr/local/bin/sandbox-supervisor.mjs`). */
  readonly supervisorPath?: string;
  /** Supervisor state directory: process records, hash cache, transfer scratch space. */
  readonly stateDir?: string;
}

const DEFAULT_SUPERVISOR_PATH = "/usr/local/bin/sandbox-supervisor.mjs";
const DEFAULT_STATE_DIR = "/var/run/starling";
const SUPERVISOR_TIMEOUT_MS = 30_000;
const INDEX_TIMEOUT_MS = 5 * 60_000;
const TAR_TIMEOUT_MS = 5 * 60_000;
const SUPERVISOR_OUTPUT_BYTES = 1024 * 1024;
const MAX_DEPENDENCY_PROBES = 16;
const PROCESS_NAME = /^[A-Za-z0-9._-]+$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Builds the canonical `ExecutionPort` from a backend's raw primitives. Process management and
 * checkpoint export/restore are implemented here exactly once, by driving the in-sandbox
 * supervisor and `tar` through `raw.exec` and moving bytes through `raw.readFile/writeFile`.
 * Every command is an argv array; user-controlled paths only ever travel in NUL-separated files.
 */
export function createExecutionPort(raw: RawExecutionPort, opts: ExecutionPortOptions = {}): ExecutionPort {
  const workspaceDir = opts.workspaceDir ?? CHECKPOINT_WORKSPACE_DIR;
  const supervisorPath = opts.supervisorPath ?? DEFAULT_SUPERVISOR_PATH;
  const stateDir = opts.stateDir ?? DEFAULT_STATE_DIR;
  const transferDir = `${stateDir}/transfer`;
  const supervisorEnv = { STARLING_WORKSPACE_DIR: workspaceDir, STARLING_STATE_DIR: stateDir };

  async function run(argv: readonly string[], what: string, options: ExecOptions = {}, okCodes = [0]): Promise<ExecResult> {
    const result = await raw.exec(argv, { cwd: workspaceDir, timeoutMs: SUPERVISOR_TIMEOUT_MS, ...options });
    if (!okCodes.includes(result.exitCode)) {
      throw new Error(`${what} failed (exit ${result.exitCode}): ${redactSecrets(result.stderr.trim()).slice(0, 500)}`);
    }
    return result;
  }

  async function supervisor(args: readonly string[], timeoutMs = SUPERVISOR_TIMEOUT_MS): Promise<Record<string, unknown>> {
    const result = await raw.exec(["node", supervisorPath, ...args], {
      cwd: workspaceDir,
      env: supervisorEnv,
      timeoutMs,
      maxOutputBytes: SUPERVISOR_OUTPUT_BYTES,
    });
    if (result.exitCode !== 0) {
      throw new Error(`sandbox supervisor '${args.slice(0, 2).join(" ")}' failed: ${supervisorError(result)}`);
    }
    try {
      return JSON.parse(result.stdout) as Record<string, unknown>;
    } catch {
      throw new Error(`sandbox supervisor '${args.slice(0, 2).join(" ")}' returned unparseable output`);
    }
  }

  const ensureTransferDir = () => run(["mkdir", "-p", "-m", "700", transferDir], "create transfer directory");
  const clean = (...paths: string[]) => raw.exec(["rm", "-f", ...paths], { cwd: workspaceDir });

  async function listProcesses(): Promise<ProcessInfo[]> {
    const out = await supervisor(["process", "status"]);
    const list = Array.isArray(out.processes) ? (out.processes as Record<string, unknown>[]) : [];
    return list.map((p) => ({
      name: String(p.name),
      pid: typeof p.pid === "number" ? p.pid : null,
      running: p.running === true,
      command: String(p.command ?? ""),
      cwd: String(p.cwd ?? ""),
      port: typeof p.port === "number" ? p.port : null,
      startedAtMs: typeof p.startedAtMs === "number" ? p.startedAtMs : null,
    }));
  }

  async function startProcess(spec: StartProcessSpec, waitReady = true): Promise<ProcessInfo> {
    if (!PROCESS_NAME.test(spec.name)) throw new Error(`Invalid process name '${spec.name}'`);
    const args = ["process", "start", `--name=${spec.name}`, `--command=${spec.command}`, `--cwd=${spec.cwd ?? workspaceDir}`];
    if (spec.port !== undefined) args.push(`--port=${spec.port}`);
    if (spec.env && Object.keys(spec.env).length > 0) args.push(`--env-json=${JSON.stringify(spec.env)}`);
    if (!waitReady) args.push("--no-wait");
    await supervisor(args, 60_000);
    const started = (await listProcesses()).find((p) => p.name === spec.name);
    if (!started) throw new Error(`Process '${spec.name}' did not register with the supervisor`);
    return started;
  }

  async function detectArch(): Promise<CpuArch> {
    const { stdout } = await run(["uname", "-m"], "detect architecture");
    const machine = stdout.trim();
    if (machine === "x86_64" || machine === "amd64") return "amd64";
    if (machine === "aarch64" || machine === "arm64") return "arm64";
    throw new Error(`Unsupported sandbox architecture '${machine}'`);
  }

  async function captureProcesses(): Promise<CheckpointProcessSpec[]> {
    const specs: CheckpointProcessSpec[] = [];
    for (const p of await listProcesses()) {
      // A command altered by secret redaction can neither be restarted faithfully nor safely stored.
      if (!p.running || p.command.length === 0 || p.command.includes("[REDACTED]")) continue;
      const cwd = canonicalCwd(p.cwd);
      if (cwd === null) continue;
      specs.push({ name: p.name, command: p.command, cwd, ...(p.port !== null ? { port: p.port } : {}) });
    }
    return specs.sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  async function readIndex(): Promise<FileIndexEntry[]> {
    const indexPath = `${transferDir}/index.jsonl`;
    await supervisor(
      [
        "state",
        "index",
        `--out=${indexPath}`,
        `--exclude-json=${JSON.stringify(CHECKPOINT_EXCLUDED_DIRS)}`,
        `--max-files=${CHECKPOINT_LIMITS.maxFiles}`,
        `--max-file-bytes=${CHECKPOINT_LIMITS.maxFileBytes}`,
        `--max-total-bytes=${CHECKPOINT_LIMITS.maxTotalBytes}`,
      ],
      INDEX_TIMEOUT_MS,
    );
    const text = new TextDecoder().decode(await raw.readFile(indexPath));
    await clean(indexPath);
    const entries: FileIndexEntry[] = [];
    const seen = new Set<string>();
    let total = 0;
    for (const line of text.split("\n")) {
      if (line.length === 0) continue;
      const entry = parseIndexEntry(line);
      if (seen.has(entry.path)) throw new Error(`Sandbox index lists '${entry.path}' twice`);
      seen.add(entry.path);
      total += entry.size;
      entries.push(entry);
    }
    if (entries.length > CHECKPOINT_LIMITS.maxFiles) {
      throw new Error(`Checkpoint limit exceeded: more than ${CHECKPOINT_LIMITS.maxFiles} files`);
    }
    if (total > CHECKPOINT_LIMITS.maxTotalBytes) {
      throw new Error(`Checkpoint limit exceeded: workspace exceeds ${CHECKPOINT_LIMITS.maxTotalBytes} bytes`);
    }
    return entries;
  }

  /** Manifests always name the standard workspace path so they restore onto any backend. */
  function canonicalCwd(cwd: string): string | null {
    if (cwd === workspaceDir) return CHECKPOINT_WORKSPACE_DIR;
    return cwd.startsWith(`${workspaceDir}/`) ? `${CHECKPOINT_WORKSPACE_DIR}${cwd.slice(workspaceDir.length)}` : null;
  }

  /** Exports the Mockingbird archive when a fleet is running; otherwise carries the parent's forward. */
  async function captureMockingbird(
    ctx: ExportContext,
  ): Promise<{ ref: CheckpointBlobRef | null; bytes: Uint8Array | null }> {
    const carried = { ref: ctx.parent?.manifest.mockingbird ?? null, bytes: null };
    let status: Record<string, unknown>;
    try {
      status = await supervisor(["mockingbird", "status"]);
    } catch {
      return carried;
    }
    if (status.running !== true) return carried;
    const archivePath = `${transferDir}/mockingbird.json`;
    try {
      await supervisor(["mockingbird", "wait-idle"], 60_000);
      await supervisor(["mockingbird", "export", `--out=${archivePath}`], 60_000);
      const bytes = await raw.readFile(archivePath);
      return { ref: { sha256: await sha256Hex(bytes), size: bytes.byteLength }, bytes };
    } catch {
      // A broken emulator must not block saving the user's files: keep the last good archive.
      return carried;
    } finally {
      await clean(archivePath);
    }
  }

  async function exportState(ctx: ExportContext): Promise<ExportResult> {
    const arch = await detectArch();
    await ensureTransferDir();
    const processes = await captureProcesses();
    const mockingbird = await captureMockingbird(ctx);
    const index = await readIndex();

    const parent = ctx.parent?.manifest ?? null;
    const diff = diffFileIndex(parent?.files ?? null, index);
    const sameProcesses = parent !== null && sameSpecs(parent.processes, processes);
    const sameMockingbird = (parent?.mockingbird?.sha256 ?? null) === (mockingbird.ref?.sha256 ?? null);
    if (parent && diff.changed.length === 0 && diff.deleted.length === 0 && sameProcesses && sameMockingbird) {
      return { kind: "unchanged" };
    }

    // Layer-chain compaction: when keeping the old layers would exceed the cap, rewrite everything.
    const keptLayers = new Set(diff.unchanged.map((e) => e.layer));
    const compact = keptLayers.size + (diff.changed.length > 0 ? 1 : 0) > CHECKPOINT_LIMITS.maxLayerChain;
    const toPack = compact ? index : diff.changed;
    const carried = compact ? [] : diff.unchanged;

    let uploadedBytes = 0;
    let uploadedObjects = 0;
    const putBlob = async (bytes: Uint8Array, sha256: string): Promise<void> => {
      const key = checkpointBlobKey(ctx.userId, sha256);
      const existing = await ctx.store.head(key);
      if (existing && existing.size === bytes.byteLength) return;
      await ctx.store.put(key, bytes);
      uploadedBytes += bytes.byteLength;
      uploadedObjects += 1;
    };

    let newLayer: CheckpointBlobRef | null = null;
    if (toPack.length > 0) {
      const layerBytes = await buildLayer(toPack.map((e) => e.path));
      newLayer = { sha256: await sha256Hex(layerBytes), size: layerBytes.byteLength };
      await putBlob(layerBytes, newLayer.sha256);
    }
    if (mockingbird.bytes && mockingbird.ref) await putBlob(mockingbird.bytes, mockingbird.ref.sha256);

    const files: CheckpointFileEntry[] = [
      ...carried,
      ...(newLayer ? toPack.map((e) => ({ ...e, layer: newLayer.sha256 })) : []),
    ].sort((a, b) => (a.path < b.path ? -1 : 1));
    const parentLayers = new Map((parent?.layers ?? []).map((l) => [l.sha256, l]));
    const layers: CheckpointBlobRef[] = [
      ...[...new Set(carried.map((e) => e.layer))].map((sha) => {
        const ref = parentLayers.get(sha);
        if (!ref) throw new Error(`Parent checkpoint references unknown layer ${sha}`);
        return ref;
      }),
      ...(newLayer ? [newLayer] : []),
    ];

    const seq = (parent?.seq ?? 0) + 1;
    const manifest: CheckpointManifest = {
      version: CHECKPOINT_FORMAT_VERSION,
      sandboxId: ctx.sandboxId,
      generation: ctx.generation,
      seq,
      createdAtMs: ctx.now(),
      parentKey: ctx.parent?.key ?? null,
      runtime: { contractVersion: RUNTIME_CONTRACT_VERSION, arch },
      files,
      layers,
      processes,
      mockingbird: mockingbird.ref,
      totals: { fileCount: files.length, bytes: files.reduce((sum, f) => sum + f.size, 0) },
    };
    // Written last: a crash before this point leaves only unreferenced blobs, never a dangling manifest.
    const manifestKey = checkpointManifestKey(ctx.userId, ctx.sandboxId, ctx.generation, seq);
    const body = JSON.stringify(manifest);
    await ctx.store.put(manifestKey, body, { httpMetadata: { contentType: "application/json" } });
    uploadedBytes += new TextEncoder().encode(body).byteLength;
    uploadedObjects += 1;
    return { kind: "written", manifestKey, manifest, uploadedBytes, uploadedObjects };
  }

  async function buildLayer(paths: readonly string[]): Promise<Uint8Array> {
    const listPath = `${transferDir}/layer.list`;
    const layerPath = `${transferDir}/layer.tgz`;
    try {
      await raw.writeFile(listPath, nulSeparated(paths));
      // Exit 1 means a file changed while being read: expected for a live workspace, not fatal.
      await run(
        ["tar", "-czf", layerPath, "-C", workspaceDir, "--hard-dereference", "--no-recursion", "--null", "-T", listPath],
        "layer packing",
        { timeoutMs: TAR_TIMEOUT_MS },
        [0, 1],
      );
      const bytes = await raw.readFile(layerPath);
      if (bytes.byteLength > CHECKPOINT_LIMITS.maxTotalBytes) {
        throw new Error("Checkpoint limit exceeded: layer is larger than the total size limit");
      }
      return bytes;
    } finally {
      await clean(listPath, layerPath);
    }
  }

  async function fetchBlob(store: ObjectStorePort, userId: string, ref: CheckpointBlobRef): Promise<Uint8Array> {
    const object = await store.get(checkpointBlobKey(userId, ref.sha256));
    if (!object) throw new CheckpointFormatError(`Checkpoint blob ${ref.sha256} is missing`);
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (bytes.byteLength !== ref.size || (await sha256Hex(bytes)) !== ref.sha256) {
      throw new CheckpointFormatError(`Checkpoint blob ${ref.sha256} failed integrity verification`);
    }
    return bytes;
  }

  async function restoreMockingbird(bytes: Uint8Array): Promise<boolean> {
    const archivePath = `${transferDir}/mockingbird.json`;
    try {
      await raw.writeFile(archivePath, bytes);
      if ((await supervisor(["mockingbird", "status"])).running !== true) {
        await supervisor(["mockingbird", "start"], 60_000);
      }
      await supervisor(["mockingbird", "import", `--in=${archivePath}`], 60_000);
      return true;
    } catch {
      return false; // e.g. the restored workspace has no mockingbird.json: files still restore.
    } finally {
      await clean(archivePath);
    }
  }

  async function needsDependencyInstall(manifest: CheckpointManifest): Promise<boolean> {
    const dirs = manifest.files
      .filter((f) => f.path === "package.json" || f.path.endsWith("/package.json"))
      .map((f) => f.path.slice(0, -"package.json".length).replace(/\/$/, ""))
      .slice(0, MAX_DEPENDENCY_PROBES);
    for (const dir of dirs) {
      const target = dir === "" ? `${workspaceDir}/node_modules` : `${workspaceDir}/${dir}/node_modules`;
      const probe = await raw.exec(["test", "-d", target], { cwd: workspaceDir });
      if (probe.exitCode !== 0) return true;
    }
    return false;
  }

  async function restoreState(
    ctx: { readonly userId: string; readonly store: ObjectStorePort },
    manifestKey: string,
  ): Promise<RestoreReport> {
    const tenantPrefix = tenantR2Key(ctx.userId, "checkpoints", "_").slice(0, -1);
    if (!manifestKey.startsWith(tenantPrefix)) {
      throw new CheckpointFormatError("Checkpoint manifest key is outside the caller's tenant");
    }
    let r2Reads = 1;
    const object = await ctx.store.get(manifestKey);
    if (!object) throw new CheckpointFormatError("Checkpoint manifest not found");
    const manifest = validateManifest(await object.text());

    await ensureTransferDir();
    await run(["mkdir", "-p", workspaceDir], "create workspace");
    for (const layer of manifest.layers) {
      const paths = manifest.files.filter((f) => f.layer === layer.sha256).map((f) => f.path);
      if (paths.length === 0) continue;
      r2Reads += 1;
      const bytes = await fetchBlob(ctx.store, ctx.userId, layer);
      const listPath = `${transferDir}/extract.list`;
      const layerPath = `${transferDir}/extract.tgz`;
      try {
        await raw.writeFile(layerPath, bytes);
        await raw.writeFile(listPath, nulSeparated(paths));
        await run(
          [
            "tar", "-xzf", layerPath, "-C", workspaceDir, "--same-permissions", "--no-same-owner",
            "--no-wildcards", "--null", "-T", listPath,
          ],
          "layer extraction",
          { timeoutMs: TAR_TIMEOUT_MS },
        );
      } finally {
        await clean(listPath, layerPath);
      }
    }
    await clean(`${stateDir}/index-cache.json`);

    let mockingbirdRestored = false;
    if (manifest.mockingbird) {
      r2Reads += 1;
      mockingbirdRestored = await restoreMockingbird(await fetchBlob(ctx.store, ctx.userId, manifest.mockingbird));
    }

    let processesRestarted = 0;
    for (const spec of manifest.processes) {
      if (!isRestorableProcess(spec)) continue;
      const cwd = workspaceDir + spec.cwd.slice(CHECKPOINT_WORKSPACE_DIR.length);
      try {
        await startProcess({ name: spec.name, command: spec.command, cwd, port: spec.port }, false);
        processesRestarted += 1;
      } catch {
        // A process that fails to start must not fail the restore; it is simply not running.
      }
    }

    return {
      filesRestored: manifest.files.length,
      bytesRestored: manifest.totals.bytes,
      processesRestarted,
      mockingbirdRestored,
      needsDependencyInstall: await needsDependencyInstall(manifest),
      r2Reads,
    };
  }

  return {
    backend: raw.backend,
    create: (spec) => raw.create(spec),
    destroy: () => raw.destroy(),
    isRunning: () => raw.isRunning(),
    exec: (argv, options) => raw.exec(argv, options),
    readFile: (path) => raw.readFile(path),
    writeFile: (path, content) => raw.writeFile(path, content),
    fetchPort: (port, request) => raw.fetchPort(port, request),
    startProcess: (spec) => startProcess(spec),
    stopProcess: async (name) => {
      if (!PROCESS_NAME.test(name)) throw new Error(`Invalid process name '${name}'`);
      await supervisor(["process", "stop", `--name=${name}`]);
    },
    listProcesses,
    processLogs: async (name, tailLines = 200) => {
      if (!PROCESS_NAME.test(name)) throw new Error(`Invalid process name '${name}'`);
      const out = await supervisor(["process", "logs", `--name=${name}`, `--lines=${Math.trunc(tailLines)}`]);
      return Array.isArray(out.lines) ? out.lines.join("\n") : "";
    },
    exportState,
    restoreState,
  };
}

function nulSeparated(paths: readonly string[]): Uint8Array {
  return new TextEncoder().encode(paths.map((p) => `${p}\0`).join(""));
}

function supervisorError(result: ExecResult): string {
  try {
    const parsed = JSON.parse(result.stderr.trim().split("\n").pop() ?? "") as { error?: unknown };
    if (typeof parsed.error === "string") return redactSecrets(parsed.error).slice(0, 500);
  } catch {
    // not the supervisor's JSON error line
  }
  return redactSecrets(result.stderr.trim()).slice(0, 500) || `exit ${result.exitCode}`;
}

function sameSpecs(a: readonly CheckpointProcessSpec[], b: readonly CheckpointProcessSpec[]): boolean {
  const norm = (s: readonly CheckpointProcessSpec[]) =>
    JSON.stringify(s.map((p) => [p.name, p.command, p.cwd, p.port ?? null]));
  return norm(a) === norm(b);
}

/** The sandbox runs untrusted code, so even its own index output is validated. */
function parseIndexEntry(line: string): FileIndexEntry {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new Error("Sandbox returned a malformed file index");
  }
  const e = raw as Partial<FileIndexEntry> | null;
  if (
    !e ||
    typeof e.path !== "string" ||
    !isSafeRelativePath(e.path) ||
    (e.kind !== "file" && e.kind !== "symlink") ||
    !Number.isInteger(e.size) ||
    e.size! < 0 ||
    e.size! > CHECKPOINT_LIMITS.maxFileBytes ||
    !Number.isInteger(e.mode) ||
    e.mode! < 0 ||
    e.mode! > 0o777 ||
    typeof e.sha256 !== "string" ||
    !SHA256_HEX.test(e.sha256)
  ) {
    throw new Error("Sandbox returned an invalid file index entry");
  }
  return { path: e.path, kind: e.kind, size: e.size!, mode: e.mode!, sha256: e.sha256 };
}

/** Manifest content is tenant-scoped but still untrusted: nothing reaches the sandbox unchecked. */
function validateManifest(json: string): CheckpointManifest {
  let manifest: CheckpointManifest;
  try {
    manifest = parseCheckpointManifest(json);
  } catch (error) {
    if (error instanceof CheckpointFormatError) throw error;
    throw new CheckpointFormatError("Checkpoint manifest is malformed");
  }
  const layerShas = new Set<string>();
  for (const layer of manifest.layers) {
    if (!SHA256_HEX.test(layer.sha256) || !Number.isInteger(layer.size) || layer.size < 0) {
      throw new CheckpointFormatError("Checkpoint layer reference is malformed");
    }
    if (layerShas.has(layer.sha256)) throw new CheckpointFormatError("Checkpoint lists a layer twice");
    layerShas.add(layer.sha256);
  }
  if (manifest.mockingbird && !SHA256_HEX.test(manifest.mockingbird.sha256)) {
    throw new CheckpointFormatError("Checkpoint Mockingbird reference is malformed");
  }
  const paths = new Set(manifest.files.map((f) => f.path));
  if (paths.size !== manifest.files.length) throw new CheckpointFormatError("Checkpoint lists a path twice");
  let total = 0;
  for (const f of manifest.files) {
    if ((f.kind !== "file" && f.kind !== "symlink") || !Number.isInteger(f.size) || f.size < 0) {
      throw new CheckpointFormatError(`Checkpoint entry '${f.path}' is malformed`);
    }
    total += f.size;
    // Extracting below a symlink (or a regular file) could write outside the intended directory.
    const segments = f.path.split("/");
    for (let i = 1; i < segments.length; i++) {
      if (paths.has(segments.slice(0, i).join("/"))) {
        throw new CheckpointFormatError(`Checkpoint entry '${f.path}' sits below another entry`);
      }
    }
  }
  if (total > CHECKPOINT_LIMITS.maxTotalBytes) throw new CheckpointFormatError("Checkpoint exceeds the size limit");
  return manifest;
}

function isRestorableProcess(spec: CheckpointProcessSpec): boolean {
  return (
    typeof spec.name === "string" &&
    PROCESS_NAME.test(spec.name) &&
    typeof spec.command === "string" &&
    spec.command.length > 0 &&
    spec.command.length <= 8192 &&
    typeof spec.cwd === "string" &&
    (spec.cwd === CHECKPOINT_WORKSPACE_DIR || spec.cwd.startsWith(`${CHECKPOINT_WORKSPACE_DIR}/`)) &&
    !spec.cwd.split("/").includes("..") &&
    (spec.port === undefined || (Number.isInteger(spec.port) && spec.port > 0 && spec.port < 65536))
  );
}
