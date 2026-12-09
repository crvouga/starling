/**
 * Compute is interchangeable execution capacity. A logical sandbox (see `sandbox.ts`) is
 * temporarily *assigned* to compute through a fenced lease; nothing in the product model
 * depends on which backend, machine, container, hostname or IP currently executes it.
 *
 * Exactly two backends exist:
 *  - `cloudflare`:  managed Cloudflare Sandboxes (container-backed Durable Object host)
 *  - `opensandbox`: a user-owned machine running OpenSandbox behind Cloudflare Tunnel
 */

export type ComputeBackend = "cloudflare" | "opensandbox";

export type ComputePreference = "automatic" | "cloud_only" | "own_machines_only";

export const COMPUTE_PREFERENCES: readonly ComputePreference[] = [
  "automatic",
  "cloud_only",
  "own_machines_only",
];

export type CpuArch = "amd64" | "arm64";

/**
 * Version of the sandbox runtime contract (image layout, supervisor CLI, checkpoint expectations).
 * Compute is only compatible when the *major* version matches. Bumped together with the image.
 */
export const RUNTIME_CONTRACT_VERSION = "1.0.0";

export function runtimeMajor(version: string): string {
  return version.split(".")[0] ?? "0";
}

export type MachineStatus = "pending" | "online" | "offline" | "revoked";

export interface MachineCandidate {
  readonly id: string;
  readonly status: MachineStatus;
  readonly arch: CpuArch;
  readonly runtimeVersion: string;
  readonly maxConcurrent: number;
  readonly activeLeases: number;
}

export type ComputeChoice =
  | { readonly kind: "cloudflare"; readonly reason: string }
  | { readonly kind: "machine"; readonly machineId: string; readonly reason: string }
  | { readonly kind: "none"; readonly code: ComputeDenialCode; readonly reason: string };

export type ComputeDenialCode =
  | "NO_COMPATIBLE_MACHINE"
  | "CLOUD_NOT_AUTHORIZED"
  | "CLOUD_NOT_PERMITTED_BY_PREFERENCE";

export interface SelectComputeInput {
  readonly preference: ComputePreference;
  readonly machines: readonly MachineCandidate[];
  /** Cloud spend/concurrency authorization already evaluated by the User Durable Object. */
  readonly cloudAuthorized: boolean;
  /** Arch of the sandbox's most recent checkpoint, preferred to avoid dependency reinstalls. */
  readonly affinityArch?: CpuArch | null;
  /** The machine that most recently executed this sandbox (warm-cache preference). */
  readonly lastMachineId?: string | null;
}

/**
 * Deliberately tiny scheduler (no scoring framework): filter by health, compatibility and
 * capacity; prefer last machine, then matching arch, then most free capacity; then fall
 * back to cloud only when the user's preference and spending authorization allow it.
 */
export function selectCompute(input: SelectComputeInput): ComputeChoice {
  const usable = input.machines.filter(
    (m) =>
      m.status === "online" &&
      runtimeMajor(m.runtimeVersion) === runtimeMajor(RUNTIME_CONTRACT_VERSION) &&
      m.activeLeases < m.maxConcurrent,
  );

  if (input.preference !== "cloud_only" && usable.length > 0) {
    const ranked = [...usable].sort((a, b) => {
      const aLast = a.id === input.lastMachineId ? 0 : 1;
      const bLast = b.id === input.lastMachineId ? 0 : 1;
      if (aLast !== bLast) return aLast - bLast;
      const aArch = input.affinityArch && a.arch === input.affinityArch ? 0 : 1;
      const bArch = input.affinityArch && b.arch === input.affinityArch ? 0 : 1;
      if (aArch !== bArch) return aArch - bArch;
      const aFree = a.maxConcurrent - a.activeLeases;
      const bFree = b.maxConcurrent - b.activeLeases;
      if (aFree !== bFree) return bFree - aFree;
      return a.id < b.id ? -1 : 1;
    });
    const best = ranked[0]!;
    return { kind: "machine", machineId: best.id, reason: "Compatible own machine available" };
  }

  if (input.preference === "own_machines_only") {
    return {
      kind: "none",
      code: "NO_COMPATIBLE_MACHINE",
      reason:
        "No compatible online machine with free capacity, and your preference is own machines only.",
    };
  }

  if (!input.cloudAuthorized) {
    return {
      kind: "none",
      code: "CLOUD_NOT_AUTHORIZED",
      reason:
        "Managed cloud compute is not authorized (spending or concurrency limit reached) and no own machine is available.",
    };
  }
  return { kind: "cloudflare", reason: "Managed cloud compute authorized" };
}

/**
 * Where a lease currently executes. Contains no product-visible identity: the logical
 * sandbox id is the only identity that appears in threads, resources and preview URLs.
 */
export interface ExecutionTarget {
  readonly backend: ComputeBackend;
  /** Physical environment name = `${sandboxId}-g${generation}`; changes on every new lease. */
  readonly environmentId: string;
  readonly machineId: string | null;
}

/** Credentials required to reach a user-owned machine. Never leaves the trusted Worker/DO tier. */
export interface MachineAccess {
  /** Per-machine public hostname served only through that machine's Cloudflare Tunnel. */
  readonly endpoint: string;
  /** Per-machine OpenSandbox API key (independently revocable by deleting the machine). */
  readonly apiKey: string;
}

/** A lease is valid for this long without renewal; bounds how long an orphaned environment can run. */
export const LEASE_TTL_MS = 10 * 60_000;

export function environmentIdFor(sandboxId: string, generation: number): string {
  return `${sandboxId}-g${generation}`;
}
