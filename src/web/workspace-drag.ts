import { WORKERS_AI_EVALUATED_CANDIDATES } from "../domain/ai-config.ts";
import { parseEndpointModelRef } from "../domain/model-endpoints.ts";
import { formatReference } from "../domain/mentions.ts";
import { attachmentReference, type Workspace } from "../domain/workspace.ts";
const REFERENCE = "application/x-starling-reference";
export function dragReference(data:DataTransfer, token:string) {
  data.setData(REFERENCE,token);
  data.setData("text/plain",token);
  data.effectAllowed="copy";
}
import type { ResourceAssociation } from "../domain/resources.ts";

const THREAD = "application/x-starling-thread";
const RESOURCE = "application/x-starling-resource";
const MODEL = "application/x-starling-model";

export function dragResource(data: DataTransfer, resource: ResourceAssociation) {
  data.setData(RESOURCE, resource.id);
  data.setData("text/plain", referenceFor(resource));
  data.effectAllowed = "copy";
}

export function referenceFor(resource: ResourceAssociation) {
  return attachmentReference(resource);
}

export function dragModel(data: DataTransfer, id: string) {
  data.setData(MODEL, id);
  data.setData("text/plain", "@model:" + id);
  data.effectAllowed = "copy";
}

export function acceptsDrop(data: DataTransfer) {
  return Array.from(data.types).some(type => [REFERENCE, THREAD, RESOURCE, MODEL, "Files", "text/plain", "text/uri-list"].includes(type));
}

// Resolve internal objects against the signed-in workspace, never trust serialized metadata.
export function droppedText(data: Pick<DataTransfer, "getData">, threads: ReadonlyMap<string, unknown>, resources: readonly ResourceAssociation[], workspace?:Workspace) {
  const reference = data.getData(REFERENCE);
  if (reference) return workspace?.resolve(reference)?.reference ?? "";
  const thread = data.getData(THREAD);
  if (thread) return threads.has(thread) ? formatReference("thread", thread) : "";
  const id = data.getData(RESOURCE);
  if (id) {
    const resource = resources.find(r => r.id === id);
    return resource ? referenceFor(resource) : "";
  }
  const model = data.getData(MODEL);
  if (model) {
    return WORKERS_AI_EVALUATED_CANDIDATES.some(m => m.id === model) || parseEndpointModelRef(model)
      ? formatReference("model", model)
      : "";
  }
  const links = data.getData("text/uri-list").split(/\r?\n/).filter(line => /^https?:\/\//i.test(line));
  if (links.length) return links.map(link => formatReference("url", link)).join(" ");
  const text = data.getData("text/plain");
  return /^https?:\/\/\S+$/i.test(text) ? formatReference("url", text) : text;
}
