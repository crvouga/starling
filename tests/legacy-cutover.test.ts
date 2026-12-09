import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { UserToThreadCommandSchema } from "../src/domain/ops.ts";
import { wrapNodeSqlite } from "../src/local/sqlite.ts";
import { THREAD_SOURCE_DDL, USER_SOURCE_DDL } from "../src/sync/schema.ts";
import { ThreadStore } from "../src/worker/thread-store.ts";
import { UserStore } from "../src/worker/user-store.ts";

const NEW_THREAD_COLUMNS = [
  "agent_run_id",
  "agent_run_status",
  "agent_error_code",
  "agent_error_message",
  "agent_state_seq",
  "queued_count",
  "pending_approvals",
  "sandbox_id",
];

/** A database as the legacy single-User-DO layout left it: conversation tables beside `threads`, old columns only. */
function legacyDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(USER_SOURCE_DDL);
  db.exec(THREAD_SOURCE_DDL);
  for (const c of NEW_THREAD_COLUMNS) db.exec(`ALTER TABLE threads DROP COLUMN ${c}`);
  db.exec("ALTER TABLE user_profile DROP COLUMN compute_preference");
  db.exec("DROP TABLE sandboxes; DROP TABLE machines;");
  db.exec("CREATE TABLE private_active_sandboxes (sandbox_id TEXT PRIMARY KEY)");
  return db;
}

function seed(db: DatabaseSync): void {
  db.exec(`INSERT INTO user_profile (user_id, login, updated_at_ms) VALUES ('u1', 'alice', 1)`);
  const thread = `INSERT INTO threads (id, user_id, title, model, effort, created_at_ms, updated_at_ms) VALUES (?, 'u1', 'T', 'm', 'medium', 1, 1)`;
  db.prepare(thread).run("thr_a");
  db.prepare(thread).run("thr_b");
  const msg = db.prepare(`INSERT INTO messages (id, thread_id, seq, role, text, run_id, streaming, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`);
  msg.run("m1", "thr_a", 1, "user", "hello", null, 0);
  msg.run("m2", "thr_a", 2, "assistant", "partial", "run_1", 1);
  msg.run("m3", "thr_b", 1, "user", "other thread", null, 0);
  db.prepare(`INSERT INTO runs (id, thread_id, seq, status, started_at_ms, updated_at_ms) VALUES ('run_1', 'thr_a', 1, 'running', 1, 1)`).run();
  db.prepare(`INSERT INTO runs (id, thread_id, seq, status, started_at_ms, updated_at_ms, completed_at_ms) VALUES ('run_2', 'thr_b', 1, 'completed', 1, 1, 2)`).run();
  db.prepare(`INSERT INTO private_active_sandboxes VALUES ('old')`).run();
}

const tableNames = (db: DatabaseSync) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);

describe("cutover from the legacy single-DO layout", () => {
  it("adds missing columns, ships conversation rows to Thread DOs, and deletes them only after acknowledgement", () => {
    const db = legacyDb();
    seed(db);
    const store = new UserStore(wrapNodeSqlite(db));

    // Schema caught up; the legacy side table is gone.
    const cols = (db.prepare("PRAGMA table_info(threads)").all() as { name: string }[]).map((c) => c.name);
    for (const c of NEW_THREAD_COLUMNS) expect(cols).toContain(c);
    expect(tableNames(db)).not.toContain("private_active_sandboxes");

    // The thread that was mid-run surfaces a clear failure instead of a phantom "working" state.
    const a = db.prepare("SELECT agent_run_status, agent_error_code FROM threads WHERE id = 'thr_a'").get() as Record<string, unknown>;
    expect(a).toMatchObject({ agent_run_status: "failed", agent_error_code: "RUN_INTERRUPTED" });

    // Nothing is deleted before the Thread DO acknowledges.
    expect(store.pendingCommandCount()).toBeGreaterThan(0);
    expect((db.prepare("SELECT COUNT(*) AS c FROM messages").get() as { c: number }).c).toBe(3);

    // Deliver every chunk to the owning Thread DO (each with its own database), twice to prove idempotence.
    const threadDbs = new Map<string, { db: DatabaseSync; store: ThreadStore }>();
    const threadFor = (id: string) => {
      let t = threadDbs.get(id);
      if (!t) {
        const tdb = new DatabaseSync(":memory:");
        const ts = new ThreadStore(wrapNodeSqlite(tdb));
        ts.initialize({ threadId: id, ownerUserId: "u1", title: "T", model: "m", effort: "medium" });
        t = { db: tdb, store: ts };
        threadDbs.set(id, t);
      }
      return t;
    };
    for (let guard = 0; guard < 20 && store.pendingCommandCount() > 0; guard++) {
      for (const command of store.dueCommands(50)) {
        const parsed = UserToThreadCommandSchema.parse(command);
        if (parsed.kind !== "import_legacy") throw new Error("unexpected command");
        const t = threadFor(parsed.threadId);
        t.store.importLegacyRows(parsed.table, parsed.rows);
        t.store.importLegacyRows(parsed.table, parsed.rows); // redelivery is harmless
        store.settleCommand(parsed.opId, true);
      }
    }

    expect(store.pendingCommandCount()).toBe(0);
    for (const t of ["messages", "timeline_items", "runs", "queued_commands", "approvals"]) expect(tableNames(db)).not.toContain(t);

    const a1 = threadFor("thr_a").db;
    expect((a1.prepare("SELECT id FROM messages ORDER BY seq").all() as { id: string }[]).map((r) => r.id)).toEqual(["m1", "m2"]);
    expect(a1.prepare("SELECT streaming FROM messages WHERE id = 'm2'").get()).toMatchObject({ streaming: 0 });
    expect(a1.prepare("SELECT status, error_code FROM runs WHERE id = 'run_1'").get()).toMatchObject({ status: "failed", error_code: "RUN_INTERRUPTED" });
    const b1 = threadFor("thr_b").db;
    expect((b1.prepare("SELECT id FROM messages").all() as { id: string }[]).map((r) => r.id)).toEqual(["m3"]); // no cross-thread leakage
    expect(b1.prepare("SELECT status FROM runs").get()).toMatchObject({ status: "completed" });
  });

  it("a crash after enqueue but before acknowledgement re-sends the same chunks (no loss, no duplication)", () => {
    const db = legacyDb();
    seed(db);
    const first = new UserStore(wrapNodeSqlite(db));
    const queued = first.pendingCommandCount();
    const second = new UserStore(wrapNodeSqlite(db)); // restart before any ack
    expect(second.pendingCommandCount()).toBe(queued);
    expect((db.prepare("SELECT COUNT(*) AS c FROM messages").get() as { c: number }).c).toBe(3);
  });

  it("a fresh database has nothing to migrate", () => {
    const db = new DatabaseSync(":memory:");
    const store = new UserStore(wrapNodeSqlite(db));
    expect(store.pendingCommandCount()).toBe(0);
    expect(tableNames(db)).not.toContain("messages");
  });
});
