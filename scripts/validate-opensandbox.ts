#!/usr/bin/env node
/**
 * Opt-in contract check against a real OpenSandbox server and pinned Starling runtime.
 * Creates two temporary sandboxes; destroys both in finally. No remote GitHub mutations.
 * Checkpoint transfer uses an in-memory object store; this does not validate deployed R2.
 *
 * Required env: OPENSANDBOX_ENDPOINT, OPENSANDBOX_API_KEY, RUNTIME_IMAGE_REF.
 * Optional env: MACHINES_ACCESS_CLIENT_ID, MACHINES_ACCESS_CLIENT_SECRET.
 */
import assert from "node:assert/strict";
import { createExecutionPort } from "../src/compute/execution-port.ts";
import { OpenSandboxRawPort, type OpenSandboxConfig } from "../src/compute/opensandbox.ts";
import { InMemoryObjectStore } from "../src/worker/storage.ts";
import { isDigestPinnedRef } from "../src/worker/machines/compose.ts";

export async function validateOpenSandbox(config: Omit<OpenSandboxConfig, "environmentId">): Promise<string[]> {
  assert.ok(isDigestPinnedRef(config.image), "RUNTIME_IMAGE_REF must be digest-pinned");
  const id = `live-${crypto.randomUUID()}`;
  const a = new OpenSandboxRawPort({ ...config, environmentId: `${id}-a` });
  const b = new OpenSandboxRawPort({ ...config, environmentId: `${id}-b` });
  const source = createExecutionPort(a);
  const restored = createExecutionPort(b);
  const passed: string[] = [];
  const spec = { image: config.image, ttlMs: 10 * 60_000 };
  try {
    await a.create(spec);
    await a.create(spec); // metadata lookup and expiration renewal must be idempotent
    assert.equal(await a.isRunning(), true);
    passed.push("create, lookup, renew");

    const bytes = new Uint8Array([0, 255, 1, 13, 10, 128]);
    await a.writeFile("/workspace/nested/binary.dat", bytes);
    assert.deepEqual(await a.readFile("/workspace/nested/binary.dat"), bytes);
    await a.writeFile("/workspace/empty.txt", "");
    assert.equal((await a.readFile("/workspace/empty.txt")).byteLength, 0);
    passed.push("multipart upload, binary and empty download");

    const literal = "quotes ' \" $() ; spaces";
    const result = await a.exec(["node", "-e", "process.stdout.write(process.argv[1]+'|'+process.env.LIVE_CHECK)", "--", literal], { env: { LIVE_CHECK: "present" } });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, `${literal}|present`);
    assert.equal((await a.exec(["sh", "-c", "exit 7"])).exitCode, 7);
    passed.push("literal argv, environment, nonzero exit status");

    const git = await a.exec(["sh", "-c", "git init -q && git -c user.name=LiveValidation -c user.email=live@example.invalid add . && git -c user.name=LiveValidation -c user.email=live@example.invalid commit -qm fixture && printf UNCOMMITTED > uncommitted.txt"]);
    assert.equal(git.exitCode, 0, git.stderr);
    const process = await source.startProcess({ name: "live-http", command: "node -e \"require('http').createServer((req,res)=>res.end('LIVE_PREVIEW_OK')).listen(3000,'0.0.0.0')\"", port: 3000 });
    assert.equal(process.running, true);
    const response = await a.fetchPort(3000, new Request("https://preview.invalid/check?q=1"));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "LIVE_PREVIEW_OK");
    passed.push("background process and HTTP preview proxy");

    const store = new InMemoryObjectStore();
    const checkpoint = await source.exportState({ userId: id, sandboxId: id, generation: 1, store, now: Date.now, parent: null });
    assert.equal(checkpoint.kind, "written");
    if (checkpoint.kind !== "written") throw new Error("No checkpoint written");
    await a.destroy();
    await b.create(spec);
    await restored.restoreState({ userId: id, store }, checkpoint.manifestKey);
    assert.deepEqual(await b.readFile("/workspace/nested/binary.dat"), bytes);
    assert.equal(new TextDecoder().decode(await b.readFile("/workspace/uncommitted.txt")), "UNCOMMITTED");
    const status = await b.exec(["git", "status", "--short"]);
    assert.equal(status.exitCode, 0);
    assert.match(status.stdout, /\?\? uncommitted\.txt/);
    assert.equal((await b.exec(["git", "log", "-1", "--format=%s"])).stdout.trim(), "fixture");
    assert.equal(await (await b.fetchPort(3000, new Request("https://preview.invalid/"))).text(), "LIVE_PREVIEW_OK");
    passed.push("checkpoint restore on a fresh sandbox, Git, uncommitted files, restarted process");
    await restored.stopProcess("live-http");
    passed.push("stop process");
  } finally {
    // Attempt both cleanups even if one machine request fails. Do not silently claim success.
    const cleanup = await Promise.allSettled([a.destroy(), b.destroy()]);
    const failures = cleanup.filter((r) => r.status === "rejected");
    if (failures.length) throw new Error(`Could not destroy ${failures.length} validation sandbox(es); TTL is ten minutes.`);
  }
  return passed;
}

if (import.meta.main) {
  const endpoint = process.env["OPENSANDBOX_ENDPOINT"];
  const apiKey = process.env["OPENSANDBOX_API_KEY"];
  const image = process.env["RUNTIME_IMAGE_REF"];
  assert.ok(endpoint && apiKey && image, "Set OPENSANDBOX_ENDPOINT, OPENSANDBOX_API_KEY, and RUNTIME_IMAGE_REF");
  const secrets = [apiKey, process.env["MACHINES_ACCESS_CLIENT_SECRET"]].filter((s): s is string => Boolean(s));
  try {
    const checks = await validateOpenSandbox({ endpoint, apiKey, image, accessClientId: process.env["MACHINES_ACCESS_CLIENT_ID"], accessClientSecret: process.env["MACHINES_ACCESS_CLIENT_SECRET"] });
    for (const check of checks) console.log(`PASS ${check}`);
  } catch (error) {
    let message = error instanceof Error ? error.message : "Live validation failed";
    for (const secret of secrets) message = message.replaceAll(secret, "[REDACTED]");
    console.error(message);
    process.exitCode = 1;
  }
}
