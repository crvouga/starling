import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import pg from "pg";
import { startBridge, startService } from "./harness.ts";

const directory = mkdtempSync(join(tmpdir(), "emulators-"));
const STRIPE = { authorization: "Bearer sk_test_x", "content-type": "application/x-www-form-urlencoded" };
let service: Awaited<ReturnType<typeof startService>>;

/** Longer than the Worker waits before saving. */
const saved = () => new Promise((resolve) => setTimeout(resolve, 2500));
const createCustomer = (email: string, key?: string) =>
  service.call("stripe", "/v1/customers", { method: "POST", headers: STRIPE, body: `email=${email}` }, key);
const emails = async (key?: string) => {
  const answer = await service.call("stripe", "/v1/customers", { headers: STRIPE }, key);
  return ((await answer.json()) as { data: { email: string }[] }).data.map(({ email }) => email);
};
const redis = async (...command: string[]) => {
  const answer = await service.call("redis", "/", { method: "POST", body: JSON.stringify(command) });
  return ((await answer.json()) as { result: unknown }).result;
};

before(async () => {
  service = await startService(directory);
});
after(async () => {
  await service.stop();
  rmSync(directory, { recursive: true, force: true });
});

test("every emulator in the catalog starts", async () => {
  const { emulators } = (await (await fetch(`${service.origin}/emulators.json`)).json()) as {
    emulators: { name: string }[];
  };
  assert.ok(emulators.length > 100);
  const failed: string[] = [];
  for (const { name } of emulators) {
    const answer = await service.call(name, "/__admin/health", {}, "catalog-key-0123456789");
    if (answer.status !== 200) failed.push(`${name}: ${answer.status} ${await answer.text()}`);
    else await answer.body?.cancel();
  }
  assert.deepEqual(failed, []);
});

test("a key sees its own state and no one else's", async () => {
  await createCustomer("ada@example.com");
  await createCustomer("eve@example.com", "another-key-0123456789");
  assert.deepEqual(await emails(), ["ada@example.com"]);
  assert.deepEqual(await emails("another-key-0123456789"), ["eve@example.com"]);
  assert.deepEqual(await emails("a-third-key-0123456789"), []);
});

test("requests are refused without a good key or a real emulator", async () => {
  assert.equal((await service.call("stripe", "/", {}, "short")).status, 401);
  assert.equal((await service.call("nonesuch", "/")).status, 404);
  assert.equal((await fetch(`${service.origin}/v1/customers`)).status, 400);
});

test("a browser on any origin may call it, and cannot be made to run what it answers", async () => {
  const preflight = await fetch(service.origin, {
    method: "OPTIONS",
    headers: { "access-control-request-method": "POST", "access-control-request-headers": "x-emulator,x-emulator-key" },
  });
  assert.equal(preflight.headers.get("access-control-allow-headers"), "x-emulator,x-emulator-key");
  const put = { method: "PUT", headers: { "content-type": "text/html", authorization: "AWS4-HMAC-SHA256 x" } };
  await service.call("s3", "/pages", { method: "PUT" });
  await service.call("s3", "/pages/x.html", { ...put, body: "<script>alert(1)</script>" });
  const answer = await service.call("s3", "/pages/x.html");
  assert.equal(answer.headers.get("content-security-policy"), "sandbox");
  assert.equal(answer.headers.get("cache-control"), "no-store");
  assert.equal(answer.headers.get("access-control-allow-origin"), "*");
});

test("the bridge carries Postgres, Redis and HTTP", async () => {
  const bridge = await startBridge(service.origin, ["postgres", "redis", "oauth"]);
  try {
    const client = new pg.Client(`postgres://postgres@127.0.0.1:${bridge.ports.postgres}/postgres`);
    await client.connect();
    await client.query("CREATE TABLE notes (id serial PRIMARY KEY, body text)");
    await client.query("INSERT INTO notes (body) SELECT repeat('x', 1000) FROM generate_series(1, 2000)");
    const { rows } = await client.query("SELECT count(*)::int AS n, sum(length(body))::int AS bytes FROM notes");
    assert.deepEqual(rows, [{ n: 2000, bytes: 2_000_000 }]);
    assert.equal((await client.query("SELECT body FROM notes")).rows.length, 2000);
    await client.end();

    const socket = connect(bridge.ports.redis!, "127.0.0.1");
    // A waiting BLPOP, as a BullMQ worker always has, must not stop Redis being saved.
    const blocked = connect(bridge.ports.redis!, "127.0.0.1");
    blocked.write("BLPOP empty 30\r\n");
    socket.write("SET greeting hello\r\n");
    const [reply] = (await once(socket, "data")) as [Buffer];
    assert.equal(reply.toString(), "+OK\r\n");
    await saved();
    blocked.destroy();
    socket.destroy();

    const origin = `http://127.0.0.1:${bridge.ports.oauth}`;
    const discovery = await fetch(`${origin}/.well-known/openid-configuration`);
    assert.ok((await discovery.text()).includes(origin), "links point at the bridge");
  } finally {
    await bridge.stop();
  }
});

test("state outlives the process", async () => {
  const bytes = new Uint8Array([0, 1, 2, 128, 255]);
  await service.call("s3", "/files", { method: "PUT" });
  assert.equal((await service.call("s3", "/files/raw.bin", { method: "PUT", body: bytes })).status, 200);
  await service.call("stripe", "/__admin/snapshots", { method: "POST", body: '{"name":"baseline"}' });
  await createCustomer("late@example.com");
  await service.call("stripe", "/__admin/credentials", { method: "PUT", body: '{"credentials":{"sk_test_w":"worker"}}' });
  await service.call("stripe", "/v1/customers", {
    method: "POST",
    headers: { ...STRIPE, authorization: "Bearer sk_test_w" },
    body: "email=worker@example.com",
  });
  await service.call("sqlite", "/__admin/sql/query", { method: "POST", body: '{"sql":"CREATE TABLE t AS SELECT 7 AS n"}' });
  await saved();

  await service.stop();
  service = await startService(directory);

  assert.deepEqual((await emails()).sort(), ["ada@example.com", "late@example.com"]);
  const worker = await service.call("stripe", "/v1/customers", { headers: { authorization: "Bearer sk_test_w" } });
  assert.match(await worker.text(), /worker@example\.com/);
  await service.call("stripe", "/__admin/snapshots/baseline/restore", { method: "POST" });
  assert.deepEqual(await emails(), ["ada@example.com"]);

  const object = await service.call("s3", "/files/raw.bin");
  assert.deepEqual(new Uint8Array(await object.arrayBuffer()), bytes);
  const sql = (emulator: string, query: string) =>
    service.call(emulator, "/__admin/sql/query", { method: "POST", body: JSON.stringify({ sql: query }) }).then((r) => r.text());
  assert.match(await sql("sqlite", "SELECT n FROM t"), /"n":7/);
  assert.match(await sql("postgres", "SELECT count(*) AS n FROM notes"), /2000/);
  assert.equal(await redis("GET", "greeting"), "hello");
});

test("the daily budget is a hard stop", async () => {
  const fresh = mkdtempSync(join(tmpdir(), "emulators-"));
  const limited = await startService(fresh, { LEASES_PER_DAY: "2" });
  try {
    const statuses = [];
    for (const name of ["s3", "sqs", "stripe", "s3"]) statuses.push((await limited.call(name, "/__admin/health")).status);
    assert.deepEqual(statuses, [200, 200, 429, 200]);
  } finally {
    await limited.stop();
    rmSync(fresh, { recursive: true, force: true });
  }
});
