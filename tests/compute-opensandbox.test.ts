import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OPENSANDBOX_METADATA_KEY, OpenSandboxRawPort, probeOpenSandbox, type OpenSandboxConfig } from "../src/compute/opensandbox.ts";
import { ComputeUnavailableError } from "../src/compute/port.ts";

const API_KEY = "osk_super_secret_key_123456";
const EXECD_TOKEN = "execd-token-abc";
const ACCESS = { accessClientId: "access-id.access", accessClientSecret: "access-secret-xyz" };

interface FakeSandbox {
  id: string;
  state: string;
  metadata: Record<string, string>;
  pendingPolls: number;
  dirs: Set<string>;
  files: Map<string, Buffer>;
}

/** A tiny in-process OpenSandbox lifecycle server + execd, reachable through the proxy route. */
class FakeOpenSandbox {
  readonly server: Server = createServer((req, res) => {
    this.#handle(req, res).catch((error: unknown) => {
      res.writeHead(500).end(String(error));
    });
  });
  readonly sandboxes = new Map<string, FakeSandbox>();
  readonly created: Array<Record<string, any>> = [];
  readonly renewed: string[] = [];
  readonly seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
  readonly appRequests: Array<{ url: string; headers: IncomingMessage["headers"] }> = [];
  pendingPollsForNew = 0;
  execdUnavailablePings = 0;
  execdPings = 0;
  url = "";

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  async #body(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.seenHeaders.push({ ...req.headers });
    const url = new URL(req.url ?? "/", this.url);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/version") return json(200, { version: "0.9.1" });
    if (req.headers["open-sandbox-api-key"] !== API_KEY) return json(401, { code: "UNAUTHORIZED", message: `bad key ${req.headers["open-sandbox-api-key"]}` });

    if (url.pathname === "/v1/sandboxes" && req.method === "GET") {
      const filter = url.searchParams.get("metadata") ?? "";
      const items = [...this.sandboxes.values()]
        .filter((s) => !filter || filter.split("&").every((kv) => s.metadata[kv.split("=")[0]!] === kv.split("=")[1]))
        .map((s) => ({ id: s.id, status: { state: s.state }, metadata: s.metadata }));
      return json(200, { items, pagination: { page: 1, pageSize: 20, totalItems: items.length, totalPages: 1, hasNextPage: false } });
    }
    if (url.pathname === "/v1/sandboxes" && req.method === "POST") {
      const body = JSON.parse((await this.#body(req)).toString());
      this.created.push(body);
      const id = `sbx-${this.sandboxes.size + 1}`;
      this.sandboxes.set(id, {
        id,
        state: "Pending",
        metadata: body.metadata ?? {},
        pendingPolls: this.pendingPollsForNew,
        dirs: new Set(["/workspace", "/"]),
        files: new Map(),
      });
      return json(202, { id, status: { state: "Pending" }, entrypoint: body.entrypoint });
    }

    const match = /^\/v1\/sandboxes\/([^/]+)(\/.*)?$/.exec(url.pathname);
    const sandbox = match ? this.sandboxes.get(match[1]!) : undefined;
    if (!match || !sandbox) return json(404, { code: "NOT_FOUND", message: "sandbox not found" });
    const rest = match[2] ?? "";

    if (rest === "" && req.method === "GET") {
      if (sandbox.pendingPolls > 0) sandbox.pendingPolls -= 1;
      else sandbox.state = "Running";
      return json(200, { id: sandbox.id, status: { state: sandbox.state } });
    }
    if (rest === "" && req.method === "DELETE") {
      this.sandboxes.delete(sandbox.id);
      res.writeHead(204).end();
      return;
    }
    if (rest === "/renew-expiration") {
      this.renewed.push(JSON.parse((await this.#body(req)).toString()).expiresAt);
      return json(200, { expiresAt: this.renewed.at(-1) });
    }
    if (rest.startsWith("/endpoints/")) {
      return json(200, { endpoint: "ignored.example/proxy", headers: { "X-EXECD-ACCESS-TOKEN": EXECD_TOKEN } });
    }
    const proxy = /^\/proxy\/(\d+)(\/.*)?$/.exec(rest);
    if (proxy) return this.#proxy(req, res, sandbox, Number(proxy[1]), proxy[2] ?? "/", url.searchParams);
    return json(404, { message: "unknown route" });
  }

  async #proxy(req: IncomingMessage, res: ServerResponse, sandbox: FakeSandbox, port: number, path: string, query: URLSearchParams) {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (port !== 44772) {
      this.appRequests.push({ url: `${path}?${query}`, headers: req.headers });
      res.writeHead(201, { "x-app": "yes", "content-type": "text/plain" });
      res.end(`app:${req.method}:${path}:${(await this.#body(req)).toString()}`);
      return;
    }
    if (req.headers["x-execd-access-token"] !== EXECD_TOKEN) return json(401, { message: "execd token" });

    if (path === "/ping") {
      this.execdPings++;
      if (this.execdUnavailablePings-- > 0) return json(502, { message: "execd is starting" });
      return json(200, { ok: true });
    }

    if (path === "/command" && req.method === "POST") {
      const body = JSON.parse((await this.#body(req)).toString()) as { argv: string[]; cwd: string; timeout: number; envs?: Record<string, string> };
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`);
      send({ type: "init", text: "cmd-1" });
      let exit = 0;
      for (const instruction of body.argv.slice(1)) {
        const [kind, ...value] = instruction.split(":");
        const text = value.join(":");
        if (kind === "stdout") send({ type: "stdout", text });
        if (kind === "stderr") send({ type: "stderr", text });
        if (kind === "big") send({ type: "stdout", text: "x".repeat(Number(text)) });
        if (kind === "exit") exit = Number(text);
        if (kind === "env") send({ type: "stdout", text: `${body.envs?.[text] ?? ""}|${body.cwd}|${body.timeout}` });
        if (kind === "mkdir") sandbox.dirs.add(body.argv.at(-1)!);
        if (kind === "timeout") {
          send({ type: "error", error: { ename: "CommandTimeout", evalue: "-1", exit_code: -1 } });
          res.end();
          return;
        }
        if (kind === "nostart") {
          send({ type: "error", error: { ename: "CommandExecError", evalue: "no such file" } });
          res.end();
          return;
        }
        if (kind === "hangup") {
          res.destroy();
          return;
        }
      }
      if (body.argv[0] === "mkdir") sandbox.dirs.add(body.argv.at(-1)!);
      if (exit === 0) send({ type: "execution_complete", exit_code: 0, execution_time: 3 });
      else send({ type: "error", error: { ename: "CommandExecError", evalue: String(exit), exit_code: exit } });
      res.end();
      return;
    }
    if (path === "/files/upload" && req.method === "POST") {
      const raw = await this.#body(req);
      const form = await new Response(new Uint8Array(raw), { headers: { "content-type": req.headers["content-type"] ?? "" } }).formData();
      const part = form.get("metadata");
      if (!(part instanceof File)) return json(400, { code: "INVALID_FILE_METADATA", message: "metadata file is missing" });
      const metadata = JSON.parse(await part.text()) as { path: string };
      const dir = metadata.path.slice(0, metadata.path.lastIndexOf("/")) || "/";
      if (!sandbox.dirs.has(dir)) return json(500, { message: "no such directory" });
      sandbox.files.set(metadata.path, Buffer.from(await (form.get("file") as File).arrayBuffer()));
      res.writeHead(200).end();
      return;
    }
    if (path === "/files/download" && req.method === "GET") {
      const file = sandbox.files.get(query.get("path") ?? "");
      if (!file) return json(404, { message: "file not found" });
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(file);
      return;
    }
    return json(404, { message: "unknown execd route" });
  }
}

let fake: FakeOpenSandbox;
beforeEach(async () => {
  fake = new FakeOpenSandbox();
  await fake.start();
});
afterEach(async () => {
  await fake.stop();
});

function config(overrides: Partial<OpenSandboxConfig> = {}): OpenSandboxConfig {
  return {
    endpoint: fake.url,
    apiKey: API_KEY,
    ...ACCESS,
    environmentId: "sbx_1-g1",
    image: "registry.example/starling@sha256:abc",
    pollIntervalMs: 1,
    ...overrides,
  };
}

async function ready(overrides: Partial<OpenSandboxConfig> = {}): Promise<OpenSandboxRawPort> {
  const port = new OpenSandboxRawPort(config(overrides));
  await port.create({ ttlMs: 10 * 60_000 });
  return port;
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected rejection");
}

describe("lifecycle", () => {
  it("creates once per environment, with explicit limits, metadata and ttl", async () => {
    await ready();
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]).toMatchObject({
      image: { uri: "registry.example/starling@sha256:abc" },
      timeout: 600,
      resourceLimits: { cpu: "1", memory: "2Gi", disk: "8Gi" },
      metadata: { [OPENSANDBOX_METADATA_KEY]: "sbx_1-g1" },
    });
    expect(fake.renewed).toEqual([]);

    // A second adapter (e.g. after a Worker restart) finds the existing sandbox and only renews.
    await ready();
    await ready({ environmentId: "other-env" });
    expect(fake.created).toHaveLength(2);
    expect(fake.renewed).toHaveLength(1);
    expect(Date.parse(fake.renewed[0]!)).toBeGreaterThan(Date.now() + 9 * 60_000);
  });

  it("honours explicit resource requests and waits until Running", async () => {
    fake.pendingPollsForNew = 3;
    const port = new OpenSandboxRawPort(config());
    await port.create({ ttlMs: 30_000, cpu: 2, memoryMiB: 4096, diskMiB: 20_480 });
    expect(fake.created[0]).toMatchObject({ timeout: 60, resourceLimits: { cpu: "2000m", memory: "4096Mi", disk: "20480Mi" } });
    expect(await port.isRunning()).toBe(true);
  });

  it("times out when the sandbox never becomes Running", async () => {
    fake.pendingPollsForNew = 10_000;
    const error = await rejection(new OpenSandboxRawPort(config()).create({ ttlMs: 60_000 }));
    expect(error).toBeInstanceOf(ComputeUnavailableError);
    expect((error as ComputeUnavailableError).code).toBe("TIMEOUT");
  });

  it("waits for execd after Docker reports Running before allowing the first command", async () => {
    fake.execdUnavailablePings = 3;
    const port = await ready();
    expect(fake.execdPings).toBe(4);
    expect((await port.exec(["fake", "stdout:ready"])).stdout).toBe("ready");
  });

  it("bounds retries when execd never becomes ready", async () => {
    fake.execdUnavailablePings = 10_000;
    const error = await rejection(new OpenSandboxRawPort(config()).create({ ttlMs: 60_000 }));
    expect((error as ComputeUnavailableError).code).toBe("TIMEOUT");
    expect(fake.execdPings).toBe(60);
  });

  it("destroys idempotently and reports not running afterwards", async () => {
    const port = await ready();
    await port.destroy();
    expect(fake.sandboxes.size).toBe(0);
    expect(await port.isRunning()).toBe(false);
    await port.destroy();
  });

  it("maps a vanished sandbox to ENVIRONMENT_GONE", async () => {
    const port = await ready();
    fake.sandboxes.clear();
    const error = await rejection(port.exec(["fake"]));
    expect((error as ComputeUnavailableError).code).toBe("ENVIRONMENT_GONE");
  });
});

describe("exec", () => {
  it("returns stdout, stderr and exit codes", async () => {
    const port = await ready();
    expect(await port.exec(["fake", "stdout:hello ", "stdout:world\n", "stderr:warn\n"])).toEqual({
      exitCode: 0,
      stdout: "hello world\n",
      stderr: "warn\n",
      truncated: false,
    });
    expect(await port.exec(["fake", "stderr:boom", "exit:3"])).toMatchObject({ exitCode: 3, stderr: "boom" });
  });

  it("passes cwd, env and timeout, and reports timeouts and spawn failures", async () => {
    const port = await ready();
    const result = await port.exec(["fake", "env:FOO"], { cwd: "/srv", env: { FOO: "bar" }, timeoutMs: 5000 });
    expect(result.stdout).toBe("bar|/srv|5000");
    expect(await port.exec(["fake", "timeout"])).toMatchObject({ exitCode: 124 });
    expect(await port.exec(["fake", "nostart"])).toMatchObject({ exitCode: 127, stderr: "no such file" });
  });

  it("truncates output beyond the cap", async () => {
    const port = await ready();
    const result = await port.exec(["fake", "big:10000"], { maxOutputBytes: 100 });
    expect(result.stdout).toHaveLength(100);
    expect(result.truncated).toBe(true);
  });

  it("reports a dropped command stream as unreachable", async () => {
    const port = await ready();
    const error = await rejection(port.exec(["fake", "stdout:partial", "hangup"]));
    expect((error as ComputeUnavailableError).code).toBe("MACHINE_UNREACHABLE");
  });
});

describe("files", () => {
  it("round-trips binary content and creates missing parent directories", async () => {
    const port = await ready();
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    await port.writeFile("/workspace/new-dir/blob.bin", bytes);
    expect(await port.readFile("/workspace/new-dir/blob.bin")).toEqual(bytes);
    await port.writeFile("/workspace/text.txt", "héllo");
    expect(new TextDecoder().decode(await port.readFile("/workspace/text.txt"))).toBe("héllo");
  });

  it("distinguishes a missing file from a missing environment", async () => {
    const port = await ready();
    const missing = await rejection(port.readFile("/workspace/nope"));
    expect(missing).not.toBeInstanceOf(ComputeUnavailableError);
    expect(missing.message).toMatch(/File not found/);
  });
});

describe("failure mapping and secrecy", () => {
  it("maps a rejected API key to UNAUTHORIZED without echoing it", async () => {
    const error = await rejection(new OpenSandboxRawPort(config({ apiKey: "wrong-key-value-999" })).create({ ttlMs: 60_000 }));
    expect(error).toBeInstanceOf(ComputeUnavailableError);
    expect((error as ComputeUnavailableError).code).toBe("UNAUTHORIZED");
    expect(error.message).not.toContain("wrong-key-value-999");
    expect(error.message).not.toContain(API_KEY);
  });

  it("maps an unreachable machine to MACHINE_UNREACHABLE without leaking credentials", async () => {
    const dead = createServer();
    await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${(dead.address() as AddressInfo).port}`;
    await new Promise((resolve) => dead.close(resolve));
    const error = await rejection(new OpenSandboxRawPort(config({ endpoint })).create({ ttlMs: 60_000 }));
    expect((error as ComputeUnavailableError).code).toBe("MACHINE_UNREACHABLE");

    const throwing = new OpenSandboxRawPort(
      config({ fetchImpl: async () => Promise.reject(new Error(`connect failed with ${API_KEY} ${ACCESS.accessClientSecret}`)) }),
    );
    const leaked = await rejection(throwing.create({ ttlMs: 60_000 }));
    expect((leaked as ComputeUnavailableError).code).toBe("MACHINE_UNREACHABLE");
    expect(leaked.message).not.toContain(API_KEY);
    expect(leaked.message).not.toContain(ACCESS.accessClientSecret);
  });

  it("treats Cloudflare Access redirects and 530 tunnel errors as infrastructure failures", async () => {
    const respond = (status: number) => async () => new Response("", { status, headers: { location: "https://login" } });
    const redirected = await rejection(new OpenSandboxRawPort(config({ fetchImpl: respond(302) })).create({ ttlMs: 60_000 }));
    expect((redirected as ComputeUnavailableError).code).toBe("UNAUTHORIZED");
    const down = await rejection(new OpenSandboxRawPort(config({ fetchImpl: respond(530) })).create({ ttlMs: 60_000 }));
    expect((down as ComputeUnavailableError).code).toBe("MACHINE_UNREACHABLE");
  });

  it("sends the Access service token, API key and execd token on every request", async () => {
    const port = await ready();
    await port.exec(["fake"]);
    await port.writeFile("/workspace/a", "x");
    const authed = fake.seenHeaders.filter((h) => h["open-sandbox-api-key"]);
    expect(authed.length).toBeGreaterThan(4);
    for (const headers of authed) {
      expect(headers["cf-access-client-id"]).toBe(ACCESS.accessClientId);
      expect(headers["cf-access-client-secret"]).toBe(ACCESS.accessClientSecret);
    }
    const execdCalls = fake.seenHeaders.filter((h) => h["x-execd-access-token"]);
    expect(execdCalls.length).toBeGreaterThanOrEqual(2);
  });

  it("omits Access headers when no service token is configured", async () => {
    await ready({ accessClientId: undefined, accessClientSecret: undefined });
    expect(fake.seenHeaders.every((h) => h["cf-access-client-id"] === undefined)).toBe(true);
  });
});

describe("port forwarding", () => {
  it("forwards method, path, query and body to the sandbox port and overrides credential headers", async () => {
    const port = await ready();
    const response = await port.fetchPort(
      3000,
      new Request("https://preview.example/app/page?x=1", {
        method: "POST",
        body: "payload",
        headers: { "x-custom": "kept", "open-sandbox-api-key": "spoofed", cookie: "a=b" },
      }),
    );
    expect(response.status).toBe(201); // the app's own status is passed through untouched
    expect(response.headers.get("x-app")).toBe("yes");
    expect(await response.text()).toBe("app:POST:/app/page:payload");
    const seen = fake.appRequests.at(-1)!;
    expect(seen.url).toBe("/app/page?x=1");
    expect(seen.headers["x-custom"]).toBe("kept");
    expect(seen.headers["open-sandbox-api-key"]).toBe(API_KEY);
  });

  it("rejects invalid ports", async () => {
    const port = await ready();
    expect((await port.fetchPort(70000, new Request("https://preview.example/"))).status).toBe(400);
  });
});

describe("probeOpenSandbox", () => {
  it("proves reachability and authentication with a read-only call", async () => {
    const probe = await probeOpenSandbox({ endpoint: fake.url, apiKey: API_KEY, ...ACCESS });
    expect(probe).toMatchObject({ ok: true, arch: "amd64", version: "0.9.1" });
    expect(probe.reason).toMatch(/unverified/);
    expect(fake.created).toHaveLength(0);
  });

  it("reports rejected credentials and unreachable machines", async () => {
    const bad = await probeOpenSandbox({ endpoint: fake.url, apiKey: "nope-nope-nope" });
    expect(bad.ok).toBe(false);
    expect(JSON.stringify(bad)).not.toContain("nope-nope-nope");
    const down = await probeOpenSandbox({ endpoint: fake.url, apiKey: API_KEY, fetchImpl: () => Promise.reject(new Error("ECONNREFUSED")) });
    expect(down).toMatchObject({ ok: false });
  });
});
