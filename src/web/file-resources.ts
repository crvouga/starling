import { buildResourcesFromMentions, parseMessageMentions } from "../domain/mentions.ts";
import { formatUploadRef, sanitizeUploadName, MAX_UPLOAD_NAME_LENGTH } from "../domain/uploads.ts";
import { attachResourceMutation } from "../sync/mutations.ts";
import { useMutation } from "../sync/react.tsx";
import { api } from "./api.ts";

/** Each revision is its own immutable upload and can be independently referenced by an agent. */
export function useFileResources() {
  const { mutate } = useMutation(attachResourceMutation);
  return async (threadId: string, file: File) => {
    const record = await api.uploadFile(file);
    const reference = "@upload:" + formatUploadRef(record.id, record.name);
    const [resource] = buildResourcesFromMentions({parsed: parseMessageMentions(reference), nowMs: Date.now()});
    if (!resource) throw new Error("Invalid file reference");
    await mutate({threadId, reference});
    return resource;
  };
}

export function copyName(name: string, existing: readonly string[]) {
  const safe = sanitizeUploadName(name);
  const dot = safe.lastIndexOf(".");
  const extension = dot > 0 ? safe.slice(dot) : "";
  const base = (dot > 0 ? safe.slice(0, dot) : safe).replace(/[-_]copy(?:[-_]\d+)?$/, "");
  const used = new Set(existing.map(item => item.toLowerCase()));
  for (let i = 1; ; i++) {
    const suffix = (i === 1 ? "-copy" : "-copy-" + i) + extension;
    const candidate = base.slice(0, Math.max(1, MAX_UPLOAD_NAME_LENGTH - suffix.length)) + suffix;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}
