import { sender } from "./events.ts";
import { WORKERS_AI_EVALUATED_CANDIDATES } from "./ai-config.ts";
import { formatReference, parseMessageMentions } from "./mentions.ts";
import { resourceActions, resourceMention } from "./resource-actions.ts";
import type { ResourceAssociation } from "./resources.ts";
import type { ResourceQuery } from "./resource-query.ts";
import type { ThreadMessage } from "./thread.ts";

/** References are opaque addresses, never bearer capabilities. Associations have thread-local roles. */
export interface Resource {
  reference: string;
  type: ResourceAssociation["type"] | "thread" | "message" | "person" | "model" | "agent" | "application" | "skill" | "memory" | "script" | "credential" | "google_sheet";
  displayName: string;
  state: string;
  relationships: { relation: "contains" | "uses" | "references" | "authored_by" | "parent"; reference: string }[];
  capabilities: string[];
  threadId?: string;
  resourceId?: string;
  content?: string;
}

export const threadReference = (id: string) => formatReference("thread", id);
export const modelReference = (id: string) => formatReference("model", id);
export const scopedReference = (kind: "message" | "agent" | "attachment", threadId: string, id?: string) =>
  formatReference("ref", [kind, encodeURIComponent(threadId), ...(id ? [encodeURIComponent(id)] : [])].join("/"));
export function referenceTarget(token: string) {
  const parsed = parseMessageMentions(token).mentions[0];
  if (!parsed || parsed.raw !== token) return;
  if (parsed.kind === "thread") return {threadId: parsed.value, kind:"thread"};
  if (parsed.kind !== "ref") return;
  const [kind, thread, id, extra] = parsed.value.split("/");
  if (!thread || !kind || extra !== undefined || !["agent","message","attachment"].includes(kind)) return;
  try {
    return {kind, threadId:decodeURIComponent(thread), id:id && decodeURIComponent(id)};
  } catch { return; }
}

export function attachmentReference(resource: ResourceAssociation) {
  return resourceMention(resource) ?? formatReference("ref", resource.id);
}

type Thread = {id: string; title: string; parentThreadId?: string | null; model?: string; section: string; agentState?: string | null};
export interface WorkspaceSource {
  owner: {userId:string; login:string};
  threads: readonly Thread[];
  attachments: readonly {threadId: string; resource:ResourceAssociation}[];
}

export function workspaceResources({owner, threads, attachments}: WorkspaceSource): Resource[] {
  const app: Resource = {reference:"@ref:starling", type:"application", displayName:"Starling", state:"connected",
    relationships:[], capabilities:["resource_inspect","thread_manage","model_manage"]};
  const person: Resource = {reference:formatReference("ref","person/"+encodeURIComponent(owner.userId)), type:"person",
    displayName:owner.login, state:"owner", relationships:[], capabilities:["resource_inspect"]};
  const nodes: Resource[] = [app,person];
  const byThread = new Map<string,Resource>();
  for (const model of WORKERS_AI_EVALUATED_CANDIDATES) {
    nodes.push({reference:modelReference(model.id),type:"model",displayName:model.displayName,state:"available",
      relationships:[], capabilities:["model_manage"]});
  }
  for (const node of nodes.slice(1)) app.relationships.push({relation:"contains",reference:node.reference});
  for (const thread of threads) {
    const agent = scopedReference("agent",thread.id);
    const node: Resource = {reference:threadReference(thread.id),type:"thread",threadId:thread.id,
      displayName:thread.title,state:thread.section, relationships:[{relation:"contains",reference:agent}],
      capabilities:["thread_status","thread_send","thread_manage","resource_associate","model_manage"]};
    byThread.set(thread.id,node);
    nodes.push(node,{reference:agent,type:"agent",threadId:thread.id,displayName:"Agent · "+thread.title,
      state:thread.agentState ?? "idle",capabilities:["thread_status","thread_send"],
      relationships:thread.model ? [{relation:"uses",reference:modelReference(thread.model)}] : []});
  }
  for (const thread of threads) {
    const parent = thread.parentThreadId && byThread.get(thread.parentThreadId) || app;
    const node = byThread.get(thread.id)!;
    parent.relationships.push({relation:"contains",reference:node.reference});
    node.relationships.push({relation:"parent",reference:parent.reference});
  }
  for (const {threadId,resource:r} of attachments) {
    const parent = byThread.get(threadId);
    if (!parent) continue;
    const reference = scopedReference("attachment",threadId,r.id);
    const file = r.type === "artifact";
    const type = r.metadata.credentialId ? (r.type === "custom" ? "credential" : "google_sheet") :
      file && /\.sheet\.json$/i.test(r.displayName) ? "script" : file && /^skill\.md$/i.test(r.displayName) ? "skill" : file && /^memory\.md$/i.test(r.displayName) ? "memory" : r.type;
    nodes.push({reference,type,threadId,resourceId:r.id,displayName:r.displayName,state:r.state,
      relationships:[{relation:"parent",reference:parent.reference},...(type === "google_sheet"
        ? [{relation:"uses" as const,reference:scopedReference("attachment",threadId,"credential:"+r.metadata.credentialId)}] : [])],
      capabilities:resourceActions(r).map(a=>a.id)});
    parent.relationships.push({relation:"contains",reference});
  }
  return nodes;
}

export function messageResource(threadId:string, message:Pick<ThreadMessage,"id"|"role"|"text"|"origin"|"fromThreadId">, owner?: string): Resource {
  const actor=sender({id:threadId,userId:owner ?? ""},message);
  const author = actor.kind === "agent" ? scopedReference("agent",actor.threadId) : actor.kind === "system" ? "@ref:starling" : actor.kind==="user" ? owner : undefined;
  return {reference:scopedReference("message",threadId,message.id),type:"message",threadId,
    displayName:message.text.replace(/\s+/g," ").slice(0,100) || message.role,state:message.role,
    content:message.text.slice(0,1500),capabilities:["resource_inspect"],
    relationships:[{relation:"parent",reference:threadReference(threadId)},
      ...(author ? [{relation:"authored_by" as const,reference:author}] : []),
      ...parseMessageMentions(message.text).mentions.slice(0,32).map(m=>({relation:"references" as const,reference:m.raw}))]};
}

/** Build indexes once per subscription result. Each address can be visited at most once, even for cycles. */
export class Workspace {
  readonly #index = new Map<string, Resource>();
  constructor(nodes: readonly Resource[], threadId?:string, messages:readonly Pick<ThreadMessage,"id"|"role"|"text"|"origin"|"fromThreadId">[] = []) {
    for (const node of nodes) this.#index.set(node.reference,node);
    const thread = threadId && this.resolve(threadReference(threadId));
    if (!thread || !messages.length) return;
    const owner = nodes.find(n=>n.type==="person")?.reference;
    const entries = messages.map(message=>messageResource(thread.threadId!,message,owner));
    for (const entry of entries) this.#index.set(entry.reference,entry);
    this.#index.set(thread.reference,{...thread,relationships:[...thread.relationships,
      ...entries.map(m=>({relation:"contains" as const,reference:m.reference}))]});
  }
  resolve(reference:string) { return this.#index.get(reference); }
  query({reference, text, type, depth=0, offset=0, limit=50}:ResourceQuery) {
    const terms = text?.trim().toLowerCase().split(/\s+/) ?? [];
    let candidates: Iterable<Resource> = this.#index.values();
    if (reference) {
      const found = new Map<string, Resource>();
      let layer = [reference];
      for (let level=0; level<=depth && layer.length; level++) {
        const next: string[] = [];
        for (const key of layer) {
          const node = this.resolve(key);
          if (!node || found.has(key)) continue;
          found.set(key,node);
          if (level < depth) for (const edge of node.relationships) next.push(edge.reference);
        }
        layer = next;
      }
      candidates = found.values();
    }
    const results: Resource[] = [];
    for (const node of candidates) {
      if (type && node.type !== type) continue;
      const hay = (node.displayName+" "+node.type+" "+node.reference+" "+node.state).toLowerCase();
      if (!terms.every(term=>hay.includes(term))) continue;
      if (offset > 0) { offset--; continue; }
      results.push(node);
      if (results.length >= limit) break;
    }
    return results;
  }
}
