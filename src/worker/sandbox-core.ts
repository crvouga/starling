import {
  buildRecoveryReport,
  canUsePlatformSnapshot,
  createInitialSandboxSnapshot,
  ORDERED_CHECKPOINT_STEPS,
  shouldIdleSleep,
  transitionSandboxState,
  type CheckpointManifest,
  type SandboxLifecycleSnapshot,
} from "../domain/sandbox.ts";
import { assertTenantOwnsResource, tenantR2Key } from "../domain/security.ts";
import {
  createRandomIdGenerator,
  systemClock,
  type Clock,
  type IdGenerator,
} from "../domain/types.ts";
import type { ObjectStorePort, SqlStoragePort } from "./storage.ts";

export interface SandboxRuntimePort {
  isRunning(): boolean;
  start(options: { platformSnapshotId?: string | null; inactivityTimeoutMs: number }): Promise<void>;
  destroy(): Promise<void>;
  exec(
    argv: readonly string[],
    options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  createDirectoryBackup?(dir: string): Promise<{ id: string; sizeBytes: number }>;
  restoreDirectoryBackup?(backupId: string, dir: string): Promise<void>;
  snapshotContainer?(): Promise<{ id: string; expiresAtMs: number; sizeBytes: number } | null>;
  exportMockingbirdArchive?(): Promise<string | null>;
  importMockingbirdArchive?(archiveJson: string): Promise<void>;
  quiesceMockingbird?(): Promise<void>;
  readAgentSessionState?(): Promise<string | null>;
  writeAgentSessionState?(stateJson: string): Promise<void>;
  readStartupConfig?(): Promise<string | null>;
  writeStartupConfig?(configJson: string): Promise<void>;
  readGitBundleAndPatch?(): Promise<{ gitBundle: string | null; patch: string | null; dirtyFilesCount: number }>;
  restoreGitBundleAndPatch?(gitBundle: string | null, patch: string | null): Promise<void>;
}

export interface MutationLease {
  readonly leaseId: string;
  readonly holderSessionId: string;
  readonly acquiredAtMs: number;
  readonly expiresAtMs: number;
}

const DEFAULT_CHECKPOINT_RETENTION_MS = 14 * 24 * 60 * 60 * 1_000;

/**
 * Authoritative disposable-compute coordinator backing `SandboxDO`.
 * - Enforces the 7-state lifecycle (`uninitialized`, `restoring`, `ready`, `running`, `checkpointing`, `sleeping`, `failed`).
 * - Executes the strict 8-step checkpoint-before-sleep protocol into tenant-scoped R2 storage.
 * - Never relies on expiring platform snapshots as the sole durable copy.
 * - Detects unexpected container termination and restores from verified R2 checkpoints with an explicit recovery report.
 * - Coordinates concurrent mutations across sessions via explicit durable leases.
 */
export class SandboxCore {
  readonly #sql: SqlStoragePort;
  readonly #r2: ObjectStorePort;
  readonly #runtime: SandboxRuntimePort;
  readonly #clock: Clock;
  readonly #ids: IdGenerator;
  readonly #onScheduleAlarm?: (atMs: number) => void | Promise<void>;

  constructor(params: {
    sql: SqlStoragePort;
    r2: ObjectStorePort;
    runtime: SandboxRuntimePort;
    clock?: Clock;
    ids?: IdGenerator;
    onScheduleAlarm?: (atMs: number) => void | Promise<void>;
  }) {
    this.#sql = params.sql;
    this.#r2 = params.r2;
    this.#runtime = params.runtime;
    this.#clock = params.clock ?? systemClock;
    this.#ids = params.ids ?? createRandomIdGenerator();
    this.#onScheduleAlarm = params.onScheduleAlarm;
    this.#initSchema();
  }

  #initSchema(): void {
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS sandbox_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        sandbox_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        inactivity_timeout_ms INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        manifest_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mutation_lease (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        lease_json TEXT
      );
    `);
  }

  initialize(params: {
    sandboxId: string;
    ownerUserId: string;
    inactivityTimeoutMs?: number;
  }): SandboxLifecycleSnapshot {
    const existing = this.#loadMeta();
    if (existing) {
      assertTenantOwnsResource(params.ownerUserId, existing.owner_user_id, "sandbox");
      return JSON.parse(existing.snapshot_json) as SandboxLifecycleSnapshot;
    }
    const snap = createInitialSandboxSnapshot(params.sandboxId, this.#clock.now());
    this.#sql.exec(
      "INSERT INTO sandbox_meta (id, sandbox_id, owner_user_id, inactivity_timeout_ms, snapshot_json) VALUES (1, ?, ?, ?, ?)",
      params.sandboxId,
      params.ownerUserId,
      params.inactivityTimeoutMs ?? 10 * 60 * 1_000,
      JSON.stringify(snap),
    );
    return snap;
  }

  getSnapshot(actorUserId: string): SandboxLifecycleSnapshot {
    const meta = this.#requireMeta(actorUserId);
    const persisted = JSON.parse(meta.snapshot_json) as SandboxLifecycleSnapshot;

    // Detect unexpected container termination on inspection/reconciliation.
    if (
      (persisted.state === "ready" || persisted.state === "running") &&
      !this.#runtime.isRunning()
    ) {
      const terminated = this.#applyTransition(persisted, {
        type: "UNEXPECTED_TERMINATION",
        atMs: this.#clock.now(),
        reason: "Container terminated unexpectedly outside checkpoint flow",
      });
      return terminated;
    }
    return persisted;
  }

  async ensureReady(actorUserId: string): Promise<SandboxLifecycleSnapshot> {
    const meta = this.#requireMeta(actorUserId);
    let current = this.getSnapshot(actorUserId);
    if (current.state === "ready" || current.state === "running") {
      return current;
    }

    const wasUnexpectedFailure = current.state === "failed";
    const nowMs = this.#clock.now();
    current = this.#applyTransition(current, { type: "START_RESTORE", atMs: nowMs });

    try {
      const checkpoint = current.lastCheckpoint;
      const usePlatformSnap = canUsePlatformSnapshot(checkpoint, nowMs);
      const expiredPlatformSnap =
        checkpoint !== null &&
        checkpoint.platformSnapshotId !== null &&
        !usePlatformSnap;

      await this.#runtime.start({
        platformSnapshotId: usePlatformSnap ? checkpoint?.platformSnapshotId : null,
        inactivityTimeoutMs: meta.inactivity_timeout_ms,
      });

      // Always verify & restore durable R2 state when platform snapshot is unavailable or expired.
      if (checkpoint !== null && !usePlatformSnap) {
        if (checkpoint.directoryBackupId && this.#runtime.restoreDirectoryBackup) {
          await this.#runtime.restoreDirectoryBackup(checkpoint.directoryBackupId, "/workspace");
        }
        if (
          (checkpoint.gitBundleKey || checkpoint.uncommittedPatchKey) &&
          this.#runtime.restoreGitBundleAndPatch
        ) {
          const bundleObj = checkpoint.gitBundleKey
            ? await this.#r2.get(checkpoint.gitBundleKey)
            : null;
          const patchObj = checkpoint.uncommittedPatchKey
            ? await this.#r2.get(checkpoint.uncommittedPatchKey)
            : null;
          await this.#runtime.restoreGitBundleAndPatch(
            bundleObj ? await bundleObj.text() : null,
            patchObj ? await patchObj.text() : null,
          );
        }
        if (checkpoint.agentSessionStateKey && this.#runtime.writeAgentSessionState) {
          const stateObj = await this.#r2.get(checkpoint.agentSessionStateKey);
          if (stateObj) await this.#runtime.writeAgentSessionState(await stateObj.text());
        }
        if (checkpoint.mockingbirdArchiveKey && this.#runtime.importMockingbirdArchive) {
          const mbObj = await this.#r2.get(checkpoint.mockingbirdArchiveKey);
          if (mbObj) await this.#runtime.importMockingbirdArchive(await mbObj.text());
        }
        if (checkpoint.startupConfigKey && this.#runtime.writeStartupConfig) {
          const cfgObj = await this.#r2.get(checkpoint.startupConfigKey);
          if (cfgObj) await this.#runtime.writeStartupConfig(await cfgObj.text());
        }
      }

      if (wasUnexpectedFailure || expiredPlatformSnap) {
        const report = buildRecoveryReport(
          current,
          this.#clock.now(),
          wasUnexpectedFailure ? "unexpected_termination" : "platform_snapshot_expired",
        );
        current = this.#applyTransition(current, {
          type: "MARK_RECOVERED",
          atMs: this.#clock.now(),
          report,
        });
      } else {
        current = this.#applyTransition(current, {
          type: "RESTORE_SUCCEEDED",
          atMs: this.#clock.now(),
        });
      }

      void this.#onScheduleAlarm?.(this.#clock.now() + meta.inactivity_timeout_ms);
      return current;
    } catch (err) {
      current = this.#applyTransition(current, {
        type: "RESTORE_FAILED",
        atMs: this.#clock.now(),
        reason: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  acquireMutationLease(params: {
    actorUserId: string;
    sessionId: string;
    ttlMs?: number;
  }): { acquired: true; lease: MutationLease } | { acquired: false; heldBy: string } {
    this.#requireMeta(params.actorUserId);
    const nowMs = this.#clock.now();
    const current = this.#loadLease();
    if (current && current.expiresAtMs > nowMs && current.holderSessionId !== params.sessionId) {
      return { acquired: false, heldBy: current.holderSessionId };
    }
    const lease: MutationLease = {
      leaseId: this.#ids.next("lease"),
      holderSessionId: params.sessionId,
      acquiredAtMs: nowMs,
      expiresAtMs: nowMs + (params.ttlMs ?? 60_000),
    };
    this.#sql.exec(
      "INSERT INTO mutation_lease (id, lease_json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET lease_json = excluded.lease_json",
      JSON.stringify(lease),
    );
    return { acquired: true, lease };
  }

  releaseMutationLease(actorUserId: string, sessionId: string): void {
    this.#requireMeta(actorUserId);
    const current = this.#loadLease();
    if (current && current.holderSessionId === sessionId) {
      this.#sql.exec("DELETE FROM mutation_lease WHERE id = 1");
    }
  }

  beginAgentRun(actorUserId: string): SandboxLifecycleSnapshot {
    const current = this.getSnapshot(actorUserId);
    return this.#applyTransition(current, { type: "BEGIN_RUN", atMs: this.#clock.now() });
  }

  endAgentRun(actorUserId: string): SandboxLifecycleSnapshot {
    const meta = this.#requireMeta(actorUserId);
    const current = this.getSnapshot(actorUserId);
    const next = this.#applyTransition(current, { type: "END_RUN", atMs: this.#clock.now() });
    void this.#onScheduleAlarm?.(this.#clock.now() + meta.inactivity_timeout_ms);
    return next;
  }

  /**
   * Executes the strict 8-step safe checkpoint-before-sleep protocol (Section 6):
   * 1. Stop accepting new mutations (`fence_mutations`)
   * 2. Establish a consistent checkpoint boundary (`establish_boundary`)
   * 3. Persist repository and uncommitted file state (`persist_repository`)
   * 4. Persist resumable agent session state (`persist_agent_session`)
   * 5. Export Mockingbird state (`export_mockingbird`)
   * 6. Persist application startup configuration (`persist_startup_config`)
   * 7. Verify the checkpoint (`verify_checkpoint`)
   * 8. Stop compute (`stop_compute`)
   */
  async checkpointAndSleep(
    actorUserId: string,
    options?: { force?: boolean; retentionMs?: number },
  ): Promise<{ snapshot: SandboxLifecycleSnapshot; manifest: CheckpointManifest }> {
    const meta = this.#requireMeta(actorUserId);
    let current = this.getSnapshot(actorUserId);

    // Step 1: fence_mutations
    current = this.#applyTransition(current, {
      type: "BEGIN_CHECKPOINT",
      atMs: this.#clock.now(),
      force: options?.force,
    });

    const checkpointId = this.#ids.next("chk");
    let totalSize = 0;
    const uploadedKeys: string[] = [];

    try {
      // Step 2: establish_boundary
      current = this.#applyTransition(current, {
        type: "CHECKPOINT_STEP",
        atMs: this.#clock.now(),
        step: ORDERED_CHECKPOINT_STEPS[1]!,
      });
      if (this.#runtime.quiesceMockingbird) {
        await this.#runtime.quiesceMockingbird();
      }

      // Step 3: persist_repository
      current = this.#applyTransition(current, {
        type: "CHECKPOINT_STEP",
        atMs: this.#clock.now(),
        step: ORDERED_CHECKPOINT_STEPS[2]!,
      });
      let gitBundleKey: string | null = null;
      let uncommittedPatchKey: string | null = null;
      let dirtyFilesCount = 0;
      let directoryBackupId: string | null = null;

      if (this.#runtime.readGitBundleAndPatch) {
        const git = await this.#runtime.readGitBundleAndPatch();
        dirtyFilesCount = git.dirtyFilesCount;
        if (git.gitBundle) {
          gitBundleKey = tenantR2Key(meta.owner_user_id, "checkpoints", meta.sandbox_id, checkpointId, "repo.bundle");
          const put = await this.#r2.put(gitBundleKey, git.gitBundle);
          totalSize += put.size;
          uploadedKeys.push(gitBundleKey);
        }
        if (git.patch) {
          uncommittedPatchKey = tenantR2Key(meta.owner_user_id, "checkpoints", meta.sandbox_id, checkpointId, "uncommitted.patch");
          const put = await this.#r2.put(uncommittedPatchKey, git.patch);
          totalSize += put.size;
          uploadedKeys.push(uncommittedPatchKey);
        }
      }
      if (this.#runtime.createDirectoryBackup) {
        const backup = await this.#runtime.createDirectoryBackup("/workspace");
        directoryBackupId = backup.id;
        totalSize += backup.sizeBytes;
      }

      // Step 4: persist_agent_session
      current = this.#applyTransition(current, {
        type: "CHECKPOINT_STEP",
        atMs: this.#clock.now(),
        step: ORDERED_CHECKPOINT_STEPS[3]!,
      });
      let agentSessionStateKey: string | null = null;
      if (this.#runtime.readAgentSessionState) {
        const stateJson = await this.#runtime.readAgentSessionState();
        if (stateJson) {
          agentSessionStateKey = tenantR2Key(meta.owner_user_id, "checkpoints", meta.sandbox_id, checkpointId, "agent-session.json");
          const put = await this.#r2.put(agentSessionStateKey, stateJson);
          totalSize += put.size;
          uploadedKeys.push(agentSessionStateKey);
        }
      }

      // Step 5: export_mockingbird
      current = this.#applyTransition(current, {
        type: "CHECKPOINT_STEP",
        atMs: this.#clock.now(),
        step: ORDERED_CHECKPOINT_STEPS[4]!,
      });
      let mockingbirdArchiveKey: string | null = null;
      if (this.#runtime.exportMockingbirdArchive) {
        const mbArchive = await this.#runtime.exportMockingbirdArchive();
        if (mbArchive) {
          mockingbirdArchiveKey = tenantR2Key(meta.owner_user_id, "checkpoints", meta.sandbox_id, checkpointId, "mockingbird.json");
          const put = await this.#r2.put(mockingbirdArchiveKey, mbArchive);
          totalSize += put.size;
          uploadedKeys.push(mockingbirdArchiveKey);
        }
      }

      // Step 6: persist_startup_config
      current = this.#applyTransition(current, {
        type: "CHECKPOINT_STEP",
        atMs: this.#clock.now(),
        step: ORDERED_CHECKPOINT_STEPS[5]!,
      });
      let startupConfigKey: string | null = null;
      if (this.#runtime.readStartupConfig) {
        const cfgJson = await this.#runtime.readStartupConfig();
        if (cfgJson) {
          startupConfigKey = tenantR2Key(meta.owner_user_id, "checkpoints", meta.sandbox_id, checkpointId, "startup-config.json");
          const put = await this.#r2.put(startupConfigKey, cfgJson);
          totalSize += put.size;
          uploadedKeys.push(startupConfigKey);
        }
      }

      // Step 7: verify_checkpoint
      current = this.#applyTransition(current, {
        type: "CHECKPOINT_STEP",
        atMs: this.#clock.now(),
        step: ORDERED_CHECKPOINT_STEPS[6]!,
      });
      for (const key of uploadedKeys) {
        const head = await this.#r2.head(key);
        if (!head) {
          throw new Error(`Checkpoint verification failed: missing R2 object '${key}'`);
        }
      }

      const platformSnap = this.#runtime.snapshotContainer
        ? await this.#runtime.snapshotContainer().catch(() => null)
        : null;

      const createdAtMs = this.#clock.now();
      const digestInput = JSON.stringify({
        checkpointId,
        uploadedKeys,
        directoryBackupId,
        totalSize,
      });
      const digestBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(digestInput));
      const sha256 = Array.from(new Uint8Array(digestBuf), (b) => b.toString(16).padStart(2, "0")).join("");

      const manifest: CheckpointManifest = {
        id: checkpointId,
        sandboxId: meta.sandbox_id,
        tenantId: meta.owner_user_id,
        createdAtMs,
        verifiedAtMs: createdAtMs,
        expiresAtMs: createdAtMs + (options?.retentionMs ?? DEFAULT_CHECKPOINT_RETENTION_MS),
        gitBundleKey,
        uncommittedPatchKey,
        directoryBackupId,
        agentSessionStateKey,
        mockingbirdArchiveKey,
        startupConfigKey,
        platformSnapshotId: platformSnap?.id ?? null,
        platformSnapshotExpiresAtMs: platformSnap?.expiresAtMs ?? null,
        sha256,
        sizeBytes: totalSize,
        dirtyFilesCount,
      };

      const manifestKey = tenantR2Key(
        meta.owner_user_id,
        "checkpoints",
        meta.sandbox_id,
        checkpointId,
        "manifest.json",
      );
      await this.#r2.put(manifestKey, JSON.stringify(manifest));
      const manifestHead = await this.#r2.head(manifestKey);
      if (!manifestHead) {
        throw new Error("Checkpoint manifest verification failed in R2");
      }

      this.#sql.exec(
        "INSERT INTO checkpoints (id, created_at_ms, expires_at_ms, manifest_json) VALUES (?, ?, ?, ?)",
        manifest.id,
        manifest.createdAtMs,
        manifest.expiresAtMs,
        JSON.stringify(manifest),
      );

      // Step 8: stop_compute
      current = this.#applyTransition(current, {
        type: "CHECKPOINT_STEP",
        atMs: this.#clock.now(),
        step: ORDERED_CHECKPOINT_STEPS[7]!,
      });
      await this.#runtime.destroy();

      current = this.#applyTransition(current, {
        type: "CHECKPOINT_VERIFIED_AND_STOPPED",
        atMs: this.#clock.now(),
        manifest,
      });

      return { snapshot: current, manifest };
    } catch (err) {
      // Do NOT destroy compute on checkpoint failure — surface failure explicitly and preserve work.
      this.#applyTransition(current, {
        type: "CHECKPOINT_FAILED",
        atMs: this.#clock.now(),
        reason: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  listCheckpoints(actorUserId: string): CheckpointManifest[] {
    this.#requireMeta(actorUserId);
    return this.#sql
      .exec<{ manifest_json: string }>(
        "SELECT manifest_json FROM checkpoints ORDER BY created_at_ms DESC",
      )
      .toArray()
      .map((r) => JSON.parse(r.manifest_json) as CheckpointManifest);
  }

  /**
   * Alarm handler:
   * - Sleeps idle sandboxes cleanly via 8-step checkpoint (NEVER interrupts active agent runs!).
   * - Garbage-collects expired checkpoints in R2 while retaining the latest verified checkpoint.
   */
  async onAlarm(actorUserId: string): Promise<{ slept: boolean; gcCount: number }> {
    const meta = this.#requireMeta(actorUserId);
    const current = this.getSnapshot(actorUserId);
    const nowMs = this.#clock.now();
    let slept = false;

    if (shouldIdleSleep(current, meta.inactivity_timeout_ms, nowMs)) {
      await this.checkpointAndSleep(actorUserId);
      slept = true;
    }

    const gcCount = await this.garbageCollectExpiredCheckpoints(actorUserId);
    return { slept, gcCount };
  }

  async garbageCollectExpiredCheckpoints(actorUserId: string): Promise<number> {
    this.#requireMeta(actorUserId);
    const current = this.getSnapshot(actorUserId);
    const latestId = current.lastCheckpoint?.id ?? null;
    const nowMs = this.#clock.now();
    const expired = this.#sql
      .exec<{ id: string; manifest_json: string }>(
        "SELECT id, manifest_json FROM checkpoints WHERE expires_at_ms <= ?",
        nowMs,
      )
      .toArray();

    let deleted = 0;
    for (const row of expired) {
      if (row.id === latestId) continue; // Always keep the latest verified durable copy.
      const manifest = JSON.parse(row.manifest_json) as CheckpointManifest;
      const keys = [
        manifest.gitBundleKey,
        manifest.uncommittedPatchKey,
        manifest.agentSessionStateKey,
        manifest.mockingbirdArchiveKey,
        manifest.startupConfigKey,
        tenantR2Key(manifest.tenantId, "checkpoints", manifest.sandboxId, manifest.id, "manifest.json"),
      ].filter((k): k is string => k !== null);
      if (keys.length > 0) await this.#r2.delete(keys);
      this.#sql.exec("DELETE FROM checkpoints WHERE id = ?", row.id);
      deleted += 1;
    }
    return deleted;
  }

  #applyTransition(
    current: SandboxLifecycleSnapshot,
    event: Parameters<typeof transitionSandboxState>[1],
  ): SandboxLifecycleSnapshot {
    const res = transitionSandboxState(current, event);
    if (!res.ok) {
      throw new Error(`${res.code}: ${res.message}`);
    }
    this.#sql.exec(
      "UPDATE sandbox_meta SET snapshot_json = ? WHERE id = 1",
      JSON.stringify(res.next),
    );
    return res.next;
  }

  #loadMeta() {
    const rows = this.#sql
      .exec<{
        sandbox_id: string;
        owner_user_id: string;
        inactivity_timeout_ms: number;
        snapshot_json: string;
      }>("SELECT sandbox_id, owner_user_id, inactivity_timeout_ms, snapshot_json FROM sandbox_meta WHERE id = 1")
      .toArray();
    return rows[0] ?? null;
  }

  #requireMeta(actorUserId: string) {
    const meta = this.#loadMeta();
    if (!meta) throw new Error("Sandbox not initialized");
    assertTenantOwnsResource(actorUserId, meta.owner_user_id, `sandbox ${meta.sandbox_id}`);
    return meta;
  }

  #loadLease(): MutationLease | null {
    const rows = this.#sql
      .exec<{ lease_json: string | null }>("SELECT lease_json FROM mutation_lease WHERE id = 1")
      .toArray();
    if (rows.length === 0 || !rows[0]!.lease_json) return null;
    return JSON.parse(rows[0]!.lease_json) as MutationLease;
  }
}
