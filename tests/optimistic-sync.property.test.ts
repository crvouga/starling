import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { threadSource, type SyncSource } from "../src/sync/schema.ts";
import { propertyRuns, propertyTimeout } from "./helpers/property-budget.ts";
import { dumpSource, makeRig, settle, FakeServer } from "./helpers/sync-rig.ts";

/**
 * Optimistic sync under arbitrary interleavings.
 *
 * One reactive client replica (local SQLite + durable pending queue) talks to a real User store and
 * real per-thread stores through a transport that can go offline, lose responses and drop sockets,
 * while "another device" writes to the server. Whatever the interleaving:
 *   - revisions never move backwards, per source, independently;
 *   - after the network heals the pending queue drains;
 *   - the client's rows equal the server's authoritative rows, source by source.
 */

const THREADS = ["thr_a", "thr_b", "thr_c"] as const;

// One convergence run builds a whole rig and drains ~100 event-loop turns (~110ms on a laptop), so
// nightly caps it at 1000 runs (~2 min) instead of 5000. The no-download property is ~25ms a run.
const CONVERGE_RUNS = propertyRuns(40, 1_000);
const NO_DOWNLOAD_RUNS = propertyRuns(20);

type Cmd =
  | { t: "create"; thread: number }
  | { t: "send"; thread: number }
  | { t: "prefs"; theme: "light" | "dark" | "system" }
  | { t: "serverCreate"; thread: number }
  | { t: "serverSay"; thread: number }
  | { t: "open"; thread: number }
  | { t: "close"; thread: number }
  | { t: "offline" }
  | { t: "online" }
  | { t: "dropResponse" }
  | { t: "dropSockets" }
  | { t: "tick" };

const thread = fc.integer({ min: 0, max: THREADS.length - 1 });
const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 4, arbitrary: thread.map((i) => ({ t: "create", thread: i }) as const) },
  { weight: 6, arbitrary: thread.map((i) => ({ t: "send", thread: i }) as const) },
  { weight: 2, arbitrary: fc.constantFrom("light", "dark", "system").map((theme) => ({ t: "prefs", theme }) as const) },
  { weight: 2, arbitrary: thread.map((i) => ({ t: "serverCreate", thread: i }) as const) },
  { weight: 3, arbitrary: thread.map((i) => ({ t: "serverSay", thread: i }) as const) },
  { weight: 3, arbitrary: thread.map((i) => ({ t: "open", thread: i }) as const) },
  { weight: 2, arbitrary: thread.map((i) => ({ t: "close", thread: i }) as const) },
  { weight: 2, arbitrary: fc.constant({ t: "offline" } as const) },
  { weight: 3, arbitrary: fc.constant({ t: "online" } as const) },
  { weight: 1, arbitrary: fc.constant({ t: "dropResponse" } as const) },
  { weight: 2, arbitrary: fc.constant({ t: "dropSockets" } as const) },
  { weight: 2, arbitrary: fc.constant({ t: "tick" } as const) },
);

describe("optimistic sync (property-based)", () => {
  it("converges to the server projection with monotonic per-source revisions, whatever the interleaving", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(cmdArb, { minLength: 1, maxLength: 28 }), async (cmds) => {
        const server = new FakeServer();
        const rig = makeRig(server);
        await rig.coordinator.start();
        await settle(3);

        const created = new Set<string>(); // thread ids that exist on the server
        const lastRev = new Map<SyncSource, number>();
        const checkMonotonic = () => {
          for (const source of rig.engine.getKnownSources()) {
            const rev = rig.engine.getRev(source);
            if (rev === null) continue;
            expect(rev, `rev of ${source} regressed`).toBeGreaterThanOrEqual(lastRev.get(source) ?? 0);
            lastRev.set(source, rev);
          }
        };
        let msg = 0;

        for (const c of cmds) {
          const id = "thread" in c ? THREADS[c.thread]! : "";
          switch (c.t) {
            case "create":
              void rig.coordinator.mutate("createThread", { threadId: id, title: `T ${id}` }).catch(() => undefined);
              break;
            case "send":
              void rig.coordinator
                .mutate("sendMessage", { threadId: id, messageId: `m_${++msg}`, runId: `r_${msg}`, text: `hello ${msg}` })
                .catch(() => undefined);
              break;
            case "prefs":
              void rig.coordinator.mutate("updatePreferences", { theme: c.theme }).catch(() => undefined);
              break;
            case "serverCreate":
              if (!created.has(id) && !rig.server.user.getThreadMeta(id)) {
                rig.server.createThread(id, `Server ${id}`);
              }
              break;
            case "serverSay":
              if (rig.server.user.getThreadMeta(id)) rig.server.say(id, `from another device ${++msg}`);
              break;
            case "open":
              if (rig.server.user.getThreadMeta(id)) rig.coordinator.subscribeThread(id);
              break;
            case "close":
              rig.coordinator.unsubscribeThread(id);
              break;
            case "offline":
              rig.server.online = false;
              break;
            case "online":
              rig.server.online = true;
              rig.coordinator.resume();
              break;
            case "dropResponse":
              rig.server.dropNextMutationResponse = true;
              break;
            case "dropSockets":
              rig.server.disconnectAll();
              break;
            case "tick":
              await settle(2);
              break;
          }
          await settle(1);
          for (const t of THREADS) if (rig.server.user.getThreadMeta(t)) created.add(t);
          checkMonotonic();
        }

        // Heal the network and let everything drain.
        rig.server.online = true;
        rig.server.dropNextMutationResponse = false;
        rig.coordinator.resume();
        await settle(25);
        for (const t of THREADS) {
          if (rig.server.user.getThreadMeta(t)) rig.coordinator.subscribeThread(t);
        }
        await settle(40);
        rig.coordinator.resume();
        await settle(25);
        checkMonotonic();

        // The durable queue drained: every mutation was either acknowledged or rolled back.
        expect(rig.engine.getPendingMutations()).toEqual([]);

        // The client equals the server, source by source.
        expect(dumpSource(rig.sql, "user")).toEqual(dumpSource(rig.server.userSql, "user"));
        expect(rig.engine.getRev("user")).toBe(rig.server.user.getCurrentRev());
        for (const t of THREADS) {
          const meta = rig.server.user.getThreadMeta(t);
          const source = threadSource(t);
          if (!meta) {
            // Never created on the server: a rejected optimistic create/send left nothing behind.
            expect(dumpSource(rig.sql, "user").threads?.some((r) => r.id === t) ?? false).toBe(false);
            continue;
          }
          expect(dumpSource(rig.sql, source), `rows of ${source}`).toEqual(dumpSource(rig.server.threads.get(t)!.sql, source));
          expect(rig.engine.getRev(source)).toBe(rig.server.thread(t).getCurrentRev());
          expect(rig.coordinator.getStatus().threads[t]).toMatchObject({ synced: true, error: null });
        }
        rig.coordinator.stop();
      }),
      { numRuns: CONVERGE_RUNS },
    );
  }, propertyTimeout(CONVERGE_RUNS, 600));

  it.each([false, true])("recovers an offline first open, including empty threads (messages=%s)", async (hasMessages) => {
    const server = new FakeServer();
    server.createThread("thr_a", "Offline thread");
    if (hasMessages) server.say("thr_a", "From another device");
    const rig = makeRig(server);
    try {
      await rig.coordinator.start();
      server.online = false;
      rig.coordinator.subscribeThread("thr_a");
      await settle(8);
      expect(rig.coordinator.getStatus().threads.thr_a).toMatchObject({ synced: false, error: "offline" });
      server.online = true;
      rig.coordinator.resume();
      await settle(20);
      expect(rig.coordinator.getStatus().threads.thr_a).toMatchObject({ synced: true, cached: true, error: null });
      expect(rig.engine.getRev(threadSource("thr_a"))).toBe(server.thread("thr_a").getCurrentRev());
      expect(dumpSource(rig.sql, threadSource("thr_a"))).toEqual(dumpSource(server.threads.get("thr_a")!.sql, threadSource("thr_a")));
    } finally { rig.coordinator.stop(); }
  });

  it("never downloads an unopened thread, however much optimistic work targets it", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(thread, { minLength: 1, maxLength: 12 }), async (targets) => {
        const server = new FakeServer();
        for (const t of THREADS) server.createThread(t, t);
        for (const t of THREADS) server.say(t, `old history of ${t}`);
        const rig = makeRig(server);
        await rig.coordinator.start();
        await settle(4);
        let n = 0;
        for (const i of targets) {
          await rig.coordinator.mutate("sendMessage", { threadId: THREADS[i]!, messageId: `m_${++n}`, text: `x${n}` }).catch(() => undefined);
        }
        await settle(10);
        expect(rig.server.log.snapshots).toEqual(["user"]);
        for (const t of THREADS) {
          expect(dumpSource(rig.sql, threadSource(t)).messages ?? []).toEqual([]);
        }
        expect(rig.engine.getPendingMutations()).toEqual([]);
        rig.coordinator.stop();
      }),
      { numRuns: NO_DOWNLOAD_RUNS },
    );
  }, propertyTimeout(NO_DOWNLOAD_RUNS, 150));
});
