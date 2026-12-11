import { tenantR2Key } from "./security.ts";

/**
 * Files a user drops into the chat input. They are stored in the shared R2 bucket under the
 * signed-in user's own prefix (`tenants/<user>/uploads/<id>`), so a tenant can only ever address its
 * own objects: every read and write derives the key from the authenticated user, never from input.
 */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_UPLOAD_NAME_LENGTH = 120;

const UPLOAD_ID = /^upl_[a-f0-9]{24}$/;

export function newUploadId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `upl_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function isUploadId(value: string): boolean {
  return UPLOAD_ID.test(value);
}

/** A name safe to show, to put in an `@upload:` mention (no whitespace or parentheses) and to use as a file name. */
export function sanitizeUploadName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\s()<>"'`|?*:;,]+/g, "_")
    .replace(/^[._]+/, "")
    .slice(0, MAX_UPLOAD_NAME_LENGTH);
  return cleaned || "file";
}

/** The only way an upload's object key is built; the owner comes from authentication. */
export function uploadObjectKey(userId: string, uploadId: string): string {
  if (!isUploadId(uploadId)) throw new Error("Invalid upload id");
  return tenantR2Key(userId, "uploads", uploadId);
}

/** `@upload:` mention value: `<upload id>/<file name>`. */
export function formatUploadRef(uploadId: string, name: string): string {
  return `${uploadId}/${sanitizeUploadName(name)}`;
}

export function parseUploadRef(value: string): { readonly id: string; readonly name: string } | null {
  const slash = value.indexOf("/");
  if (slash < 0) return null;
  const id = value.slice(0, slash);
  const name = value.slice(slash + 1);
  if (!isUploadId(id) || !name) return null;
  return { id, name };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface UploadRecord {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly contentType: string;
}
