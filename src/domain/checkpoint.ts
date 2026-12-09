import { tenantR2Key } from "./security.ts";
import type { CpuArch } from "./compute.ts";

/**
 * Portable, versioned, provider-independent sandbox checkpoint (format v1).
 *
 * A checkpoint is a JSON manifest in R2 plus content-addressed blobs:
 *  - `files`: full index of durable workspace files (repo files incl. `.git`, uncommitted changes,
 *    untracked-but-not-ignored files). Each entry points at the *layer* that holds its bytes.
 *  - `layers`: gzip tarballs holding only files that changed since the parent checkpoint
 *    (incremental: unchanged files are never re-uploaded).
 *  - `processes`: application startup configuration to restart after restore (no live process migration).
 *  - `mockingbird`: portable emulator archive blob (or null).
 *
 * Never captured: OS files, immutable image contents, reconstructible dependency directories,
 * build caches, temp files and process memory (see `CHECKPOINT_EXCLUDED_DIRS`).
 */
export const CHECKPOINT_FORMAT_VERSION = 1 as const;

export const CHECKPOINT_WORKSPACE_DIR = "/workspace";

/** Directory names never captured (reconstructible or ephemeral). */
export const CHECKPOINT_EXCLUDED_DIRS: readonly string[] = [
  "node_modules",
  ".pnpm-store",
  ".npm",
  ".yarn/cache",
  ".cache",
  ".turbo",
  ".next",
  ".nuxt",
  ".parcel-cache",
  ".vite",
  "__pycache__",
  ".venv",
  "venv",
  ".gradle",
  "target",
  "dist",
  "build",
  "coverage",
  "tmp",
  ".tmp",
];

export const CHECKPOINT_LIMITS = {
  maxFiles: 50_000,
  maxFileBytes: 50 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
  maxLayerChain: 8,
} as const;

export interface CheckpointFileEntry {
  readonly path: string; // relative to CHECKPOINT_WORKSPACE_DIR, no leading slash, no `..`
  readonly kind: "file" | "symlink";
  readonly size: number;
  readonly mode: number;
  readonly sha256: string;
  /** sha256 of the layer tarball that holds this entry's bytes. */
  readonly layer: string;
}

export interface CheckpointBlobRef {
  readonly sha256: string;
  readonly size: number;
}

export interface CheckpointProcessSpec {
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly port?: number;
}

export interface CheckpointManifest {
  readonly version: typeof CHECKPOINT_FORMAT_VERSION;
  readonly sandboxId: string;
  /** Fencing generation of the lease that produced this checkpoint. */
  readonly generation: number;
  readonly seq: number;
  readonly createdAtMs: number;
  /** Manifest key of the previous checkpoint this one is incremental against. */
  readonly parentKey: string | null;
  readonly runtime: { readonly contractVersion: string; readonly arch: CpuArch };
  readonly files: readonly CheckpointFileEntry[];
  readonly layers: readonly CheckpointBlobRef[];
  readonly processes: readonly CheckpointProcessSpec[];
  readonly mockingbird: CheckpointBlobRef | null;
  readonly totals: { readonly fileCount: number; readonly bytes: number };
}

export function checkpointManifestKey(
  userId: string,
  sandboxId: string,
  generation: number,
  seq: number,
): string {
  return tenantR2Key(
    userId,
    "checkpoints",
    sandboxId,
    `${String(generation).padStart(6, "0")}-${String(seq).padStart(6, "0")}.json`,
  );
}

/** Tenant-scoped content-addressed blob key (dedupes across a user's sandboxes only). */
export function checkpointBlobKey(userId: string, sha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("Invalid sha256 for blob key");
  return tenantR2Key(userId, "caches", "cas", sha256);
}

export function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.length > 4096) return false;
  if (path.startsWith("/") || path.includes("\0") || path.includes("\\")) return false;
  return !path.split("/").some((seg) => seg === ".." || seg === "" || seg === ".");
}

export class CheckpointFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckpointFormatError";
  }
}

/** Validates an untrusted manifest read from object storage. Throws `CheckpointFormatError`. */
export function parseCheckpointManifest(json: string): CheckpointManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new CheckpointFormatError("Checkpoint manifest is not valid JSON");
  }
  const m = raw as Partial<CheckpointManifest> | null;
  if (!m || typeof m !== "object") throw new CheckpointFormatError("Checkpoint manifest is empty");
  if (m.version !== CHECKPOINT_FORMAT_VERSION) {
    throw new CheckpointFormatError(`Unsupported checkpoint format version '${String(m.version)}'`);
  }
  if (typeof m.sandboxId !== "string" || !Number.isInteger(m.generation) || !Number.isInteger(m.seq)) {
    throw new CheckpointFormatError("Checkpoint manifest identity is malformed");
  }
  if (!Array.isArray(m.files) || !Array.isArray(m.layers) || !Array.isArray(m.processes)) {
    throw new CheckpointFormatError("Checkpoint manifest collections are malformed");
  }
  if (m.files.length > CHECKPOINT_LIMITS.maxFiles) {
    throw new CheckpointFormatError("Checkpoint manifest exceeds file limit");
  }
  const layerSet = new Set(m.layers.map((l) => l.sha256));
  for (const f of m.files) {
    if (!isSafeRelativePath(f.path)) throw new CheckpointFormatError(`Unsafe path '${f.path}'`);
    if (!/^[0-9a-f]{64}$/.test(f.sha256)) throw new CheckpointFormatError(`Bad digest for '${f.path}'`);
    if (!layerSet.has(f.layer)) throw new CheckpointFormatError(`Missing layer for '${f.path}'`);
  }
  return m as CheckpointManifest;
}

export interface FileIndexEntry {
  readonly path: string;
  readonly kind: "file" | "symlink";
  readonly size: number;
  readonly mode: number;
  readonly sha256: string;
}

/**
 * Pure incremental diff: which entries must be uploaded in a new layer relative to the parent
 * index, and which parent entries were deleted.
 */
export function diffFileIndex(
  parent: readonly CheckpointFileEntry[] | null,
  current: readonly FileIndexEntry[],
): { changed: FileIndexEntry[]; unchanged: CheckpointFileEntry[]; deleted: string[] } {
  const parentByPath = new Map((parent ?? []).map((e) => [e.path, e]));
  const changed: FileIndexEntry[] = [];
  const unchanged: CheckpointFileEntry[] = [];
  for (const entry of current) {
    const prev = parentByPath.get(entry.path);
    if (prev && prev.sha256 === entry.sha256 && prev.mode === entry.mode && prev.kind === entry.kind) {
      unchanged.push(prev);
    } else {
      changed.push(entry);
    }
    parentByPath.delete(entry.path);
  }
  return { changed, unchanged, deleted: [...parentByPath.keys()].sort() };
}

/** Layers still referenced by at least one retained manifest; the rest are garbage-collectable. */
export function unreferencedLayers(
  retained: readonly CheckpointManifest[],
  candidates: readonly CheckpointManifest[],
): string[] {
  const live = new Set<string>();
  for (const m of retained) {
    for (const l of m.layers) live.add(l.sha256);
    if (m.mockingbird) live.add(m.mockingbird.sha256);
  }
  const dead = new Set<string>();
  for (const m of candidates) {
    for (const l of m.layers) if (!live.has(l.sha256)) dead.add(l.sha256);
    if (m.mockingbird && !live.has(m.mockingbird.sha256)) dead.add(m.mockingbird.sha256);
  }
  return [...dead].sort();
}
