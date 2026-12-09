import type { ComputeBackend } from "../domain/compute.ts";
import type { CheckpointManifest } from "../domain/checkpoint.ts";
import type { ObjectStorePort } from "../worker/storage.ts";

/**
 * The one canonical execution interface. Agents, previews and checkpoints only ever see this;
 * they are unaware of whether Cloudflare Sandboxes or an OpenSandbox machine executes them.
 *
 * Backends implement only `RawExecutionPort` (a handful of primitives). Process management and
 * durable state export/restore are implemented once, generically, on top of `exec`/files
 * (see `createExecutionPort`).
 */

export interface ExecOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  /** Bounded output: adapters truncate stdout/stderr beyond this many bytes (default 256 KiB). */
  readonly maxOutputBytes?: number;
}

export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

export interface EnvironmentSpec {
  /** Pinned runtime image reference (digest-pinned for user machines). */
  readonly image?: string;
  readonly cpu?: number;
  readonly memoryMiB?: number;
  readonly diskMiB?: number;
  /** Auto-expiry: bounds how long an orphaned environment can keep running if never destroyed. */
  readonly ttlMs: number;
  /**
   * The user this environment works for. Managed sandboxes pass it to the egress policy so the control
   * plane can inject that user's GitHub credential on the way out; it is never written into the sandbox.
   */
  readonly ownerUserId?: string;
  /** The thread that leased this environment (scopes repository write access to the thread's resources). */
  readonly threadId?: string;
}

export interface RawExecutionPort {
  readonly backend: ComputeBackend;
  /** Idempotent: ensure the physical environment exists and is running. */
  create(spec: EnvironmentSpec): Promise<void>;
  /** Idempotent: tear down the physical environment. Never touches durable state in R2. */
  destroy(): Promise<void>;
  isRunning(): Promise<boolean>;
  exec(argv: readonly string[], options?: ExecOptions): Promise<ExecResult>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, content: Uint8Array | string): Promise<void>;
  /** Forward one HTTP request or WebSocket upgrade to a port inside the environment. */
  fetchPort(port: number, request: Request): Promise<Response>;
}

export interface ProcessInfo {
  readonly name: string;
  readonly pid: number | null;
  readonly running: boolean;
  readonly command: string;
  readonly cwd: string;
  readonly port: number | null;
  readonly startedAtMs: number | null;
}

export interface StartProcessSpec {
  readonly name: string;
  readonly command: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly port?: number;
}

export interface ExportContext {
  readonly userId: string;
  readonly sandboxId: string;
  readonly generation: number;
  readonly store: ObjectStorePort;
  readonly now: () => number;
  /** Latest committed manifest, if any, to build an incremental checkpoint against. */
  readonly parent: { readonly key: string; readonly manifest: CheckpointManifest } | null;
}

export type ExportResult =
  | { readonly kind: "unchanged" }
  | {
      readonly kind: "written";
      readonly manifestKey: string;
      readonly manifest: CheckpointManifest;
      readonly uploadedBytes: number;
      readonly uploadedObjects: number;
    };

export interface RestoreReport {
  readonly filesRestored: number;
  readonly bytesRestored: number;
  readonly processesRestarted: number;
  readonly mockingbirdRestored: boolean;
  /** Dependency directories are reconstructible; the install step must run when this is true. */
  readonly needsDependencyInstall: boolean;
  /** Exact R2 object read count performed during restore, for metering. */
  readonly r2Reads?: number;
}

export interface ExecutionPort extends RawExecutionPort {
  startProcess(spec: StartProcessSpec): Promise<ProcessInfo>;
  stopProcess(name: string): Promise<void>;
  listProcesses(): Promise<ProcessInfo[]>;
  processLogs(name: string, tailLines?: number): Promise<string>;
  exportState(ctx: ExportContext): Promise<ExportResult>;
  restoreState(
    ctx: { readonly userId: string; readonly store: ObjectStorePort },
    manifestKey: string,
  ): Promise<RestoreReport>;
}

/** Thrown by adapters when the physical environment is gone (container exited, machine offline). */
export class ComputeUnavailableError extends Error {
  readonly code: "ENVIRONMENT_GONE" | "MACHINE_UNREACHABLE" | "UNAUTHORIZED" | "TIMEOUT";
  constructor(message: string, code: "ENVIRONMENT_GONE" | "MACHINE_UNREACHABLE" | "UNAUTHORIZED" | "TIMEOUT" = "ENVIRONMENT_GONE") {
    super(message);
    this.code = code;
    this.name = "ComputeUnavailableError";
  }
}
