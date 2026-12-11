/**
 * Emulators deliver webhooks, and on an anonymous service that would let anyone aim them at
 * anyone. A host receives them only after opting in, by answering `allow` at OPT_IN_PATH.
 * Installed over the global `fetch`, which is what the emulators send with.
 */
export const OPT_IN_PATH = "/.well-known/starling-emulators";
const ALLOWED_FOR_MS = 5 * 60_000;
const REFUSED_FOR_MS = 30_000;
const PER_MINUTE = 300;
const TIMEOUT_MS = 10_000;

const answers = new Map<string, { allowed: boolean; until: number }>();
let minute = 0;
let sent = 0;

export function guardOutbound(): void {
  const send = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!isPublicHost(url)) throw new TypeError(`refused to call ${url.host}: only public https hosts are allowed`);
    if (!(await hasOptedIn(url.host, send))) {
      throw new TypeError(`refused to call ${url.host}: https://${url.host}${OPT_IN_PATH} must answer "allow"`);
    }
    spend();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    return send(new Request(request, { redirect: "manual", signal }));
  };
}

export function isPublicHost(url: URL): boolean {
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "") return false;
  // A name with a real top-level domain: no IP literal, no single label, nothing of our own.
  return (
    /^([a-z0-9-]+\.)+[a-z][a-z0-9-]+$/.test(url.hostname) &&
    !/(^|\.)(starling\.codes|localhost|local|internal)$/.test(url.hostname)
  );
}

function spend(): void {
  const now = Math.floor(Date.now() / 60_000);
  if (now !== minute) [minute, sent] = [now, 0];
  if (++sent > PER_MINUTE) throw new TypeError("too many outbound requests; retry in a minute");
}

async function hasOptedIn(host: string, send: typeof fetch): Promise<boolean> {
  const known = answers.get(host);
  if (known && known.until > Date.now()) return known.allowed;
  spend();
  let allowed = false;
  try {
    const response = await send(`https://${host}${OPT_IN_PATH}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    allowed = response.ok && (await response.text()).trim() === "allow";
  } catch {
    // Unreachable is not an opt-in.
  }
  if (answers.size > 1000) answers.clear();
  answers.set(host, { allowed, until: Date.now() + (allowed ? ALLOWED_FOR_MS : REFUSED_FOR_MS) });
  return allowed;
}
