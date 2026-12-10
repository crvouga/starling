import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ComputePreference } from "../src/domain/compute.ts";
import type { LeaseGrant } from "../src/domain/ops.ts";
import { World } from "../src/local/world.ts";
import { propertyRuns, propertyTimeout } from "./helpers/property-budget.ts";

const USER = "user_prop";
const THREADS = ["t0", "t1", "t2", "t3"] as const;
const MACHINES = ["m1", "m2"] as const;
const PREFS: ComputePreference[] = ["automatic", "cloud_only", "own_machines_only"];
// ~7ms a run on a laptop: the full nightly 5000 runs fit in about a minute.
const SCHEDULING_RUNS = propertyRuns(60);

type Cmd =
  | { t: "acquire"; thread: number }
  | { t: "release"; thread: number }
  | { t: "commit"; thread: number; stale: boolean }
  | { t: "advance"; ms: number }
  | { t: "offline"; machine: number }
  | { t: "revoke"; machine: number }
  | { t: "pref"; pref: number }
  | { t: "limit"; n: number };

const cmd: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ t: fc.constant("acquire" as const), thread: fc.nat(3) }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant("release" as const), thread: fc.nat(3) }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant("commit" as const), thread: fc.nat(3), stale: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant("advance" as const), ms: fc.integer({ min: 1, max: 20 * 60_000 }) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("offline" as const), machine: fc.nat(1) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("revoke" as const), machine: fc.nat(1) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("pref" as const), pref: fc.nat(2) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("limit" as const), n: fc.integer({ min: 1, max: 4 }) }) },
);

describe("scheduling invariants (property-based)", () => {
  it("never double-books, never regresses a fence, never crosses a preference, never accepts a stale checkpoint", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(cmd, { minLength: 1, maxLength: 40 }), async (cmds) => {
        const world = new World();
        try {
          for (const id of THREADS) await world.mutate(USER, "createThread", { threadId: id });
          world.addMachine(USER, { machineId: "m1", maxConcurrent: 1 });
          world.addMachine(USER, { machineId: "m2", maxConcurrent: 2 });
          const store = world.userStore(USER);
          const apply = (op: Parameters<typeof world.user>[0] extends never ? never : unknown) => world.user(USER).applyThreadOp(op as never);

          let pref: ComputePreference = "automatic";
          let cloudLimit = 2;
          const lastGen = new Map<string, number>();
          const held = new Map<string, LeaseGrant>();
          const seenEnvs = new Set<string>();
          let n = 0;
          const activeCloud = () => {
            let c = 0;
            for (const t of THREADS) {
              const sandboxId = world.userSnapshot(USER).tables.threads!.find((r) => r.id === t)?.sandbox_id as string | null | undefined;
              const l = sandboxId ? store.getLeaseState(sandboxId) : null;
              if (l && l.status === "active" && l.expiresAtMs > world.clock.now() && l.backend === "cloudflare") c++;
            }
            return c;
          };

          for (const c of cmds) {
            switch (c.t) {
              case "acquire": {
                const res = apply({ kind: "acquire_lease", opId: `op${n++}`, threadId: THREADS[c.thread] }) as LeaseGrant | { status: "denied" };
                if (res.status === "granted") {
                  const g = res as LeaseGrant;
                  const prev = lastGen.get(g.sandboxId) ?? 0;
                  expect(g.generation).toBeGreaterThanOrEqual(prev);
                  // A new generation always means brand-new environment identity (no reuse across fences).
                  if (g.generation > prev) expect(seenEnvs.has(g.target.environmentId)).toBe(false);
                  seenEnvs.add(g.target.environmentId);
                  if (g.generation > prev && g.target.backend === "cloudflare") {
                    // Admission control: a NEW cloud placement never exceeds the limit in force at that moment.
                    expect(activeCloud()).toBeLessThanOrEqual(cloudLimit);
                  }
                  lastGen.set(g.sandboxId, g.generation);
                  held.set(THREADS[c.thread]!, g);
                  if (pref === "cloud_only") expect(g.target.backend).toBe("cloudflare");
                  if (pref === "own_machines_only") expect(g.target.backend).toBe("opensandbox");
                }
                break;
              }
              case "release": {
                const g = held.get(THREADS[c.thread]!);
                if (g) apply({ kind: "release_lease", opId: `op${n++}`, sandboxId: g.sandboxId, generation: g.generation, reason: "idle" });
                break;
              }
              case "commit": {
                const g = held.get(THREADS[c.thread]!);
                if (!g) break;
                const gen = c.stale ? Math.max(1, g.generation - 1) : g.generation;
                const state = store.getLeaseState(g.sandboxId)!;
                const res = apply({
                  kind: "commit_checkpoint", opId: `op${n++}`, sandboxId: g.sandboxId, generation: gen, seq: n,
                  manifestKey: `tenants/x/checkpoints/${n}`, sizeBytes: 1, arch: "amd64", uploadedBytes: 0, uploadedObjects: 0,
                }) as { status: string };
                // A commit is only ever accepted from the current, still-active generation.
                if (res.status === "ok") {
                  expect(gen).toBe(state.generation);
                  // Expired-but-unsuperseded is fine (nobody else holds the sandbox); fenced/released never is.
                  expect(["active", "expired"]).toContain(state.status);
                }
                if (gen !== state.generation) expect(res.status).toBe("denied");
                break;
              }
              case "advance":
                await world.advance(c.ms);
                break;
              case "offline":
                store.markMachineOffline(MACHINES[c.machine]!);
                break;
              case "revoke":
                world.user(USER).revokeMachine(MACHINES[c.machine]!).catch(() => undefined);
                break;
              case "pref":
                pref = PREFS[c.pref]!;
                await world.mutate(USER, "updatePreferences", { computePreference: pref });
                break;
              case "limit":
                cloudLimit = c.n;
                await world.mutate(USER, "updatePreferences", { maxConcurrentSandboxes: c.n });
                break;
            }

            // ---- invariants, checked after every command ----
            const sb = world.userSnapshot(USER).tables;
            const now = world.clock.now();
            let cloudActive = 0;
            const perMachine = new Map<string, number>();
            for (const t of THREADS) {
              const sandboxId = (sb.threads ?? []).find((r) => r.id === t)?.sandbox_id as string | null | undefined;
              if (!sandboxId) continue;
              const l = store.getLeaseState(sandboxId);
              if (l && l.status === "active" && l.expiresAtMs > now) {
                if (l.backend === "cloudflare") cloudActive++;
                else perMachine.set(l.machineId!, (perMachine.get(l.machineId!) ?? 0) + 1);
              }
            }
            expect(perMachine.get("m1") ?? 0).toBeLessThanOrEqual(1);
            expect(perMachine.get("m2") ?? 0).toBeLessThanOrEqual(2);
            // Exactly one lease row (hence at most one valid lease) per logical sandbox.
            const sandboxes = (sb.sandboxes ?? []).map((s) => s.id);
            expect(new Set(sandboxes).size).toBe(sandboxes.length);
          }
          void apply;
        } finally {
          await world.dispose();
        }
      }),
      { numRuns: SCHEDULING_RUNS },
    );
  }, propertyTimeout(SCHEDULING_RUNS, 50));
});
