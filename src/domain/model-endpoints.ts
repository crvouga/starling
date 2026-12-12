import { z } from "zod";
import { resolveWorkersAiModelSpec } from "./ai-config.ts";

/**
 * User-supplied OpenAI-compatible model endpoints ("bring your own endpoint").
 *
 * A thread that runs on one stores a model reference `endpoint:<endpointId>/<model>` in the same
 * `model` column Workers AI ids use, so presets, `@model:` directives and per-thread selection work
 * unchanged. The endpoint's API key never leaves the User Durable Object except, decrypted and in
 * memory, to the Thread Durable Object that calls the endpoint for the owner's own run.
 */

export const MODEL_ENDPOINT_REF_PREFIX = "endpoint:";
export const MODEL_ENDPOINT_ID_PREFIX = "mep";
export const MAX_MODEL_ENDPOINTS = 20;
export const MAX_ENDPOINT_MODELS = 50;
export const DEFAULT_ENDPOINT_CONTEXT_WINDOW_TOKENS = 128_000;

const ENDPOINT_ID = /^mep_[A-Za-z0-9]{1,48}$/;
/** Provider model ids: `gpt-4.1`, `openai/gpt-4o`, `llama3.1:8b`, `accounts/x/models/y`. No whitespace or controls. */
const MODEL_ID = /^[^\s\u0000-\u001f\u007f]{1,200}$/;
/** HTTP header values only: printable ASCII without spaces (every provider key format fits). */
const API_KEY = /^[!-~]{1,4096}$/;

export const ModelEndpointIdSchema = z.string().regex(ENDPOINT_ID, "Unknown model endpoint");
export const EndpointModelIdSchema = z.string().trim().regex(MODEL_ID, "Model names cannot contain spaces");

export interface EndpointModelRef {
  readonly endpointId: string;
  readonly model: string;
}

export function isEndpointModelRef(model: string | null | undefined): boolean {
  return typeof model === "string" && model.startsWith(MODEL_ENDPOINT_REF_PREFIX);
}

/** `endpoint:mep_x/openai/gpt-4o` → `{ endpointId: "mep_x", model: "openai/gpt-4o" }`; null for anything else. */
export function parseEndpointModelRef(model: string | null | undefined): EndpointModelRef | null {
  if (!isEndpointModelRef(model)) return null;
  const rest = model!.slice(MODEL_ENDPOINT_REF_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const endpointId = rest.slice(0, slash);
  const id = rest.slice(slash + 1);
  if (!ENDPOINT_ID.test(endpointId) || !MODEL_ID.test(id)) return null;
  return { endpointId, model: id };
}

export function endpointModelRef(endpointId: string, model: string): string {
  return `${MODEL_ENDPOINT_REF_PREFIX}${endpointId}/${model}`;
}

/** The label people see for an endpoint model: "<endpoint name> · <model>". */
export function endpointModelLabel(endpointName: string, model: string): string {
  return `${endpointName} · ${model}`;
}

/**
 * The name to show for any model a thread or message names: a Workers AI model's display name, or
 * "<endpoint> · <model>" (just the model id when the endpoint is not known, e.g. it was removed).
 */
export function modelDisplayName(
  model: string | null | undefined,
  endpoints: readonly { readonly id: string; readonly name: string }[] = [],
): string {
  const ref = parseEndpointModelRef(model);
  if (ref) {
    const endpoint = endpoints.find((e) => e.id === ref.endpointId);
    return endpoint ? endpointModelLabel(endpoint.name, ref.model) : ref.model;
  }
  return resolveWorkersAiModelSpec(model).displayName;
}

// ---------------------------------------------------------------------------
// Base URL policy
// ---------------------------------------------------------------------------

export interface BaseUrlPolicy {
  /**
   * Accept `http://` and `https://` on loopback (`localhost`, `127.0.0.1`, `[::1]`). Only the local
   * development hosts enable this, for a model server on the developer's own machine.
   */
  readonly allowLoopback?: boolean;
}

export type BaseUrlResult = { readonly ok: true; readonly baseUrl: string } | { readonly ok: false; readonly reason: string };

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".intranet", ".localdomain"];

function ipv4Octets(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return null;
  const octets = parts.map(Number);
  return octets.every((o) => o <= 255) ? octets : null;
}

/** Private, loopback, link-local, shared, benchmarking, multicast and reserved IPv4 ranges. */
function isNonPublicIpv4(octets: readonly number[]): boolean {
  const a = octets[0] ?? 0;
  const b = octets[1] ?? 0;
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168)) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/** Only global unicast (2000::/3) outside the documentation prefix counts as public. */
function isNonPublicIpv6(host: string): boolean {
  const first = host.split(":")[0] ?? "";
  if (!/^[0-9a-f]{1,4}$/i.test(first)) return true;
  const value = parseInt(first, 16);
  if (value < 0x2000 || value > 0x3fff) return true;
  return /^2001:0*db8:/i.test(host);
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * Validates and normalizes the base URL of an OpenAI-compatible API (`https://host/v1`).
 *
 * The Worker sends the user's API key to this address, so it must be an `https://` address on the
 * public internet: no credentials, query or fragment in the URL, no private or reserved IP
 * literals, and no names that only resolve on a local network. A pasted `/chat/completions` or
 * `/models` suffix and trailing slashes are removed.
 */
export function normalizeModelEndpointBaseUrl(raw: string, policy: BaseUrlPolicy = {}): BaseUrlResult {
  const text = raw.trim();
  if (!text) return { ok: false, reason: "Enter the endpoint's base URL, for example https://api.example.com/v1." };
  if (text.length > 500) return { ok: false, reason: "The base URL is too long." };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: "Enter a full URL that starts with https://." };
  }
  const host = url.hostname.toLowerCase();
  const loopback = isLoopbackHost(host);
  if (loopback && !policy.allowLoopback) {
    return { ok: false, reason: "Starling runs in the cloud and cannot reach localhost. Use the endpoint's public https:// address." };
  }
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) {
    return { ok: false, reason: "Use an https:// URL so the API key is encrypted in transit." };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "Remove the username and password from the URL and enter the key in the API key field." };
  }
  if (url.search || url.hash || text.includes("?") || text.includes("#")) {
    return { ok: false, reason: "Remove the query string from the URL. Enter only the base URL, such as https://api.example.com/v1." };
  }
  if (!loopback) {
    const v4 = ipv4Octets(host);
    if (v4 && isNonPublicIpv4(v4)) return { ok: false, reason: "Private, loopback and reserved IP addresses are not allowed." };
    if (host.startsWith("[") && isNonPublicIpv6(host.slice(1, -1))) {
      return { ok: false, reason: "Private, loopback and reserved IP addresses are not allowed." };
    }
    if (!v4 && !host.startsWith("[")) {
      if (!host.includes(".") || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) {
        return { ok: false, reason: "Use a public hostname. Local network names cannot be reached from Starling." };
      }
    }
  }
  let path = url.pathname.replace(/\/+$/, "");
  path = path.replace(/\/(?:chat\/completions|completions|models)$/i, "");
  url.pathname = path || "/";
  const baseUrl = url.toString().replace(/\/+$/, "");
  return { ok: true, baseUrl };
}

/** The host shown in messages about an endpoint (never the key). */
export function endpointHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "the model endpoint";
  }
}

// ---------------------------------------------------------------------------
// Settings input
// ---------------------------------------------------------------------------

const NameSchema = z.string().trim().min(1, "Enter a name").max(60).regex(/^[^\u0000-\u001f\u007f]+$/, "Remove control characters from the name");

export const ApiKeySchema = z
  .string()
  .trim()
  .regex(API_KEY, "API keys contain no spaces or line breaks. Check that you pasted only the key.");

export const ModelEndpointModelsSchema = z
  .array(EndpointModelIdSchema)
  .min(1, "Choose at least one model")
  .max(MAX_ENDPOINT_MODELS, `Choose at most ${MAX_ENDPOINT_MODELS} models`)
  .transform((models) => [...new Set(models)]);

export const ModelEndpointCreateSchema = z.strictObject({
  name: NameSchema,
  baseUrl: z.string().max(500),
  /** Omit or send null for an endpoint that needs no key. */
  apiKey: ApiKeySchema.nullable().optional(),
  models: ModelEndpointModelsSchema,
  contextWindowTokens: z.number().int().min(8_000).max(10_000_000).optional(),
});

export const ModelEndpointUpdateSchema = z.strictObject({
  name: NameSchema.optional(),
  baseUrl: z.string().max(500).optional(),
  /** Omit to keep the stored key; null removes it. A changed host always needs the key again. */
  apiKey: ApiKeySchema.nullable().optional(),
  models: ModelEndpointModelsSchema.optional(),
  contextWindowTokens: z.number().int().min(8_000).max(10_000_000).optional(),
});

export const ModelEndpointDiscoverSchema = z.strictObject({
  baseUrl: z.string().max(500),
  apiKey: ApiKeySchema.nullable().optional(),
  /** Reuse the stored key of this endpoint (editing) when `apiKey` is omitted and the host is unchanged. */
  endpointId: ModelEndpointIdSchema.optional(),
});

export const ModelEndpointTestSchema = z.strictObject({
  model: EndpointModelIdSchema,
});

export type ModelEndpointCreateInput = z.infer<typeof ModelEndpointCreateSchema>;
export type ModelEndpointUpdateInput = z.infer<typeof ModelEndpointUpdateSchema>;

export type ModelEndpointCheckStatus = "ok" | "warning" | "failed";

/** What clients see (replicated): never the key. */
export interface ModelEndpointView {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly models: readonly string[];
  readonly contextWindowTokens: number;
  readonly hasApiKey: boolean;
  readonly lastCheckedAtMs: number | null;
  readonly lastCheckStatus: ModelEndpointCheckStatus | null;
  readonly lastCheckMessage: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}
