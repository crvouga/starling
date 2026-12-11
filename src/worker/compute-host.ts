import { Files } from "@cloudflare/sandbox";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { ComputeUnavailableError, type EnvironmentSpec, type ExecOptions, type ExecResult } from "../compute/port.ts";
import { PREVIEW_PORT_HEADER, type ComputeHostStub } from "../compute/cloudflare.ts";
import { CappedOutput, DEFAULT_MAX_OUTPUT_BYTES, readBounded } from "../compute/output-cap.ts";
import { CHECKPOINT_LIMITS, CHECKPOINT_WORKSPACE_DIR } from "../domain/checkpoint.ts";
import { GITHUB_CREDENTIAL_HOSTS, githubAuthorizationHeader, needsGraphqlBody } from "../domain/github-egress.ts";
import { decideOutboundRequest } from "../domain/security.ts";
import { getClerkGitHubOAuthToken } from "../integrations/clerk/auth.ts";
import { GitHubClient } from "../integrations/github/client.ts";
import { clerkConfigFromEnv, type StarlingWorkerEnv } from "./env.ts";

const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
/**
 * System roots plus the Cloudflare Containers CA, built inside the container after it starts (the CA file only
 * exists at runtime). Pointing TLS clients at the CA alone would break every host that is not intercepted.
 */
const CA_BUNDLE_PATH = "/etc/ssl/certs/starling-ca-bundle.crt";
const SYSTEM_CA_PATH = "/etc/ssl/certs/ca-certificates.crt";
/** Fallback when the bundle could not be built: the pre-existing behavior. */
const CA_ONLY_ENV = {
  CURL_CA_BUNDLE: CA_PATH,
  SSL_CERT_FILE: CA_PATH,
  NODE_EXTRA_CA_CERTS: CA_PATH,
};
/** `git` (libcurl) ignores SSL_CERT_FILE and CURL_CA_BUNDLE, so it needs GIT_SSL_CAINFO; `gh` is Go and reads SSL_CERT_FILE. */
const BUNDLE_TRUST_ENV = {
  CURL_CA_BUNDLE: CA_BUNDLE_PATH,
  SSL_CERT_FILE: CA_BUNDLE_PATH,
  GIT_SSL_CAINFO: CA_BUNDLE_PATH,
  REQUESTS_CA_BUNDLE: CA_BUNDLE_PATH,
  NODE_EXTRA_CA_CERTS: CA_PATH,
};
const EGRESS_PROPS_KEY = "egress-props";
const GITHUB_REPO_CACHE_TTL_MS = 60_000;
const GITHUB_REPO_REFRESH_MIN_MS = 5_000;
const GITHUB_TOKEN_CACHE_TTL_MS = 45_000;
const MAX_GRAPHQL_BODY_BYTES = 1024 * 1024;
const EGRESS_HEADER = "x-starling-egress";

/**
 * How the address given to `Container.interceptOutboundHttps` is spelled. Whether the platform wants `host` or
 * `host:443` is unverified, so both are registered; edit this list (or set `HTTPS_INTERCEPT_ADDRESS_FORMATS`
 * to a comma-separated subset of the names below) once `scripts/probe-github-egress.ts` shows which works.
 */
export const HTTPS_INTERCEPT_ADDRESS_FORMATS: readonly { readonly name: string; readonly address: (host: string) => string }[] = [
  { name: "host", address: (host) => host },
  { name: "host:443", address: (host) => `${host}:443` },
];

/** Identity the control plane attaches to a sandbox's egress. It never comes from the sandbox itself. */
export interface OutboundProps {
  readonly userId?: string;
  readonly threadId?: string;
  /** Which interception registration delivered the request (reported back in `x-starling-egress`). */
  readonly via?: string;
}
const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
/** After a timed-out command is killed, how long to wait for its output to end before returning without it. */
const EXEC_KILL_GRACE_MS = 3_000;
/** How long a started container may take to run its first command. A failed start ends the wait sooner. */
const READY_ATTEMPTS = 120;
const READY_DELAY_MS = 500;

/**
 * Platform coordination object: one container per instance, nothing else. It holds no SQL tables,
 * lifecycle machine, checkpoint logic or lease logic; the User Durable Object owns all of that and
 * addresses this object by physical environment name (`env.COMPUTE.getByName(environmentId)`).
 */
export class ComputeHost extends DurableObject implements ComputeHostStub {
  readonly #container: Container | undefined;
  readonly #files: Files | null;
  /** True once this instance has registered egress interception and built the CA bundle for the running container. */
  #egressReady = false;
  #trustEnv: Record<string, string> = CA_ONLY_ENV;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.#container = ctx.container;
    this.#files = ctx.container ? new Files(ctx.container) : null;
  }

  async start(spec: EnvironmentSpec): Promise<void> {
    const container = this.#container;
    if (!container) throw new Error("Cloudflare Container binding unavailable");
    const props: OutboundProps = { userId: spec.ownerUserId, threadId: spec.threadId };
    if (container.running) {
      // Already running (a retried create, or a new lease on a live container): interception is re-registered
      // rather than assumed, because whether it outlives this object is not guaranteed.
      await this.#rememberEgressProps(props);
      this.#egressReady = false;
      await this.#ensureEgress(container, props);
      return;
    }
    const image = container.images.sandbox;
    if (!image) throw new Error("Cloudflare Container image 'sandbox' is not configured");
    container.start({ image, instance: "basic", enableInternet: true });
    // The platform reports a start that went wrong (image missing, its networking unreachable) only
    // through monitor(); watching it ends the readiness wait with that reason instead of a timeout,
    // and leaves no rejection unhandled.
    let startFailure: string | null = null;
    container.monitor().then(
      () => {
        startFailure ??= "it exited while starting";
      },
      (error: unknown) => {
        startFailure ??= error instanceof Error ? error.message : String(error);
      },
    );
    await container.setInactivityTimeout(spec.ttlMs);
    await this.#rememberEgressProps(props);
    this.#egressReady = false;
    await this.#registerEgress(container, props);
    await this.#waitUntilExecutable(container, () => startFailure);
    await this.#buildTrustBundle(container);
    this.#egressReady = true;
  }

  async destroy(): Promise<void> {
    if (this.#container?.running) await this.#container.destroy();
  }

  async isRunning(): Promise<boolean> {
    return Boolean(this.#container?.running);
  }

  async exec(argv: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
    const container = this.#requireRunning();
    await this.#ensureEgress(container);
    const proc = await container.exec([...argv], {
      cwd: options.cwd ?? CHECKPOINT_WORKSPACE_DIR,
      // Container.exec does not inherit the Dockerfile's ENV. gh refuses to send even a
      // read request without a token; this public placeholder lets it reach our egress
      // broker, which replaces Authorization with the user's credential outside the sandbox.
      env: {
        GH_TOKEN: "starling-egress-placeholder",
        GH_PROMPT_DISABLED: "1",
        GIT_TERMINAL_PROMPT: "0",
        ...this.#trustEnv,
        ...options.env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const max = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const stdout = new CappedOutput(max);
    const stderr = new CappedOutput(max);
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    // Killing the process is not enough: a grandchild that inherited the pipes (a stuck `git`, a dev
    // server started with `&`) keeps them open, and waiting for their end would hang the agent for
    // as long as that grandchild lives. After a short grace the call returns what it has.
    const abandoned = new Promise<"abandoned">((resolve) => {
      killTimer = setTimeout(() => {
        timedOut = true;
        proc.kill(9);
        killTimer = setTimeout(() => resolve("abandoned"), EXEC_KILL_GRACE_MS);
      }, options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS);
    });
    try {
      const finished = Promise.all([drain(proc.stdout, stdout), drain(proc.stderr, stderr), proc.exitCode]);
      // Settle `finished` quietly if it loses the race, so a later pipe error is not an unhandled rejection.
      finished.catch(() => undefined);
      const outcome = await Promise.race([finished, abandoned]);
      if (outcome === "abandoned") {
        stderr.push(new TextEncoder().encode("\n[command timed out; its output stopped being collected after it was killed]"));
        return { exitCode: 124, stdout: stdout.text(), stderr: stderr.text(), truncated: stdout.truncated || stderr.truncated };
      }
      const [, , exitCode] = outcome;
      if (timedOut) stderr.push(new TextEncoder().encode("\n[command timed out]"));
      return {
        exitCode: timedOut ? 124 : exitCode,
        stdout: stdout.text(),
        stderr: stderr.text(),
        truncated: stdout.truncated || stderr.truncated,
      };
    } finally {
      clearTimeout(killTimer);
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
  override async fetch(request: Request): Promise<Response> {
    const port = Number(request.headers.get(PREVIEW_PORT_HEADER));
    if (!Number.isInteger(port) || port < 1 || port > 65535) return new Response("Invalid port", { status: 400 });
    if (!this.#container?.running) return new Response("Sandbox preview is sleeping", { status: 503 });
    const url = new URL(request.url);
    url.protocol = "http:";
    const headers = new Headers(request.headers);
    headers.delete(PREVIEW_PORT_HEADER);
    return this.#container.getTcpPort(port).fetch(new Request(url, new Request(request, { headers })));
  }

  async #rememberEgressProps(props: OutboundProps): Promise<void> {
    await this.ctx.storage?.put(EGRESS_PROPS_KEY, props).catch((error: unknown) => {
      console.warn("sandbox egress: could not persist props", String(error));
    });
  }

  /** Idempotent per instance: registers interception and builds the CA bundle once for the running container. */
  async #ensureEgress(container: Container, known?: OutboundProps): Promise<void> {
    if (this.#egressReady) return;
    const props = known ?? ((await this.ctx.storage?.get<OutboundProps>(EGRESS_PROPS_KEY).catch(() => undefined)) ?? {});
    await this.#registerEgress(container, props);
    await this.#buildTrustBundle(container);
    this.#egressReady = true;
  }

  /**
   * Routes sandbox egress through `Outbound`. The catch-all covers plain HTTP. HTTPS is intercepted per GitHub
   * host (that is a separate platform API, and the only way the control plane can add credentials), once per
   * candidate address spelling. Failures are logged, never fatal: without interception the sandbox simply has
   * no GitHub credentials, which is the safe direction.
   */
  async #registerEgress(container: Container, props: OutboundProps): Promise<void> {
    const outbound = (this.ctx.exports as unknown as { Outbound?: (options: { props: OutboundProps }) => Fetcher }).Outbound;
    if (!outbound) return;
    await container.interceptAllOutboundHttp(outbound({ props: { ...props, via: "http" } }));
    if (!props.userId) return; // no user, nothing to inject: leave HTTPS alone
    const requested = ((this.env as { HTTPS_INTERCEPT_ADDRESS_FORMATS?: string }).HTTPS_INTERCEPT_ADDRESS_FORMATS ?? "")
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
    const formats = HTTPS_INTERCEPT_ADDRESS_FORMATS.filter((f) => requested.length === 0 || requested.includes(f.name));
    const report: string[] = [];
    for (const host of Object.keys(GITHUB_CREDENTIAL_HOSTS)) {
      for (const format of formats) {
        try {
          await container.interceptOutboundHttps(format.address(host), outbound({ props: { ...props, via: `https:${format.name}` } }));
          report.push(`${format.address(host)}=ok`);
        } catch (error) {
          report.push(`${format.address(host)}=failed(${String(error).slice(0, 120)})`);
        }
      }
    }
    console.log(`sandbox egress: https interception registered ${report.join(" ")}`);
  }

  /** Writes system roots + the Cloudflare CA to one file so git, gh and curl trust intercepted and direct hosts alike. */
  async #buildTrustBundle(container: Container): Promise<void> {
    try {
      const proc = await container.exec(
        ["sh", "-c", 'set -e; cp "$1" "$3"; if [ -f "$2" ]; then cat "$2" >> "$3"; fi', "sh", SYSTEM_CA_PATH, CA_PATH, CA_BUNDLE_PATH],
        { stdout: "ignore", stderr: "ignore" },
      );
      if ((await proc.exitCode) === 0) {
        this.#trustEnv = BUNDLE_TRUST_ENV;
        return;
      }
    } catch (error) {
      console.warn("sandbox egress: could not build CA bundle", String(error));
    }
    this.#trustEnv = CA_ONLY_ENV;
  }

  #requireRunning(): Container {
    if (!this.#container?.running) {
      throw new ComputeUnavailableError("Sandbox container is not running", "ENVIRONMENT_GONE");
    }
    return this.#container;
  }

  async #waitUntilExecutable(container: Container, startFailure: () => string | null): Promise<void> {
    let lastProbe = "none";
    for (let attempt = 0; attempt < READY_ATTEMPTS; attempt++) {
      const failure = startFailure();
      if (failure) throw new ComputeUnavailableError(`Sandbox container failed to start: ${failure}`, "TIMEOUT");
      try {
        const probe = await container.exec(["true"], { stdout: "ignore", stderr: "ignore" });
        const code = await probe.exitCode;
        if (code === 0) return;
        lastProbe = `exit code ${code}`;
      } catch (error) {
        // The container is still booting.
        lastProbe = error instanceof Error ? error.message : String(error);
      }
      await new Promise((resolve) => setTimeout(resolve, READY_DELAY_MS));
    }
    const waited = Math.round((READY_ATTEMPTS * READY_DELAY_MS) / 1000);
    throw new ComputeUnavailableError(`Sandbox container did not become ready in ${waited}s (last probe: ${lastProbe})`, "TIMEOUT");
  }
}

interface CachedToken {
  readonly token: string;
  readonly expiresAtMs: number;
}
interface CachedRepos {
  readonly repos: ReadonlySet<string>;
  readonly loadedAtMs: number;
}
const tokenCache = new Map<string, CachedToken>();
const repoCache = new Map<string, CachedRepos>();

/**
 * Egress policy for managed sandboxes: host allowlist, private/metadata address blocking, and GitHub credential
 * injection. The sandbox never holds a GitHub credential: for `github.com`, `api.github.com`,
 * `codeload.github.com` and `uploads.github.com` this entrypoint drops whatever `Authorization` the sandbox sent
 * and sets the owning user's token. Which user is known from the props the control plane registered, so a
 * sandbox cannot choose whose credential it gets. Other hosts are never credentialed.
 */
export class Outbound extends WorkerEntrypoint<StarlingWorkerEnv> {
  override async fetch(request: Request): Promise<Response> {
    const props = ((this.ctx as { props?: OutboundProps }).props ?? {}) as OutboundProps;
    const via = props.via ?? "unknown";
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();

    // POST /graphql needs its body inspected; read it once and forward the bytes.
    let graphqlBody: string | null | undefined;
    let forwardBody: ArrayBuffer | undefined;
    if (props.userId && needsGraphqlBody({ method: request.method, host, pathname: url.pathname })) {
      const bytes = await request.clone().arrayBuffer();
      if (bytes.byteLength <= MAX_GRAPHQL_BODY_BYTES) {
        forwardBody = bytes;
        graphqlBody = new TextDecoder().decode(bytes);
      } else {
        graphqlBody = null;
      }
    }

    const decision = decideOutboundRequest({
      urlString: request.url,
      method: request.method,
      graphqlBody,
      allowGitHubInjection: Boolean(props.userId),
    });
    if (decision.action === "deny") {
      this.#log("denied", request, url, via, decision.reason);
      return this.#respond(new Response(`Blocked by Starling sandbox egress policy: ${decision.reason}\n`, { status: 403 }), "denied", via);
    }
    if (decision.injectCredential !== "github") {
      this.#log("passthrough", request, url, via);
      const response = await fetch(request);
      return Object.hasOwn(GITHUB_CREDENTIAL_HOSTS, host) ? this.#respond(response, "passthrough", via) : response;
    }

    const userId = props.userId!;
    if (decision.requiresWriteAccessTo && !(await this.isWritableRepo(userId, props.threadId, decision.requiresWriteAccessTo))) {
      const reason = `Writes to ${decision.requiresWriteAccessTo} are not authorized for this sandbox (not one of your repositories or this thread's repository resources)`;
      this.#log("denied", request, url, via, reason);
      return this.#respond(new Response(`Blocked by Starling sandbox egress policy: ${reason}\n`, { status: 403 }), "denied", via);
    }

    const headers = new Headers(request.headers);
    headers.delete("authorization");
    const token = await this.githubToken(userId);
    const authorization = token ? githubAuthorizationHeader(host, token) : null;
    if (authorization) headers.set("authorization", authorization);
    this.#log(authorization ? "injected" : "anonymous", request, url, via);

    // `redirect: "manual"`: a redirect is handed back to the sandbox, whose follow-up request is intercepted
    // again and judged on its own host, so the credential can never ride along to another origin.
    const upstream = new Request(request, { headers, redirect: "manual", ...(forwardBody ? { body: forwardBody } : {}) });
    return this.#respond(await fetch(upstream), authorization ? "injected" : "anonymous", via);
  }

  /** The user's GitHub OAuth token, resolved server-side the same way the `github_*` tools resolve it. Cached briefly. */
  protected async githubToken(userId: string): Promise<string | null> {
    const cached = tokenCache.get(userId);
    const now = Date.now();
    if (cached && cached.expiresAtMs > now) return cached.token;
    const result = await getClerkGitHubOAuthToken(userId, clerkConfigFromEnv(this.env));
    if (!result.ok) {
      console.warn(`sandbox egress: no GitHub token (${result.code})`);
      return null;
    }
    tokenCache.set(userId, { token: result.token, expiresAtMs: now + GITHUB_TOKEN_CACHE_TTL_MS });
    return result.token;
  }

  /**
   * May this sandbox write to `repo` (lower-case `owner/repo`)? Yes for repositories the user is authorized for
   * (all pages) and for the thread's `github_repo` resources.
   */
  protected async isWritableRepo(userId: string, threadId: string | undefined, repo: string): Promise<boolean> {
    if ((await this.#userRepos(userId, false)).has(repo)) return true;
    if (threadId) {
      const resources = await this.env.USERS.getByName(userId).listThreadGitHubRepos(threadId);
      if (resources.some((r) => r.toLowerCase() === repo)) return true;
    }
    // A repo created moments ago is in neither list yet: allow one throttled refresh before refusing.
    return (await this.#userRepos(userId, true)).has(repo);
  }

  async #userRepos(userId: string, refresh: boolean): Promise<ReadonlySet<string>> {
    const now = Date.now();
    const cached = repoCache.get(userId);
    const fresh = cached && now - cached.loadedAtMs < GITHUB_REPO_CACHE_TTL_MS;
    if (cached && (refresh ? now - cached.loadedAtMs < GITHUB_REPO_REFRESH_MIN_MS : fresh)) return cached.repos;
    const token = await this.githubToken(userId);
    if (!token) return cached?.repos ?? new Set();
    try {
      const client = new GitHubClient({ token, baseUrl: this.env.GITHUB_API_URL });
      const repos = new Set((await client.listAllRepositories()).map((r) => r.fullName.toLowerCase()));
      repoCache.set(userId, { repos, loadedAtMs: now });
      return repos;
    } catch (error) {
      // GitHub unreachable: keep the last known list, or fall back to the thread's resources alone.
      console.warn("sandbox egress: could not list repositories", String(error).slice(0, 200));
      return cached?.repos ?? new Set();
    }
  }

  /** Method, host and path only: never headers, query strings or bodies. */
  #log(outcome: string, request: Request, url: URL, via: string, reason?: string): void {
    const host = url.hostname.toLowerCase();
    if (!Object.hasOwn(GITHUB_CREDENTIAL_HOSTS, host) && outcome === "passthrough") return;
    console.log(JSON.stringify({ event: "sandbox.egress", outcome, via, method: request.method, host, path: url.pathname, reason }));
  }

  /** Tag the response so `scripts/probe-github-egress.ts` can see from inside the sandbox what happened to it. */
  #respond(response: Response, outcome: string, via: string): Response {
    const tagged = new Response(response.body, response);
    tagged.headers.set(EGRESS_HEADER, `${outcome}; via=${via}`);
    return tagged;
  }
}

async function drain(stream: ReadableStream<Uint8Array> | null, into: CappedOutput): Promise<void> {
  if (!stream) return;
  for await (const chunk of stream) into.push(chunk);
}
