import { assertNever } from "./types.ts";

export type SandboxState =
  | "uninitialized"
  | "restoring"
  | "ready"
  | "running"
  | "checkpointing"
  | "sleeping"
  | "failed";

export type CheckpointStepName =
  | "fence_mutations"
  | "establish_boundary"
  | "persist_repository"
  | "persist_agent_session"
  | "export_mockingbird"
  | "persist_startup_config"
  | "verify_checkpoint"
  | "stop_compute";

export const ORDERED_CHECKPOINT_STEPS: readonly CheckpointStepName[] = [
  "fence_mutations",
  "establish_boundary",
  "persist_repository",
  "persist_agent_session",
  "export_mockingbird",
  "persist_startup_config",
  "verify_checkpoint",
  "stop_compute",
] as const;

export interface CheckpointManifest {
  readonly id: string;
  readonly sandboxId: string;
  readonly tenantId: string;
  readonly createdAtMs: number;
  readonly verifiedAtMs: number;
  readonly expiresAtMs: number;
  readonly gitBundleKey: string | null;
  readonly uncommittedPatchKey: string | null;
  readonly directoryBackupId: string | null;
  readonly agentSessionStateKey: string | null;
  readonly mockingbirdArchiveKey: string | null;
  readonly startupConfigKey: string | null;
  readonly platformSnapshotId: string | null;
  readonly platformSnapshotExpiresAtMs: number | null;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly dirtyFilesCount: number;
}

export interface RecoveryReport {
  readonly occurredAtMs: number;
  readonly reason: "unexpected_termination" | "platform_snapshot_expired" | "do_eviction";
  readonly restoredCheckpointId: string | null;
  readonly restoredFrom: "r2_durable_checkpoint" | "fresh_clone";
  readonly potentiallyLostWork: string;
  readonly acknowledged: boolean;
}

export interface SandboxLifecycleSnapshot {
  readonly sandboxId: string;
  readonly state: SandboxState;
  readonly acceptingMutations: boolean;
  readonly activeAgentRunCount: number;
  readonly lastActivityAtMs: number;
  readonly lastTransitionAtMs: number;
  readonly lastCheckpoint: CheckpointManifest | null;
  readonly activeCheckpointStep: CheckpointStepName | null;
  readonly failureReason: string | null;
  readonly recovery: RecoveryReport | null;
}

export type SandboxLifecycleEvent =
  | { readonly type: "START_RESTORE"; readonly atMs: number }
  | { readonly type: "RESTORE_SUCCEEDED"; readonly atMs: number }
  | { readonly type: "RESTORE_FAILED"; readonly atMs: number; readonly reason: string }
  | { readonly type: "BEGIN_RUN"; readonly atMs: number }
  | { readonly type: "END_RUN"; readonly atMs: number }
  | { readonly type: "BEGIN_CHECKPOINT"; readonly atMs: number; readonly force?: boolean }
  | { readonly type: "CHECKPOINT_STEP"; readonly atMs: number; readonly step: CheckpointStepName }
  | {
      readonly type: "CHECKPOINT_VERIFIED_AND_STOPPED";
      readonly atMs: number;
      readonly manifest: CheckpointManifest;
    }
  | { readonly type: "CHECKPOINT_FAILED"; readonly atMs: number; readonly reason: string }
  | {
      readonly type: "UNEXPECTED_TERMINATION";
      readonly atMs: number;
      readonly reason: string;
    }
  | { readonly type: "MARK_RECOVERED"; readonly atMs: number; readonly report: RecoveryReport };

export interface SandboxTransitionResult {
  readonly ok: true;
  readonly next: SandboxLifecycleSnapshot;
}

export interface SandboxTransitionError {
  readonly ok: false;
  readonly code:
    | "INVALID_TRANSITION"
    | "MUTATIONS_FENCED"
    | "ACTIVE_AGENT_RUNNING"
    | "CHECKPOINT_OUT_OF_ORDER";
  readonly message: string;
}

export function createInitialSandboxSnapshot(
  sandboxId: string,
  nowMs: number,
): SandboxLifecycleSnapshot {
  return {
    sandboxId,
    state: "uninitialized",
    acceptingMutations: false,
    activeAgentRunCount: 0,
    lastActivityAtMs: nowMs,
    lastTransitionAtMs: nowMs,
    lastCheckpoint: null,
    activeCheckpointStep: null,
    failureReason: null,
    recovery: null,
  };
}

export function transitionSandboxState(
  current: SandboxLifecycleSnapshot,
  event: SandboxLifecycleEvent,
): SandboxTransitionResult | SandboxTransitionError {
  switch (event.type) {
    case "START_RESTORE": {
      if (
        current.state !== "uninitialized" &&
        current.state !== "sleeping" &&
        current.state !== "failed"
      ) {
        return {
          ok: false,
          code: "INVALID_TRANSITION",
          message: `Cannot restore sandbox from state '${current.state}'`,
        };
      }
      return {
        ok: true,
        next: {
          ...current,
          state: "restoring",
          acceptingMutations: false,
          activeCheckpointStep: null,
          failureReason: null,
          lastActivityAtMs: event.atMs,
          lastTransitionAtMs: event.atMs,
        },
      };
    }

    case "RESTORE_SUCCEEDED": {
      if (current.state !== "restoring") {
        return {
          ok: false,
          code: "INVALID_TRANSITION",
          message: `Cannot complete restore from state '${current.state}'`,
        };
      }
      return {
        ok: true,
        next: {
          ...current,
          state: "ready",
          acceptingMutations: true,
          failureReason: null,
          lastActivityAtMs: event.atMs,
          lastTransitionAtMs: event.atMs,
        },
      };
    }

    case "RESTORE_FAILED": {
      if (current.state !== "restoring") {
        return {
          ok: false,
          code: "INVALID_TRANSITION",
          message: `Cannot fail restore from state '${current.state}'`,
        };
      }
      return {
        ok: true,
        next: {
          ...current,
          state: "failed",
          acceptingMutations: false,
          activeAgentRunCount: 0,
          failureReason: event.reason,
          lastTransitionAtMs: event.atMs,
        },
      };
    }

    case "BEGIN_RUN": {
      if (!current.acceptingMutations) {
        return {
          ok: false,
          code: "MUTATIONS_FENCED",
          message: `Sandbox is not accepting mutations in state '${current.state}'`,
        };
      }
      if (current.state !== "ready" && current.state !== "running") {
        return {
          ok: false,
          code: "INVALID_TRANSITION",
          message: `Cannot begin run from state '${current.state}'`,
        };
      }
      return {
        ok: true,
        next: {
          ...current,
          state: "running",
          activeAgentRunCount: current.activeAgentRunCount + 1,
          lastActivityAtMs: event.atMs,
          lastTransitionAtMs: event.atMs,
        },
      };
    }

    case "END_RUN": {
      if (current.state !== "running") {
        return {
          ok: false,
          code: "INVALID_TRANSITION",
          message: `Cannot end run from state '${current.state}'`,
        };
      }
      const remaining = Math.max(0, current.activeAgentRunCount - 1);
      return {
        ok: true,
        next: {
          ...current,
          state: remaining > 0 ? "running" : "ready",
          activeAgentRunCount: remaining,
          lastActivityAtMs: event.atMs,
          lastTransitionAtMs: event.atMs,
        },
      };
    }

    case "BEGIN_CHECKPOINT": {
      // Never shut down an actively executing agent merely because idle/browser disconnected.
      if (current.activeAgentRunCount > 0 && !event.force) {
        return {
          ok: false,
          code: "ACTIVE_AGENT_RUNNING",
          message: "Cannot sleep sandbox while an agent run is actively executing",
        };
      }
      if (current.state !== "ready" && !(event.force && current.state === "running")) {
        return {
          ok: false,
          code: "INVALID_TRANSITION",
          message: `Cannot checkpoint sandbox from state '${current.state}'`,
        };
      }
      return {
        ok: true,
        next: {
          ...current,
          state: "checkpointing",
          acceptingMutations: false,
          activeCheckpointStep: "fence_mutations",
          lastTransitionAtMs: event.atMs,
        },
      };
    }

    case "CHECKPOINT_STEP": {
      if (current.state !== "checkpointing") {
        return {
          ok: false,
          code: "INVALID_TRANSITION",
          message: `Cannot advance checkpoint step in state '${current.state}'`,
        };
      }
      const prevIdx =
        current.activeCheckpointStep === null
          ? -1
          : ORDERED_CHECKPOINT_STEPS.indexOf(current.activeCheckpointStep);
      const nextIdx = ORDERED_CHECKPOINT_STEPS.indexOf(event.step);
      if (nextIdx !== prevIdx + 1) {
        return {
          ok: false,
          code: "CHECKPOINT_OUT_OF_ORDER",
          message: `Expected checkpoint step '${ORDERED_CHECKPOINT_STEPS[prevIdx + 1]}', got '${event.step}'`,
        };
      }
      return {
        ok: true,
        next: {
          ...current,
          activeCheckpointStep: event.step,
          lastTransitionAtMs: event.atMs,
        },
      };
    }

    case "CHECKPOINT_VERIFIED_AND_STOPPED": {
      if (
        current.state !== "checkpointing" ||
        current.activeCheckpointStep !== "stop_compute"
      ) {
        return {
          ok: false,
          code: "CHECKPOINT_OUT_OF_ORDER",
          message: "Checkpoint cannot complete before completing all 8 ordered steps",
        };
      }
      return {
        ok: true,
        next: {
          ...current,
          state: "sleeping",
          acceptingMutations: false,
          activeAgentRunCount: 0,
          activeCheckpointStep: null,
          lastCheckpoint: event.manifest,
          failureReason: null,
          lastTransitionAtMs: event.atMs,
        },
      };
    }

    case "CHECKPOINT_FAILED": {
      if (current.state !== "checkpointing") {
        return {
          ok: false,
          code: "INVALID_TRANSITION",
          message: `Cannot fail checkpoint from state '${current.state}'`,
        };
      }
      // Keep compute in failed state rather than silently discarding uncheckpointed work.
      return {
        ok: true,
        next: {
          ...current,
          state: "failed",
          acceptingMutations: false,
          activeCheckpointStep: null,
          failureReason: event.reason,
          lastTransitionAtMs: event.atMs,
        },
      };
    }

    case "UNEXPECTED_TERMINATION": {
      return {
        ok: true,
        next: {
          ...current,
          state: "failed",
          acceptingMutations: false,
          activeAgentRunCount: 0,
          activeCheckpointStep: null,
          failureReason: event.reason,
          lastTransitionAtMs: event.atMs,
        },
      };
    }

    case "MARK_RECOVERED": {
      return {
        ok: true,
        next: {
          ...current,
          state: "ready",
          acceptingMutations: true,
          failureReason: null,
          recovery: event.report,
          lastActivityAtMs: event.atMs,
          lastTransitionAtMs: event.atMs,
        },
      };
    }

    default:
      return assertNever(event, "Unknown sandbox event");
  }
}

export function canUsePlatformSnapshot(
  checkpoint: CheckpointManifest | null,
  nowMs: number,
): boolean {
  if (checkpoint === null) return false;
  if (checkpoint.platformSnapshotId === null) return false;
  if (checkpoint.platformSnapshotExpiresAtMs === null) return false;
  // Always maintain a 60s safety margin before platform snapshot expiry;
  // fall back to durable R2 checkpoint when expired or close to expiry.
  return checkpoint.platformSnapshotExpiresAtMs - nowMs > 60_000;
}

export function buildRecoveryReport(
  current: SandboxLifecycleSnapshot,
  nowMs: number,
  reason: RecoveryReport["reason"],
): RecoveryReport {
  const checkpoint = current.lastCheckpoint;
  if (checkpoint === null) {
    return {
      occurredAtMs: nowMs,
      reason,
      restoredCheckpointId: null,
      restoredFrom: "fresh_clone",
      potentiallyLostWork:
        "No prior durable checkpoint existed; uncommitted edits before termination could not be recovered.",
      acknowledged: false,
    };
  }
  const deltaSec = Math.max(0, Math.round((nowMs - checkpoint.verifiedAtMs) / 1000));
  return {
    occurredAtMs: nowMs,
    reason,
    restoredCheckpointId: checkpoint.id,
    restoredFrom: "r2_durable_checkpoint",
    potentiallyLostWork:
      deltaSec === 0
        ? "Restored from the latest verified R2 checkpoint with no uncheckpointed window."
        : `Restored from durable R2 checkpoint ${checkpoint.id} (${deltaSec}s old). Any uncommitted file edits or emulator writes made after that checkpoint may need to be re-applied.`,
    acknowledged: false,
  };
}

export function shouldIdleSleep(
  snapshot: SandboxLifecycleSnapshot,
  inactivityTimeoutMs: number,
  nowMs: number,
): boolean {
  if (snapshot.state !== "ready") return false;
  if (snapshot.activeAgentRunCount > 0) return false;
  return nowMs - snapshot.lastActivityAtMs >= inactivityTimeoutMs;
}
