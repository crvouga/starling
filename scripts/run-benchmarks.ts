#!/usr/bin/env node
/**
 * Starling benchmarks (`npm run bench`) at 1, 5 and 15 concurrent threads.
 *
 * What this measures: the REAL control-plane logic (User/Thread runtimes, stores, sync client engine,
 * checkpoint/restore against real processes and real tar) running in-process on THIS machine through
 * `World` (src/local/world.ts), with in-memory R2, a scripted model and a virtual clock for lease
 * time. Wall-clock numbers are `performance.now()` on this host.
 *
 * What it does NOT measure, and says so: anything that needs Cloudflare, an OpenSandbox host, a
 * tunnel, R2, Workers AI or a browser. Those rows are printed as "not measured". Nothing here is
 * estimated, extrapolated or taken from a data sheet; there are no pass/fail latency budgets because
 * a budget without a real-infrastructure measurement would be an invented number.
 *
 * Invariants (zero idle billing, zero allocation for reasoning-only threads, one allocation per
 * executing thread) ARE asserted; a violation exits non-zero.
 */
import { arch, cpus, platform, release } from "node:os";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import type { ThreadToUserOp } from "../src/domain/ops.ts";
import { createSimulatedAi } from "../src/local/scripted-ai.ts";
import { wrapNodeSqlite } from "../src/local/sqlite.ts";
import { World } from "../src/local/world.ts";
import { LocalReplicaEngine } from "../src/sync/client-engine.ts";
import { getThreads, getThreadSnapshot } from "../src/sync/queries.ts";

const USER = "user_bench";
const LEVELS = [1, 5, 15] as const;
const MINUTE = 60_000;

// ---------------------------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------------------------

interface Stat {
  readonly n: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
  readonly mean: number;
}

function stat(samples: readonly number[]): Stat | null {
  if (samples.length === 0) return null;
  const s = [...samples].sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]!;
  return { n: s.length, p50: at(50), p95: at(95), max: s[s.length - 1]!, mean: s.reduce((a, b) => a + b, 0) / s.length };
}

const ms = (v: number) => (v < 10 ? v.toFixed(3) : v < 100 ? v.toFixed(2) : v.toFixed(1));
const fmt = (s: Stat | null) => (s ? `p50 ${ms(s.p50)} / p95 ${ms(s.p95)} / max ${ms(s.max)} ms (n=${s.n})` : "—");

async function timed<T>(fn: () => Promise<T> | T): Promise<[T, number]> {
  const t0 = performance.now();
  const out = await fn();
  return [out, performance.now() - t0];
}

// ---------------------------------------------------------------------------------------------
// Instrumentation of the real objects
// ---------------------------------------------------------------------------------------------

/** Wraps the User runtime's thread→user entry point to time every control-plane op by kind. */
function instrumentUserOps(world: World): Map<string, number[]> {
  const byKind = new Map<string, number[]>();
  const rt = world.user(USER);
  const original = rt.applyThreadOp.bind(rt);
  rt.applyThreadOp = (raw: unknown) => {
    const t0 = performance.now();
    try {
      return original(raw);
    } finally {
      const kind = String((raw as { kind?: string }).kind);
      const list = byKind.get(kind) ?? [];
      list.push(performance.now() - t0);
      byKind.set(kind, list);
    }
  };
  return byKind;
}

function listenBytes(world: World, threadIds: readonly string[]) {
  const sinks = [world.subscribeUser(USER), ...threadIds.map((id) => world.subscribeThread(USER, id))];
  return {
    summary() {
      let patchBytes = 0;
      let patchMessages = 0;
      let deltaBytes = 0;
      let deltaMessages = 0;
      for (const sink of sinks) {
        for (const m of sink.messages) {
          const size = JSON.stringify(m).length;
          if (m.type === "stream_delta") {
            deltaBytes += size;
            deltaMessages++;
          } else {
            patchBytes += size;
            patchMessages++;
          }
        }
      }
      return { patchBytes, patchMessages, deltaBytes, deltaMessages };
    },
    close: () => sinks.forEach((s) => s.close()),
  };
}

async function objectStoreBytes(world: World): Promise<{ objects: number; bytes: number }> {
  const { objects } = await world.objects.list({});
  return { objects: objects.length, bytes: objects.reduce((a, o) => a + o.size, 0) };
}

// ---------------------------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------------------------

interface ExecutionRun {
  readonly level: number;
  readonly backend: "cloudflare (local stand-in)" | "own machine (local stand-in)";
  readonly createThread: Stat | null;
  readonly sendMessage: Stat | null;
  readonly firstTurnWallMs: number;
  readonly opLatency: Record<string, Stat | null>;
  readonly allocations: number;
  readonly execCompleted: number;
  readonly execRefused: number;
  readonly userCommitsPerThread: number;
  readonly threadCommitsPerThread: number;
  readonly sync: ReturnType<ReturnType<typeof listenBytes>["summary"]>;
  readonly checkpointAndSleepWallMs: number;
  readonly checkpointStore: { objects: number; bytes: number };
  readonly restoreTurnWallMs: number;
  readonly allocationsAfterRestore: number;
  readonly restoredIntact: number;
  readonly idleAlarmsAfter3h: number;
  readonly idleBilledSecondsDuring3hIdle: number;
}

async function runExecution(level: number, backend: "cloud" | "machine"): Promise<ExecutionRun> {
  const world = new World({ ai: createSimulatedAi() });
  try {
    if (backend === "machine") {
      world.addMachine(USER, { machineId: "mach_bench", maxConcurrent: Math.max(level, 2) });
      await world.mutate(USER, "updatePreferences", { computePreference: "own_machines_only" });
    } else {
      // The schema caps concurrent cloud sandboxes at 10; at 15 the limit itself is part of the result.
      await world.mutate(USER, "updatePreferences", { computePreference: "cloud_only", maxConcurrentSandboxes: Math.min(level, 10) });
    }
    const opTimes = instrumentUserOps(world);
    const ids = Array.from({ length: level }, (_, i) => `thr_bench_${i}`);
    const bytes = listenBytes(world, ids);
    const userRev0 = world.userStore(USER).getCurrentRev();

    const createTimes: number[] = [];
    for (const id of ids) {
      const [, t] = await timed(() => world.mutate(USER, "createThread", { threadId: id, title: `Bench ${id}` }));
      createTimes.push(t);
    }

    // All threads execute concurrently, like N tabs working at once.
    const sendTimes: number[] = [];
    const [, firstTurnWallMs] = await timed(async () => {
      await Promise.all(
        ids.map(async (id) => {
          const [, t] = await timed(() => world.send(USER, id, `/exec echo "work of ${id}" > result.txt && cat result.txt`));
          sendTimes.push(t);
        }),
      );
      await world.settle();
    });

    let execCompleted = 0;
    let execRefused = 0;
    for (const id of ids) {
      const items = ((await world.threadSnapshot(USER, id)).tables.timeline_items ?? []) as Array<Record<string, unknown>>;
      for (const it of items) {
        if (it.title !== "exec_command") continue;
        if (it.status === "completed") execCompleted++;
        else execRefused++;
      }
    }
    const allocations = world.allocations.length;
    const userCommitsPerThread = (world.userStore(USER).getCurrentRev() - userRev0) / level;
    const threadCommitsPerThread = ids.reduce((a, id) => a + world.threadStore(USER, id).getCurrentRev(), 0) / level;
    const checkpointTouched = ids.filter((id) => world.threadStore(USER, id).getSandboxSession() !== null);

    // "Checkpoint & sleep" every executing thread (what the idle timer does), then restore on fresh compute.
    const [, checkpointAndSleepWallMs] = await timed(async () => {
      await Promise.all(checkpointTouched.map((id) => world.thread(USER, id).sleepSandbox({ userId: USER, threadId: id })));
      await world.settle();
    });
    const checkpointStore = await objectStoreBytes(world);

    const [, restoreTurnWallMs] = await timed(async () => {
      await Promise.all(checkpointTouched.map((id) => world.send(USER, id, "/exec cat result.txt")));
      await world.settle();
    });
    let restoredIntact = 0;
    for (const id of checkpointTouched) {
      const items = ((await world.threadSnapshot(USER, id)).tables.timeline_items ?? []) as Array<Record<string, unknown>>;
      const last = items.filter((i) => i.title === "exec_command").at(-1);
      if (last && last.status === "completed" && String(last.output).includes(`work of ${id}`)) restoredIntact++;
    }
    const allocationsAfterRestore = world.allocations.length;

    // Idle: release everything, then three virtual hours with nothing running.
    await world.advance(15 * MINUTE);
    const billed0 = world.user(USER).getUsageReport().counters.sandboxActiveSeconds;
    await world.advance(3 * 60 * MINUTE);
    const idleBilled = world.user(USER).getUsageReport().counters.sandboxActiveSeconds - billed0;
    const idleAlarms = world.pendingAlarms().length;

    const syncSummary = bytes.summary();
    bytes.close();
    return {
      level,
      backend: backend === "cloud" ? "cloudflare (local stand-in)" : "own machine (local stand-in)",
      createThread: stat(createTimes),
      sendMessage: stat(sendTimes),
      firstTurnWallMs,
      opLatency: Object.fromEntries([...opTimes.entries()].map(([k, v]) => [k, stat(v)])),
      allocations,
      execCompleted,
      execRefused,
      userCommitsPerThread,
      threadCommitsPerThread,
      sync: syncSummary,
      checkpointAndSleepWallMs,
      checkpointStore,
      restoreTurnWallMs,
      allocationsAfterRestore,
      restoredIntact,
      idleAlarmsAfter3h: idleAlarms,
      idleBilledSecondsDuring3hIdle: idleBilled,
    };
  } finally {
    await world.dispose();
  }
}

interface ReasoningRun {
  readonly level: number;
  readonly wallMs: number;
  readonly allocations: number;
  readonly leaseOps: number;
  readonly userCommitsPerThread: number;
}

async function runReasoningOnly(level: number): Promise<ReasoningRun> {
  const world = new World({ ai: createSimulatedAi() });
  try {
    const ids = Array.from({ length: level }, (_, i) => `thr_reason_${i}`);
    const rev0 = world.userStore(USER).getCurrentRev();
    const [, wallMs] = await timed(async () => {
      await Promise.all(ids.map((id) => world.startThread(USER, "Explain the difference between a mutex and a semaphore", { threadId: id })));
      await world.settle();
    });
    return {
      level,
      wallMs,
      allocations: world.allocations.length,
      leaseOps: world.opLog.filter((o: ThreadToUserOp) => o.kind === "acquire_lease").length,
      userCommitsPerThread: (world.userStore(USER).getCurrentRev() - rev0) / level,
    };
  } finally {
    await world.dispose();
  }
}

interface ClientRun {
  readonly level: number;
  readonly messagesPerThread: number;
  readonly optimisticSendMessage: Stat | null;
  readonly optimisticCreateThread: Stat | null;
  readonly threadListQuery: Stat | null;
  readonly threadSnapshotQuery: Stat | null;
}

/** The browser replica: how long until an optimistic mutation is visible in local SQLite, and local reads. */
function runClient(level: number, messagesPerThread = 20): ClientRun {
  const engine = new LocalReplicaEngine(wrapNodeSqlite(new DatabaseSync(":memory:")));
  engine.initializeForUser(USER);
  let n = 0;
  const now = () => Date.now();
  const createTimes: number[] = [];
  const sendTimes: number[] = [];
  const ids = Array.from({ length: level }, (_, i) => `thr_client_${i}`);
  for (const id of ids) {
    const t0 = performance.now();
    engine.enqueueOptimisticMutation({ mutationId: `m${++n}`, name: "createThread", input: { threadId: id, title: id }, createdAtMs: now() });
    createTimes.push(performance.now() - t0);
  }
  for (let i = 0; i < messagesPerThread; i++) {
    for (const id of ids) {
      const t0 = performance.now();
      engine.enqueueOptimisticMutation({
        mutationId: `m${++n}`,
        name: "sendMessage",
        input: { threadId: id, messageId: `msg${n}`, runId: `run${n}`, text: `message ${n} `.repeat(8) },
        createdAtMs: now(),
      });
      sendTimes.push(performance.now() - t0);
    }
  }
  const listTimes: number[] = [];
  const snapTimes: number[] = [];
  for (let i = 0; i < 50; i++) {
    let t0 = performance.now();
    engine.runQuery(getThreads, {});
    listTimes.push(performance.now() - t0);
    t0 = performance.now();
    engine.runQuery(getThreadSnapshot, { threadId: ids[i % ids.length]!, nowMs: now() });
    snapTimes.push(performance.now() - t0);
  }
  return {
    level,
    messagesPerThread,
    optimisticSendMessage: stat(sendTimes),
    optimisticCreateThread: stat(createTimes),
    threadListQuery: stat(listTimes),
    threadSnapshotQuery: stat(snapTimes),
  };
}

// ---------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------

const NOT_MEASURED: ReadonlyArray<readonly [string, string]> = [
  ["Cloudflare container cold start / wake latency", "needs a deployed Cloudflare Sandbox; the local stand-in is a temp directory"],
  ["OpenSandbox + Cloudflare Tunnel round-trip and exec latency", "needs a real user machine behind a tunnel"],
  ["Checkpoint upload / restore time against R2", "R2 is in-memory here; only the local tar/restore CPU time above is real"],
  ["Durable Object wall-clock duration, request counts and billed GB-s", "needs deployed Durable Objects; commits/thread above are revision counts, not billed rows"],
  ["Workers AI latency, token throughput and cost", "the model is scripted"],
  ["Browser rendering, WebSocket fan-out and real network sync latency", "no browser or network; sync bytes above are serialized message sizes"],
  ["Dollar cost of any run", "no real usage was incurred; see the usage report for estimates derived from list prices"],
];

function row(cells: readonly string[]): string {
  return `| ${cells.join(" | ")} |`;
}

function render(report: {
  exec: ExecutionRun[];
  reasoning: ReasoningRun[];
  client: ClientRun[];
  violations: string[];
}): string {
  const out: string[] = [
    "# Starling benchmarks",
    "",
    `Generated ${new Date().toISOString()} on Node ${process.version}, ${platform()} ${release()} (${arch()}), ${cpus()[0]?.model ?? "unknown CPU"} × ${cpus().length}.`,
    "",
    "All numbers below were measured in-process on this host (see the header of `scripts/run-benchmarks.ts`).",
    "Rows listed under *Not measured* need real infrastructure and are deliberately absent from the numbers.",
    "",
    "Reading the wall-clock rows: every simulated Durable Object runs on this one Node thread, so N concurrent threads",
    "contend for a single CPU here, which production Durable Objects do not. Treat them as relative cost of the logic,",
    "not as a prediction of production latency. The cloud scenario caps concurrent sandboxes at the schema maximum (10),",
    "so at 15 threads five are refused (`exec refused`): that is the spend/concurrency limit working, not a failure.",
    "",
    "## Executing threads (lazy sandbox, checkpoint, restore on fresh compute)",
    "",
  ];
  for (const backend of ["cloudflare (local stand-in)", "own machine (local stand-in)"] as const) {
    const runs = report.exec.filter((r) => r.backend === backend);
    if (runs.length === 0) continue;
    out.push(`### ${backend}`, "", row(["Metric", ...runs.map((r) => `${r.level} thread${r.level > 1 ? "s" : ""}`)]), row(["---", ...runs.map(() => "---:")]));
    const line = (label: string, f: (r: ExecutionRun) => string) => out.push(row([label, ...runs.map(f)]));
    line("createThread (User DO mutation), ms", (r) => (r.createThread ? `${ms(r.createThread.p50)} / ${ms(r.createThread.p95)}` : "—"));
    line("sendMessage accepted (Thread DO mutation), ms", (r) => (r.sendMessage ? `${ms(r.sendMessage.p50)} / ${ms(r.sendMessage.p95)}` : "—"));
    line("first turn, all threads concurrently, wall ms", (r) => ms(r.firstTurnWallMs));
    line("exec completed / refused", (r) => `${r.execCompleted} / ${r.execRefused}`);
    line("environments allocated (first turn)", (r) => String(r.allocations));
    line("User DO commits per thread (first turn)", (r) => r.userCommitsPerThread.toFixed(1));
    line("Thread DO commits per thread (first turn)", (r) => r.threadCommitsPerThread.toFixed(1));
    line("sync patches: messages / bytes", (r) => `${r.sync.patchMessages} / ${r.sync.patchBytes}`);
    line("sync stream deltas: messages / bytes", (r) => `${r.sync.deltaMessages} / ${r.sync.deltaBytes}`);
    line("checkpoint & sleep, all threads, wall ms", (r) => ms(r.checkpointAndSleepWallMs));
    line("checkpoint store: objects / bytes", (r) => `${r.checkpointStore.objects} / ${r.checkpointStore.bytes}`);
    line("restore on fresh compute + turn, wall ms", (r) => ms(r.restoreTurnWallMs));
    line("workspaces restored intact", (r) => `${r.restoredIntact} / ${r.level - r.execRefused}`);
    line("environments allocated (after restore)", (r) => String(r.allocationsAfterRestore));
    line("pending alarms after 3 h idle", (r) => String(r.idleAlarmsAfter3h));
    line("sandbox seconds billed during 3 h idle", (r) => String(r.idleBilledSecondsDuring3hIdle));
    out.push("");
    const kinds = new Set(runs.flatMap((r) => Object.keys(r.opLatency)));
    out.push("User DO op latency by kind, p50 / p95 ms (in-process; no network hop):", "", row(["Op", ...runs.map((r) => `${r.level}`)]), row(["---", ...runs.map(() => "---:")]));
    for (const kind of [...kinds].sort()) {
      out.push(row([kind, ...runs.map((r) => { const s = r.opLatency[kind]; return s ? `${ms(s.p50)} / ${ms(s.p95)} (n=${s.n})` : "—"; })]));
    }
    out.push("");
  }

  out.push("## Reasoning-only threads (must not allocate compute)", "", row(["Threads", "wall ms", "environments allocated", "lease ops", "User DO commits/thread"]), row(["---:", "---:", "---:", "---:", "---:"]));
  for (const r of report.reasoning) out.push(row([String(r.level), ms(r.wallMs), String(r.allocations), String(r.leaseOps), r.userCommitsPerThread.toFixed(1)]));

  out.push("", "## Browser replica (local SQLite, optimistic mutations)", "", row(["Threads (× messages)", "optimistic sendMessage", "optimistic createThread", "thread list query", "thread snapshot query"]), row(["---", "---", "---", "---", "---"]));
  for (const r of report.client) {
    out.push(row([`${r.level} × ${r.messagesPerThread}`, fmt(r.optimisticSendMessage), fmt(r.optimisticCreateThread), fmt(r.threadListQuery), fmt(r.threadSnapshotQuery)]));
  }
  out.push("(`node:sqlite` stands in for the browser's SQLite WASM; browser numbers are not measured.)", "", "## Not measured", "", row(["Item", "Why"]), row(["---", "---"]));
  for (const [item, why] of NOT_MEASURED) out.push(row([item, why]));

  out.push("", `## Invariants: ${report.violations.length === 0 ? "all held" : "VIOLATED"}`, "");
  for (const v of report.violations) out.push(`- ${v}`);
  out.push("", "<details><summary>Raw JSON</summary>", "", "```json", JSON.stringify({ exec: report.exec, reasoning: report.reasoning, client: report.client }, null, 2), "```", "</details>");
  return out.join("\n");
}

// ---------------------------------------------------------------------------------------------

const exec: ExecutionRun[] = [];
const reasoning: ReasoningRun[] = [];
const client: ClientRun[] = [];
const violations: string[] = [];

for (const level of LEVELS) {
  exec.push(await runExecution(level, "machine"));
  exec.push(await runExecution(level, "cloud"));
  reasoning.push(await runReasoningOnly(level));
  client.push(runClient(level));
}

for (const r of exec) {
  const where = `${r.backend}, ${r.level} thread(s)`;
  if (r.execCompleted + r.execRefused !== r.level) violations.push(`${where}: expected ${r.level} exec results, got ${r.execCompleted + r.execRefused}`);
  if (r.allocations !== r.execCompleted) violations.push(`${where}: ${r.allocations} environments for ${r.execCompleted} executing threads (expected one each)`);
  if (r.allocationsAfterRestore !== r.allocations + r.restoredIntact) violations.push(`${where}: restore allocated ${r.allocationsAfterRestore - r.allocations} environments for ${r.restoredIntact} restored threads`);
  if (r.restoredIntact !== r.execCompleted) violations.push(`${where}: only ${r.restoredIntact}/${r.execCompleted} workspaces restored intact`);
  if (r.idleBilledSecondsDuring3hIdle !== 0) violations.push(`${where}: ${r.idleBilledSecondsDuring3hIdle}s billed while idle`);
  if (r.idleAlarmsAfter3h !== 0) violations.push(`${where}: ${r.idleAlarmsAfter3h} alarms still pending after idle release`);
}
for (const r of reasoning) {
  if (r.allocations !== 0 || r.leaseOps !== 0) violations.push(`reasoning-only, ${r.level} thread(s): ${r.allocations} allocations, ${r.leaseOps} lease ops (expected 0)`);
}

console.log(render({ exec, reasoning, client, violations }));
if (violations.length > 0) process.exitCode = 1;
