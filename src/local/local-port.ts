import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ComputeBackend } from "../domain/compute.ts";
import { createExecutionPort, type ExecutionPortOptions } from "../compute/execution-port.ts";
import { CappedOutput, DEFAULT_MAX_OUTPUT_BYTES } from "../compute/output-cap.ts";
import { ComputeUnavailableError, type ExecOptions, type ExecResult, type ExecutionPort, type RawExecutionPort } from "../compute/port.ts";

export const SUPERVISOR_PATH = join(import.meta.dirname, "../../container/sandbox-supervisor.mjs");

export interface FakeMockingbird {
  running: boolean;
  /** The archive the (simulated) fleet currently holds. */
  archive: string | null;
}

/**
 * A RawExecutionPort backed by a temp directory on this machine: commands, tar and the real
 * in-sandbox supervisor script run for real; only the Mockingbird fleet (a heavyweight Node
 * service) is simulated. Two instances model two different physical environments.
 */
export class LocalDirRawPort implements RawExecutionPort {
  readonly root = mkdtempSync(join(tmpdir(), "starling-local-port-"));
  readonly workspaceDir = join(this.root, "workspace");
  readonly stateDir = join(this.root, "state");
  readonly mockingbird: FakeMockingbird = { running: false, archive: null };
  readonly execLog: string[][] = [];
  /** Fault injection: the environment was destroyed out from under its holder (container exit, machine wiped). */
  gone = false;
  /** Fault injection: the machine cannot be reached (tunnel down). */
  unreachable = false;
  /** Fault injection: starting the environment fails with this reason (the host cannot run containers). */
  startFailure: string | null = null;
  /** When set, the environment is as reachable as the machine that hosts it. */
  hostMachine?: { unreachable: boolean };
  /** Number of environments this port has been (re)created from; > 1 means it was recreated in place. */
  creates = 0;

  readonly backend: ComputeBackend;
  constructor(backend: ComputeBackend = "cloudflare") {
    this.backend = backend;
    mkdirSync(this.workspaceDir, { recursive: true });
  }

  get portOptions(): ExecutionPortOptions {
    return { workspaceDir: this.workspaceDir, supervisorPath: SUPERVISOR_PATH, stateDir: this.stateDir };
  }

  /** The canonical port under test, wired to this environment. */
  port(): ExecutionPort {
    return createExecutionPort(this, this.portOptions);
  }

  path(rel: string): string {
    return join(this.workspaceDir, rel);
  }

  write(rel: string, content: string | Uint8Array, mode?: number): void {
    mkdirSync(dirname(this.path(rel)), { recursive: true });
    writeFileSync(this.path(rel), content, mode === undefined ? undefined : { mode });
  }

  read(rel: string): string {
    return readFileSync(this.path(rel), "utf8");
  }

  /** The sandbox's canonical `/workspace` lives in a temp directory on this host. */
  #map(path: string): string {
    if (path === "/workspace" || path.startsWith("/workspace/")) return join(this.workspaceDir, path.slice("/workspace".length));
    if (path === "/var/run/starling" || path.startsWith("/var/run/starling/")) return join(this.stateDir, path.slice("/var/run/starling".length));
    return path;
  }

  #guard(): void {
    if (this.unreachable || this.hostMachine?.unreachable) throw new ComputeUnavailableError("Machine unreachable", "MACHINE_UNREACHABLE");
    if (this.gone) throw new ComputeUnavailableError("Environment is gone", "ENVIRONMENT_GONE");
  }

  /** Simulates the physical environment disappearing. Workspace contents are lost. */
  kill(): void {
    spawnSync("node", [SUPERVISOR_PATH, "process", "stop", "--all"], { env: { ...process.env, ...this.supervisorEnv() } });
    this.gone = true;
    rmSync(this.root, { recursive: true, force: true });
  }

  async create(): Promise<void> {
    this.#guard();
    if (this.startFailure) throw new ComputeUnavailableError(this.startFailure, "TIMEOUT");
    this.creates++;
    mkdirSync(this.workspaceDir, { recursive: true });
  }

  async destroy(): Promise<void> {
    if (this.gone) return;
    if (this.unreachable || this.hostMachine?.unreachable) throw new ComputeUnavailableError("Machine unreachable", "MACHINE_UNREACHABLE");
    await this.exec(["node", SUPERVISOR_PATH, "process", "stop", "--all"], { env: this.supervisorEnv() });
    rmSync(this.root, { recursive: true, force: true });
    this.gone = true;
  }

  async isRunning(): Promise<boolean> {
    if (this.unreachable || this.hostMachine?.unreachable) throw new ComputeUnavailableError("Machine unreachable", "MACHINE_UNREACHABLE");
    return !this.gone;
  }

  async readFile(path: string): Promise<Uint8Array> {
    this.#guard();
    return new Uint8Array(readFileSync(this.#map(path)));
  }

  async writeFile(path: string, content: Uint8Array | string): Promise<void> {
    this.#guard();
    const target = this.#map(path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }

  /** Environments are local processes, so a "port inside the sandbox" is a loopback port on this host. */
  async fetchPort(port: number, request: Request): Promise<Response> {
    this.#guard();
    const url = new URL(request.url);
    return fetch(new Request(`http://127.0.0.1:${port}${url.pathname}${url.search}`, request));
  }

  async exec(argv: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
    this.#guard();
    this.execLog.push([...argv]);
    const simulated = this.#simulateMockingbird(argv);
    if (simulated) return simulated;
    return new Promise((resolve, reject) => {
      // Canonical sandbox paths passed as whole arguments (`mkdir -p /workspace/x`) live in this environment's directories.
      const supervisorCommand = argv[0] === "node" && argv[1] === SUPERVISOR_PATH;
      const [cmd, ...args] = argv.map((a) => supervisorCommand && a.startsWith("--cwd=")
        ? `--cwd=${this.#map(a.slice("--cwd=".length))}`
        : this.#map(a));
      const child = spawn(cmd!, args, {
        cwd: options.cwd ? this.#map(options.cwd) : this.workspaceDir,
        env: { ...process.env, ...options.env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const max = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      const stdout = new CappedOutput(max);
      const stderr = new CappedOutput(max);
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", reject);
      child.on("close", (code) =>
        resolve({
          exitCode: code ?? 1,
          stdout: stdout.text(),
          stderr: stderr.text(),
          truncated: stdout.truncated || stderr.truncated,
        }),
      );
    });
  }

  supervisorEnv(): Record<string, string> {
    return { STARLING_WORKSPACE_DIR: this.workspaceDir, STARLING_STATE_DIR: this.stateDir };
  }

  #simulateMockingbird(argv: readonly string[]): ExecResult | null {
    if (argv[0] !== "node" || (argv[1] !== SUPERVISOR_PATH && argv[1] !== "/usr/local/bin/sandbox-supervisor.mjs") || argv[2] !== "mockingbird") return null;
    const flag = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
    const ok = (body: unknown): ExecResult => ({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, ...(body as object) }),
      stderr: "",
      truncated: false,
    });
    switch (argv[3]) {
      case "status":
        return ok({ running: this.mockingbird.running, ready: this.mockingbird.running });
      case "wait-idle":
        return ok({ idle: true });
      case "stop":
        this.mockingbird.running = false;
        return ok({ stopped: true });
      case "start":
        this.mockingbird.running = true;
        return ok({ status: "ready" });
      case "export":
        writeFileSync(this.#map(flag("out")!), this.mockingbird.archive ?? "{}");
        return ok({});
      case "import":
        this.mockingbird.archive = readFileSync(this.#map(flag("in")!), "utf8");
        return ok({ imported: true });
      default:
        return { exitCode: 1, stdout: "", stderr: '{"ok":false,"error":"unknown"}', truncated: false };
    }
  }
}
