import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_ORIGIN,
  entryBundle,
  openableExternally,
  resolveOrigin,
  shouldReloadForDeploy,
  staysInApp,
} from "../src/policy.js";

const ORIGIN = "https://starling.codes";

test("loads production unless STARLING_URL says otherwise", () => {
  assert.equal(resolveOrigin({}), DEFAULT_ORIGIN);
  assert.equal(resolveOrigin({ STARLING_URL: "https://staging.starling.codes/x" }), "https://staging.starling.codes");
  assert.equal(resolveOrigin({ STARLING_URL: "http://127.0.0.1:5173" }), "http://127.0.0.1:5173");
  assert.throws(() => resolveOrigin({ STARLING_URL: "http://evil.example" }));
});

test("Starling and the GitHub sign-in round trip stay in the window", () => {
  for (const url of [
    "https://starling.codes/threads/abc",
    "https://clerk.starling.codes/v1/oauth_callback",
    "https://accounts.starling.codes/sign-in",
    "https://github.com/login/oauth/authorize?client_id=x",
    "https://github.com/sessions/two-factor",
    "https://happy-cat-1.clerk.accounts.dev/v1/client",
  ]) {
    assert.equal(staysInApp(url, ORIGIN), true, url);
  }
});

test("everything else leaves for the user's browser", () => {
  for (const url of [
    "https://example.com/",
    "http://starling.codes/", // downgrade
    "https://starling.codes.evil.com/",
    "https://notgithub.com/",
    "https://abc-preview.starling.codes/", // user-run preview servers
    "https://preview.starling.codes/",
    "file:///etc/passwd",
    "not a url",
  ]) {
    assert.equal(staysInApp(url, ORIGIN), false, url);
  }
});

test("only web and mail links are handed to the OS", () => {
  assert.equal(openableExternally("https://example.com"), true);
  assert.equal(openableExternally("mailto:a@b.c"), true);
  assert.equal(openableExternally("file:///Applications/Calculator.app"), false);
  assert.equal(openableExternally("smb://share"), false);
  assert.equal(openableExternally("::"), false);
});

test("reads the deploy's entry bundle from index.html", () => {
  const html = `<head><script type="module" crossorigin src="/assets/index-BOQNAbkL.js"></script>
    <link rel="modulepreload" href="/assets/vendor-x.js"></head>`;
  assert.equal(entryBundle(html), "/assets/index-BOQNAbkL.js");
  assert.equal(entryBundle(`<script type="module" src="/src/web/main.tsx"></script>`), null); // vite dev
});

test("reloads onto a new deploy only when the user won't notice", () => {
  const base = { loaded: "/assets/index-a.js", live: "/assets/index-b.js", focused: true, visible: true, idleSeconds: 0 };
  assert.equal(shouldReloadForDeploy(base), false, "in active use");
  assert.equal(shouldReloadForDeploy({ ...base, focused: false }), true, "in the background");
  assert.equal(shouldReloadForDeploy({ ...base, visible: false }), true, "minimized");
  assert.equal(shouldReloadForDeploy({ ...base, idleSeconds: 300 }), true, "idle");
  assert.equal(shouldReloadForDeploy({ ...base, focused: false, live: base.loaded }), false, "already current");
  assert.equal(shouldReloadForDeploy({ ...base, focused: false, live: null }), false, "unknown live deploy");
  assert.equal(shouldReloadForDeploy({ ...base, focused: false, loaded: null }), false, "not a built page");
});
