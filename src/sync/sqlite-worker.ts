/// <reference lib="webworker" />
import sqlite3InitModule, { type Database, type SqlValue } from "@sqlite.org/sqlite-wasm";
import type { SqlCursor, SqlStoragePort } from "../worker/storage.ts";
import { LocalReplicaEngine, type StreamDeltaOverlay } from "./client-engine.ts";
import type { SyncMutationName } from "./mutations.ts";
import {
  getAllSandboxes,
  getMachines,
  getMessages,
  getProfile,
  getResources,
  getThreadSandbox,
  getThreadSnapshot,
  getThreads,
  getWorkspaceResources,
  getUsageSummary,
} from "./queries.ts";
import type { SyncPatch, SyncSnapshot, SyncSource } from "./schema.ts";

export type WorkerQueryName =
  | "getProfile"
  | "getThreads"
  | "getWorkspaceResources"
  | "getMessages"
  | "getResources"
  | "getThreadSnapshot"
  | "getMachines"
  | "getThreadSandbox"
  | "getAllSandboxes"
  | "getUsageSummary";

const QUERY_MAP = {
  getProfile,
  getThreads,
  getWorkspaceResources,
  getMessages,
  getResources,
  getThreadSnapshot,
  getMachines,
  getThreadSandbox,
  getAllSandboxes,
  getUsageSummary,
} as const;

export type SqliteWorkerRequest =
  | { id: number; type: "init"; userId: string; defaultModel?: string }
  | { id: number; type: "applySnapshot"; snapshot: SyncSnapshot }
  | { id: number; type: "applyPatch"; patch: SyncPatch }
  | {
      id: number;
      type: "enqueueMutation";
      mutationId: string;
      name: SyncMutationName;
      input: unknown;
      createdAtMs: number;
    }
  | { id: number; type: "rejectMutation"; mutationId: string }
  | { id: number; type: "acknowledgeMutation"; mutationId: string }
  | { id: number; type: "applyStreamOverlay"; delta: StreamDeltaOverlay }
  | { id: number; type: "clearStreamOverlays"; threadId: string }
  | { id: number; type: "getRev"; source: SyncSource }
  | { id: number; type: "query"; name: WorkerQueryName; params: unknown }
  | { id: number; type: "getPending" }
  | { id: number; type: "wipe" };

export type SqliteWorkerResponse =
  | { id: number; ok: true; data: unknown }
  | { id: number; ok: false; error: string };

let sqlite3Promise: ReturnType<typeof sqlite3InitModule> | null = null;
let db: Database | null = null;
let engine: LocalReplicaEngine | null = null;
let storageBackend: "opfs-sahpool" | "memory" = "memory";
let activePoolUtil: { wipeFiles?: () => Promise<void> } | null = null;
let lockReleaseResolve: (() => void) | null = null;

function wrapSqliteWasmDb(database: Database): SqlStoragePort {
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T> {
      const trimmed = query.trim();
      const bind = bindings.length > 0 ? (bindings as SqlValue[]) : undefined;
      if (/^(SELECT|WITH|PRAGMA)\b/i.test(trimmed)) {
        const rows = database.selectObjects(trimmed, bind) as unknown as T[];
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length === 0) throw new Error("Expected at least one row");
            return rows[0]!;
          },
        };
      }
      if (bind) {
        database.exec(trimmed, { bind });
      } else {
        database.exec(trimmed);
      }
      return {
        toArray: () => [],
        one: () => {
          throw new Error("Non-SELECT statement returned no rows");
        },
      };
    },
  };
}

function safeUserDir(userId: string): string {
  const clean = userId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  return `/starling-replica-${clean || "anon"}`;
}

function releaseOpfsLock(): void {
  if (lockReleaseResolve) {
    lockReleaseResolve();
    lockReleaseResolve = null;
  }
}

async function tryAcquireExclusiveTabLock(lockName: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !("locks" in navigator)) {
    return true;
  }
  return new Promise<boolean>((resolve) => {
    void navigator.locks.request(lockName, { ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(false);
        return;
      }
      resolve(true);
      return new Promise<void>((release) => {
        lockReleaseResolve = release;
      });
    });
  });
}

async function openDatabaseForUser(
  userId: string,
  defaultModel?: string,
): Promise<{
  backend: "opfs-sahpool" | "memory";
  reset: boolean;
  lastRev: number;
  hasUserSnapshot: boolean;
}> {
  if (db) {
    try {
      db.close();
    } catch {}
    db = null;
    engine = null;
  }
  releaseOpfsLock();
  activePoolUtil = null;

  if (!sqlite3Promise) {
    sqlite3Promise = sqlite3InitModule();
  }
  const sqlite3 = await sqlite3Promise;
  const dir = safeUserDir(userId);
  const vfsName = `starling_sah_${userId.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 24)}`;

  const acquiredLock = await tryAcquireExclusiveTabLock(`starling-opfs:${dir}`);
  if (acquiredLock && typeof sqlite3.installOpfsSAHPoolVfs === "function") {
    try {
      const poolUtil = await sqlite3.installOpfsSAHPoolVfs({
        name: vfsName,
        directory: dir,
        initialCapacity: 6,
        preserveOnInitFailure: true,
      });
      activePoolUtil = poolUtil as unknown as { wipeFiles?: () => Promise<void> };
      const opfsDb = new poolUtil.OpfsSAHPoolDb("/replica.sqlite3");
      // Corruption check on persisted OPFS replica
      const checkRows = opfsDb.selectObjects("PRAGMA quick_check");
      const firstVal = checkRows[0] ? Object.values(checkRows[0])[0] : "ok";
      if (firstVal !== "ok") {
        opfsDb.close();
        if (typeof activePoolUtil.wipeFiles === "function") {
          await activePoolUtil.wipeFiles();
        }
        db = new poolUtil.OpfsSAHPoolDb("/replica.sqlite3");
      } else {
        db = opfsDb;
      }
      storageBackend = "opfs-sahpool";
    } catch {
      releaseOpfsLock();
      db = new sqlite3.oo1.DB(":memory:", "ct");
      storageBackend = "memory";
    }
  } else {
    db = new sqlite3.oo1.DB(":memory:", "ct");
    storageBackend = "memory";
  }

  engine = new LocalReplicaEngine(wrapSqliteWasmDb(db), { defaultModel });
  const initRes = engine.initializeForUser(userId);
  return {
    backend: storageBackend,
    reset: initRes.reset,
    lastRev: initRes.lastRev,
    hasUserSnapshot: initRes.hasUserSnapshot,
  };
}

function mergeStreamOverlaysIfNeeded(
  name: WorkerQueryName,
  params: unknown,
  result: unknown,
): unknown {
  if (!engine) return result;
  if (name === "getMessages" && Array.isArray(result)) {
    const tid = (params as { threadId?: string | null })?.threadId;
    if (!tid) return result;
    const overlays = engine.getStreamOverlaysForThread(tid);
    if (overlays.length === 0) return result;
    const merged = [...result] as Array<{ id: string; role: string; text: string; streaming?: boolean; createdAtMs: number; runId?: string }>;
    for (const ov of overlays) {
      const idx = merged.findIndex((m) => m.id === ov.messageId);
      if (idx >= 0) {
        merged[idx] = { ...merged[idx]!, text: ov.text, streaming: ov.streaming };
      } else {
        merged.push({
          id: ov.messageId,
          role: "assistant",
          text: ov.text,
          streaming: ov.streaming,
          createdAtMs: ov.createdAtMs,
          runId: ov.runId,
        });
      }
    }
    return merged;
  }
  if (name === "getThreadSnapshot" && result && typeof result === "object") {
    const snap = result as { id: string; messages: Array<{ id: string; role: string; text: string; streaming?: boolean; createdAtMs: number; runId?: string }> };
    const overlays = engine.getStreamOverlaysForThread(snap.id);
    if (overlays.length === 0) return result;
    const mergedMsgs = [...snap.messages];
    for (const ov of overlays) {
      const idx = mergedMsgs.findIndex((m) => m.id === ov.messageId);
      if (idx >= 0) {
        mergedMsgs[idx] = { ...mergedMsgs[idx]!, text: ov.text, streaming: ov.streaming };
      } else {
        mergedMsgs.push({
          id: ov.messageId,
          role: "assistant",
          text: ov.text,
          streaming: ov.streaming,
          createdAtMs: ov.createdAtMs,
          runId: ov.runId,
        });
      }
    }
    return { ...snap, messages: mergedMsgs };
  }
  return result;
}

self.onmessage = async (event: MessageEvent<SqliteWorkerRequest>) => {
  const req = event.data;
  try {
    switch (req.type) {
      case "init": {
        const res = await openDatabaseForUser(req.userId, req.defaultModel);
        self.postMessage({ id: req.id, ok: true, data: res } satisfies SqliteWorkerResponse);
        return;
      }
      case "applySnapshot": {
        if (!engine) throw new Error("SQLite replica not initialized");
        const res = engine.applySnapshot(req.snapshot);
        self.postMessage({ id: req.id, ok: true, data: res } satisfies SqliteWorkerResponse);
        return;
      }
      case "applyPatch": {
        if (!engine) throw new Error("SQLite replica not initialized");
        const res = engine.applyPatch(req.patch);
        self.postMessage({ id: req.id, ok: true, data: res } satisfies SqliteWorkerResponse);
        return;
      }
      case "enqueueMutation": {
        if (!engine) throw new Error("SQLite replica not initialized");
        const res = engine.enqueueOptimisticMutation({
          mutationId: req.mutationId,
          name: req.name,
          input: req.input,
          createdAtMs: req.createdAtMs,
        });
        self.postMessage({ id: req.id, ok: true, data: res } satisfies SqliteWorkerResponse);
        return;
      }
      case "rejectMutation": {
        if (!engine) throw new Error("SQLite replica not initialized");
        const res = engine.rejectMutation(req.mutationId);
        self.postMessage({ id: req.id, ok: true, data: res } satisfies SqliteWorkerResponse);
        return;
      }
      case "acknowledgeMutation": {
        if (!engine) throw new Error("SQLite replica not initialized");
        const res = engine.acknowledgeMutation(req.mutationId);
        self.postMessage({ id: req.id, ok: true, data: res } satisfies SqliteWorkerResponse);
        return;
      }
      case "clearStreamOverlays": {
        if (!engine) throw new Error("SQLite replica not initialized");
        const res = engine.clearStreamOverlays(req.threadId);
        self.postMessage({ id: req.id, ok: true, data: res } satisfies SqliteWorkerResponse);
        return;
      }
      case "getRev": {
        if (!engine) throw new Error("SQLite replica not initialized");
        self.postMessage({
          id: req.id,
          ok: true,
          data: engine.getRev(req.source),
        } satisfies SqliteWorkerResponse);
        return;
      }
      case "applyStreamOverlay": {
        if (!engine) throw new Error("SQLite replica not initialized");
        const res = engine.applyStreamOverlay(req.delta);
        self.postMessage({ id: req.id, ok: true, data: res } satisfies SqliteWorkerResponse);
        return;
      }
      case "query": {
        if (!engine) throw new Error("SQLite replica not initialized");
        const def = QUERY_MAP[req.name];
        const raw = engine.runQuery(def as never, req.params as never);
        const data = mergeStreamOverlaysIfNeeded(req.name, req.params, raw);
        self.postMessage({ id: req.id, ok: true, data } satisfies SqliteWorkerResponse);
        return;
      }
      case "getPending": {
        if (!engine) {
          self.postMessage({ id: req.id, ok: true, data: [] } satisfies SqliteWorkerResponse);
          return;
        }
        self.postMessage({
          id: req.id,
          ok: true,
          data: engine.getPendingMutations(),
        } satisfies SqliteWorkerResponse);
        return;
      }
      case "wipe": {
        if (engine) engine.wipeAllData();
        if (db) {
          try {
            db.close();
          } catch {}
          db = null;
          engine = null;
        }
        if (activePoolUtil && typeof activePoolUtil.wipeFiles === "function") {
          await activePoolUtil.wipeFiles().catch(() => {});
        }
        activePoolUtil = null;
        releaseOpfsLock();
        self.postMessage({ id: req.id, ok: true, data: { wiped: true } } satisfies SqliteWorkerResponse);
        return;
      }
    }
  } catch (err) {
    self.postMessage({
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    } satisfies SqliteWorkerResponse);
  }
};
