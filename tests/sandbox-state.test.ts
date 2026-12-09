import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  buildRecoveryReport,
  canUsePlatformSnapshot,
  createInitialSandboxSnapshot,
  ORDERED_CHECKPOINT_STEPS,
  shouldIdleSleep,
  transitionSandboxState,
  type CheckpointManifest,
  type SandboxState,
} from "../src/domain/sandbox.ts";
import { AuthorizationError } from "../src/domain/security.ts";
import { createDeterministicIdGenerator, type Clock } from "../src/domain/types.ts";
import { SandboxCore, type SandboxRuntimePort } from "../src/worker/sandbox-core.ts";
import {
  InMemoryObjectStore,
  type ObjectStorePort,
  type SqlCursor,
  type SqlStoragePort,
} from "../src/worker/storage.ts";

function createSqlitePort(db: DatabaseSync): SqlStoragePort {
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T> {
      const trimmed = query.trim();
      const nonEmptyStatements = trimmed
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      if (bindings.length === 0 && nonEmptyStatements.length > 1) {
        db.exec(trimmed);
        return {
          toArray: () => [],
          one: () => {
            throw new Error("DDL query returned no rows");
          },
        };
      }
      const stmt = db.prepare(trimmed);
      const normalized = bindings.map((b) => (b === undefined ? null : b) as SQLInputValue);
      const rows = stmt.all(...normalized) as T[];
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length === 0) throw new Error("Expected at least one row");
          return rows[0]!;
        },
      };
    },
  };
}

class FakeClock implements Clock {
  #now: number;
  constructor(initialMs = 1_700_000_000_000) {
    this.#now = initialMs;
  }
  now(): number {
    return this.#now;
  }
  advance(ms: number): number {
    this.#now += ms;
    return this.#now;
  }
}

interface TraceRuntimeOptions {
  clock: FakeClock;
  platformSnapshotTtlMs?: number | null;
  trace?: string[];
}

class FakeSandboxRuntime implements SandboxRuntimePort {
  running = false;
  destroyCount = 0;
  startCalls: Array<{ platformSnapshotId?: string | null; inactivityTimeoutMs: number }> = [];
  restored: {
    gitBundle: string | null;
    patch: string | null;
    agentSessionState: string | null;
    mockingbirdArchive: string | null;
    startupConfig: string | null;
    directoryBackupId: string | null;
  } = {
    gitBundle: null,
    patch: null,
    agentSessionState: null,
    mockingbirdArchive: null,
    startupConfig: null,
    directoryBackupId: null,
  };

  readonly trace: string[];
  readonly #clock: FakeClock;
  platformSnapshotTtlMs: number | null;
  gitBundlePayload = "GIT-BUNDLE-DATA-v1";
  patchPayload = "diff --git a/app.ts b/app.ts\n+console.log('hello');\n";
  dirtyFilesCount = 2;
  agentSessionPayload = JSON.stringify({ codexThreadId: "codex_thr_1", turn: 3 });
  mockingbirdPayload = JSON.stringify({ fleet: "commerce", services: ["stripe", "resend"] });
  startupConfigPayload = JSON.stringify({ devCommand: "npm run dev", port: 3000 });

  constructor(options: TraceRuntimeOptions) {
    this.#clock = options.clock;
    this.platformSnapshotTtlMs = options.platformSnapshotTtlMs ?? null;
    this.trace = options.trace ?? [];
  }

  isRunning(): boolean {
    return this.running;
  }

  crashUnexpectedly(): void {
    this.running = false;
  }

  async start(options: { platformSnapshotId?: string | null; inactivityTimeoutMs: number }): Promise<void> {
    this.trace.push(`runtime.start(${options.platformSnapshotId ?? "fresh"})`);
    this.startCalls.push(options);
    this.running = true;
  }

  async destroy(): Promise<void> {
    this.trace.push("runtime.destroy");
    this.destroyCount += 1;
    this.running = false;
  }

  async exec(): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  async quiesceMockingbird(): Promise<void> {
    this.trace.push("runtime.quiesceMockingbird");
  }

  async readGitBundleAndPatch(): Promise<{
    gitBundle: string | null;
    patch: string | null;
    dirtyFilesCount: number;
  }> {
    this.trace.push("runtime.readGitBundleAndPatch");
    return {
      gitBundle: this.gitBundlePayload,
      patch: this.patchPayload,
      dirtyFilesCount: this.dirtyFilesCount,
    };
  }

  async restoreGitBundleAndPatch(gitBundle: string | null, patch: string | null): Promise<void> {
    this.trace.push("runtime.restoreGitBundleAndPatch");
    this.restored.gitBundle = gitBundle;
    this.restored.patch = patch;
  }

  async createDirectoryBackup(dir: string): Promise<{ id: string; sizeBytes: number }> {
    this.trace.push(`runtime.createDirectoryBackup(${dir})`);
    return { id: `dirbak_${this.#clock.now()}`, sizeBytes: 4096 };
  }

  async restoreDirectoryBackup(backupId: string, dir: string): Promise<void> {
    this.trace.push(`runtime.restoreDirectoryBackup(${backupId},${dir})`);
    this.restored.directoryBackupId = backupId;
  }

  async readAgentSessionState(): Promise<string | null> {
    this.trace.push("runtime.readAgentSessionState");
    return this.agentSessionPayload;
  }

  async writeAgentSessionState(stateJson: string): Promise<void> {
    this.trace.push("runtime.writeAgentSessionState");
    this.restored.agentSessionState = stateJson;
  }

  async exportMockingbirdArchive(): Promise<string | null> {
    this.trace.push("runtime.exportMockingbirdArchive");
    return this.mockingbirdPayload;
  }

  async importMockingbirdArchive(archiveJson: string): Promise<void> {
    this.trace.push("runtime.importMockingbirdArchive");
    this.restored.mockingbirdArchive = archiveJson;
  }

  async readStartupConfig(): Promise<string | null> {
    this.trace.push("runtime.readStartupConfig");
    return this.startupConfigPayload;
  }

  async writeStartupConfig(configJson: string): Promise<void> {
    this.trace.push("runtime.writeStartupConfig");
    this.restored.startupConfig = configJson;
  }

  async snapshotContainer(): Promise<{ id: string; expiresAtMs: number; sizeBytes: number } | null> {
    this.trace.push("runtime.snapshotContainer");
    if (this.platformSnapshotTtlMs === null) return null;
    return {
      id: `cf_snap_${this.#clock.now()}`,
      expiresAtMs: this.#clock.now() + this.platformSnapshotTtlMs,
      sizeBytes: 8192,
    };
  }
}

function traceObjectStore(inner: ObjectStorePort, trace: string[]): ObjectStorePort {
  return {
    async put(key, value, options) {
      trace.push(`r2.put:${key.split("/").pop()}`);
      return inner.put(key, value, options);
    },
    async get(key) {
      trace.push(`r2.get:${key.split("/").pop()}`);
      return inner.get(key);
    },
    async head(key) {
      trace.push(`r2.head:${key.split("/").pop()}`);
      return inner.head(key);
    },
    async delete(keys) {
      trace.push(`r2.delete:${Array.isArray(keys) ? keys.length : 1}`);
      return inner.delete(keys);
    },
    async list(options) {
      return inner.list(options);
    },
  };
}

describe("Sandbox state machine (src/domain/sandbox.ts)", () => {
  const T0 = 1_700_000_000_000;

  it("traverses all 7 states cleanly through valid transitions", () => {
    const visited = new Set<SandboxState>();

    // 1. uninitialized
    let snap = createInitialSandboxSnapshot("sbx_1", T0);
    visited.add(snap.state);
    expect(snap.state).toBe("uninitialized");
    expect(snap.acceptingMutations).toBe(false);

    // 2. restoring
    let res = transitionSandboxState(snap, { type: "START_RESTORE", atMs: T0 + 10 });
    expect(res.ok).toBe(true);
    snap = res.ok ? res.next : snap;
    visited.add(snap.state);
    expect(snap.state).toBe("restoring");

    // 3. ready
    res = transitionSandboxState(snap, { type: "RESTORE_SUCCEEDED", atMs: T0 + 20 });
    expect(res.ok).toBe(true);
    snap = res.ok ? res.next : snap;
    visited.add(snap.state);
    expect(snap.state).toBe("ready");
    expect(snap.acceptingMutations).toBe(true);

    // 4. running (including concurrent runs)
    res = transitionSandboxState(snap, { type: "BEGIN_RUN", atMs: T0 + 30 });
    expect(res.ok).toBe(true);
    snap = res.ok ? res.next : snap;
    visited.add(snap.state);
    expect(snap.state).toBe("running");
    expect(snap.activeAgentRunCount).toBe(1);

    res = transitionSandboxState(snap, { type: "BEGIN_RUN", atMs: T0 + 35 });
    expect(res.ok).toBe(true);
    snap = res.ok ? res.next : snap;
    expect(snap.activeAgentRunCount).toBe(2);

    res = transitionSandboxState(snap, { type: "END_RUN", atMs: T0 + 40 });
    expect(res.ok).toBe(true);
    snap = res.ok ? res.next : snap;
    expect(snap.state).toBe("running");
    expect(snap.activeAgentRunCount).toBe(1);

    res = transitionSandboxState(snap, { type: "END_RUN", atMs: T0 + 45 });
    expect(res.ok).toBe(true);
    snap = res.ok ? res.next : snap;
    expect(snap.state).toBe("ready");
    expect(snap.activeAgentRunCount).toBe(0);

    // 5. checkpointing through all 8 steps
    res = transitionSandboxState(snap, { type: "BEGIN_CHECKPOINT", atMs: T0 + 50 });
    expect(res.ok).toBe(true);
    snap = res.ok ? res.next : snap;
    visited.add(snap.state);
    expect(snap.state).toBe("checkpointing");
    expect(snap.acceptingMutations).toBe(false);
    expect(snap.activeCheckpointStep).toBe("fence_mutations");

    for (let i = 1; i < ORDERED_CHECKPOINT_STEPS.length; i++) {
      res = transitionSandboxState(snap, {
        type: "CHECKPOINT_STEP",
        atMs: T0 + 50 + i,
        step: ORDERED_CHECKPOINT_STEPS[i]!,
      });
      expect(res.ok).toBe(true);
      snap = res.ok ? res.next : snap;
      expect(snap.activeCheckpointStep).toBe(ORDERED_CHECKPOINT_STEPS[i]);
    }

    // 6. sleeping
    const manifest: CheckpointManifest = {
      id: "chk_000001",
      sandboxId: "sbx_1",
      tenantId: "u1",
      createdAtMs: T0 + 60,
      verifiedAtMs: T0 + 60,
      expiresAtMs: T0 + 60_000,
      gitBundleKey: "k1",
      uncommittedPatchKey: "k2",
      directoryBackupId: null,
      agentSessionStateKey: "k3",
      mockingbirdArchiveKey: "k4",
      startupConfigKey: "k5",
      platformSnapshotId: null,
      platformSnapshotExpiresAtMs: null,
      sha256: "a".repeat(64),
      sizeBytes: 123,
      dirtyFilesCount: 1,
    };
    res = transitionSandboxState(snap, {
      type: "CHECKPOINT_VERIFIED_AND_STOPPED",
      atMs: T0 + 65,
      manifest,
    });
    expect(res.ok).toBe(true);
    snap = res.ok ? res.next : snap;
    visited.add(snap.state);
    expect(snap.state).toBe("sleeping");
    expect(snap.lastCheckpoint).toEqual(manifest);

    // 7. failed (from restore failure)
    res = transitionSandboxState(snap, { type: "START_RESTORE", atMs: T0 + 70 });
    expect(res.ok).toBe(true);
    snap = res.ok ? res.next : snap;

    res = transitionSandboxState(snap, {
      type: "RESTORE_FAILED",
      atMs: T0 + 75,
      reason: "R2 timeout",
    });
    expect(res.ok).toBe(true);
    snap = res.ok ? res.next : snap;
    visited.add(snap.state);
    expect(snap.state).toBe("failed");
    expect(snap.failureReason).toBe("R2 timeout");

    expect(visited).toEqual(
      new Set([
        "uninitialized",
        "restoring",
        "ready",
        "running",
        "checkpointing",
        "sleeping",
        "failed",
      ]),
    );
  });

  it("rejects illegal transitions, fenced mutations, active-run sleeps, and out-of-order checkpoint steps", () => {
    const uninit = createInitialSandboxSnapshot("sbx_err", T0);

    // Cannot begin run when mutations are fenced
    const fencedRun = transitionSandboxState(uninit, { type: "BEGIN_RUN", atMs: T0 });
    expect(fencedRun).toMatchObject({ ok: false, code: "MUTATIONS_FENCED" });

    // Cannot succeed restore or end run or checkpoint directly from uninitialized
    expect(transitionSandboxState(uninit, { type: "RESTORE_SUCCEEDED", atMs: T0 })).toMatchObject({
      ok: false,
      code: "INVALID_TRANSITION",
    });
    expect(transitionSandboxState(uninit, { type: "END_RUN", atMs: T0 })).toMatchObject({
      ok: false,
      code: "INVALID_TRANSITION",
    });
    expect(transitionSandboxState(uninit, { type: "BEGIN_CHECKPOINT", atMs: T0 })).toMatchObject({
      ok: false,
      code: "INVALID_TRANSITION",
    });

    // Bring to ready -> running
    const restoring = transitionSandboxState(uninit, { type: "START_RESTORE", atMs: T0 });
    if (!restoring.ok) throw new Error("unexpected");
    const ready = transitionSandboxState(restoring.next, { type: "RESTORE_SUCCEEDED", atMs: T0 + 1 });
    if (!ready.ok) throw new Error("unexpected");

    // Cannot START_RESTORE while already ready
    expect(transitionSandboxState(ready.next, { type: "START_RESTORE", atMs: T0 + 2 })).toMatchObject({
      ok: false,
      code: "INVALID_TRANSITION",
    });

    const running = transitionSandboxState(ready.next, { type: "BEGIN_RUN", atMs: T0 + 2 });
    if (!running.ok) throw new Error("unexpected");

    // Cannot sleep while agent run is actively executing (without force)
    expect(
      transitionSandboxState(running.next, { type: "BEGIN_CHECKPOINT", atMs: T0 + 3 }),
    ).toMatchObject({ ok: false, code: "ACTIVE_AGENT_RUNNING" });

    // Force checkpointing from running IS allowed and fences mutations immediately
    const forced = transitionSandboxState(running.next, {
      type: "BEGIN_CHECKPOINT",
      atMs: T0 + 4,
      force: true,
    });
    expect(forced.ok).toBe(true);
    if (!forced.ok) throw new Error("unexpected");
    expect(forced.next.state).toBe("checkpointing");
    expect(forced.next.acceptingMutations).toBe(false);

    // Skipping a checkpoint step is rejected
    expect(
      transitionSandboxState(forced.next, {
        type: "CHECKPOINT_STEP",
        atMs: T0 + 5,
        step: "persist_repository", // skipped establish_boundary!
      }),
    ).toMatchObject({ ok: false, code: "CHECKPOINT_OUT_OF_ORDER" });

    // Completing checkpoint before step 8 (stop_compute) is rejected
    expect(
      transitionSandboxState(forced.next, {
        type: "CHECKPOINT_VERIFIED_AND_STOPPED",
        atMs: T0 + 5,
        manifest: {
          id: "chk",
          sandboxId: "sbx_err",
          tenantId: "u1",
          createdAtMs: T0,
          verifiedAtMs: T0,
          expiresAtMs: T0 + 1000,
          gitBundleKey: null,
          uncommittedPatchKey: null,
          directoryBackupId: null,
          agentSessionStateKey: null,
          mockingbirdArchiveKey: null,
          startupConfigKey: null,
          platformSnapshotId: null,
          platformSnapshotExpiresAtMs: null,
          sha256: "0".repeat(64),
          sizeBytes: 0,
          dirtyFilesCount: 0,
        },
      }),
    ).toMatchObject({ ok: false, code: "CHECKPOINT_OUT_OF_ORDER" });
  });

  it("enforces 60s safety margin on platform snapshot expiry and never idle-sleeps running agents", () => {
    const manifest: CheckpointManifest = {
      id: "chk_1",
      sandboxId: "sbx_1",
      tenantId: "u1",
      createdAtMs: T0,
      verifiedAtMs: T0,
      expiresAtMs: T0 + 86_400_000,
      gitBundleKey: "k",
      uncommittedPatchKey: null,
      directoryBackupId: null,
      agentSessionStateKey: null,
      mockingbirdArchiveKey: null,
      startupConfigKey: null,
      platformSnapshotId: "snap_123",
      platformSnapshotExpiresAtMs: T0 + 300_000,
      sha256: "b".repeat(64),
      sizeBytes: 10,
      dirtyFilesCount: 0,
    };

    expect(canUsePlatformSnapshot(null, T0)).toBe(false);
    expect(canUsePlatformSnapshot(manifest, T0 + 200_000)).toBe(true); // 100s remaining > 60s margin
    expect(canUsePlatformSnapshot(manifest, T0 + 240_000)).toBe(false); // exactly 60s remaining -> fall back to R2
    expect(canUsePlatformSnapshot(manifest, T0 + 350_000)).toBe(false); // expired

    const base = createInitialSandboxSnapshot("sbx_1", T0);
    const readySnap = { ...base, state: "ready" as const, acceptingMutations: true, lastActivityAtMs: T0 };
    const runningSnap = { ...readySnap, state: "running" as const, activeAgentRunCount: 1 };

    expect(shouldIdleSleep(readySnap, 60_000, T0 + 59_999)).toBe(false);
    expect(shouldIdleSleep(readySnap, 60_000, T0 + 60_000)).toBe(true);
    expect(shouldIdleSleep(runningSnap, 60_000, T0 + 999_999)).toBe(false);

    const noCheckpointReport = buildRecoveryReport(base, T0 + 5_000, "unexpected_termination");
    expect(noCheckpointReport.restoredFrom).toBe("fresh_clone");
    expect(noCheckpointReport.restoredCheckpointId).toBeNull();
    expect(noCheckpointReport.acknowledged).toBe(false);
  });
});

describe("SandboxCore durable checkpointing, recovery, GC, and leases", () => {
  function setupSandbox(options?: {
    platformSnapshotTtlMs?: number | null;
    inactivityTimeoutMs?: number;
    r2Override?: (inner: InMemoryObjectStore, trace: string[]) => ObjectStorePort;
  }) {
    const db = new DatabaseSync(":memory:");
    const sql = createSqlitePort(db);
    const clock = new FakeClock(1_700_000_000_000);
    const trace: string[] = [];
    const innerR2 = new InMemoryObjectStore();
    const r2 = options?.r2Override ? options.r2Override(innerR2, trace) : traceObjectStore(innerR2, trace);
    const runtime = new FakeSandboxRuntime({
      clock,
      platformSnapshotTtlMs: options?.platformSnapshotTtlMs ?? null,
      trace,
    });
    const alarms: number[] = [];
    const core = new SandboxCore({
      sql,
      r2,
      runtime,
      clock,
      ids: createDeterministicIdGenerator(1),
      onScheduleAlarm: (atMs) => {
        alarms.push(atMs);
      },
    });
    core.initialize({
      sandboxId: "sbx_main",
      ownerUserId: "user_a",
      inactivityTimeoutMs: options?.inactivityTimeoutMs ?? 60_000,
    });
    return { db, core, innerR2, runtime, clock, trace, alarms };
  }

  it("executes the strict 8-step ordered checkpoint-before-sleep protocol and verifies R2 before stopping compute", async () => {
    const { core, innerR2, runtime, trace } = setupSandbox();

    await core.ensureReady("user_a");
    trace.length = 0; // focus trace strictly on checkpointAndSleep

    const { snapshot, manifest } = await core.checkpointAndSleep("user_a");

    expect(snapshot.state).toBe("sleeping");
    expect(snapshot.acceptingMutations).toBe(false);
    expect(snapshot.activeCheckpointStep).toBeNull();
    expect(runtime.isRunning()).toBe(false);
    expect(runtime.destroyCount).toBe(1);

    // Verify manifest fields & SHA-256 checksum
    expect(manifest.id).toBe("chk_000001");
    expect(manifest.tenantId).toBe("user_a");
    expect(manifest.sandboxId).toBe("sbx_main");
    expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.dirtyFilesCount).toBe(2);
    expect(manifest.gitBundleKey).toBe("tenants/user_a/checkpoints/sbx_main/chk_000001/repo.bundle");
    expect(manifest.uncommittedPatchKey).toBe(
      "tenants/user_a/checkpoints/sbx_main/chk_000001/uncommitted.patch",
    );
    expect(manifest.agentSessionStateKey).toBe(
      "tenants/user_a/checkpoints/sbx_main/chk_000001/agent-session.json",
    );
    expect(manifest.mockingbirdArchiveKey).toBe(
      "tenants/user_a/checkpoints/sbx_main/chk_000001/mockingbird.json",
    );
    expect(manifest.startupConfigKey).toBe(
      "tenants/user_a/checkpoints/sbx_main/chk_000001/startup-config.json",
    );

    // Verify exact ordering: boundary -> repo -> agent -> mockingbird -> startup -> verify heads + manifest -> destroy!
    expect(trace).toEqual([
      "runtime.quiesceMockingbird",
      "runtime.readGitBundleAndPatch",
      "r2.put:repo.bundle",
      "r2.put:uncommitted.patch",
      "runtime.createDirectoryBackup(/workspace)",
      "runtime.readAgentSessionState",
      "r2.put:agent-session.json",
      "runtime.exportMockingbirdArchive",
      "r2.put:mockingbird.json",
      "runtime.readStartupConfig",
      "r2.put:startup-config.json",
      "r2.head:repo.bundle",
      "r2.head:uncommitted.patch",
      "r2.head:agent-session.json",
      "r2.head:mockingbird.json",
      "r2.head:startup-config.json",
      "runtime.snapshotContainer",
      "r2.put:manifest.json",
      "r2.head:manifest.json",
      "runtime.destroy",
    ]);

    // Verify R2 manifest object actually exists and matches
    const manifestObj = await innerR2.get(
      "tenants/user_a/checkpoints/sbx_main/chk_000001/manifest.json",
    );
    expect(manifestObj).not.toBeNull();
    expect(JSON.parse(await manifestObj!.text())).toEqual(manifest);
  });

  it("leaves compute safe and fails cleanly on R2 upload failure without calling destroy()", async () => {
    const { core, innerR2, runtime } = setupSandbox();

    await core.ensureReady("user_a");
    innerR2.failNextPut("R2 503 Service Unavailable");

    await expect(core.checkpointAndSleep("user_a")).rejects.toThrow("R2 503 Service Unavailable");

    // Compute MUST NOT have been destroyed!
    expect(runtime.isRunning()).toBe(true);
    expect(runtime.destroyCount).toBe(0);

    const snap = core.getSnapshot("user_a");
    expect(snap.state).toBe("failed");
    expect(snap.failureReason).toContain("R2 503 Service Unavailable");
    expect(snap.lastCheckpoint).toBeNull();
  });

  it("refuses to stop compute if R2 head verification fails for any uploaded object", async () => {
    const { core, runtime } = setupSandbox({
      r2Override: (inner, trace) => ({
        ...traceObjectStore(inner, trace),
        head: async () => null, // Simulate missing object during verify_checkpoint
      }),
    });

    await core.ensureReady("user_a");
    await expect(core.checkpointAndSleep("user_a")).rejects.toThrow(/Checkpoint verification failed/);

    expect(runtime.isRunning()).toBe(true);
    expect(runtime.destroyCount).toBe(0);
    expect(core.getSnapshot("user_a").state).toBe("failed");
  });

  it("detects unexpected container termination and recovers from durable R2 checkpoint with explicit RecoveryReport", async () => {
    const { core, runtime, clock } = setupSandbox();

    // Create a verified R2 checkpoint, wake back up, then simulate an unexpected crash
    await core.ensureReady("user_a");
    const { manifest } = await core.checkpointAndSleep("user_a");
    clock.advance(5_000);
    await core.ensureReady("user_a");
    expect(core.getSnapshot("user_a").state).toBe("ready");

    // Advance 42 seconds of uncheckpointed work, then crash container outside checkpoint flow
    clock.advance(42_000);
    runtime.crashUnexpectedly();

    // Inspection detects crash and transitions to failed
    const failedSnap = core.getSnapshot("user_a");
    expect(failedSnap.state).toBe("failed");
    expect(failedSnap.failureReason).toMatch(/terminated unexpectedly/i);

    // Next ensureReady recovers cleanly from durable R2 checkpoint with explicit RecoveryReport
    const recoveredSnap = await core.ensureReady("user_a");
    expect(recoveredSnap.state).toBe("ready");
    expect(recoveredSnap.acceptingMutations).toBe(true);
    expect(recoveredSnap.recovery).not.toBeNull();
    expect(recoveredSnap.recovery?.reason).toBe("unexpected_termination");
    expect(recoveredSnap.recovery?.restoredFrom).toBe("r2_durable_checkpoint");
    expect(recoveredSnap.recovery?.restoredCheckpointId).toBe(manifest.id);
    expect(recoveredSnap.recovery?.acknowledged).toBe(false);
    expect(recoveredSnap.recovery?.potentiallyLostWork).toContain(manifest.id);
    expect(recoveredSnap.recovery?.potentiallyLostWork).toContain("47s old");

    // Verify all durable R2 artifacts were restored into the fresh runtime
    expect(runtime.restored.gitBundle).toBe(runtime.gitBundlePayload);
    expect(runtime.restored.patch).toBe(runtime.patchPayload);
    expect(runtime.restored.agentSessionState).toBe(runtime.agentSessionPayload);
    expect(runtime.restored.mockingbirdArchive).toBe(runtime.mockingbirdPayload);
    expect(runtime.restored.startupConfig).toBe(runtime.startupConfigPayload);
    expect(runtime.restored.directoryBackupId).toBe(manifest.directoryBackupId);
  });

  it("falls back to durable R2 checkpoint when Cloudflare platform snapshot has expired", async () => {
    const { core, runtime, clock } = setupSandbox({
      platformSnapshotTtlMs: 300_000, // 5 minute platform snapshot
    });

    await core.ensureReady("user_a");
    const { manifest } = await core.checkpointAndSleep("user_a");
    expect(manifest.platformSnapshotId).not.toBeNull();

    // 1. Wake while platform snapshot is still fresh (100s elapsed, 200s remaining > 60s margin)
    clock.advance(100_000);
    const fastWake = await core.ensureReady("user_a");
    expect(fastWake.state).toBe("ready");
    expect(fastWake.recovery).toBeNull();
    expect(runtime.startCalls.at(-1)?.platformSnapshotId).toBe(manifest.platformSnapshotId);
    expect(runtime.restored.gitBundle).toBeNull(); // Fast platform restore didn't need R2 download

    // Checkpoint again, then advance past platform snapshot expiry
    const { manifest: manifest2 } = await core.checkpointAndSleep("user_a");
    clock.advance(400_000); // Expired!

    const fallbackWake = await core.ensureReady("user_a");
    expect(fallbackWake.state).toBe("ready");
    expect(runtime.startCalls.at(-1)?.platformSnapshotId).toBeNull();
    expect(fallbackWake.recovery).not.toBeNull();
    expect(fallbackWake.recovery?.reason).toBe("platform_snapshot_expired");
    expect(fallbackWake.recovery?.restoredFrom).toBe("r2_durable_checkpoint");
    expect(fallbackWake.recovery?.restoredCheckpointId).toBe(manifest2.id);
    expect(runtime.restored.gitBundle).toBe(runtime.gitBundlePayload);
    expect(runtime.restored.mockingbirdArchive).toBe(runtime.mockingbirdPayload);
  });

  it("idle sleep alarm NEVER stops an actively executing agent run, but sleeps once idle after run ends", async () => {
    const { core, runtime, clock } = setupSandbox({ inactivityTimeoutMs: 60_000 });

    await core.ensureReady("user_a");
    core.beginAgentRun("user_a");
    expect(core.getSnapshot("user_a").state).toBe("running");

    // Advance well beyond inactivity timeout while agent is still running
    clock.advance(10 * 60_000);
    const duringRun = await core.onAlarm("user_a");
    expect(duringRun.slept).toBe(false);
    expect(core.getSnapshot("user_a").state).toBe("running");
    expect(runtime.isRunning()).toBe(true);
    expect(runtime.destroyCount).toBe(0);

    // End agent run; immediately before timeout it stays awake
    core.endAgentRun("user_a");
    clock.advance(30_000);
    expect((await core.onAlarm("user_a")).slept).toBe(false);
    expect(core.getSnapshot("user_a").state).toBe("ready");

    // Once idle timeout elapses after run completion, alarm checkpoints & sleeps cleanly
    clock.advance(30_000);
    const afterIdle = await core.onAlarm("user_a");
    expect(afterIdle.slept).toBe(true);
    expect(core.getSnapshot("user_a").state).toBe("sleeping");
    expect(runtime.isRunning()).toBe(false);
    expect(runtime.destroyCount).toBe(1);
  });

  it("garbage-collects expired checkpoints in R2 while ALWAYS preserving the latest verified checkpoint", async () => {
    const { core, innerR2, clock } = setupSandbox();

    // Checkpoint 1 (expires in 10s)
    await core.ensureReady("user_a");
    const { manifest: chk1 } = await core.checkpointAndSleep("user_a", { retentionMs: 10_000 });

    // Wake and create Checkpoint 2 (expires in 20s)
    clock.advance(5_000);
    await core.ensureReady("user_a");
    const { manifest: chk2 } = await core.checkpointAndSleep("user_a", { retentionMs: 20_000 });

    expect(core.listCheckpoints("user_a").map((c) => c.id)).toEqual([chk2.id, chk1.id]);

    // Advance past BOTH checkpoints' expiration timestamps
    clock.advance(60_000);

    const gcCount = await core.garbageCollectExpiredCheckpoints("user_a");
    expect(gcCount).toBe(1);

    // Checkpoint 1 deleted from SQLite and R2
    expect(core.listCheckpoints("user_a").map((c) => c.id)).toEqual([chk2.id]);
    expect(await innerR2.head(chk1.gitBundleKey!)).toBeNull();
    expect(
      await innerR2.head(`tenants/user_a/checkpoints/sbx_main/${chk1.id}/manifest.json`),
    ).toBeNull();

    // Checkpoint 2 (latest verified) preserved in BOTH SQLite and R2!
    expect(await innerR2.head(chk2.gitBundleKey!)).not.toBeNull();
    expect(await innerR2.head(chk2.mockingbirdArchiveKey!)).not.toBeNull();
    expect(
      await innerR2.head(`tenants/user_a/checkpoints/sbx_main/${chk2.id}/manifest.json`),
    ).not.toBeNull();
  });

  it("coordinates concurrent mutation leases across sessions and enforces tenant isolation", () => {
    const { core, clock } = setupSandbox();

    // Session A acquires lease
    const leaseA = core.acquireMutationLease({
      actorUserId: "user_a",
      sessionId: "sess_A",
      ttlMs: 30_000,
    });
    expect(leaseA.acquired).toBe(true);

    // Concurrent Session B is blocked while A's lease is active
    const blockedB = core.acquireMutationLease({
      actorUserId: "user_a",
      sessionId: "sess_B",
      ttlMs: 30_000,
    });
    expect(blockedB).toEqual({ acquired: false, heldBy: "sess_A" });

    // Session A can renew its own lease
    const renewA = core.acquireMutationLease({
      actorUserId: "user_a",
      sessionId: "sess_A",
      ttlMs: 30_000,
    });
    expect(renewA.acquired).toBe(true);

    // Session B cannot steal/release Session A's lease
    core.releaseMutationLease("user_a", "sess_B");
    expect(
      core.acquireMutationLease({ actorUserId: "user_a", sessionId: "sess_B" }),
    ).toEqual({ acquired: false, heldBy: "sess_A" });

    // Once Session A releases, Session B acquires
    core.releaseMutationLease("user_a", "sess_A");
    const leaseB = core.acquireMutationLease({
      actorUserId: "user_a",
      sessionId: "sess_B",
      ttlMs: 10_000,
    });
    expect(leaseB.acquired).toBe(true);

    // Once Session B's lease expires, Session C acquires automatically
    clock.advance(10_000);
    const leaseC = core.acquireMutationLease({
      actorUserId: "user_a",
      sessionId: "sess_C",
      ttlMs: 10_000,
    });
    expect(leaseC.acquired).toBe(true);

    // Tenant isolation: user_b cannot inspect, lease, or control user_a's sandbox
    expect(() => core.getSnapshot("user_b")).toThrow(AuthorizationError);
    expect(() =>
      core.acquireMutationLease({ actorUserId: "user_b", sessionId: "sess_evil" }),
    ).toThrow(AuthorizationError);
    expect(() => core.listCheckpoints("user_b")).toThrow(AuthorizationError);
  });
});
