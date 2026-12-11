import { catalog } from "virtual:catalog";
import { OPT_IN_PATH } from "./outbound.ts";

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const groups = Map.groupBy(catalog, ({ category }) => category);
const list = [...groups]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(
    ([category, emulators]) =>
      `<tr><th>${escape(category)}</th><td>${emulators
        .map(({ name, title, about }) => `<code title="${escape(about ? `${title}: ${about}` : title)}">${escape(name)}</code>`)
        .join(" ")}</td></tr>`,
  )
  .join("\n");

const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="Free stateful emulators of ${catalog.length} services, over HTTP, with no account.">
<title>Starling emulators</title>
<style>
  :root { color-scheme: light dark; --line: light-dark(#d8dee4, #30363d); --soft: light-dark(#f6f8fa, #161b22); --muted: light-dark(#59636e, #9da7b3) }
  body { font: 16px/1.6 system-ui, sans-serif; max-width: 46rem; margin: 0 auto; padding: 3rem 1rem 5rem; background: light-dark(#fff, #0d1117); color: light-dark(#1f2328, #f0f6fc) }
  h1 { line-height: 1.2; margin: 0 0 .5rem } h2 { margin: 2.5rem 0 .5rem; font-size: 1.15rem } p { margin: .5rem 0 }
  code, pre { font: .875em/1.6 ui-monospace, monospace } pre { background: var(--soft); border: 1px solid var(--line); border-radius: 6px; padding: 1rem; overflow-x: auto }
  table { border-collapse: collapse; width: 100% } th, td { text-align: left; vertical-align: top; padding: .5rem .75rem .5rem 0; border-top: 1px solid var(--line) } th { font-weight: 500; color: var(--muted); white-space: nowrap }
  td code { display: inline-block; margin-right: .6rem } li { margin: .25rem 0 }
</style>
<h1>Starling emulators</h1>
<p>Stateful emulators of ${catalog.length} services, free, with no account. Make up a key, name an emulator, and it is yours: the same key always reaches the same state.</p>
<pre>KEY=$(openssl rand -hex 16)

curl https://emulators.starling.codes/v1/customers \\
  -H "x-emulator: stripe" \\
  -H "x-emulator-key: $KEY" \\
  -H "authorization: Bearer sk_test_anything" \\
  -d email=ada@example.com</pre>
<p>The path, method, body and every other header are the vendor's own. Treat the key as a password: whoever has it has the state.</p>

<h2>Postgres, Redis, and SDKs that cannot send headers</h2>
<p>Run the bridge (Node 22 or later, no dependencies). It listens locally and adds the headers.</p>
<pre>curl -fsSO https://emulators.starling.codes/bridge.mjs
EMULATOR_KEY=$KEY node bridge.mjs postgres=5432 redis=6379 stripe=4010

psql postgres://postgres@127.0.0.1:5432/postgres
STRIPE_BASE_URL=http://127.0.0.1:4010</pre>

<h2>Test controls</h2>
<p>Every emulator answers the <a href="https://github.com/crvouga/mockingbird/blob/main/docs/ADMIN_CONTROLS.md">Mockingbird admin API</a> under <code>/__admin</code>: reset, snapshots, clock, faults, latency. Split one key into isolated copies with <code>x-mockingbird-namespace</code>. For example, <code>POST /__admin/reset</code> empties the emulator.</p>

<h2>Webhooks</h2>
<p>An emulator posts webhooks only to a public https host that has opted in, by answering <code>allow</code> at <code>${OPT_IN_PATH}</code>.</p>

<h2>What to expect</h2>
<ul>
  <li>For test data only. Never send real credentials or personal data.</li>
  <li>State is saved about a second after it changes, and deleted after 7 days without use.</li>
  <li>Each emulator holds up to 16 MB of compressed state. A request body may be 25 MB.</li>
  <li>1,800 requests a minute per address, and a daily allowance shared by everyone. Over either, you get a 429.</li>
</ul>

<h2>Emulators</h2>
<p>Also as <a href="/emulators.json">JSON</a>.</p>
<table>
${list}
</table>
</html>`;

export const homePage = () =>
  new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
