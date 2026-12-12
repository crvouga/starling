// Pure decisions for the desktop shell. No Electron imports, so `node --test` covers them directly.

export const DEFAULT_ORIGIN = "https://starling.codes";

/** The Starling origin the shell loads: `STARLING_URL` (staging, local dev) or production. */
export function resolveOrigin(env = process.env) {
  const raw = env.STARLING_URL?.trim();
  if (!raw) return DEFAULT_ORIGIN;
  const url = new URL(raw);
  if (url.protocol !== "https:" && !isLoopback(url.hostname)) {
    throw new Error(`STARLING_URL must be https (or http on localhost): ${raw}`);
  }
  return url.origin;
}

function isLoopback(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

function hostIs(hostname, domain) {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

/**
 * Where a top-level navigation of the app window may go without leaving the app: Starling itself and the
 * GitHub sign-in round trip through Clerk. Everything else opens in the user's browser.
 */
export function staysInApp(target, origin) {
  let url;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  if (url.origin === origin) return true;
  if (url.protocol !== "https:") return false;
  const appHost = new URL(origin).hostname;
  const { hostname } = url;
  // Preview hosts (`*-preview.starling.codes`) are user-run servers: keep them out of the app session.
  if (hostname.endsWith("-preview." + appHost) || hostname === "preview." + appHost) return false;
  return (
    (appHost !== "localhost" && appHost !== "127.0.0.1" && hostIs(hostname, appHost)) || // clerk.<app>, accounts.<app>
    hostIs(hostname, "github.com") ||
    hostIs(hostname, "accounts.dev") || // Clerk development instances

    hostIs(hostname, "clerk.com")
  );
}

/** Only web URLs and mail links are handed to the OS; anything else (file:, custom schemes) is dropped. */
export function openableExternally(target) {
  try {
    return ["https:", "http:", "mailto:"].includes(new URL(target).protocol);
  } catch {
    return false;
  }
}

/** The hashed entry bundle Vite writes into index.html (`/assets/index-<hash>.js`), which names a deploy. */
export function entryBundle(html) {
  const match = /<script[^>]*\btype="module"[^>]*\bsrc="([^"]*\/assets\/index-[^"]+\.js)"/.exec(html);
  return match ? match[1] : null;
}

/**
 * Whether the window should reload to pick up a newer deploy now. It waits for a moment the user won't
 * notice: the window is in the background, or it has been idle for `idleSeconds`. Drafts live in
 * localStorage and the workspace in local SQLite, so a reload loses nothing.
 */
export function shouldReloadForDeploy({ loaded, live, focused, visible, idleSeconds }, idleThreshold = 120) {
  if (!loaded || !live || loaded === live) return false;
  return !focused || !visible || idleSeconds >= idleThreshold;
}
