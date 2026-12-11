import assert from "node:assert/strict";
import { test } from "node:test";
import { guardOutbound, isPublicHost, OPT_IN_PATH } from "../src/outbound.ts";

test("only public https hosts qualify", () => {
  const allowed = (url: string) => isPublicHost(new URL(url));
  assert.ok(allowed("https://app.example.com/hooks"));
  for (const url of [
    "http://app.example.com/",
    "https://app.example.com:8443/",
    "https://user@app.example.com/",
    "https://127.0.0.1/",
    "https://[::1]/",
    "https://localhost/",
    "https://metadata.internal/",
    "https://starling.codes/",
    "https://emulators.starling.codes/",
  ]) {
    assert.ok(!allowed(url), url);
  }
});

test("a webhook reaches a host only after it opts in", async () => {
  const called: string[] = [];
  globalThis.fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    called.push(url.href);
    return new Response(url.host === "yes.example.com" && url.pathname === OPT_IN_PATH ? "allow\n" : "hello");
  };
  guardOutbound();
  await assert.rejects(fetch("https://no.example.com/hook", { method: "POST" }), /must answer "allow"/);
  await assert.rejects(fetch("http://10.0.0.1/hook"), /public https/);
  assert.equal(await (await fetch("https://yes.example.com/hook", { method: "POST", body: "x" })).text(), "hello");
  assert.deepEqual(called, [
    `https://no.example.com${OPT_IN_PATH}`,
    `https://yes.example.com${OPT_IN_PATH}`,
    "https://yes.example.com/hook",
  ]);
});
