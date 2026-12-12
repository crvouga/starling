import { resourceQuickActions, type ResourceQuickAction } from "./resource-actions.ts";
import { isKnownUnframeableUrl, resolveResourceDestinationUrl, type ResourceAssociation } from "./resources.ts";
import { isUploadId } from "./uploads.ts";

/** A view is derived from the current association. Only resource IDs belong in tab history. */
export type View =
  | { readonly kind: "sheet"; readonly credentialId: string; readonly spreadsheetId: string; readonly range: string; readonly simulated: boolean }
  | { readonly kind: "upload"; readonly url: string; readonly format: UploadFormat }
  | { readonly kind: "frame"; readonly href: string }
  | { readonly kind: "actions"; readonly actions: readonly ResourceQuickAction[]; readonly message?: string };

export type UploadFormat =
  | { readonly kind: "spreadsheet"; readonly format: "xlsx" | "csv" | "tsv" }
  | { readonly kind: "office"; readonly format: "docx" | "pptx" | "odt" | "odp" }
  | { readonly kind: "media"; readonly format: "audio" | "video" | "image" }
  | { readonly kind: "pdf" | "text" | "zip" | "unknown" };

function previewUnavailable(resource: ResourceAssociation): boolean {
  if (resource.type !== "preview" || resource.url) return false;
  if (!resource.metadata.port) return !resource.metadata.previewUrl;
  return resource.state === "stopped" || !resource.availableActions.some(a => a.kind === "open_preview");
}

export function actionView(resource: ResourceAssociation, message?: string): View {
  const actions = resourceQuickActions(resource).filter(action => {
    if (action.group !== "work") return false;
    if (action.effect.kind === "sleep_sandbox") return resource.availableActions.some(a => a.kind === "sleep_sandbox");
    return action.effect.kind !== "view" || !previewUnavailable(resource);
  });
  return { kind: "actions", actions, message };
}

export function resourceView(resource: ResourceAssociation, threadId: string): View {
  const { credentialId, spreadsheetId, range, simulated } = resource.metadata;
  if (credentialId && spreadsheetId && range && (
    (resource.type === "service" && resource.id === "sheets:" + credentialId) ||
    (resource.type === "custom" && resource.id === "credential:" + credentialId)
  )) return { kind: "sheet", credentialId, spreadsheetId, range, simulated: simulated === true };

  const url = uploadUrl(resource);
  if (url) return { kind: "upload", url, format: uploadFormat(resource.displayName, resource.metadata.mimeType) };

  const href = resolveResourceDestinationUrl(resource, threadId);
  if (isKnownUnframeableUrl(href)) {
    return actionView(resource, `${new URL(href).hostname} does not let other apps show its pages, so it opens in a browser tab.`);
  }
  // These authenticated pages expose live workspace data. The generic standalone page
  // only repeats the association, so show its actions directly in the Viewer.
  switch (resource.type) {
    case "artifact": case "folder": case "process": case "service": case "sandbox":
      return { kind: "frame", href };
  }
  if (previewUnavailable(resource)) return actionView(resource, "This preview is unavailable.");
  if (resource.url || resource.metadata.previewUrl || resource.metadata.dashboardUrl ||
      resource.metadata.workflowUrl || (resource.type === "preview" && resource.metadata.port)) {
    return { kind: "frame", href };
  }
  return actionView(resource);
}

export function uploadUrl(resource: ResourceAssociation) {
  const key = resource.metadata.artifactKey;
  if (resource.type !== "artifact" || !key?.startsWith("upload:")) return null;
  const id = key.slice(7);
  return isUploadId(id) ? `/api/uploads/${id}` : null;
}

export function sheetScriptUrl(resource: ResourceAssociation) {
  if (!/\.sheet\.json$/i.test(resource.displayName) || resource.id !== "artifact:" + resource.metadata.artifactKey) return null;
  return uploadUrl(resource);
}

export function uploadFormat(name: string, contentType = ""): UploadFormat {
  const mime = contentType.split(";")[0]!.trim().toLowerCase();
  if (/\.docx$/i.test(name) || mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return { kind: "office", format: "docx" };
  if (/\.pptx$/i.test(name) || mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation") return { kind: "office", format: "pptx" };
  if (/\.odt$/i.test(name) || mime === "application/vnd.oasis.opendocument.text") return { kind: "office", format: "odt" };
  if (/\.odp$/i.test(name) || mime === "application/vnd.oasis.opendocument.presentation") return { kind: "office", format: "odp" };
  if (/\.xlsx$/i.test(name) || mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") return { kind: "spreadsheet", format: "xlsx" };
  if (/\.tsv$/i.test(name) || mime === "text/tab-separated-values") return { kind: "spreadsheet", format: "tsv" };
  if (/\.csv$/i.test(name) || mime === "text/csv") return { kind: "spreadsheet", format: "csv" };
  if (/\.(mp3|wav|ogg|m4a|flac|aac|opus)$/i.test(name) || mime.startsWith("audio/")) return { kind: "media", format: "audio" };
  if (/\.(webm|mp4|m4v|mov|ogv)$/i.test(name) || mime.startsWith("video/")) return { kind: "media", format: "video" };
  if (/\.pdf$/i.test(name) || mime === "application/pdf") return { kind: "pdf" };
  if (/\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(name) || /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(mime)) return { kind: "media", format: "image" };
  if (/\.zip$/i.test(name) || mime === "application/zip") return { kind: "zip" };
  if (mime.startsWith("text/") || /json|xml|yaml|javascript|typescript|toml|x-sh/.test(mime) ||
      /\.(txt|md|markdown|jsonl?|xml|ya?ml|log|html|css|[mc]?[jt]sx?|sql|toml|ini|cfg|py|sh|rs|go|java|c|cpp|h|rb|php|swift|r|tex|diff|patch|env|srt|vtt|ics|vcf)$/i.test(name)) return { kind: "text" };
  return { kind: "unknown" };
}
