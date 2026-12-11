import {
  checkpointBlobKey,
  parseCheckpointManifest,
  unreferencedLayers,
  type CheckpointManifest,
} from "../domain/checkpoint.ts";
import { LEASE_TTL_MS, type ExecutionTarget, type MachineAccess } from "../domain/compute.ts";
import type { LeaseGrant, ThreadToUserOp, ThreadToUserResult } from "../domain/ops.ts";
import { systemClock, type Clock } from "../domain/types.ts";
import { ComputeUnavailableError, type ExecutionPort } from "../compute/port.ts";
import type { ThreadStore } from "./thread-store.ts";
import type { ObjectStorePort } from "./storage.ts";

export class ComputeDeniedError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "ComputeDeniedError";
  }
}

/**
 * A fresh environment failed to start. Unlike a lost one this is not relocated: an immediate retry
 * fails the same way (seen: an agent spending 17 minutes re-provisioning a sandbox the host could not
 * start), so the failure is reported as final and repeated without retrying for a short while.
 */
export class SandboxStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxStartError";
  }
}

/** How long after a failed start further sandbox calls fail at once instead of starting another. */
export const START_FAILURE_COOLDOWN_MS = 60_000;

export interface SandboxSessionDeps {
  readonly userId: string;
  readonly threadId: string;
  readonly store: ThreadStore;
  readonly objects: ObjectStorePort;
  /** Durable, idempotent call to the User DO (enqueue → deliver → ack). */
  readonly callUser: (op: ThreadToUserOp) => Promise<ThreadToUserResult>;
  readonly connect: (target: ExecutionTarget, access: MachineAccess | null) => ExecutionPort;
  /** Resolve only this existing generation for cleanup; never acquire or renew a lease. */
  readonly resolveTarget: (sandboxId: string, generation: number) => Promise<Pick<LeaseGrant, "target" | "access"> | null>;
  readonly newId: (prefix: string) => string;
  readonly clock?: Clock;
  /** Surfaces recovery events (restore, relocation) in the thread's timeline. */
  readonly onEvent?: (event: { kind: "restored" | "recovered" | "checkpointed" | "released"; detail: string }) => void;
}

/**
 * The thread's handle on its logical sandbox.
 *
 * Nothing here runs until execution is actually required: `ensure()` is the ONLY place a lease is
 * acquired (and therefore the only place compute can be allocated), so threads that merely reason,
 * talk to GitHub or are browsed never cost a container.
 */
export class SandboxSession {
  readonly #d: SandboxSessionDeps;
  readonly #clock: Clock;
  #port: ExecutionPort | null = null;
  #grant: LeaseGrant | null = null;
  #latestManifest: { key: string; manifest: CheckpointManifest } | null = null;
  #lock: Promise<unknown> = Promise.resolve();
  #startFailure: { readonly cause: string; readonly atMs: number } | null = null;

  constructor(deps: SandboxSessionDeps) {
    this.#d = deps;
    this.#clock = deps.clock ?? systemClock;
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#lock.then(fn, fn);
    this.#lock = next.catch(() => undefined);
    return next;
  }

  /** True when a sandbox session exists (a lease may be held); never allocates anything. */
  hasSession(): boolean {
    return this.#d.store.getSandboxSession() !== null;
  }

  get sandboxId(): string | null {
    return this.#grant?.sandboxId ?? this.#d.store.getSandboxSession()?.sandboxId ?? null;
  }

  /** Run `fn` against live compute, lazily provisioning/restoring it and transparently relocating on loss. */
  async use<T>(fn: (port: ExecutionPort) => Promise<T>, options?: { mutates?: boolean }): Promise<T> {
    return this.#serial(async () => {
      this.#refuseWhileStartFailing();
      for (let attempt = 0; ; attempt++) {
        try {
          const port = await this.#ensure();
          const out = await fn(port);
          this.#d.store.touchSandboxSession({ dirty: options?.mutates !== false });
          return out;
        } catch (err) {
          if (!(err instanceof ComputeUnavailableError) || attempt >= 1 || err.code === "UNAUTHORIZED") throw err;
          await this.#relocate(err);
        }
      }
    });
  }

  async #ensure(): Promise<ExecutionPort> {
    const nowMs = this.#clock.now();
    const persisted = this.#d.store.getSandboxSession();
    if (this.#port && this.#grant && persisted && persisted.generation === this.#grant.generation) {
      if (persisted.leaseExpiresAtMs - nowMs < LEASE_TTL_MS / 2) await this.#renew();
      if (this.#port) return this.#port;
    }

    const grant = await this.#acquire();
    // Remember the lease before touching compute so a failure below can release (and fence) it.
    this.#grant = grant;
    const port = this.#d.connect(grant.target, grant.access);
    await this.#cleanFenced(grant);

    const sameGeneration = persisted?.generation === grant.generation;
    if (sameGeneration && (await port.isRunning().catch(() => false))) {
      // Reconnect after a Durable Object restart: the physical environment is still alive.
      this.#adopt(grant, port, persisted?.dirty ?? false);
      return port;
    }

    try {
      await port.create({ ttlMs: LEASE_TTL_MS * 2, ownerUserId: this.#d.userId, threadId: this.#d.threadId });
    } catch (err) {
      // An unreachable machine is relocated as before: the next lease falls back to another backend.
      if (err instanceof ComputeDeniedError) throw err;
      if (err instanceof ComputeUnavailableError && (err.code === "UNAUTHORIZED" || err.code === "MACHINE_UNREACHABLE")) throw err;
      throw await this.#startFailed(grant, port, err);
    }
    if (grant.checkpoint) {
      const manifestKey = grant.checkpoint.manifestKey;
      const report = await port.restoreState({ userId: this.#d.userId, store: this.#d.objects }, manifestKey);
      this.#latestManifest = await this.#loadManifest(manifestKey);
      await this.#d
        .callUser({
          kind: "report_infra_usage",
          opId: `restore:${grant.sandboxId}:${grant.generation}`,
          threadId: this.#d.threadId,
          sandboxId: grant.sandboxId,
          r2ClassBOps: (report.r2Reads ?? 1) + 1,
        })
        .catch(() => undefined);
      this.#d.onEvent?.({
        kind: "restored",
        detail: `Restored ${report.filesRestored} files${report.mockingbirdRestored ? " and emulator state" : ""}; restarted ${report.processesRestarted} process(es).`,
      });
    }
    this.#adopt(grant, port, false);
    return port;
  }

  #adopt(grant: LeaseGrant, port: ExecutionPort, dirty: boolean): void {
    this.#grant = grant;
    this.#port = port;
    this.#d.store.saveSandboxSession({
      sandboxId: grant.sandboxId,
      generation: grant.generation,
      leaseExpiresAtMs: grant.expiresAtMs,
      idleReleaseMs: grant.idleReleaseMs,
      dirty,
    });
  }

  async #acquire(): Promise<LeaseGrant> {
    const opId = `lease:${this.#d.threadId}:${this.#d.newId("acq")}`;
    let res: ThreadToUserResult;
    try {
      res = await this.#d.callUser({ kind: "acquire_lease", opId, threadId: this.#d.threadId });
    } catch {
      // Same opId on retry: the User DO replays the original decision instead of leasing twice.
      res = await this.#d.callUser({ kind: "acquire_lease", opId, threadId: this.#d.threadId });
    }
    if (res.status === "granted") return res;
    if (res.status === "denied") throw new ComputeDeniedError(res.code, res.message);
    throw new ComputeDeniedError("UNEXPECTED", "Unexpected lease response");
  }

  async #renew(): Promise<void> {
    const g = this.#grant!;
    const res = await this.#d.callUser({
      kind: "renew_lease",
      opId: `renew:${g.sandboxId}:${this.#d.newId("rn")}`,
      sandboxId: g.sandboxId,
      generation: g.generation,
    });
    if (res.status === "ok") {
      const expires = Number(res.value?.expiresAtMs ?? this.#clock.now() + LEASE_TTL_MS);
      this.#d.store.touchSandboxSession({ dirty: false, leaseExpiresAtMs: expires });
      this.#grant = { ...g, expiresAtMs: expires };
      return;
    }
    if (
      res.status === "denied" &&
      (res.code === "PREFERENCE_CHANGED" || res.code === "MONTHLY_BUDGET_EXCEEDED") &&
      this.#port
    ) {
      // The user no longer allows this backend (or budget is exhausted): save the workspace and give compute back.
      const port = this.#port;
      await this.#checkpointWith(port, g).catch(() => undefined);
      await port.destroy().catch(() => undefined);
      await this.#d
        .callUser({ kind: "release_lease", opId: `release:${g.sandboxId}:${g.generation}:moved`, sandboxId: g.sandboxId, generation: g.generation, reason: "completed" })
        .catch(() => undefined);
      this.#port = null;
      this.#grant = null;
      this.#d.store.clearSandboxSession();
      if (res.code === "MONTHLY_BUDGET_EXCEEDED") {
        throw new ComputeDeniedError(res.code, res.message);
      }
      return;
    }
    // Fenced out (stale generation / lease no longer active): drop everything and re-acquire.
    this.#port = null;
    this.#grant = null;
    this.#d.store.clearSandboxSession();
  }

  async #cleanFenced(grant: LeaseGrant): Promise<void> {
    for (const f of grant.fencedEnvironments) {
      try {
        await this.#d.connect(f.target, f.access).destroy();
        await this.#d.callUser({
          kind: "ack_fenced_environment",
          opId: `ackfence:${grant.sandboxId}:${f.generation}`,
          sandboxId: grant.sandboxId,
          generation: f.generation,
        });
      } catch {
        // Unreachable environments stay recorded; their TTL bounds how long they can run.
      }
    }
  }

  #refuseWhileStartFailing(): void {
    const failure = this.#startFailure;
    if (!failure) return;
    const sinceMs = this.#clock.now() - failure.atMs;
    if (sinceMs >= START_FAILURE_COOLDOWN_MS) {
      this.#startFailure = null;
      return;
    }
    throw new SandboxStartError(
      `The sandbox failed to start ${Math.round(sinceMs / 1000)}s ago (${failure.cause}) and is not retried for another ` +
        `${Math.ceil((START_FAILURE_COOLDOWN_MS - sinceMs) / 1000)}s. Retrying will not help: tell the user the sandbox is unavailable.`,
    );
  }

  /** A new environment would not start: give the lease back, remember why, and say so plainly. */
  async #startFailed(grant: LeaseGrant, port: ExecutionPort, err: unknown): Promise<SandboxStartError> {
    const cause = err instanceof Error ? err.message : String(err);
    await port.destroy().catch(() => undefined);
    this.#port = null;
    this.#grant = null;
    await this.#d
      .callUser({
        kind: "release_lease",
        opId: `release:${grant.sandboxId}:${grant.generation}:start-failed`,
        sandboxId: grant.sandboxId,
        generation: grant.generation,
        reason: "completed",
      })
      .catch(() => undefined);
    this.#d.store.clearSandboxSession();
    this.#startFailure = { cause, atMs: this.#clock.now() };
    return new SandboxStartError(
      `The sandbox could not start: ${cause}. This is an infrastructure problem that commands cannot fix; ` +
        `do not retry, tell the user the sandbox is unavailable.`,
    );
  }

  /** The physical environment is gone or unreachable: release the lease and start over from the last checkpoint. */
  async #relocate(err: ComputeUnavailableError): Promise<void> {
    const g = this.#grant;
    this.#port = null;
    this.#grant = null;
    if (g) {
      await this.#d.callUser({
        kind: "release_lease",
        opId: `release:${g.sandboxId}:${g.generation}:lost`,
        sandboxId: g.sandboxId,
        generation: g.generation,
        reason: err.code === "MACHINE_UNREACHABLE" ? "unreachable" : "completed",
      }).catch(() => undefined);
    }
    this.#d.store.clearSandboxSession();
    this.#d.onEvent?.({ kind: "recovered", detail: `Execution environment was lost (${err.code}); relocating from the last checkpoint.` });
  }

  async #loadManifest(key: string): Promise<{ key: string; manifest: CheckpointManifest } | null> {
    const obj = await this.#d.objects.get(key);
    if (!obj) return null;
    return { key, manifest: parseCheckpointManifest(await obj.text()) };
  }

  /** Persist durable state to R2 and commit it under the current fencing generation. */
  checkpointIfDirty(): Promise<"clean" | "unchanged" | "committed" | "fenced"> {
    return this.#serial(() => this.#checkpoint());
  }

  async #checkpoint(): Promise<"clean" | "unchanged" | "committed" | "fenced"> {
    const session = this.#d.store.getSandboxSession();
    if (!session || !session.dirty) return "clean";
    const port = await this.#ensure();
    return this.#checkpointWith(port, this.#grant!);
  }

  async #checkpointWith(port: ExecutionPort, g: LeaseGrant): Promise<"clean" | "unchanged" | "committed" | "fenced"> {
    const parent = this.#latestManifest ?? (g.checkpoint ? await this.#loadManifest(g.checkpoint.manifestKey) : null);
    const out = await port.exportState({
      userId: this.#d.userId,
      sandboxId: g.sandboxId,
      generation: g.generation,
      store: this.#d.objects,
      now: () => this.#clock.now(),
      parent,
    });
    if (out.kind === "unchanged") {
      this.#d.store.markSandboxClean();
      return "unchanged";
    }
    const res = await this.#d.callUser({
      kind: "commit_checkpoint",
      opId: `ckpt:${g.sandboxId}:${out.manifest.generation}:${out.manifest.seq}`,
      sandboxId: g.sandboxId,
      generation: g.generation,
      seq: out.manifest.seq,
      manifestKey: out.manifestKey,
      sizeBytes: out.manifest.totals.bytes,
      arch: out.manifest.runtime.arch,
      uploadedBytes: out.uploadedBytes,
      uploadedObjects: out.uploadedObjects,
    });
    if (res.status === "denied") {
      // A newer generation owns this sandbox: this holder is a zombie and must stop.
      this.forget();
      return "fenced";
    }
    this.#latestManifest = { key: out.manifestKey, manifest: out.manifest };
    this.#d.store.markSandboxClean();
    this.#d.onEvent?.({ kind: "checkpointed", detail: `Checkpoint #${out.manifest.seq} (${out.manifest.totals.fileCount} files).` });
    const prune = (res.status === "ok" ? (res.value?.pruneManifestKeys as string[] | undefined) : undefined) ?? [];
    await this.#gc(prune, out.manifestKey).catch(() => undefined);
    return "committed";
  }

  async #gc(pruneKeys: readonly string[], retainedKey: string): Promise<void> {
    if (pruneKeys.length === 0) return;
    let reads = 0;
    const retained = await this.#loadManifest(retainedKey);
    if (retained) reads += 1;
    const candidates: CheckpointManifest[] = [];
    for (const k of pruneKeys) {
      reads += 1;
      const m = await this.#loadManifest(k).catch(() => null);
      if (m) candidates.push(m.manifest);
    }
    const retainedManifests = retained ? [retained.manifest] : [];
    // Layers referenced by older-but-retained checkpoints are protected by walking the parent chain.
    let cursor = retained?.manifest.parentKey ?? null;
    for (let i = 0; cursor && i < 8; i++) {
      reads += 1;
      const parent = await this.#loadManifest(cursor).catch(() => null);
      if (!parent) break;
      retainedManifests.push(parent.manifest);
      cursor = parent.manifest.parentKey;
    }
    const dead = unreferencedLayers(retainedManifests, candidates);
    const deadSet = new Set(dead);
    let deletedBytes = 0;
    const seenDeleted = new Set<string>();
    for (const c of candidates) {
      for (const layer of c.layers) {
        if (deadSet.has(layer.sha256) && !seenDeleted.has(layer.sha256)) {
          seenDeleted.add(layer.sha256);
          deletedBytes += layer.size;
        }
      }
      if (c.mockingbird && deadSet.has(c.mockingbird.sha256) && !seenDeleted.has(c.mockingbird.sha256)) {
        seenDeleted.add(c.mockingbird.sha256);
        deletedBytes += c.mockingbird.size;
      }
    }
    await this.#d.objects.delete([...pruneKeys, ...dead.map((sha) => checkpointBlobKey(this.#d.userId, sha))]);
    await this.#d
      .callUser({
        kind: "report_infra_usage",
        opId: `gc:${this.sandboxId ?? "sbx"}:${retainedKey}`,
        threadId: this.#d.threadId,
        sandboxId: this.sandboxId ?? undefined,
        r2ClassBOps: reads,
        r2StorageBytesDelta: deletedBytes > 0 ? -deletedBytes : undefined,
      })
      .catch(() => undefined);
  }

  /**
   * Checkpoint then give the compute back. If the checkpoint cannot be taken the environment is
   * left running (its lease and TTL bound the cost) so uncheckpointed work is never destroyed.
   */
  release(reason: "idle" | "completed"): Promise<boolean> {
    return this.#serial(async () => {
      const session = this.#d.store.getSandboxSession();
      if (!session) return true;
      try {
        if ((await this.#checkpoint()) === "fenced") return true;
        const g = this.#grant ?? session;
        if (this.#port) {
          await this.#port.destroy();
        } else {
          // A clean checkpoint survives hibernation; the in-memory port/grant do not.
          // Reconnect for destruction without #ensure(), which could allocate fresh compute.
          const existing = await this.#d.resolveTarget(g.sandboxId, g.generation);
          if (existing) await this.#d.connect(existing.target, existing.access).destroy();
        }
        await this.#d.callUser({
          kind: "release_lease",
          opId: `release:${g.sandboxId}:${g.generation}`,
          sandboxId: g.sandboxId,
          generation: g.generation,
          reason,
        });
        this.forget();
        this.#d.onEvent?.({ kind: "released", detail: "Compute released after checkpoint." });
        return true;
      } catch {
        this.#d.store.recordReleaseFailure();
        return false;
      }
    });
  }

  /** Drop in-memory handles after a fence notification from the User DO (lease revoked elsewhere). */
  forget(): void {
    this.#port = null;
    this.#grant = null;
    this.#d.store.clearSandboxSession();
  }
}
