import {
  MAX_UPLOAD_BYTES,
  isUploadId,
  newUploadId,
  sanitizeUploadName,
  uploadObjectKey,
  type UploadRecord,
} from "../domain/uploads.ts";
import type { ObjectStorePort } from "./storage.ts";

export class UploadTooLargeError extends Error {
  constructor() {
    super(`Files can be at most ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB`);
    this.name = "UploadTooLargeError";
  }
}

/** Content types that are stored as sent but always served as an opaque download, never rendered. */
function cleanContentType(raw: string | undefined): string {
  const type = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(type) ? type : "application/octet-stream";
}

/**
 * Stores a user's file under their own tenant prefix. The key comes from the authenticated user and a
 * fresh random id, so one tenant can neither overwrite nor address another tenant's objects.
 */
export async function storeUpload(
  objects: ObjectStorePort,
  userId: string,
  params: { readonly name: string; readonly contentType?: string; readonly body: ArrayBuffer },
): Promise<UploadRecord> {
  if (params.body.byteLength > MAX_UPLOAD_BYTES) throw new UploadTooLargeError();
  const record: UploadRecord = {
    id: newUploadId(),
    name: sanitizeUploadName(params.name),
    size: params.body.byteLength,
    contentType: cleanContentType(params.contentType),
  };
  await objects.put(uploadObjectKey(userId, record.id), params.body, {
    customMetadata: { name: record.name, contentType: record.contentType },
    httpMetadata: { contentType: "application/octet-stream" },
  });
  return record;
}

/** A file the user uploaded; null when it does not exist *for this user* (another tenant's id looks identical). */
export async function loadUpload(
  objects: ObjectStorePort,
  userId: string,
  uploadId: string,
): Promise<{ readonly record: UploadRecord; readonly body: ArrayBuffer } | null> {
  if (!isUploadId(uploadId)) return null;
  const object = await objects.get(uploadObjectKey(userId, uploadId));
  if (!object) return null;
  return {
    record: {
      id: uploadId,
      name: object.customMetadata?.name ?? "file",
      size: object.size,
      contentType: object.customMetadata?.contentType ?? "application/octet-stream",
    },
    body: await object.arrayBuffer(),
  };
}
