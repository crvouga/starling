#!/usr/bin/env node
/**
 * Starling Sandbox Supervisor (Node ESM, zero external dependencies).
 *
 * Backend-agnostic: invoked inside any sandbox (Cloudflare Sandbox container or OpenSandbox
 * container) through the execution port's `exec`, to manage:
 *  - Background application processes (start, stop, status, logs)
 *  - Mockingbird fleet startup, readiness, quiesce (`wait-idle`), and portable archive export/import
 *  - The durable-state index (`state index`) that feeds portable, incremental checkpoints
 *
 * Security invariants:
 *  - Never persists or prints credentials; no GitHub credentials are ever present in a sandbox.
 *  - Strips sensitive parent environment variables before spawning untrusted app processes.
 *  - Redacts credential patterns from all logs, status reports, and error output.
 *  - Writes private Mockingbird connection manifests under mode 0600 inside a 0700 state directory.
 */

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, openSync, realpathSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const STATE_DIR = process.env.STARLING_STATE_DIR || "/var/run/starling";
const WORKSPACE_DIR =
  process.env.STARLING_WORKSPACE_DIR ||
  (existsSync("/workspace") ? "/workspace" : process.cwd());
const DEFAULT_MOCKINGBIRD_ROOT =
  process.env.STARLING_MOCKINGBIRD_ROOT || "/opt/starling/mockingbird";
const PROCS_DIR = path.join(STATE_DIR, "processes");
const LOGS_DIR = path.join(STATE_DIR, "logs");
const MOCKINGBIRD_DIR = path.join(STATE_DIR, "mockingbird");

const SENSITIVE_ENV_KEY_PATTERN =
  /^(GITHUB_TOKEN|GH_TOKEN|SESSION_SECRET|MOCKINGBIRD_ADMIN_KEY|AWS_SESSION_TOKEN|CLOUDFLARE_API_TOKEN|HEROUI_AUTH_TOKEN|.*_SECRET|.*_PRIVATE_KEY)$/i;

const SECRET_VALUE_PATTERNS = [
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(x-mockingbird-admin-key|authorization|x-api-key|cookie|set-cookie)\s*[:=]\s*[^\s;,\n]+/gi,
];

function redactSecrets(text, knownSecrets = []) {
  let out = String(text ?? "");
  for (const secret of knownSecrets) {
    if (typeof secret === "string" && secret.length >= 6) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, (match) => {
      if (match.toLowerCase().startsWith("bearer ")) return "Bearer [REDACTED]";
      return "[REDACTED]";
    });
  }
  return out;
}

function sanitizeEnvForAppProcess(extraEnv = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_KEY_PATTERN.test(key)) continue;
    clean[key] = value;
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined || value === null) continue;
    clean[key] = String(value);
  }
  return clean;
}

function sanitizeName(name) {
  const cleaned = String(name ?? "").replace(/[^A-Za-z0-9._-]/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`Invalid identifier: '${name}'`);
  }
  return cleaned;
}

async function ensureStateDirs() {
  for (const dir of [STATE_DIR, PROCS_DIR, LOGS_DIR, MOCKINGBIRD_DIR]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700).catch(() => {});
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopPidGracefully(pid, timeoutMs = 5000) {
  if (!isPidAlive(pid)) return { stopped: true, forced: false };
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return { stopped: true, forced: false };
    }
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return { stopped: true, forced: false };
    await sleep(100);
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  await sleep(100);
  return { stopped: !isPidAlive(pid), forced: true };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function checkTcpPort(port, host = "127.0.0.1", timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.end();
      resolve(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

async function waitForHttpOrTcp({ port, healthPath, timeoutMs = 15000 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (healthPath) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}${healthPath}`, {
          redirect: "manual",
          signal: AbortSignal.timeout(1500),
        });
        if (res.status >= 200 && res.status < 500) {
          return true;
        }
      } catch {
        // retry until deadline
      }
    } else if (await checkTcpPort(port)) {
      return true;
    }
    await sleep(200);
  }
  return false;
}

async function readJsonFile(filePath) {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function writePrivateJson(filePath, data) {
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  await chmod(filePath, 0o600).catch(() => {});
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseFlags(args) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { flags, positionals };
}

function emitJson(payload, knownSecrets = []) {
  const serialized = JSON.stringify(payload, null, 2);
  process.stdout.write(`${redactSecrets(serialized, knownSecrets)}\n`);
}

// ============================================================================
// 1. Background Application Process Management
// ============================================================================

async function startAppProcess(spec) {
  await ensureStateDirs();
  const name = sanitizeName(spec.name);
  const metaPath = path.join(PROCS_DIR, `${name}.json`);
  const existing = await readJsonFile(metaPath);
  if (existing && isPidAlive(existing.pid)) {
    return { name, status: "already_running", pid: existing.pid, port: existing.port ?? null };
  }

  const cwd = path.resolve(spec.cwd || WORKSPACE_DIR);
  if (!existsSync(cwd)) {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }
  const logPath = path.join(LOGS_DIR, `${name}.log`);
  const logFd = openSync(logPath, "a", 0o600);

  const env = sanitizeEnvForAppProcess(spec.env || {});
  if (spec.port && !env.PORT) {
    env.PORT = String(spec.port);
  }

  const child = spawn("bash", ["-lc", spec.command], {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  child.on("error", () => {});
  closeSync(logFd);
  child.unref();

  const record = {
    name,
    pid: child.pid,
    command: spec.command,
    cwd,
    port: spec.port ? Number(spec.port) : null,
    healthPath: spec.healthPath || "/",
    preview: Boolean(spec.preview),
    logPath,
    startedAtMs: Date.now(),
  };
  await writePrivateJson(metaPath, record);

  let ready = true;
  if (record.port && spec.waitReady !== false) {
    ready = await waitForHttpOrTcp({
      port: record.port,
      healthPath: record.healthPath,
      timeoutMs: Number(spec.timeoutMs || 15000),
    });
  }

  return {
    name,
    status: isPidAlive(record.pid) ? (ready ? "running" : "starting") : "exited",
    pid: record.pid,
    port: record.port,
    ready,
  };
}

async function handleProcessCommand(subcommand, rawArgs) {
  const { flags } = parseFlags(rawArgs);
  await ensureStateDirs();

  switch (subcommand) {
    case "start": {
      if (flags["from-config"]) {
        const cfgPath = path.resolve(
          typeof flags["from-config"] === "string"
            ? flags["from-config"]
            : path.join(WORKSPACE_DIR, "starling.json"),
        );
        const cfg = await readJsonFile(cfgPath);
        if (!cfg || !Array.isArray(cfg.processes)) {
          throw new Error(`Invalid or missing processes array in ${cfgPath}`);
        }
        const results = [];
        for (const proc of cfg.processes) {
          results.push(
            await startAppProcess({
              ...proc,
              cwd: proc.cwd ? path.resolve(path.dirname(cfgPath), proc.cwd) : path.dirname(cfgPath),
            }),
          );
        }
        return emitJson({ ok: true, processes: results });
      }

      if (!flags.name || !flags.command) {
        throw new Error("process start requires --name <name> --command <cmd> (or --from-config)");
      }
      const env = flags["env-json"] ? JSON.parse(String(flags["env-json"])) : {};
      const result = await startAppProcess({
        name: String(flags.name),
        command: String(flags.command),
        cwd: flags.cwd ? String(flags.cwd) : WORKSPACE_DIR,
        port: flags.port ? Number(flags.port) : undefined,
        healthPath: flags["health-path"] ? String(flags["health-path"]) : "/",
        preview: Boolean(flags.preview),
        env,
        waitReady: flags["no-wait"] ? false : true,
        timeoutMs: flags.timeout ? Number(flags.timeout) : 15000,
      });
      return emitJson({ ok: true, process: result });
    }

    case "stop": {
      if (flags.all) {
        const files = await readdir(PROCS_DIR);
        const stopped = [];
        for (const file of files) {
          if (!file.endsWith(".json")) continue;
          const metaPath = path.join(PROCS_DIR, file);
          const rec = await readJsonFile(metaPath);
          if (rec) {
            const res = await stopPidGracefully(rec.pid);
            stopped.push({ name: rec.name, pid: rec.pid, ...res });
          }
          await rm(metaPath, { force: true });
        }
        return emitJson({ ok: true, stopped });
      }
      const name = sanitizeName(flags.name);
      const metaPath = path.join(PROCS_DIR, `${name}.json`);
      const rec = await readJsonFile(metaPath);
      if (!rec) return emitJson({ ok: true, name, status: "not_found" });
      const res = await stopPidGracefully(rec.pid);
      await rm(metaPath, { force: true });
      return emitJson({ ok: true, name, pid: rec.pid, ...res });
    }

    case "status": {
      const files = await readdir(PROCS_DIR);
      const list = [];
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        const rec = await readJsonFile(path.join(PROCS_DIR, file));
        if (!rec) continue;
        const alive = isPidAlive(rec.pid);
        const portOpen = alive && rec.port ? await checkTcpPort(rec.port, "127.0.0.1", 500) : false;
        list.push({
          name: rec.name,
          pid: rec.pid,
          running: alive,
          command: rec.command,
          cwd: rec.cwd,
          port: rec.port,
          portOpen,
          preview: rec.preview,
          startedAtMs: rec.startedAtMs,
        });
      }
      return emitJson({ ok: true, processes: list });
    }

    case "logs": {
      const name = sanitizeName(flags.name);
      const tailLines = Math.max(1, Math.min(2000, Number(flags.lines || 200)));
      const logPath = path.join(LOGS_DIR, `${name}.log`);
      if (!existsSync(logPath)) {
        return emitJson({ ok: true, name, lines: [] });
      }
      const content = await readFile(logPath, "utf8");
      const lines = redactSecrets(content).split(/\r?\n/).slice(-tailLines);
      return emitJson({ ok: true, name, lines });
    }

    default:
      throw new Error(`Unknown process subcommand '${subcommand}'`);
  }
}

// ============================================================================
// 2. Mockingbird Fleet Lifecycle, Readiness & Archive Export/Import
// ============================================================================

function mockingbirdHeaders(adminKey) {
  const headers = { accept: "application/json" };
  if (adminKey) {
    headers["x-mockingbird-admin-key"] = adminKey;
  }
  return headers;
}

// The standalone fleet serves readiness at /__admin/health. The in-process
// adapter used by tests has a different /fleet/status endpoint.
function fleetHealthUrl(adminBase) {
  return adminBase.replace(/\/fleet\/?$/, "") + "/health";
}

async function loadMockingbirdMeta() {
  return readJsonFile(path.join(MOCKINGBIRD_DIR, "meta.json"));
}

async function resolveMockingbirdAdminBase(flags) {
  if (flags["admin-base"]) return String(flags["admin-base"]).replace(/\/+$/, "");
  const ready = await readJsonFile(path.join(MOCKINGBIRD_DIR, "ready.json"));
  if (ready?.adminBase) return String(ready.adminBase).replace(/\/+$/, "");
  const meta = await loadMockingbirdMeta();
  if (meta?.adminBase) return String(meta.adminBase).replace(/\/+$/, "");
  return "http://127.0.0.1:9000/__admin/fleet";
}

function resolveProjectRootForMockingbird(cwd, explicitRoot) {
  if (explicitRoot) return path.resolve(explicitRoot);
  if (existsSync(path.join(cwd, "node_modules", "@crvouga", "mockingbird-fleet"))) {
    return cwd;
  }
  return DEFAULT_MOCKINGBIRD_ROOT;
}

async function handleMockingbirdCommand(subcommand, rawArgs) {
  const { flags } = parseFlags(rawArgs);
  await ensureStateDirs();
  const adminKey = process.env.MOCKINGBIRD_ADMIN_KEY || "";
  const knownSecrets = adminKey ? [adminKey] : [];

  switch (subcommand) {
    case "start": {
      const existing = await loadMockingbirdMeta();
      if (existing && isPidAlive(existing.pid)) {
        const ready = await readJsonFile(existing.readyFile);
        return emitJson(
          {
            ok: true,
            status: "already_running",
            services: Object.keys(ready?.services ?? {}),
            pid: existing.pid,
            adminBase: ready?.adminBase ?? existing.adminBase,
            dashboard: ready?.dashboard ?? existing.dashboard,
          },
          knownSecrets,
        );
      }

      const cwd = path.resolve(flags.cwd ? String(flags.cwd) : WORKSPACE_DIR);
      const configPath = path.resolve(
        cwd,
        flags.config ? String(flags.config) : "mockingbird.json",
      );
      if (!existsSync(configPath)) {
        throw new Error(`Mockingbird config not found: ${configPath}`);
      }

      const projectRoot = resolveProjectRootForMockingbird(
        cwd,
        flags["project-root"] ? String(flags["project-root"]) : undefined,
      );
      const readyFile = path.join(MOCKINGBIRD_DIR, "ready.json");
      const connectionsFile = path.join(MOCKINGBIRD_DIR, "connections.json");
      const logPath = path.join(LOGS_DIR, "mockingbird.log");
      await rm(readyFile, { force: true });

      const cliArgs = [
        "serve",
        "--config",
        configPath,
        "--project-root",
        projectRoot,
        "--ready-file",
        readyFile,
        "--connections-file",
        connectionsFile,
      ];
      if (flags["no-dashboard"] !== true) {
        cliArgs.push("--dashboard");
        if (flags["dashboard-port"]) {
          cliArgs.push("--dashboard-port", String(flags["dashboard-port"]));
        }
      }

      const logFd = openSync(logPath, "a", 0o600);
      const childEnv = sanitizeEnvForAppProcess();
      if (adminKey) {
        childEnv.MOCKINGBIRD_ADMIN_KEY = adminKey;
      }

      const child = spawn("mockingbird-fleet", cliArgs, {
        cwd,
        env: childEnv,
        detached: true,
        stdio: ["ignore", logFd, logFd],
      });
      closeSync(logFd);
      child.unref();

      const timeoutMs = Number(flags.timeout || 25000);
      const deadline = Date.now() + timeoutMs;
      let readyManifest = null;
      while (Date.now() < deadline) {
        if (!isPidAlive(child.pid)) {
          const errLogs = existsSync(logPath)
            ? redactSecrets(await readFile(logPath, "utf8"), knownSecrets).slice(-2000)
            : "";
          throw new Error(`mockingbird-fleet exited before ready:\n${errLogs}`);
        }
        readyManifest = await readJsonFile(readyFile);
        if (readyManifest?.adminBase) break;
        await sleep(200);
      }

      if (!readyManifest?.adminBase) {
        await stopPidGracefully(child.pid);
        throw new Error(`Timed out after ${timeoutMs}ms waiting for Mockingbird fleet readiness`);
      }

      if (existsSync(connectionsFile)) {
        await chmod(connectionsFile, 0o600).catch(() => {});
      }

      const adminBase = String(readyManifest.adminBase).replace(/\/+$/, "");
      const meta = {
        pid: child.pid,
        configPath,
        projectRoot,
        readyFile,
        connectionsFile,
        logPath,
        adminBase,
        dashboard: readyManifest.dashboard ?? null,
        startedAtMs: Date.now(),
      };
      await writePrivateJson(path.join(MOCKINGBIRD_DIR, "meta.json"), meta);

      // Verify protocol health before returning ready.
      const statusRes = await fetch(fleetHealthUrl(adminBase), {
        headers: mockingbirdHeaders(adminKey),
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
      if (!statusRes.ok) {
        throw new Error(`Mockingbird status check returned HTTP ${statusRes.status}`);
      }
      const statusJson = await statusRes.json();

      // Return only non-secret public discovery details (never connectionsFile contents).
      return emitJson(
        {
          ok: true,
          status: "ready",
          pid: child.pid,
          adminBase,
          dashboard: meta.dashboard,
          services: Object.keys(statusJson?.services ?? readyManifest.services ?? {}),
          fleetReady: statusJson?.ready !== false,
        },
        knownSecrets,
      );
    }

    case "stop": {
      const meta = await loadMockingbirdMeta();
      if (!meta) return emitJson({ ok: true, status: "not_running" });
      const res = await stopPidGracefully(meta.pid);
      await rm(path.join(MOCKINGBIRD_DIR, "meta.json"), { force: true });
      await rm(path.join(MOCKINGBIRD_DIR, "ready.json"), { force: true });
      return emitJson({ ok: true, pid: meta.pid, ...res });
    }

    case "status": {
      const meta = await loadMockingbirdMeta();
      const running = Boolean(meta && isPidAlive(meta.pid));
      if (!running) {
        return emitJson({ ok: true, running: false, ready: false });
      }
      const adminBase = await resolveMockingbirdAdminBase(flags);
      try {
        const res = await fetch(fleetHealthUrl(adminBase), {
          headers: mockingbirdHeaders(adminKey),
          redirect: "manual",
          signal: AbortSignal.timeout(4000),
        });
        const body = res.ok ? await res.json() : null;
        return emitJson(
          {
            ok: true,
            running: true,
            pid: meta.pid,
            ready: res.ok && body?.ready !== false,
            adminBase,
            dashboard: meta.dashboard,
            services: body?.services ?? {},
          },
          knownSecrets,
        );
      } catch (err) {
        return emitJson(
          {
            ok: true,
            running: true,
            pid: meta.pid,
            ready: false,
            error: err instanceof Error ? err.message : String(err),
          },
          knownSecrets,
        );
      }
    }

    case "wait-idle": {
      const adminBase = await resolveMockingbirdAdminBase(flags);
      const namespace = String(flags.namespace || "default");
      const res = await fetch(
        `${adminBase}/wait-until-idle?namespace=${encodeURIComponent(namespace)}`,
        {
          method: "POST",
          headers: mockingbirdHeaders(adminKey),
          redirect: "manual",
          signal: AbortSignal.timeout(Number(flags.timeout || 15000)),
        },
      );
      if (res.status === 409) {
        return emitJson({ ok: false, idle: false, status: 409 }, knownSecrets);
      }
      if (!res.ok) {
        throw new Error(`Mockingbird wait-until-idle failed (${res.status})`);
      }
      return emitJson({ ok: true, idle: true, namespace }, knownSecrets);
    }

    case "export": {
      const adminBase = await resolveMockingbirdAdminBase(flags);
      const namespace = flags.namespace ? String(flags.namespace) : undefined;
      const allNamespaces = Boolean(flags["all-namespaces"]);
      const qs = namespace ? `?namespace=${encodeURIComponent(namespace)}` : "";
      const res = await fetch(`${adminBase}/archives/export${qs}`, {
        method: "POST",
        headers: {
          ...mockingbirdHeaders(adminKey),
          "content-type": "application/json",
        },
        body: JSON.stringify({ allNamespaces }),
        redirect: "manual",
        signal: AbortSignal.timeout(Number(flags.timeout || 30000)),
      });
      if (!res.ok) {
        throw new Error(`Mockingbird archive export failed (${res.status})`);
      }
      const archiveText = await res.text();
      if (flags.out) {
        const outPath = path.resolve(String(flags.out));
        await writeFile(outPath, archiveText, { mode: 0o600 });
        return emitJson({ ok: true, out: outPath, bytes: Buffer.byteLength(archiveText) });
      }
      process.stdout.write(archiveText);
      if (!archiveText.endsWith("\n")) process.stdout.write("\n");
      return;
    }

    case "import": {
      const adminBase = await resolveMockingbirdAdminBase(flags);
      const raw = flags.in
        ? await readFile(path.resolve(String(flags.in)), "utf8")
        : await readStdinText();
      const archive = JSON.parse(raw);
      const payload = flags.namespace
        ? { archive, namespace: String(flags.namespace) }
        : { archive };
      const res = await fetch(`${adminBase}/archives/import`, {
        method: "POST",
        headers: {
          ...mockingbirdHeaders(adminKey),
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        redirect: "manual",
        signal: AbortSignal.timeout(Number(flags.timeout || 30000)),
      });
      if (!res.ok) {
        throw new Error(`Mockingbird archive import failed (${res.status})`);
      }
      return emitJson({ ok: true, imported: true }, knownSecrets);
    }

    default:
      throw new Error(`Unknown mockingbird subcommand '${subcommand}'`);
  }
}

// ============================================================================
// 3. Durable State Index (portable checkpoint input)
// ============================================================================

// Cached hashes are only trusted when the file's mtime is older than the moment it was hashed by
// this margin, so a file rewritten within the same timestamp tick is never served a stale digest.
const INDEX_CACHE_RACY_MS = 2000;
const INDEX_CACHE_VERSION = 1;
const HASH_CONCURRENCY = 16;

export function isSafeIndexPath(rel) {
  if (rel.length === 0 || rel.length > 4096) return false;
  if (rel.startsWith("/") || rel.includes("\0") || rel.includes("\\")) return false;
  return !rel.split("/").some((seg) => seg === ".." || seg === "" || seg === ".");
}

/** True when `rel` (a directory path relative to the workspace) is a reconstructible directory. */
export function isExcludedDir(rel, excluded) {
  return excluded.some((name) => rel === name || rel.endsWith(`/${name}`));
}

function hasExcludedAncestor(rel, excluded) {
  const segments = rel.split("/");
  for (let i = 1; i < segments.length; i++) {
    if (isExcludedDir(segments.slice(0, i).join("/"), excluded)) return true;
  }
  return false;
}

async function gitList(repoAbs, args) {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "safe.directory=*", "-C", repoAbs, "ls-files", "-z", ...args],
    {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  return stdout.split("\0").filter((entry) => entry.length > 0);
}

/**
 * Enumerates the durable files under `root` as `Map<relPath, BigIntStats>`.
 *  - Git repositories: all of `.git/**` plus `git ls-files -co --exclude-standard` (tracked and
 *    untracked-but-not-ignored files; ignored build output is never captured).
 *  - Everything else: every file except reconstructible directories (`excluded`).
 * Symlinks are recorded, never followed.
 */
export async function collectDurableFiles(root, { excluded, maxFiles }) {
  const found = new Map();
  let skippedUnsafe = 0;

  const record = (rel, st) => {
    if (!isSafeIndexPath(rel)) {
      skippedUnsafe++;
      return;
    }
    if (found.has(rel)) return;
    if (found.size >= maxFiles) {
      throw new Error(`Checkpoint limit exceeded: more than ${maxFiles} files in the workspace`);
    }
    found.set(rel, st);
  };

  const visit = async (rel) => {
    let st;
    try {
      st = await lstat(path.join(root, rel), { bigint: true });
    } catch {
      return; // listed by git but deleted from the working tree
    }
    if (st.isDirectory()) {
      if (!isExcludedDir(rel, excluded)) await walk(rel);
    } else if (st.isFile() || st.isSymbolicLink()) {
      record(rel, st);
    }
  };

  const addTree = async (rel) => {
    const st = await lstat(path.join(root, rel), { bigint: true });
    if (!st.isDirectory()) return record(rel, st);
    for (const entry of await readdir(path.join(root, rel))) {
      await addTree(`${rel}/${entry}`);
    }
  };

  const join = (dir, name) => (dir ? `${dir}/${name}` : name);

  const captureRepo = async (rel) => {
    const repoAbs = path.join(root, rel);
    let tracked;
    let untracked;
    try {
      tracked = await gitList(repoAbs, ["--cached"]);
      untracked = await gitList(repoAbs, ["--others", "--exclude-standard"]);
    } catch {
      return false; // unreadable repository metadata: fall back to a plain directory walk
    }
    await addTree(join(rel, ".git"));
    for (const entry of tracked) await visit(join(rel, entry));
    for (const entry of untracked) {
      // A trailing slash marks a nested repository that git does not descend into.
      const clean = entry.endsWith("/") ? entry.slice(0, -1) : entry;
      if (!hasExcludedAncestor(clean, excluded)) await visit(join(rel, clean));
    }
    return true;
  };

  const walk = async (rel) => {
    const entries = await readdir(path.join(root, rel), { withFileTypes: true });
    if (entries.some((entry) => entry.name === ".git") && (await captureRepo(rel))) return;
    for (const entry of entries) {
      await visit(join(rel, entry.name));
    }
  };

  await walk("");
  return { found, skippedUnsafe };
}

async function loadIndexCache(cachePath) {
  const cache = await readJsonFile(cachePath);
  return cache?.version === INDEX_CACHE_VERSION && cache.entries ? cache.entries : {};
}

async function hashFile(abs) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(abs)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { sha256: hash.digest("hex"), size };
}

async function handleStateCommand(subcommand, rawArgs) {
  if (subcommand !== "index") throw new Error(`Unknown state subcommand '${subcommand}'`);
  const { flags } = parseFlags(rawArgs);
  const required = (name) => {
    if (flags[name] === undefined || flags[name] === true) throw new Error(`state index requires --${name}`);
    return String(flags[name]);
  };
  const outPath = path.resolve(required("out"));
  const excluded = JSON.parse(required("exclude-json"));
  const maxFiles = Number(required("max-files"));
  const maxFileBytes = Number(required("max-file-bytes"));
  const maxTotalBytes = Number(required("max-total-bytes"));
  await ensureStateDirs();

  const root = path.resolve(WORKSPACE_DIR);
  const { found, skippedUnsafe } = await collectDurableFiles(root, { excluded, maxFiles });

  let totalBytes = 0;
  for (const [rel, st] of found) {
    const size = Number(st.size);
    if (st.isFile() && size > maxFileBytes) {
      throw new Error(`Checkpoint limit exceeded: '${rel}' is ${size} bytes (max ${maxFileBytes})`);
    }
    totalBytes += size;
    if (totalBytes > maxTotalBytes) {
      throw new Error(`Checkpoint limit exceeded: workspace exceeds ${maxTotalBytes} bytes`);
    }
  }

  const cachePath = path.join(STATE_DIR, "index-cache.json");
  const previous = await loadIndexCache(cachePath);
  const next = {};
  let hashed = 0;
  let cached = 0;
  const nowMs = Date.now();

  const indexOne = async ([rel, st]) => {
    const abs = path.join(root, rel);
    const mode = Number(st.mode) & 0o777;
    if (st.isSymbolicLink()) {
      const target = Buffer.from(await readlink(abs));
      const sha256 = createHash("sha256").update(target).digest("hex");
      return { path: rel, kind: "symlink", size: target.length, mode, sha256 };
    }
    const mtimeNs = String(st.mtimeNs);
    const hit = previous[rel];
    if (hit && hit.m === mtimeNs && hit.s === Number(st.size) && Number(st.mtimeMs) + INDEX_CACHE_RACY_MS < hit.at) {
      cached++;
      next[rel] = hit;
      return { path: rel, kind: "file", size: hit.s, mode, sha256: hit.h };
    }
    const { sha256, size } = await hashFile(abs);
    hashed++;
    next[rel] = { m: mtimeNs, s: size, h: sha256, at: nowMs };
    return { path: rel, kind: "file", size, mode, sha256 };
  };

  const items = [...found.entries()];
  const entries = [];
  for (let i = 0; i < items.length; i += HASH_CONCURRENCY) {
    entries.push(...(await Promise.all(items.slice(i, i + HASH_CONCURRENCY).map(indexOne))));
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const lines = entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
  await writeFile(outPath, lines, { mode: 0o600 });
  const cacheTmp = `${cachePath}.${process.pid}.tmp`;
  await writePrivateJson(cacheTmp, { version: INDEX_CACHE_VERSION, entries: next });
  await rename(cacheTmp, cachePath);

  emitJson({ ok: true, files: entries.length, bytes: totalBytes, hashed, cached, skippedUnsafe });
}

// ============================================================================
// 4. Health Summary & CLI Entrypoint
// ============================================================================

async function handleHealthCommand() {
  await ensureStateDirs();
  const procFiles = await readdir(PROCS_DIR);
  const processes = [];
  for (const file of procFiles) {
    if (!file.endsWith(".json")) continue;
    const rec = await readJsonFile(path.join(PROCS_DIR, file));
    if (!rec) continue;
    processes.push({
      name: rec.name,
      running: isPidAlive(rec.pid),
      port: rec.port,
      preview: rec.preview,
    });
  }

  const mbMeta = await loadMockingbirdMeta();
  const workspaceExists = await stat(WORKSPACE_DIR)
    .then(() => true)
    .catch(() => false);

  emitJson({
    ok: true,
    imageVersion: process.env.STARLING_SANDBOX_IMAGE_VERSION || "dev",
    workspaceExists,
    processes,
    mockingbird: {
      running: Boolean(mbMeta && isPidAlive(mbMeta.pid)),
      adminBase: mbMeta?.adminBase ?? null,
      dashboard: mbMeta?.dashboard ?? null,
    },
  });
}

function printHelp() {
  process.stdout.write(
    [
      "Usage: sandbox-supervisor.mjs <domain> <action> [flags]",
      "",
      "Domains & actions:",
      "  health",
      "  process     start|stop|status|logs",
      "  mockingbird start|stop|status|wait-idle|export|import",
      "  state       index",
      "",
    ].join("\n"),
  );
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    printHelp();
    return;
  }

  const [domain, subcommand, ...rest] = argv;
  switch (domain) {
    case "health":
      await handleHealthCommand();
      return;
    case "process":
      await handleProcessCommand(subcommand, rest);
      return;
    case "mockingbird":
      await handleMockingbirdCommand(subcommand, rest);
      return;
    case "state":
      await handleStateCommand(subcommand, rest);
      return;
    default:
      throw new Error(`Unknown domain '${domain}'. Run with --help for usage.`);
  }
}

// Importable for unit tests; only runs as a CLI when executed directly.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    const message = redactSecrets(err instanceof Error ? err.message : String(err));
    process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    process.exitCode = 1;
  });
}
