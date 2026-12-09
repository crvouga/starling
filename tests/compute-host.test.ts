import { afterEach, describe, expect, it, vi } from "vitest";

const sandboxFiles = vi.hoisted(() => new Map<string, Uint8Array>());

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));
vi.mock("@cloudflare/sandbox", () => ({
  Files: class {
    async readFile(path: string): Promise<Response> {
      const bytes = sandboxFiles.get(path);
      if (!bytes) throw new Error("ENOENT");
      return new Response(bytes as BodyInit);
    }
    async writeFile(path: string, content: Uint8Array): Promise<void> {
      sandboxFiles.set(path, content);
    }
  },
}));

import { CloudflareRawPort, type ComputeHostStub } from "../src/compute/cloudflare.ts";
import { connectCompute, type ComputeEnv } from "../src/compute/connect.ts";
import { ComputeUnavailableError } from "../src/compute/port.ts";
import { ComputeHost, Outbound } from "../src/worker/compute-host.ts";

interface FakeProc {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exitCode: Promise<number>;
  kill: (signal?: number) => void;
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

class FakeContainer {
  running = false;
  readonly images = { sandbox: "registry/sandbox:1" };
  readonly startCalls: Array<Record<string, unknown>> = [];
  readonly execCalls: Array<{ argv: string[]; options: Record<string, any> }> = [];
  readonly tcpRequests: Array<{ port: number; request: Request }> = [];
  inactivityMs: number | null = null;
  interceptedBinding: unknown = null;
  failExecAttempts = 0;
  nextProc: () => FakeProc = () => ({
    stdout: streamOf(""),
    stderr: streamOf(""),
    exitCode: Promise.resolve(0),
    kill: () => {},
  });

  start(options: Record<string, unknown>) {
    this.startCalls.push(options);
    this.running = true;
  }
  async setInactivityTimeout(ms: number) {
    this.inactivityMs = ms;
  }
  async interceptAllOutboundHttp(binding: unknown) {
    this.interceptedBinding = binding;
  }
  async destroy() {
    this.running = false;
  }
  async exec(argv: string[], options: Record<string, any> = {}) {
    if (this.failExecAttempts > 0) {
      this.failExecAttempts -= 1;
      throw new Error("container not ready");
    }
    this.execCalls.push({ argv, options });
    return argv[0] === "true" ? { exitCode: Promise.resolve(0) } : this.nextProc();
  }
  getTcpPort(port: number) {
    return {
      fetch: async (request: Request) => {
        this.tcpRequests.push({ port, request });
        return new Response(`tcp:${port}:${new URL(request.url).pathname}`, { status: 200 });
      },
    };
  }
}

function host(container: FakeContainer | undefined = new FakeContainer(), exports: object = {}) {
  const ctx = { container, exports };
  return { container, host: new ComputeHost(ctx as never, {} as never) };
}

afterEach(() => {
  sandboxFiles.clear();
  vi.unstubAllGlobals();
});

describe("ComputeHost lifecycle", () => {
  it("starts a basic internet-enabled container with the ttl as inactivity timeout, once", async () => {
    const { container, host: h } = host();
    container.failExecAttempts = 2; // still booting
    await h.start({ ttlMs: 123_000 });
    await h.start({ ttlMs: 123_000 });
    expect(container.startCalls).toEqual([{ image: "registry/sandbox:1", instance: "basic", enableInternet: true }]);
    expect(container.inactivityMs).toBe(123_000);
    expect(await h.isRunning()).toBe(true);
  });

  it("routes all container egress through the policy entrypoint when it is exported", async () => {
    const binding = { policy: true };
    const { container, host: h } = host(undefined, { Outbound: () => binding });
    await h.start({ ttlMs: 60_000 });
    expect(container.interceptedBinding).toBe(binding);
  });

  it("destroys the container and reports not running", async () => {
    const { container, host: h } = host();
    await h.start({ ttlMs: 60_000 });
    await h.destroy();
    expect(container.running).toBe(false);
    expect(await h.isRunning()).toBe(false);
    await h.destroy();
  });

  it("fails clearly without a container binding or image", async () => {
    await expect(new ComputeHost({ container: undefined, exports: {} } as never, {} as never).start({ ttlMs: 1 })).rejects.toThrow(/binding unavailable/);
    const noImage = new FakeContainer();
    (noImage as { images: object }).images = {};
    await expect(host(noImage).host.start({ ttlMs: 1 })).rejects.toThrow(/image/);
  });
});

describe("ComputeHost exec and files", () => {
  async function running() {
    const ctx = host();
    await ctx.host.start({ ttlMs: 60_000 });
    return ctx;
  }

  it("runs argv with the Cloudflare CA trust env and the workspace as default cwd", async () => {
    const { container, host: h } = await running();
    container.nextProc = () => ({ stdout: streamOf("out"), stderr: streamOf("err"), exitCode: Promise.resolve(3), kill: () => {} });
    expect(await h.exec(["ls", "-la"], { env: { FOO: "bar" } })).toEqual({ exitCode: 3, stdout: "out", stderr: "err", truncated: false });
    const call = container.execCalls.at(-1)!;
    expect(call.argv).toEqual(["ls", "-la"]);
    expect(call.options.cwd).toBe("/workspace");
    expect(call.options.env).toMatchObject({ FOO: "bar", SSL_CERT_FILE: expect.stringContaining("cloudflare-containers-ca.crt") });
  });

  it("caps output and drains the rest", async () => {
    const { container, host: h } = await running();
    container.nextProc = () => ({ stdout: streamOf("x".repeat(5000)), stderr: streamOf(""), exitCode: Promise.resolve(0), kill: () => {} });
    const result = await h.exec(["big"], { maxOutputBytes: 100 });
    expect(result.stdout).toHaveLength(100);
    expect(result.truncated).toBe(true);
  });

  it("kills a command that exceeds its timeout and reports exit 124", async () => {
    const { container, host: h } = await running();
    let finish!: (code: number) => void;
    const kill = vi.fn(() => finish(137));
    container.nextProc = () => ({
      stdout: streamOf(""),
      stderr: streamOf(""),
      exitCode: new Promise<number>((resolve) => (finish = resolve)),
      kill,
    });
    const result = await h.exec(["sleep", "999"], { timeoutMs: 10 });
    expect(kill).toHaveBeenCalledWith(9);
    expect(result.exitCode).toBe(124);
    expect(result.stderr).toContain("timed out");
  });

  it("signals ENVIRONMENT_GONE when the container is not running", async () => {
    const { host: h } = host();
    for (const call of [() => h.exec(["true"]), () => h.readFile("/a"), () => h.writeFile("/a", new Uint8Array())]) {
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ComputeUnavailableError);
      expect((error as ComputeUnavailableError).code).toBe("ENVIRONMENT_GONE");
    }
  });

  it("reads and writes files through the sandbox file API", async () => {
    const { host: h } = await running();
    await h.writeFile("/workspace/a.bin", Uint8Array.from([1, 2, 3]));
    expect(await h.readFile("/workspace/a.bin")).toEqual(Uint8Array.from([1, 2, 3]));
  });
});

describe("ComputeHost port forwarding", () => {
  it("returns 503 while sleeping and 400 for invalid ports", async () => {
    const { host: h } = host();
    expect((await h.fetchPort(3000, new Request("https://p.example/"))).status).toBe(503);
    expect((await h.fetchPort(0, new Request("https://p.example/"))).status).toBe(400);
  });

  it("forwards HTTP and WebSocket upgrades to the container TCP port over http", async () => {
    const { container, host: h } = host();
    await h.start({ ttlMs: 60_000 });
    const response = await h.fetchPort(5173, new Request("https://p.example/app?x=1", { headers: { cookie: "a=b" } }));
    expect(await response.text()).toBe("tcp:5173:/app");
    const ws = new Request("https://p.example/socket", { headers: { upgrade: "websocket", connection: "Upgrade" } });
    await h.fetchPort(8080, ws);
    const forwarded = container.tcpRequests.at(-1)!;
    expect(forwarded.port).toBe(8080);
    expect(new URL(forwarded.request.url).protocol).toBe("http:");
    expect(forwarded.request.headers.get("upgrade")).toBe("websocket");
    expect(container.tcpRequests[0]!.request.headers.get("cookie")).toBe("a=b");
  });
});

describe("Outbound egress policy", () => {
  const outbound = () => new Outbound({} as never, {} as never);

  it.each([
    "http://169.254.169.254/latest/meta-data",
    "https://localhost/x",
    "http://10.0.0.5/",
    "https://evil.example.com/",
    "https://api.openai.com/v1/chat",
  ])("blocks %s", async (url) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const response = await outbound().fetch(new Request(url));
    expect(response.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("passes allowlisted hosts through untouched and never injects credentials", async () => {
    const fetchSpy = vi.fn(async (_request: Request) => new Response("ok"));
    vi.stubGlobal("fetch", fetchSpy);
    for (const url of ["https://registry.npmjs.org/left-pad", "https://api.github.com/user"]) {
      expect((await outbound().fetch(new Request(url))).status).toBe(200);
    }
    for (const [request] of fetchSpy.mock.calls) {
      expect(request.headers.get("authorization")).toBeNull();
    }
  });
});

describe("CloudflareRawPort", () => {
  function stub(overrides: Partial<ComputeHostStub>): ComputeHostStub {
    const unused = async () => {
      throw new Error("unused");
    };
    return { start: unused, destroy: unused, isRunning: unused, exec: unused, readFile: unused, writeFile: unused, fetchPort: unused, ...overrides };
  }

  it("delegates primitives, encoding strings for writes", async () => {
    const written: Array<[string, Uint8Array]> = [];
    const port = new CloudflareRawPort(stub({ writeFile: async (p, c) => void written.push([p, c]), isRunning: async () => true }));
    await port.writeFile("/a", "hi");
    expect(new TextDecoder().decode(written[0]![1])).toBe("hi");
    expect(port.backend).toBe("cloudflare");
    expect(await port.isRunning()).toBe(true);
  });

  it("revives ComputeUnavailableError across the RPC boundary", async () => {
    const remote = new Error("Sandbox container is not running");
    remote.name = "ComputeUnavailableError";
    const port = new CloudflareRawPort(stub({ exec: async () => Promise.reject(remote) }));
    const error = await port.exec(["x"]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ComputeUnavailableError);
    expect((error as ComputeUnavailableError).code).toBe("ENVIRONMENT_GONE");
  });
});

describe("connectCompute", () => {
  const requested: string[] = [];
  const env: ComputeEnv = {
    COMPUTE: {
      getByName: (name: string) => {
        requested.push(name);
        return { isRunning: async () => true };
      },
    } as never,
    RUNTIME_IMAGE_REF: "registry.example/starling@sha256:abc",
    MACHINES_ACCESS_CLIENT_ID: "id",
    MACHINES_ACCESS_CLIENT_SECRET: "secret",
  };

  it("addresses the cloud host by physical environment name", async () => {
    const port = connectCompute(env, { backend: "cloudflare", environmentId: "sbx_1-g4", machineId: null }, null);
    expect(port.backend).toBe("cloudflare");
    expect(await port.isRunning()).toBe(true);
    expect(requested).toEqual(["sbx_1-g4"]);
  });

  it("builds the OpenSandbox adapter for machines and requires credentials and an image", () => {
    const target = { backend: "opensandbox", environmentId: "sbx_1-g5", machineId: "m1" } as const;
    expect(connectCompute(env, target, { endpoint: "https://m1.example.com", apiKey: "k" }).backend).toBe("opensandbox");
    expect(() => connectCompute(env, target, null)).toThrow(ComputeUnavailableError);
    expect(() => connectCompute({ ...env, RUNTIME_IMAGE_REF: undefined }, target, { endpoint: "https://m1", apiKey: "k" })).toThrow(/RUNTIME_IMAGE_REF/);
  });
});
