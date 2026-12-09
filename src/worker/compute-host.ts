import { Files } from "@cloudflare/sandbox";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { ComputeUnavailableError, type EnvironmentSpec, type ExecOptions, type ExecResult } from "../compute/port.ts";
import type { ComputeHostStub } from "../compute/cloudflare.ts";
import { CappedOutput, DEFAULT_MAX_OUTPUT_BYTES, readBounded } from "../compute/output-cap.ts";
import { CHECKPOINT_LIMITS, CHECKPOINT_WORKSPACE_DIR } from "../domain/checkpoint.ts";
import { decideOutboundRequest } from "../domain/security.ts";

const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const TRUST_ENV = {
  CURL_CA_BUNDLE: CA_PATH,
  SSL_CERT_FILE: CA_PATH,
  NODE_EXTRA_CA_CERTS: CA_PATH,
};
const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
const READY_ATTEMPTS = 40;
const READY_DELAY_MS = 500;

/**
 * Platform coordination object: one container per instance, nothing else. It holds no SQL tables,
 * lifecycle machine, checkpoint logic or lease logic; the User Durable Object owns all of that and
 * addresses this object by physical environment name (`env.COMPUTE.getByName(environmentId)`).
 */
export class ComputeHost extends DurableObject implements ComputeHostStub {
  readonly #container: Container | undefined;
  readonly #files: Files | null;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.#container = ctx.container;
    this.#files = ctx.container ? new Files(ctx.container) : null;
  }

  async start(spec: EnvironmentSpec): Promise<void> {
    const container = this.#container;
    if (!container) throw new Error("Cloudflare Container binding unavailable");
    if (container.running) return;
    const image = container.images.sandbox;
    if (!image) throw new Error("Cloudflare Container image 'sandbox' is not configured");
    container.start({ image, instance: "basic", enableInternet: true });
    await container.setInactivityTimeout(spec.ttlMs);
    const outbound = (this.ctx.exports as unknown as { Outbound?: (options: { props: object }) => Fetcher }).Outbound;
    if (outbound) await container.interceptAllOutboundHttp(outbound({ props: {} }));
    await this.#waitUntilExecutable(container);
  }

  async destroy(): Promise<void> {
    if (this.#container?.running) await this.#container.destroy();
  }

  async isRunning(): Promise<boolean> {
    return Boolean(this.#container?.running);
  }

  async exec(argv: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
    const container = this.#requireRunning();
    const proc = await container.exec([...argv], {
      cwd: options.cwd ?? CHECKPOINT_WORKSPACE_DIR,
      env: { ...TRUST_ENV, ...options.env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const max = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const stdout = new CappedOutput(max);
    const stderr = new CappedOutput(max);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill(9);
    }, options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS);
    try {
      const [, , exitCode] = await Promise.all([drain(proc.stdout, stdout), drain(proc.stderr, stderr), proc.exitCode]);
      if (timedOut) stderr.push(new TextEncoder().encode("\n[command timed out]"));
      return {
        exitCode: timedOut ? 124 : exitCode,
        stdout: stdout.text(),
        stderr: stderr.text(),
        truncated: stdout.truncated || stderr.truncated,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async readFile(path: string): Promise<Uint8Array> {
    this.#requireRunning();
    const response = await this.#files!.readFile(path);
    return response.body ? readBounded(response.body, CHECKPOINT_LIMITS.maxTotalBytes) : new Uint8Array();
  }

  async writeFile(path: string, content: Uint8Array): Promise<void> {
    this.#requireRunning();
    await this.#files!.writeFile(path, content);
  }

  /** HTTP and WebSocket upgrades pass straight through to the container's TCP port. */
  async fetchPort(port: number, request: Request): Promise<Response> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return new Response("Invalid port", { status: 400 });
    if (!this.#container?.running) return new Response("Sandbox preview is sleeping", { status: 503 });
    const url = new URL(request.url);
    url.protocol = "http:";
    return this.#container.getTcpPort(port).fetch(new Request(url, request));
  }

  #requireRunning(): Container {
    if (!this.#container?.running) {
      throw new ComputeUnavailableError("Sandbox container is not running", "ENVIRONMENT_GONE");
    }
    return this.#container;
  }

  async #waitUntilExecutable(container: Container): Promise<void> {
    for (let attempt = 0; attempt < READY_ATTEMPTS; attempt++) {
      try {
        const probe = await container.exec(["true"], { stdout: "ignore", stderr: "ignore" });
        if ((await probe.exitCode) === 0) return;
      } catch {
        // The container is still booting.
      }
      await new Promise((resolve) => setTimeout(resolve, READY_DELAY_MS));
    }
    throw new ComputeUnavailableError("Sandbox container did not become ready", "TIMEOUT");
  }
}

/** Egress policy for managed sandboxes: host allowlist and private/metadata address blocking. No credentials are ever injected. */
export class Outbound extends WorkerEntrypoint {
  override async fetch(request: Request): Promise<Response> {
    const decision = decideOutboundRequest({ urlString: request.url });
    if (decision.action === "deny") {
      return new Response(`Blocked by Starling sandbox egress policy: ${decision.reason}\n`, { status: 403 });
    }
    return fetch(request);
  }
}

async function drain(stream: ReadableStream<Uint8Array> | null, into: CappedOutput): Promise<void> {
  if (!stream) return;
  for await (const chunk of stream) into.push(chunk);
}
