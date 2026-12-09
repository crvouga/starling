#!/usr/bin/env node
/**
 * Starling Sandbox Supervisor (Node ESM, zero external dependencies).
 *
 * Invoked inside Cloudflare Sandbox containers via `container.exec()` to manage:
 *  - Background application processes (start, stop, status, logs)
 *  - Mockingbird fleet startup, readiness, quiesce (`wait-idle`), and portable archive export/import
 *  - Git repository bundle + uncommitted patch capture & restore for durable R2 checkpoints
 *  - Codex app-server lifecycle & non-secret resumable session metadata
 *
 * Security invariants:
 *  - Never persists or prints raw provider credentials (OpenAI/GitHub/admin keys).
 *  - Strips sensitive parent environment variables before spawning untrusted app processes.
 *  - Redacts credential patterns from all logs, status reports, and error output.
 *  - Writes private Mockingbird connection manifests under mode 0600 inside a 0700 state directory.
 */

import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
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
const CODEX_DIR = path.join(STATE_DIR, "codex");

const SENSITIVE_ENV_KEY_PATTERN =
  /^(OPENAI_API_KEY|GITHUB_TOKEN|GH_TOKEN|SESSION_SECRET|MOCKINGBIRD_ADMIN_KEY|AWS_SESSION_TOKEN|CLOUDFLARE_API_TOKEN|HEROUI_AUTH_TOKEN|.*_SECRET|.*_PRIVATE_KEY)$/i;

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
  for (const dir of [STATE_DIR, PROCS_DIR, LOGS_DIR, MOCKINGBIRD_DIR, CODEX_DIR]) {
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

      // Verify /status endpoint responds before returning ready.
      const statusRes = await fetch(`${adminBase}/status`, {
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
          services: Object.keys(readyManifest.services || {}),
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
        const res = await fetch(`${adminBase}/status`, {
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
// 3. Git Bundle + Uncommitted Patch Capture / Restore
// ============================================================================

async function runGit(cwd, args, envExtra = {}) {
  return execFileAsync("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...envExtra },
    maxBuffer: 64 * 1024 * 1024,
  });
}

async function handleGitCommand(subcommand, rawArgs) {
  const { flags } = parseFlags(rawArgs);
  const cwd = path.resolve(flags.cwd ? String(flags.cwd) : WORKSPACE_DIR);

  switch (subcommand) {
    case "capture": {
      if (!existsSync(path.join(cwd, ".git"))) {
        return emitJson({
          ok: true,
          hasRepo: false,
          headSha: null,
          branch: null,
          dirtyFilesCount: 0,
          gitBundleBase64: null,
          patch: null,
        });
      }

      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "starling-git-cap-"));
      try {
        let headSha = null;
        let branch = null;
        try {
          headSha = (await runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
          branch = (await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
        } catch {
          // Empty repo with no commits yet
        }

        let gitBundleBase64 = null;
        if (headSha) {
          const bundlePath = path.join(tmpDir, "repo.bundle");
          await runGit(cwd, ["bundle", "create", bundlePath, "--all"]);
          const bundleBuf = await readFile(bundlePath);
          gitBundleBase64 = bundleBuf.toString("base64");
        }

        const statusOut = (await runGit(cwd, ["status", "--porcelain=v1", "-uall"])).stdout;
        const dirtyLines = statusOut.split(/\r?\n/).filter((line) => line.length > 0);
        const dirtyFilesCount = dirtyLines.length;

        let patch = null;
        if (dirtyFilesCount > 0) {
          // Capture tracked + untracked changes using a temporary index copy so the real index stays untouched.
          const tmpIndex = path.join(tmpDir, "index");
          const realIndex = path.join(cwd, ".git", "index");
          if (existsSync(realIndex)) {
            await writeFile(tmpIndex, await readFile(realIndex));
          }
          await runGit(cwd, ["add", "-A"], { GIT_INDEX_FILE: tmpIndex });
          const diffArgs = headSha
            ? ["diff", "--cached", "--binary", "HEAD"]
            : ["diff", "--cached", "--binary"];
          const diffOut = (await runGit(cwd, diffArgs, { GIT_INDEX_FILE: tmpIndex })).stdout;
          patch = diffOut.length > 0 ? diffOut : null;
        }

        const result = {
          ok: true,
          hasRepo: true,
          headSha,
          branch,
          dirtyFilesCount,
          gitBundleBase64,
          patch,
        };

        if (flags.out) {
          const outPath = path.resolve(String(flags.out));
          await writePrivateJson(outPath, result);
          return emitJson({
            ok: true,
            out: outPath,
            headSha,
            branch,
            dirtyFilesCount,
            hasBundle: Boolean(gitBundleBase64),
            hasPatch: Boolean(patch),
          });
        }
        return emitJson(result);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    }

    case "restore": {
      const payloadRaw = flags.in
        ? await readFile(path.resolve(String(flags.in)), "utf8")
        : await readStdinText();
      const payload = JSON.parse(payloadRaw);
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "starling-git-rst-"));
      try {
        await mkdir(cwd, { recursive: true });
        if (payload.gitBundleBase64) {
          const bundlePath = path.join(tmpDir, "repo.bundle");
          await writeFile(bundlePath, Buffer.from(payload.gitBundleBase64, "base64"));
          if (!existsSync(path.join(cwd, ".git"))) {
            await runGit(cwd, ["init"]);
          }
          await runGit(cwd, [
            "fetch",
            "--force",
            "--update-head-ok",
            bundlePath,
            "refs/heads/*:refs/heads/*",
            "refs/tags/*:refs/tags/*",
          ]);
          const targetRef =
            payload.branch && payload.branch !== "HEAD"
              ? payload.branch
              : payload.headSha || "HEAD";
          if (targetRef && targetRef !== "HEAD") {
            await runGit(cwd, ["checkout", "-f", targetRef]);
          } else if (payload.headSha) {
            await runGit(cwd, ["checkout", "-f", payload.headSha]);
          }
        }

        if (payload.patch && String(payload.patch).trim().length > 0) {
          const patchPath = path.join(tmpDir, "uncommitted.patch");
          await writeFile(patchPath, String(payload.patch), "utf8");
          try {
            await runGit(cwd, ["apply", "--3way", "--whitespace=nowarn", patchPath]);
          } catch {
            await runGit(cwd, ["apply", "--whitespace=nowarn", patchPath]);
          }
        }

        return emitJson({
          ok: true,
          restored: true,
          cwd,
          branch: payload.branch ?? null,
          headSha: payload.headSha ?? null,
          patchApplied: Boolean(payload.patch),
        });
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    }

    default:
      throw new Error(`Unknown git subcommand '${subcommand}'`);
  }
}

// ============================================================================
// 4. Codex App-Server Lifecycle & Resumable Session Metadata (Zero Secret Leak)
// ============================================================================

function buildCodexSiwcArgs(baseUrl) {
  return [
    "-c",
    'model_provider="openai_chatgpt_plan"',
    "-c",
    'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
    "-c",
    `model_providers.openai_chatgpt_plan.base_url="${baseUrl}"`,
    "-c",
    'model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"',
    "-c",
    'model_providers.openai_chatgpt_plan.wire_api="responses"',
    "-c",
    "model_providers.openai_chatgpt_plan.requires_openai_auth=false",
    "-c",
    "model_providers.openai_chatgpt_plan.supports_websockets=false",
  ];
}

async function handleCodexCommand(subcommand, rawArgs) {
  const { flags } = parseFlags(rawArgs);
  await ensureStateDirs();
  const metaPath = path.join(CODEX_DIR, "server.json");
  const sessionPath = path.join(CODEX_DIR, "session-state.json");

  switch (subcommand) {
    case "start": {
      const existing = await readJsonFile(metaPath);
      if (existing && isPidAlive(existing.pid)) {
        return emitJson({
          ok: true,
          status: "already_running",
          pid: existing.pid,
          mode: existing.mode,
          listen: existing.listen,
        });
      }

      const mode = flags.mode === "siwc" ? "siwc" : "api-key";
      const baseUrl = String(flags["base-url"] || "https://api.openai.com/v1");
      const listen = String(flags.listen || "ws://127.0.0.1:4500");
      const cwd = path.resolve(flags.cwd ? String(flags.cwd) : WORKSPACE_DIR);
      const logPath = path.join(LOGS_DIR, "codex-app-server.log");

      const args = ["app-server", "--listen", listen];
      if (mode === "siwc") {
        args.push(...buildCodexSiwcArgs(baseUrl));
      }

      // Raw bearer credentials NEVER enter the sandbox. The Cloudflare Worker `Outbound`
      // WorkerEntrypoint injects the real Authorization header over HTTPS.
      const env = sanitizeEnvForAppProcess({
        CODEX_HOME: CODEX_DIR,
        ...(mode === "siwc"
          ? { ACCESS_TOKEN: "starling-outbound-brokered-token" }
          : { OPENAI_API_KEY: "starling-outbound-brokered-key" }),
      });

      const logFd = openSync(logPath, "a", 0o600);
      const child = spawn("codex", args, {
        cwd,
        env,
        detached: true,
        stdio: ["ignore", logFd, logFd],
      });
      closeSync(logFd);
      child.unref();

      const record = {
        pid: child.pid,
        mode,
        listen,
        cwd,
        logPath,
        startedAtMs: Date.now(),
      };
      await writePrivateJson(metaPath, record);

      const listenUrl = new URL(listen);
      const port = Number(listenUrl.port || 4500);
      const deadline = Date.now() + Number(flags.timeout || 10000);
      let ready = false;
      while (Date.now() < deadline) {
        if (!isPidAlive(child.pid)) break;
        if (await checkTcpPort(port, listenUrl.hostname || "127.0.0.1", 400)) {
          ready = true;
          break;
        }
        await sleep(150);
      }

      return emitJson({
        ok: true,
        status: isPidAlive(child.pid) ? (ready ? "running" : "starting") : "exited",
        pid: child.pid,
        mode,
        listen,
        ready,
      });
    }

    case "stop": {
      const meta = await readJsonFile(metaPath);
      if (!meta) return emitJson({ ok: true, status: "not_running" });
      const res = await stopPidGracefully(meta.pid);
      await rm(metaPath, { force: true });
      return emitJson({ ok: true, pid: meta.pid, ...res });
    }

    case "status": {
      const meta = await readJsonFile(metaPath);
      const running = Boolean(meta && isPidAlive(meta.pid));
      return emitJson({
        ok: true,
        running,
        pid: running ? meta.pid : null,
        mode: meta?.mode ?? null,
        listen: meta?.listen ?? null,
        startedAtMs: meta?.startedAtMs ?? null,
      });
    }

    case "session-export": {
      // Export only non-secret resumable session metadata (never auth.json or token files).
      const state = (await readJsonFile(sessionPath)) ?? {
        version: 1,
        exportedAtMs: Date.now(),
        threads: {},
      };
      const scrubbed = JSON.parse(redactSecrets(JSON.stringify(state)));
      return emitJson({ ok: true, state: scrubbed });
    }

    case "session-import": {
      const raw = flags.in
        ? await readFile(path.resolve(String(flags.in)), "utf8")
        : await readStdinText();
      const parsed = JSON.parse(raw);
      const state = parsed.state ?? parsed;
      // Strip any accidental credential keys before writing.
      const { auth, tokens, apiKey, accessToken, refreshToken, ...safeState } = state;
      void auth;
      void tokens;
      void apiKey;
      void accessToken;
      void refreshToken;
      await writePrivateJson(sessionPath, {
        ...safeState,
        restoredAtMs: Date.now(),
      });
      return emitJson({ ok: true, imported: true });
    }

    default:
      throw new Error(`Unknown codex subcommand '${subcommand}'`);
  }
}

// ============================================================================
// 5. Health Summary & CLI Entrypoint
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
  const codexMeta = await readJsonFile(path.join(CODEX_DIR, "server.json"));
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
    codex: {
      running: Boolean(codexMeta && isPidAlive(codexMeta.pid)),
      mode: codexMeta?.mode ?? null,
      listen: codexMeta?.listen ?? null,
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
      "  git         capture|restore",
      "  codex       start|stop|status|session-export|session-import",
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
    case "git":
      await handleGitCommand(subcommand, rest);
      return;
    case "codex":
      await handleCodexCommand(subcommand, rest);
      return;
    default:
      throw new Error(`Unknown domain '${domain}'. Run with --help for usage.`);
  }
}

main().catch((err) => {
  const message = redactSecrets(err instanceof Error ? err.message : String(err));
  process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
  process.exitCode = 1;
});
