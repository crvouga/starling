import { bridge, catalog } from "virtual:catalog";
import type { Budget } from "./budget.ts";
import type { Emulator } from "./emulator.ts";
import { homePage } from "./page.ts";

export { Budget } from "./budget.ts";
export { Emulator } from "./emulator.ts";

export interface Env {
  readonly EMULATORS: DurableObjectNamespace<Emulator>;
  readonly BUDGET: DurableObjectNamespace<Budget>;
  readonly RATE_LIMIT: RateLimit;
  readonly LEASES_PER_DAY: string;
  readonly LEASES_PER_DAY_PER_IP: string;
  readonly IDLE_DAYS: string;
}

const MAX_BODY_BYTES = 25 * 1024 * 1024;
const KEY = /^[A-Za-z0-9_.-]{16,128}$/;
const names = new Set(catalog.map(({ name }) => name));

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const name = request.headers.get("x-emulator");
    if (request.method === "OPTIONS" && request.headers.has("access-control-request-method")) return preflight(request);
    if (name === null) return site(request);

    if (!names.has(name)) return problem(404, `There is no emulator named "${name}". GET /emulators.json lists them.`);
    const key = request.headers.get("x-emulator-key") ?? "";
    if (!KEY.test(key)) {
      return problem(401, "Send your key as x-emulator-key: 16 to 128 letters, digits or _.- that nobody could guess. Make one up; there is nothing to sign up for.");
    }
    if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
      return problem(413, `A request body may be at most ${MAX_BODY_BYTES / 1024 / 1024} MB.`);
    }
    const caller = callerOf(request);
    if (!(await env.RATE_LIMIT.limit({ key: caller })).success) {
      return problem(429, "Too many requests from this address. Retry in a minute.", { "retry-after": "60" });
    }

    const id = `${await sha256(key)}/${name}`;
    const headers = new Headers(request.headers);
    headers.set("x-emulator-caller", caller);
    headers.delete("x-emulator-key");
    // This host is a sibling of the app's, so a browser may attach the app's cookies.
    if (headers.has("sec-fetch-site")) headers.delete("cookie");
    const answer = await env.EMULATORS.getByName(id).fetch(new Request(request, { headers, redirect: "manual" }));
    return answer.status === 101 ? answer : contained(answer);
  },
} satisfies ExportedHandler<Env>;

/**
 * Whatever an emulator answers was written by a stranger, on a host that shares a domain with the
 * app. It must never run as a page here, be cached, or set a cookie another host would see.
 */
function contained(answer: Response): Response {
  const headers = new Headers(answer.headers);
  headers.set("content-security-policy", "sandbox");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-robots-tag", "noindex");
  headers.set("cache-control", "no-store");
  headers.append("vary", "x-emulator, x-emulator-key");
  headers.delete("strict-transport-security");
  const cookies = headers.getSetCookie();
  headers.delete("set-cookie");
  for (const cookie of cookies) headers.append("set-cookie", cookie.replace(/;\s*domain=[^;]*/gi, ""));
  if (!headers.has("access-control-allow-origin")) headers.set("access-control-allow-origin", "*");
  if (!headers.has("access-control-expose-headers")) headers.set("access-control-expose-headers", "*");
  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
}

function preflight(request: Request): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "*",
      "access-control-allow-headers": request.headers.get("access-control-request-headers") ?? "*",
      "access-control-max-age": "86400",
    },
  });
}

function site(request: Request): Response {
  const { pathname } = new URL(request.url);
  if (request.method !== "GET" && request.method !== "HEAD") return missing();
  const open = { "access-control-allow-origin": "*", "x-content-type-options": "nosniff" };
  if (pathname === "/emulators.json") return Response.json({ emulators: catalog }, { headers: open });
  if (pathname === "/healthz") return Response.json({ ok: true, service: "starling-emulators" }, { headers: open });
  if (pathname === "/bridge.mjs") {
    return new Response(bridge, { headers: { ...open, "content-type": "text/javascript; charset=utf-8" } });
  }
  if (pathname === "/") return homePage();
  return missing();
}

const missing = () => problem(400, "Name an emulator in the x-emulator header. GET / explains.");

export function problem(status: number, message: string, headers: Record<string, string> = {}): Response {
  return Response.json(
    { error: { type: "emulators", message } },
    { status, headers: { "access-control-allow-origin": "*", ...headers } },
  );
}

/** An address, or the /64 one IPv6 customer is given. */
function callerOf(request: Request): string {
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  return ip.includes(":") ? ip.split(":").slice(0, 4).join(":") : ip;
}

async function sha256(text: string): Promise<string> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toHex();
}
