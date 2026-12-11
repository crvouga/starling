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

import { CloudflareRawPort, PREVIEW_PORT_HEADER, type ComputeHostStub } from "../src/compute/cloudflare.ts";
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
  readonly httpsIntercepts: Array<{ addr: string; binding: any }> = [];
  failHttpsAddresses = new Set<string>();
  failExecAttempts = 0;
  nextProc: () => FakeProc = () => ({
    stdout: streamOf(""),
    stderr: streamOf(""),
    exitCode: Promise.resolve(0),
    kill: () => {},
  });

  /** Set to make the next start fail the way the platform reports it: through monitor(). */
  startFailure: Error | null = null;
  #monitor: Promise<void> = new Promise(() => {});

  start(options: Record<string, unknown>) {
    this.startCalls.push(options);
    if (this.startFailure) {
      this.#monitor = Promise.reject(this.startFailure);
      return;
    }
    this.running = true;
  }
  monitor() {
    return this.#monitor;
  }
  async setInactivityTimeout(ms: number) {
    this.inactivityMs = ms;
  }
  async interceptAllOutboundHttp(binding: unknown) {
    this.interceptedBinding = binding;
  }
  async interceptOutboundHttps(addr: string, binding: unknown) {
    if (this.failHttpsAddresses.has(addr)) throw new Error(`unsupported address ${addr}`);
    this.httpsIntercepts.push({ addr, binding });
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

function host(container: FakeContainer | undefined = new FakeContainer(), exports: object = {}, env: object = {}, storage?: object) {
  const ctx = { container, exports, storage };
  return { container, host: new ComputeHost(ctx as never, env as never) };
}

function memoryStorage() {
  const data = new Map<string, unknown>();
  return { get: async (key: string) => data.get(key), put: async (key: string, value: unknown) => void data.set(key, value) };
}

/** An `Outbound` factory like the platform's `ctx.exports.Outbound({ props })`: the binding just remembers its props. */
const outboundFactory = (options: { props: object }) => ({ props: options.props });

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

  it("ends the readiness wait with the platform's reason when the container fails to start", async () => {
    const { container, host: h } = host();
    container.startFailure = new Error("Container failed to start");
    await expect(h.start({ ttlMs: 1_000 })).rejects.toThrow("Sandbox container failed to start: Container failed to start");
    expect(container.execCalls).toEqual([]);
  });

  it("routes all container egress through the policy entrypoint when it is exported", async () => {
    const binding = { policy: true };
    const { container, host: h } = host(undefined, { Outbound: () => binding });
    await h.start({ ttlMs: 60_000 });
    expect(container.interceptedBinding).toBe(binding);
  });

  it("registers HTTPS interception for the four GitHub hosts under both address spellings, with the owner's identity as props", async () => {
    const { container, host: h } = host(undefined, { Outbound: outboundFactory });
    await h.start({ ttlMs: 60_000, ownerUserId: "user_1", threadId: "thr_1" });
    const addrs = container.httpsIntercepts.map((i) => i.addr).sort();
    expect(addrs).toEqual(
      ["api.github.com", "api.github.com:443", "codeload.github.com", "codeload.github.com:443", "github.com", "github.com:443", "uploads.github.com", "uploads.github.com:443"],
    );
    for (const { addr, binding } of container.httpsIntercepts) {
      expect(binding.props, addr).toEqual({ userId: "user_1", threadId: "thr_1", via: addr.endsWith(":443") ? "https:host:443" : "https:host" });
    }
    expect((container.interceptedBinding as { props: object }).props).toEqual({ userId: "user_1", threadId: "thr_1", via: "http" });
  });

  it("registers no HTTPS interception when the sandbox has no owner (nothing to inject)", async () => {
    const { container, host: h } = host(undefined, { Outbound: outboundFactory });
    await h.start({ ttlMs: 60_000 });
    expect(container.httpsIntercepts).toEqual([]);
  });

  it("lets the address spelling be narrowed by configuration, and survives an address the platform rejects", async () => {
    const only = host(undefined, { Outbound: outboundFactory }, { HTTPS_INTERCEPT_ADDRESS_FORMATS: "host:443" });
    await only.host.start({ ttlMs: 1, ownerUserId: "u" });
    expect(only.container.httpsIntercepts.map((i) => i.addr)).toEqual(["github.com:443", "api.github.com:443", "codeload.github.com:443", "uploads.github.com:443"]);

    const rejecting = host(undefined, { Outbound: outboundFactory });
    rejecting.container.failHttpsAddresses = new Set(["github.com", "api.github.com", "codeload.github.com", "uploads.github.com"]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await rejecting.host.start({ ttlMs: 1, ownerUserId: "u" });
    expect(rejecting.container.httpsIntercepts.map((i) => i.addr)).toEqual(["github.com:443", "api.github.com:443", "codeload.github.com:443", "uploads.github.com:443"]);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain("github.com=failed");
    log.mockRestore();
  });

  it("re-registers interception when start() finds the container already running", async () => {
    const { container, host: h } = host(undefined, { Outbound: outboundFactory });
    await h.start({ ttlMs: 60_000, ownerUserId: "user_1", threadId: "thr_1" });
    const before = container.httpsIntercepts.length;
    await h.start({ ttlMs: 60_000, ownerUserId: "user_2", threadId: "thr_2" });
    expect(container.startCalls).toHaveLength(1);
    expect(container.httpsIntercepts.length).toBe(before * 2);
    expect(container.httpsIntercepts.at(-1)!.binding.props).toMatchObject({ userId: "user_2", threadId: "thr_2" });
  });

  it("restores interception lazily when the object restarted while the container kept running", async () => {
    const storage = memoryStorage();
    const first = host(undefined, { Outbound: outboundFactory }, {}, storage);
    await first.host.start({ ttlMs: 60_000, ownerUserId: "user_1", threadId: "thr_1" });
    const container = first.container;
    const registered = container.httpsIntercepts.length;

    const restarted = host(container, { Outbound: outboundFactory }, {}, storage).host; // new instance, same live container
    expect(container.httpsIntercepts.length).toBe(registered);
    await restarted.exec(["true"]);
    await restarted.exec(["true"]);
    expect(container.httpsIntercepts.length).toBe(registered * 2); // once, not per exec
    expect(container.httpsIntercepts.at(-1)!.binding.props).toMatchObject({ userId: "user_1", threadId: "thr_1" });
  });

  it("builds a CA bundle from the system roots plus the Cloudflare CA after start, falling back to the CA alone if that fails", async () => {
    const ok = host();
    await ok.host.start({ ttlMs: 1 });
    const build = ok.container.execCalls.find((c) => c.argv.includes("/etc/ssl/certs/starling-ca-bundle.crt"))!;
    expect(build.argv).toEqual(expect.arrayContaining(["/etc/ssl/certs/ca-certificates.crt", "/etc/cloudflare/certs/cloudflare-containers-ca.crt"]));

    const broken = host();
    broken.container.nextProc = () => ({ stdout: streamOf(""), stderr: streamOf(""), exitCode: Promise.resolve(1), kill: () => {} });
    await broken.host.start({ ttlMs: 1 });
    broken.container.nextProc = () => ({ stdout: streamOf(""), stderr: streamOf(""), exitCode: Promise.resolve(0), kill: () => {} });
    await broken.host.exec(["true"]);
    const env = broken.container.execCalls.at(-1)!.options.env;
    expect(env.SSL_CERT_FILE).toContain("cloudflare-containers-ca.crt");
    expect(env.GIT_SSL_CAINFO).toBeUndefined();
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

  it("runs argv with the combined CA bundle trust env and the workspace as default cwd", async () => {
    const { container, host: h } = await running();
    container.nextProc = () => ({ stdout: streamOf("out"), stderr: streamOf("err"), exitCode: Promise.resolve(3), kill: () => {} });
    expect(await h.exec(["ls", "-la"], { env: { FOO: "bar" } })).toEqual({ exitCode: 3, stdout: "out", stderr: "err", truncated: false });
    const call = container.execCalls.at(-1)!;
    expect(call.argv).toEqual(["ls", "-la"]);
    expect(call.options.cwd).toBe("/workspace");
    expect(call.options.env).toMatchObject({
      FOO: "bar",
      GH_TOKEN: "starling-egress-placeholder",
      GH_PROMPT_DISABLED: "1",
      GIT_TERMINAL_PROMPT: "0",
      SSL_CERT_FILE: "/etc/ssl/certs/starling-ca-bundle.crt",
      GIT_SSL_CAINFO: "/etc/ssl/certs/starling-ca-bundle.crt",
      CURL_CA_BUNDLE: "/etc/ssl/certs/starling-ca-bundle.crt",
      NODE_EXTRA_CA_CERTS: expect.stringContaining("cloudflare-containers-ca.crt"),
    });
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

  it("returns after a timeout even when a surviving child keeps the output pipes open", async () => {
    vi.useFakeTimers();
    try {
      const { container, host: h } = await running();
      const kill = vi.fn();
      container.nextProc = () => ({
        stdout: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("partial output")); } }),
        stderr: new ReadableStream({ start() {} }),
        exitCode: new Promise<number>(() => {}),
        kill,
      });
      const pending = h.exec(["sh", "-c", "git clone x & wait"], { timeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(kill).toHaveBeenCalledWith(9);
      await vi.advanceTimersByTimeAsync(3_000);
      const result = await pending;
      expect(result.exitCode).toBe(124);
      expect(result.stdout).toBe("partial output");
      expect(result.stderr).toContain("timed out");
    } finally {
      vi.useRealTimers();
    }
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
    const p = new CloudflareRawPort(h);
    expect((await p.fetchPort(3000, new Request("https://p.example/"))).status).toBe(503);
    expect((await p.fetchPort(0, new Request("https://p.example/"))).status).toBe(400);
    expect((await h.fetch(new Request("https://p.example/"))).status).toBe(400);
  });

  it("forwards HTTP and WebSocket upgrades to the container TCP port over http", async () => {
    const { container, host: h } = host();
    await h.start({ ttlMs: 60_000 });
    const p = new CloudflareRawPort(h);
    const response = await p.fetchPort(5173, new Request("https://p.example/app?x=1", { method: "POST", body: "hello", headers: { cookie: "a=b", [PREVIEW_PORT_HEADER]: "9999" } }));
    expect(await response.text()).toBe("tcp:5173:/app");
    const ws = new Request("https://p.example/socket", { headers: { upgrade: "websocket", connection: "Upgrade" } });
    await p.fetchPort(8080, ws);
    const forwarded = container.tcpRequests.at(-1)!;
    expect(forwarded.port).toBe(8080);
    expect(new URL(forwarded.request.url).protocol).toBe("http:");
    expect(forwarded.request.headers.get("upgrade")).toBe("websocket");
    const http = container.tcpRequests[0]!.request;
    expect(http.headers.get("cookie")).toBe("a=b");
    expect(http.headers.has(PREVIEW_PORT_HEADER)).toBe(false);
    expect(http.url).toBe("http://p.example/app?x=1");
    expect(await http.text()).toBe("hello");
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

describe("Outbound GitHub credential injection", () => {
  const TOKEN = "gho_REALTOKEN0123456789abcdefghijklmnop";
  const SANDBOX_AUTH = "token sandbox-supplied-placeholder";

  class TestOutbound extends Outbound {
    readonly tokenLookups: string[] = [];
    constructor(
      props: object,
      private readonly options: { token?: string | null; writable?: string[] } = {},
    ) {
      super({ props } as never, {} as never);
    }
    protected override async githubToken(userId: string): Promise<string | null> {
      this.tokenLookups.push(userId);
      return this.options.token === undefined ? TOKEN : this.options.token;
    }
    protected override async isWritableRepo(_userId: string, _threadId: string | undefined, repo: string): Promise<boolean> {
      return (this.options.writable ?? []).includes(repo);
    }
  }

  const props = { userId: "user_1", threadId: "thr_1", via: "https:host" };
  const outbound = (options?: ConstructorParameters<typeof TestOutbound>[1], p: object = props) => new TestOutbound(p, options);
  const upstream = () => {
    const spy = vi.fn(async (_request: Request) => new Response("ok"));
    vi.stubGlobal("fetch", spy);
    return spy;
  };
  const sent = (spy: ReturnType<typeof upstream>, i = 0) => spy.mock.calls[i]![0];
  const basic = (token: string) => `Basic ${btoa(`x-access-token:${token}`)}`;

  it("sets Bearer on the API hosts and replaces whatever Authorization the sandbox sent", async () => {
    const spy = upstream();
    const response = await outbound().fetch(new Request("https://api.github.com/user", { headers: { authorization: SANDBOX_AUTH, "x-keep": "1" } }));
    expect(sent(spy).headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(sent(spy).headers.get("x-keep")).toBe("1");
    expect(response.headers.get("x-starling-egress")).toBe("injected; via=https:host");

    await outbound().fetch(new Request("https://codeload.github.com/acme/app/legacy.tar.gz/main"));
    expect(sent(spy, 1).headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("sets Basic x-access-token on git smart-HTTP requests to github.com, for reads and writes", async () => {
    const spy = upstream();
    await outbound().fetch(new Request("https://github.com/acme/app.git/info/refs?service=git-upload-pack", { headers: { authorization: SANDBOX_AUTH } }));
    expect(sent(spy).headers.get("authorization")).toBe(basic(TOKEN));

    const pushing = outbound({ writable: ["acme/app"] });
    await pushing.fetch(new Request("https://github.com/acme/app.git/info/refs?service=git-receive-pack"));
    await pushing.fetch(new Request("https://github.com/acme/app.git/git-receive-pack", { method: "POST", body: "PACK" }));
    expect(sent(spy, 1).headers.get("authorization")).toBe(basic(TOKEN));
    expect(sent(spy, 2).headers.get("authorization")).toBe(basic(TOKEN));
    expect(await sent(spy, 2).text()).toBe("PACK");
  });

  it("never adds credentials for any other host, and does not credential non-git github.com pages", async () => {
    const spy = upstream();
    const urls = [
      "https://registry.npmjs.org/left-pad",
      "https://objects.githubusercontent.com/github-production-release-asset/1",
      "https://gist.github.com/acme/abc",
      "https://github.com/acme/app/issues/1",
      "https://github.com/acme/app/releases/download/v1/app.tgz",
    ];
    for (const url of urls) await outbound().fetch(new Request(url));
    for (const [request] of spy.mock.calls) expect(request.headers.get("authorization"), request.url).toBeNull();
  });

  it("does not inject without an owner, and refuses plaintext HTTP outright", async () => {
    const spy = upstream();
    const anonymous = outbound({}, {});
    await anonymous.fetch(new Request("https://api.github.com/user"));
    expect(sent(spy).headers.get("authorization")).toBeNull();
    expect(anonymous.tokenLookups).toEqual([]);

    const plain = await outbound().fetch(new Request("http://api.github.com/user"));
    expect(plain.status).toBe(403);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("forwards anonymously, still dropping the sandbox's own Authorization, when the user has no GitHub token", async () => {
    const spy = upstream();
    const response = await outbound({ token: null }).fetch(new Request("https://api.github.com/repos/acme/app", { headers: { authorization: SANDBOX_AUTH } }));
    expect(sent(spy).headers.get("authorization")).toBeNull();
    expect(response.headers.get("x-starling-egress")).toBe("anonymous; via=https:host");
  });

  it("uses manual redirects and hands a redirect back to the sandbox instead of following it with the credential", async () => {
    const spy = vi.fn(async (_request: Request) => new Response(null, { status: 302, headers: { location: "https://objects.githubusercontent.com/signed?x=1" } }));
    vi.stubGlobal("fetch", spy);
    const response = await outbound().fetch(new Request("https://api.github.com/repos/acme/app/tarball/main"));
    expect(sent(spy).redirect).toBe("manual");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://objects.githubusercontent.com/signed?x=1");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("scopes writes to the user's repositories and the thread's repository resources", async () => {
    const spy = upstream();
    const o = outbound({ writable: ["acme/app"] });
    const patch = (repo: string) => o.fetch(new Request(`https://api.github.com/repos/${repo}/issues/1`, { method: "PATCH", body: "{}" }));
    expect((await patch("acme/app")).status).toBe(200);
    expect((await patch("ACME/App")).status).toBe(200);
    const refused = await patch("someone-else/repo");
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("someone-else/repo");
    const push = await o.fetch(new Request("https://github.com/victim/repo.git/git-receive-pack", { method: "POST", body: "PACK" }));
    expect(push.status).toBe(403);
    expect(spy).toHaveBeenCalledTimes(2); // refused writes never reach GitHub
    // Reads are not scoped.
    expect((await o.fetch(new Request("https://api.github.com/repos/someone-else/repo/issues"))).status).toBe(200);
  });

  it("denies admin-ish endpoints even on an authorized repository", async () => {
    const spy = upstream();
    const o = outbound({ writable: ["acme/app"] });
    const attempts: [string, string][] = [
      ["POST", "https://api.github.com/user/keys"],
      ["DELETE", "https://api.github.com/repos/acme/app"],
      ["POST", "https://api.github.com/repos/acme/app/hooks"],
      ["PUT", "https://api.github.com/repos/acme/app/collaborators/mallory"],
      ["PUT", "https://api.github.com/repos/acme/app/branches/main/protection"],
      ["PUT", "https://api.github.com/repos/acme/app/actions/secrets/KEY"],
      ["PATCH", "https://api.github.com/orgs/acme"],
      ["GET", "https://api.github.com/user/gpg_keys"],
      ["PATCH", "https://api.github.com/repos/acme/app/%2e%2e/%2e%2e/user"],
    ];
    for (const [method, url] of attempts) {
      expect((await o.fetch(new Request(url, { method, body: method === "GET" ? undefined : "{}" }))).status, `${method} ${url}`).toBe(403);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("allows GraphQL queries and allowlisted mutations, and denies other mutations, forwarding the body intact", async () => {
    const spy = upstream();
    const o = outbound();
    const gql = (query: string) => o.fetch(new Request("https://api.github.com/graphql", { method: "POST", body: JSON.stringify({ query }) }));
    const create = "mutation($i:CreatePullRequestInput!){ createPullRequest(input:$i){ pullRequest{ url } } }";
    expect((await gql(create)).status).toBe(200);
    expect(JSON.parse(await sent(spy).text()).query).toBe(create);
    expect(sent(spy).headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect((await gql("query { viewer { login } }")).status).toBe(200);
    expect((await gql("mutation { mergePullRequest(input:{pullRequestId:\"x\"}){ clientMutationId } }")).status).toBe(403);
    expect((await gql("mutation { del: deleteRepository(input:{}){ clientMutationId } }")).status).toBe(403);
    expect((await gql("mutation { ...M } fragment M on Mutation { deleteIssue(input:{}){ clientMutationId } }")).status).toBe(403);
    expect((await o.fetch(new Request("https://api.github.com/graphql", { method: "POST", body: "not json" }))).status).toBe(403);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("logs method and path only: no headers, query strings, bodies or tokens", async () => {
    upstream();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await outbound().fetch(new Request("https://api.github.com/user?access_token=sneaky", { headers: { authorization: SANDBOX_AUTH } }));
    await outbound().fetch(new Request("https://api.github.com/user/keys", { method: "POST" }));
    const logged = log.mock.calls.map((c) => String(c[0])).join("\n");
    log.mockRestore();
    expect(logged).toContain('"path":"/user"');
    expect(logged).toContain("injected");
    expect(logged).toContain("denied");
    for (const secret of [TOKEN, "sneaky", "sandbox-supplied-placeholder"]) expect(logged).not.toContain(secret);
  });
});

describe("CloudflareRawPort", () => {
  function stub(overrides: Partial<ComputeHostStub>): ComputeHostStub {
    const unused = async () => {
      throw new Error("unused");
    };
    return { start: unused, destroy: unused, isRunning: unused, exec: unused, readFile: unused, writeFile: unused, fetch: unused, ...overrides };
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
