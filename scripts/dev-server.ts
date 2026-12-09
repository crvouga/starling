import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import type { Duplex } from "node:stream";
import { createRuntime as createGitHubRuntime } from "@crvouga/mockingbird-service-github";
import {
  createRuntime as createOpenAIRuntime,
  DEFAULT_TOKEN as OPENAI_DEFAULT_TOKEN,
} from "@crvouga/mockingbird-service-openai";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { parseMessageMentions } from "../src/domain/mentions.ts";
import {
  canonicalResourceId,
  defaultInspectionForType,
  type ResourceAssociation,
} from "../src/domain/resources.ts";
import { hmacSha256Hex, signPreviewTicket, verifyPreviewTicket } from "../src/domain/security.ts";
import type { MessageAttachment } from "../src/domain/thread.ts";
import { createRandomIdGenerator, DEFAULT_USER_PREFERENCES, type ReasoningEffort } from "../src/domain/types.ts";
import { CODEX_DEFAULT_MODELS, CodexAppServerClient } from "../src/integrations/codex/client.ts";
import type { CodexTransport, JsonRpcMessage } from "../src/integrations/codex/protocol.ts";
import {
  checkRunToResource,
  GitHubClient,
  issueToResource,
  pullRequestToResource,
} from "../src/integrations/github/client.ts";
import { isAuthorizedIssueAutomation } from "../src/integrations/github/webhooks.ts";
import { getSiwcFeatureStatus } from "../src/integrations/openai/siwc.ts";
import {
  buildSimulatedGitHubWebhook,
  createSessionCookie,
  createStarlingApp,
  readSession,
} from "../src/worker/app.ts";
import type {
  InspectionPayload,
  LocalWebhookSimulationInput,
  LocalWebhookSimulationResult,
  StarlingControlPlane,
} from "../src/worker/control-plane.ts";
import { SandboxCore, type SandboxRuntimePort } from "../src/worker/sandbox-core.ts";
import { InMemoryObjectStore, type SqlStoragePort } from "../src/worker/storage.ts";
import { ThreadCore, type ThreadBroadcastEvent } from "../src/worker/thread-core.ts";
import { UserCore, type UserProfile } from "../src/worker/user-core.ts";
import {
  createCommerceDemoApp,
  createCommerceFleet,
  seedCommerceFleet,
} from "../examples/commerce-demo/src/app.ts";

const LOCAL_SANDBOX_ID = "sbx_local_dev";
const MOCKINGBIRD_GITHUB_BASE_URL = "http://github.mockingbird.test";
const MOCKINGBIRD_GITHUB_TOKEN = "ghp_starling_localhost_mockingbird";
const MOCKINGBIRD_GITHUB_LOGIN = "crvouga";
const LOCAL_GITHUB_OAUTH_CLIENT_ID = "starling-localhost-oauth";
const LOCAL_GITHUB_OAUTH_CLIENT_SECRET = "starling-localhost-secret";
const MOCKINGBIRD_OPENAI_BASE_URL = "http://openai.mockingbird.test";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

interface ActiveTurnController {
  readonly runId: string;
  cancelled: boolean;
  readonly steerNotes: string[];
  closeTransport?: () => Promise<void>;
}

interface SeededGitHubState {
  readonly larkIssue: {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly title: string;
    readonly htmlUrl: string;
  };
  readonly larkPr: {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly title: string;
    readonly headRef: string;
    readonly headSha: string;
    readonly baseRef: string;
    readonly htmlUrl: string;
  };
}

function parseArgs() {
  const args = process.argv.slice(2);
  let port = Number(process.env.PORT ?? 8787);
  let previewPort = Number(process.env.PREVIEW_PORT ?? 8788);
  let stateDirArg = process.env.STARLING_STATE_DIR ?? ".wrangler/local-state";
  const useBuiltAssets = args.includes("--built");
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port" && args[i + 1]) port = Number(args[i + 1]);
    if (args[i] === "--preview-port" && args[i + 1]) previewPort = Number(args[i + 1]);
    if (args[i] === "--state-dir" && args[i + 1]) stateDirArg = args[i + 1]!;
  }
  return {
    port,
    previewPort,
    stateDir: resolve(process.cwd(), stateDirArg),
    useBuiltAssets,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/**
 * Adapts Node 26 `node:sqlite` (`DatabaseSync`) into the exact `SqlStoragePort`
 * contract used by Cloudflare SQLite Durable Objects.
 */
function wrapNodeSqlite(db: DatabaseSync): SqlStoragePort {
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const trimmed = query.trim();
      if (bindings.length === 0 && trimmed.includes(";") && /^CREATE\s+TABLE/i.test(trimmed)) {
        db.exec(query);
        return {
          toArray: () => [] as T[],
          one: () => ({}) as T,
        };
      }
      const stmt = db.prepare(query);
      if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
        const rows = stmt.all(...(bindings as any[])) as T[];
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length === 0) throw new Error("Expected one SQL row, got zero");
            return rows[0]!;
          },
        };
      }
      stmt.run(...(bindings as any[]));
      return {
        toArray: () => [] as T[],
        one: () => ({}) as T,
      };
    },
  };
}

/**
 * Minimal RFC 6455 WebSocket broadcaster for live local thread event streaming.
 */
class LocalWebSocketHub {
  readonly #sockets = new Map<string, Set<Duplex>>();

  attach(
    threadId: string,
    req: IncomingMessage,
    socket: Duplex,
    initialEvent?: ThreadBroadcastEvent,
  ): void {
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    let set = this.#sockets.get(threadId);
    if (!set) {
      set = new Set();
      this.#sockets.set(threadId, set);
    }
    set.add(socket);

    const cleanup = () => {
      set?.delete(socket);
      if (set && set.size === 0) this.#sockets.delete(threadId);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);

    if (initialEvent) {
      try {
        socket.write(encodeWsTextFrame(JSON.stringify(initialEvent)));
      } catch {
        cleanup();
      }
    }
  }

  broadcast(threadId: string, event: ThreadBroadcastEvent): void {
    const set = this.#sockets.get(threadId);
    if (!set || set.size === 0) return;
    const frame = encodeWsTextFrame(JSON.stringify(event));
    for (const sock of set) {
      try {
        sock.write(frame);
      } catch {
        set.delete(sock);
      }
    }
  }
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  if (len < 126) {
    return Buffer.concat([Buffer.from([0x81, len]), payload]);
  }
  if (len < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

/**
 * Spawns the real installed `codex app-server --listen stdio://` subprocess when an OpenAI API key
 * is configured by the user.
 */
function createStdioCodexTransport(apiKey: string, cwd: string): CodexTransport {
  const child = spawn("codex", ["app-server", "--listen", "stdio://"], {
    cwd,
    env: { ...process.env, OPENAI_API_KEY: apiKey },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const msgHandlers = new Set<(m: JsonRpcMessage) => void>();
  const closeHandlers = new Set<(r?: string) => void>();
  let buffer = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as JsonRpcMessage;
        for (const h of msgHandlers) h(parsed);
      } catch {}
    }
  });
  child.on("exit", (code) => {
    for (const h of closeHandlers) h(`codex app-server exited (${code ?? "signal"})`);
  });

  return {
    async send(msg) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    },
    onMessage(handler) {
      msgHandlers.add(handler);
      return () => msgHandlers.delete(handler);
    },
    onClose(handler) {
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    async close() {
      child.kill();
    },
  };
}

/**
 * Boots and seeds a live in-process `@crvouga/mockingbird-service-github` runtime with
 * realistic repositories, branches, branch protection, open Issues, open Pull Requests, and CI check runs.
 */
async function createSeededGitHubEmulator(appOrigin: string) {
  const runtime = createGitHubRuntime({
    seed: 101,
    fixtures: {
      users: [
        {
          login: MOCKINGBIRD_GITHUB_LOGIN,
          name: "Chris Vouga",
          email: "chris@starling.local",
        },
        {
          login: "octocat",
          name: "The Octocat",
          email: "octocat@starling.local",
        },
      ],
      repos: [
        {
          owner: MOCKINGBIRD_GITHUB_LOGIN,
          name: "starling-web",
          description: "Cloud-native thread-first agent IDE frontend",
          default_branch: "main",
          auto_init: true,
        },
        {
          owner: MOCKINGBIRD_GITHUB_LOGIN,
          name: "billing-api",
          description: "Mockingbird Stripe & Postgres billing worker",
          private: true,
          default_branch: "main",
          auto_init: true,
        },
      ],
      oauth_apps: [
        {
          client_id: LOCAL_GITHUB_OAUTH_CLIENT_ID,
          client_secret: LOCAL_GITHUB_OAUTH_CLIENT_SECRET,
          name: "Starling Localhost",
          redirect_uris: [`${appOrigin}/auth/github/callback`],
        },
      ],
    },
    tokens: {
      [MOCKINGBIRD_GITHUB_TOKEN]: {
        login: MOCKINGBIRD_GITHUB_LOGIN,
        id: 1,
        scopes: ["repo", "read:user", "workflow"],
      },
    },
  });

  const baseSha = "1111111111111111111111111111111111111111";
  const headSha = "2222222222222222222222222222222222222222";

  // Seed crvouga/lark-goods with a commit graph and feature branch for PR workflows.
  const seedRepoRes = await runtime.fetch(
    new Request(`${MOCKINGBIRD_GITHUB_BASE_URL}/__admin/github/repositories`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        owner: MOCKINGBIRD_GITHUB_LOGIN,
        name: "lark-goods",
        description: "Lark Goods storefront (Postgres, S3, Stripe, Resend on Mockingbird)",
        default_branch: "main",
        commits: [
          { sha: baseSha, parents: [] },
          { sha: headSha, parents: [baseSha] },
        ],
        branches: {
          main: baseSha,
          "fix/checkout-tax": headSha,
        },
      }),
    }),
  );
  await seedRepoRes.text();

  // Protect main branch on crvouga/lark-goods
  const protRes = await runtime.fetch(
    new Request(
      `${MOCKINGBIRD_GITHUB_BASE_URL}/repos/${MOCKINGBIRD_GITHUB_LOGIN}/lark-goods/branches/main/protection`,
      {
        method: "PUT",
        headers: {
          authorization: `token ${MOCKINGBIRD_GITHUB_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          required_status_checks: { strict: true, contexts: ["ci/vitest"] },
          enforce_admins: false,
          required_pull_request_reviews: { required_approving_review_count: 1 },
          restrictions: null,
        }),
      },
    ),
  );
  await protRes.text();

  // Seed realistic open issues across the emulated repositories
  const larkIssueRes = await runtime.fetch(
    new Request(
      `${MOCKINGBIRD_GITHUB_BASE_URL}/repos/${MOCKINGBIRD_GITHUB_LOGIN}/lark-goods/issues`,
      {
        method: "POST",
        headers: {
          authorization: `token ${MOCKINGBIRD_GITHUB_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          title: "Checkout tax rounding on multi-item orders",
          body: "Multi-item orders occasionally drift by 1 cent before Stripe PaymentIntent creation.",
          labels: ["bug", "checkout"],
        }),
      },
    ),
  );
  const larkIssueJson = (await larkIssueRes.json()) as {
    number: number;
    title: string;
    html_url: string;
  };

  for (const extraIssue of [
    {
      repo: "starling-web",
      title: "Keep Snoozed and Settled sections collapsed at sidebar footer",
      body: "Dock secondary sections cleanly at the bottom of the threads pane.",
      labels: ["ui", "ux"],
    },
    {
      repo: "billing-api",
      title: "Verify Stripe webhook idempotency under duplicate replay",
      body: "Ensure replayed PaymentIntent webhooks do not double-credit orders.",
      labels: ["reliability", "stripe"],
    },
  ]) {
    const r = await runtime.fetch(
      new Request(
        `${MOCKINGBIRD_GITHUB_BASE_URL}/repos/${MOCKINGBIRD_GITHUB_LOGIN}/${extraIssue.repo}/issues`,
        {
          method: "POST",
          headers: {
            authorization: `token ${MOCKINGBIRD_GITHUB_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            title: extraIssue.title,
            body: extraIssue.body,
            labels: extraIssue.labels,
          }),
        },
      ),
    );
    await r.text();
  }

  // Create real open Pull Request through Starling's GitHubClient
  const client = new GitHubClient({
    token: MOCKINGBIRD_GITHUB_TOKEN,
    baseUrl: MOCKINGBIRD_GITHUB_BASE_URL,
    fetchImpl: (input, init) =>
      runtime.fetch(input instanceof Request ? input : new Request(input, init)),
  });

  const larkPr = await client.createPullRequest({
    owner: MOCKINGBIRD_GITHUB_LOGIN,
    repo: "lark-goods",
    title: "Fix checkout tax & add Mockingbird verification",
    body: "Fixes multi-item rounding before Stripe capture and verifies checkout across Postgres, S3, Stripe, and Resend.",
    head: "fix/checkout-tax",
    base: "main",
  });

  // Record a passing baseline check run on the PR head commit
  const checkRes = await runtime.fetch(
    new Request(
      `${MOCKINGBIRD_GITHUB_BASE_URL}/repos/${MOCKINGBIRD_GITHUB_LOGIN}/lark-goods/check-runs`,
      {
        method: "POST",
        headers: {
          authorization: `token ${MOCKINGBIRD_GITHUB_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "ci/vitest",
          head_sha: larkPr.headSha,
          status: "completed",
          conclusion: "success",
        }),
      },
    ),
  );
  await checkRes.text();

  const seeded: SeededGitHubState = {
    larkIssue: {
      owner: MOCKINGBIRD_GITHUB_LOGIN,
      repo: "lark-goods",
      number: larkIssueJson.number,
      title: larkIssueJson.title,
      htmlUrl:
        larkIssueJson.html_url ||
        `https://github.com/${MOCKINGBIRD_GITHUB_LOGIN}/lark-goods/issues/${larkIssueJson.number}`,
    },
    larkPr: {
      owner: MOCKINGBIRD_GITHUB_LOGIN,
      repo: "lark-goods",
      number: larkPr.number,
      title: larkPr.title,
      headRef: larkPr.headRef,
      headSha: larkPr.headSha,
      baseRef: larkPr.baseRef,
      htmlUrl: larkPr.htmlUrl,
    },
  };

  return { runtime, seeded };
}

/**
 * Boots a real `@crvouga/mockingbird-service-openai` runtime serving all Codex models over
 * `/v1/chat/completions` with real SSE streaming, completion storage, and token accounting.
 */
function createLocalOpenAIEmulator() {
  const models = [
    ...CODEX_DEFAULT_MODELS.map((m) => ({
      id: m.id,
      kind: "chat" as const,
      owned_by: "mockingbird",
    })),
    { id: "gpt-5.4", kind: "chat" as const, owned_by: "mockingbird" },
    { id: "fixture-chat", kind: "chat" as const, owned_by: "mockingbird" },
  ];
  return createOpenAIRuntime({
    seed: 17,
    models,
  });
}

async function main() {
  const { port, previewPort, stateDir, useBuiltAssets } = parseArgs();
  const appOrigin = `http://127.0.0.1:${port}`;
  const previewOrigin = `http://127.0.0.1:${previewPort}`;
  const sessionSecret = process.env.SESSION_SECRET ?? "starling-localhost-dev-session-secret";
  const webhookSecret = process.env.GITHUB_WEBHOOK_SECRET ?? "starling-localhost-webhook-secret";
  const useMockingbirdGitHub = !process.env.GITHUB_CLIENT_ID;
  const ids = createRandomIdGenerator();
  const wsHub = new LocalWebSocketHub();

  mkdirSync(stateDir, { recursive: true });

  // 1. Live Mockingbird 4-service Commerce Fleet (Postgres, AWS S3, Stripe, Resend) + Lark Goods app
  const commerceFleet = createCommerceFleet();
  await seedCommerceFleet(commerceFleet);
  const commerceApp = createCommerceDemoApp(commerceFleet);
  const notificationsHarness = await commerceFleet.dashboard({ title: "Starling Mockingbird" });

  // 2. Live Mockingbird GitHub Emulator (@crvouga/mockingbird-service-github)
  const { runtime: githubRuntime, seeded: seededGitHub } = await createSeededGitHubEmulator(appOrigin);
  const validEmulatedGitHubTokens = new Set<string>([MOCKINGBIRD_GITHUB_TOKEN]);
  let activeLarkPr = seededGitHub.larkPr;
  let followUpBranchSeq = 2;

  const ensureOpenLarkPr = async (gh: GitHubClient) => {
    const current = await gh
      .getPullRequest(activeLarkPr.owner, activeLarkPr.repo, activeLarkPr.number)
      .catch(() => null);
    if (current && current.state === "open" && !current.merged) {
      return current;
    }
    const branchName = `fix/checkout-tax-${followUpBranchSeq++}`;
    await githubRuntime
      .fetch(
        new Request(
          `${MOCKINGBIRD_GITHUB_BASE_URL}/repos/${MOCKINGBIRD_GITHUB_LOGIN}/lark-goods/git/refs`,
          {
            method: "POST",
            headers: {
              authorization: `token ${MOCKINGBIRD_GITHUB_TOKEN}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              ref: `refs/heads/${branchName}`,
              sha: seededGitHub.larkPr.headSha,
            }),
          },
        ),
      )
      .then((r) => r.text());
    const created = await gh.createPullRequest({
      owner: MOCKINGBIRD_GITHUB_LOGIN,
      repo: "lark-goods",
      title: "Fix checkout tax & add Mockingbird verification",
      body: "Fixes multi-item rounding before Stripe capture and verifies checkout across Postgres, S3, Stripe, and Resend.",
      head: branchName,
      base: "main",
    });
    activeLarkPr = {
      owner: MOCKINGBIRD_GITHUB_LOGIN,
      repo: "lark-goods",
      number: created.number,
      title: created.title,
      headRef: created.headRef,
      headSha: created.headSha,
      baseRef: created.baseRef,
      htmlUrl: created.htmlUrl,
    };
    return created;
  };

  // 3. Live Mockingbird OpenAI Emulator (@crvouga/mockingbird-service-openai)
  const openaiRuntime = createLocalOpenAIEmulator();
  const supportedOpenAIModelIds = new Set<string>([
    ...CODEX_DEFAULT_MODELS.map((m) => m.id),
    "gpt-5.4",
    "fixture-chat",
  ]);

  const r2 = new InMemoryObjectStore();
  const users = new Map<string, UserCore>();
  const threads = new Map<string, ThreadCore>();
  const threadOwners = new Map<string, string>();
  const sandboxes = new Map<string, SandboxCore>();
  const sandboxLogs = new Map<string, string[]>();
  const activeTurns = new Map<string, ActiveTurnController>();

  const appendSandboxLog = (sandboxId: string, line: string) => {
    const logs = sandboxLogs.get(sandboxId) ?? [];
    logs.push(`[${new Date().toISOString()}] ${line}`);
    if (logs.length > 200) logs.splice(0, logs.length - 200);
    sandboxLogs.set(sandboxId, logs);
  };

  const createLocalGitHubClient = (token?: string | null): GitHubClient | null => {
    if (useMockingbirdGitHub) {
      const resolvedToken =
        token && validEmulatedGitHubTokens.has(token) ? token : MOCKINGBIRD_GITHUB_TOKEN;
      return new GitHubClient({
        token: resolvedToken,
        baseUrl: MOCKINGBIRD_GITHUB_BASE_URL,
        fetchImpl: (input, init) =>
          githubRuntime.fetch(input instanceof Request ? input : new Request(input, init)),
      });
    }
    if (!token) return null;
    return new GitHubClient({ token });
  };

  const decorateProfile = (profile: UserProfile): UserProfile => {
    if (profile.aiProviderMode === "none") {
      return {
        ...profile,
        aiProviderLabel: "OpenAI (Mockingbird)",
      };
    }
    return profile;
  };

  const getUser = (userId: string): UserCore => {
    let core = users.get(userId);
    if (!core) {
      const safe = userId.replace(/[^A-Za-z0-9_-]/g, "_");
      const db = new DatabaseSync(join(stateDir, `user_${safe}.sqlite`));
      core = new UserCore(wrapNodeSqlite(db));
      users.set(userId, core);
    }
    return core;
  };

  const getThread = (threadId: string): ThreadCore => {
    let core = threads.get(threadId);
    if (!core) {
      const safe = threadId.replace(/[^A-Za-z0-9_-]/g, "_");
      const db = new DatabaseSync(join(stateDir, `thread_${safe}.sqlite`));
      core = new ThreadCore(wrapNodeSqlite(db), {
        ids,
        hooks: {
          onSummaryChanged: (summary, resourceIds) => {
            const owner = threadOwners.get(threadId);
            if (owner) getUser(owner).upsertThreadSummary(summary, resourceIds);
          },
          onBroadcast: (event) => wsHub.broadcast(threadId, event),
        },
      });
      threads.set(threadId, core);
    }
    return core;
  };

  const getSandbox = (sandboxId: string, ownerUserId: string): SandboxCore => {
    let core = sandboxes.get(sandboxId);
    if (!core) {
      const safe = sandboxId.replace(/[^A-Za-z0-9_-]/g, "_");
      const db = new DatabaseSync(join(stateDir, `sandbox_${safe}.sqlite`));
      let running = false;
      const runtime: SandboxRuntimePort = {
        isRunning: () => running,
        async start() {
          running = true;
          appendSandboxLog(
            sandboxId,
            `Sandbox ${sandboxId} started (Mockingbird 4-service fleet + GitHub + OpenAI emulators ready)`,
          );
        },
        async destroy() {
          running = false;
          appendSandboxLog(
            sandboxId,
            `Sandbox ${sandboxId} stopped cleanly after verified R2 checkpoint`,
          );
        },
        async exec(argv) {
          return { exitCode: 0, stdout: `Executed: ${argv.join(" ")}`, stderr: "" };
        },
        async quiesceMockingbird() {
          await commerceFleet.control(
            new Request("http://fleet.test/__admin/fleet/wait-until-idle", { method: "POST" }),
          );
        },
        async exportMockingbirdArchive() {
          const archive = await commerceFleet.export();
          return JSON.stringify(archive);
        },
        async importMockingbirdArchive(archiveJson) {
          await commerceFleet.import(JSON.parse(archiveJson));
        },
        async readStartupConfig() {
          return readFileSync(resolve(process.cwd(), "examples/commerce-demo/package.json"), "utf8");
        },
        async readGitBundleAndPatch() {
          return { gitBundle: "local-git-ref:HEAD", patch: "", dirtyFilesCount: 0 };
        },
        async readAgentSessionState() {
          return JSON.stringify({ sandboxId, savedAt: new Date().toISOString() });
        },
      };
      core = new SandboxCore({
        sql: wrapNodeSqlite(db),
        r2,
        runtime,
        ids,
      });
      core.initialize({ sandboxId, ownerUserId });
      sandboxes.set(sandboxId, core);
    }
    return core;
  };

  /**
   * Resolves any GitHub attachments added in the Composer into live ResourceAssociations
   * backed by `@crvouga/mockingbird-service-github`.
   */
  const hydrateMessageAttachments = async (
    userId: string,
    thread: ThreadCore,
    attachments?: readonly MessageAttachment[],
    messageText?: string,
  ): Promise<string[]> => {
    const directives = messageText ? parseMessageMentions(messageText) : null;
    const combined: MessageAttachment[] = [...(attachments ?? [])];
    if (directives) {
      for (const r of directives.repos) {
        combined.push({ kind: "github_repo", label: `${r.owner}/${r.repo}` });
      }
      for (const p of directives.pullRequests) {
        combined.push({ kind: "github_pr", label: `${p.owner}/${p.repo}#${p.number}` });
      }
      for (const i of directives.issues) {
        combined.push({ kind: "github_issue", label: `${i.owner}/${i.repo}#${i.number}` });
      }
    }
    if (combined.length === 0) return [];
    const creds = getUser(userId).getCredentials();
    const gh = createLocalGitHubClient(creds.githubToken);
    const attachedIds: string[] = [];
    const nowMs = Date.now();

    for (const att of combined) {
      if (att.kind === "github_repo") {
        const match = /^([^/\s#]+)\/([^/\s#]+)/.exec(att.label.trim());
        if (!match) continue;
        const owner = match[1]!;
        const repo = match[2]!;
        const resId = canonicalResourceId({ type: "github_repo", owner, repo });
        thread.upsertResource(userId, {
          id: resId,
          type: "github_repo",
          displayName: `${owner}/${repo}`,
          subtitle: "GitHub repository (Mockingbird)",
          state: "attached",
          resolution: "resolved",
          role: "informational",
          source: "user",
          url: att.url ?? `https://github.com/${owner}/${repo}`,
          availableActions: [{ kind: "inspect", label: "Inspect changes" }],
          inspection: defaultInspectionForType("github_repo"),
          metadata: { owner, repo, branch: "main" },
          lastSyncedAtMs: nowMs,
          staleAfterMs: null,
          version: nowMs,
        });
        attachedIds.push(resId);
      } else if (att.kind === "github_pr" && gh) {
        const match = /^([^/\s#]+)\/([^/\s#]+)#(\d+)/.exec(att.label.trim());
        if (!match) continue;
        const owner = match[1]!;
        const repo = match[2]!;
        const num = Number(match[3]!);
        try {
          const pr = await gh.getPullRequest(owner, repo, num);
          const prRes = pullRequestToResource({
            owner,
            repo,
            pr,
            role: "blocking",
            source: "user",
            nowMs,
          });
          thread.upsertResource(userId, prRes);
          attachedIds.push(prRes.id);
        } catch {}
      } else if (att.kind === "github_issue" && gh) {
        const match = /^([^/\s#]+)\/([^/\s#]+)#(\d+)/.exec(att.label.trim());
        if (!match) continue;
        const owner = match[1]!;
        const repo = match[2]!;
        const num = Number(match[3]!);
        try {
          const issues = await gh.listIssues(owner, repo, "all");
          const issue = issues.find((i) => i.number === num);
          if (issue) {
            const issueRes = issueToResource({
              owner,
              repo,
              issue,
              role: "blocking",
              source: "user",
              nowMs,
            });
            thread.upsertResource(userId, issueRes);
            attachedIds.push(issueRes.id);
          }
        } catch {}
      }
    }
    return attachedIds;
  };

  /**
   * Streams a real chat completion through `@crvouga/mockingbird-service-openai` (`/v1/chat/completions`),
   * emitting live `message_delta` events and recording real prompt/completion token usage.
   */
  const streamFromMockingbirdOpenAI = async (params: {
    userId: string;
    threadId: string;
    runId: string;
    model: string;
    userPrompt: string;
    assistantContent: string;
    controller: ActiveTurnController;
    inlineResourceIds: readonly string[];
  }): Promise<{ completed: boolean; completionId?: string; promptTokens: number; completionTokens: number }> => {
    const user = getUser(params.userId);
    const thread = getThread(params.threadId);
    const effectiveModel = supportedOpenAIModelIds.has(params.model)
      ? params.model
      : CODEX_DEFAULT_MODELS[0]!.id;

    const estPromptTokens = Math.max(48, Math.round((params.userPrompt.length + 240) / 3.5));
    const estCompletionTokens = Math.max(24, Math.round(params.assistantContent.length / 3.5));
    const estCachedTokens = Math.floor(estPromptTokens * 0.4);

    // Queue a deterministic script in the real Mockingbird OpenAI runtime so `/v1/chat/completions`
    // streams real SSE frames, stores the completion, and returns exact usage accounting.
    openaiRuntime.instance().queue({
      kind: "chat",
      message: {
        role: "assistant",
        content: params.assistantContent,
      },
      finish_reason: "stop",
      chunk_size: 48,
      usage: {
        prompt_tokens: estPromptTokens,
        completion_tokens: estCompletionTokens,
        cached_tokens: estCachedTokens,
      },
    });

    const sseRes = await openaiRuntime.fetch(
      new Request(`${MOCKINGBIRD_OPENAI_BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${OPENAI_DEFAULT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: effectiveModel,
          store: true,
          stream: true,
          stream_options: { include_usage: true },
          messages: [
            {
              role: "system",
              content: "You are Starling's cloud-native coding agent running on Mockingbird emulators.",
            },
            { role: "user", content: params.userPrompt },
          ],
        }),
      }),
    );

    if (!sseRes.ok) {
      throw new Error(`Mockingbird OpenAI emulator returned HTTP ${sseRes.status}`);
    }

    const sseText = await sseRes.text();
    const dataLines = sseText
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice("data: ".length).trim())
      .filter((line) => line && line !== "[DONE]");

    let completionId: string | undefined;
    let promptTokens = estPromptTokens;
    let completionTokens = estCompletionTokens;
    let assembled = "";

    for (const rawFrame of dataLines) {
      if (params.controller.cancelled) {
        return { completed: false, completionId, promptTokens, completionTokens };
      }
      let frame: {
        id?: string;
        choices?: Array<{ delta?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
      };
      try {
        frame = JSON.parse(rawFrame);
      } catch {
        continue;
      }
      if (frame.id) completionId = frame.id;
      const delta = frame.choices?.[0]?.delta?.content;
      if (delta) {
        assembled += delta;
        thread.applyAgentEvent(params.userId, params.runId, {
          type: "message_delta",
          threadId: params.threadId,
          turnId: params.runId,
          itemId: "main",
          delta,
        });
        await sleep(24);
      }
      if (frame.usage) {
        if (typeof frame.usage.prompt_tokens === "number") promptTokens = frame.usage.prompt_tokens;
        if (typeof frame.usage.completion_tokens === "number") {
          completionTokens = frame.usage.completion_tokens;
        }
      }
    }

    if (params.controller.cancelled) {
      return { completed: false, completionId, promptTokens, completionTokens };
    }

    // If the user steered the active run mid-stream, append a live acknowledgment of their guidance.
    if (params.controller.steerNotes.length > 0) {
      const steerBlock = `\n\n> **Steered guidance incorporated:** ${params.controller.steerNotes.join(" · ")}`;
      assembled += steerBlock;
    }

    // Finalize the streamed assistant message in place (streaming: false + inline resources)
    thread.recordAssistantMessage({
      actorUserId: params.userId,
      runId: params.runId,
      messageId: `assistant_${params.runId}_main`,
      text: assembled || params.assistantContent,
      streaming: false,
      inlineResourceIds: params.inlineResourceIds,
    });

    // Record real token usage in both ThreadCore and UserCore usage metering
    thread.applyAgentEvent(params.userId, params.runId, {
      type: "token_usage_updated",
      threadId: params.threadId,
      inputTokens: promptTokens,
      outputTokens: completionTokens,
    });
    user.recordUsage({
      agentInputTokens: promptTokens,
      agentOutputTokens: completionTokens,
      workerRequests: 1,
      doRequests: 2,
    });

    appendSandboxLog(
      LOCAL_SANDBOX_ID,
      `Mockingbird OpenAI ${effectiveModel} completion ${completionId ?? "ok"} (${promptTokens} in / ${completionTokens} out tokens)`,
    );

    return { completed: true, completionId, promptTokens, completionTokens };
  };

  /**
   * Executes an agent run asynchronously in the background so the UI immediately sees `Working`,
   * live collapsible tool steps, streaming SSE prose over WebSocket, and functional Steer/Queue/Stop!
   */
  const startBackgroundTurn = (params: {
    userId: string;
    threadId: string;
    runId: string;
    text: string;
    model: string;
    effort: ReasoningEffort;
    attachments?: readonly MessageAttachment[];
  }) => {
    const controller: ActiveTurnController = {
      runId: params.runId,
      cancelled: false,
      steerNotes: [],
    };
    activeTurns.set(params.threadId, controller);

    const drainNextQueued = () => {
      if (activeTurns.get(params.threadId) === controller) {
        activeTurns.delete(params.threadId);
      }
      if (controller.cancelled) return;
      const core = getThread(params.threadId);
      const next = core.dequeueNextCommand(params.userId);
      if (next) {
        startBackgroundTurn({
          userId: params.userId,
          threadId: params.threadId,
          runId: next.runId,
          text: next.command.text,
          model: next.command.model,
          effort: next.command.effort,
          attachments: next.command.attachments,
        });
      }
    };

    void (async () => {
      const user = getUser(params.userId);
      const thread = getThread(params.threadId);
      const creds = user.getCredentials();

      try {
        // Real Codex app-server execution if user provided an external OpenAI API key!
        if (creds.openaiApiKey && process.env.STARLING_DISABLE_LIVE_CODEX !== "1") {
          const transport = createStdioCodexTransport(creds.openaiApiKey, process.cwd());
          controller.closeTransport = () => transport.close();
          const client = new CodexAppServerClient({ transport });
          client.onEvent((ev) => {
            if (!controller.cancelled) {
              thread.applyAgentEvent(params.userId, params.runId, ev);
            }
          });
          await client.initialize();
          await client.login({ type: "apiKey", apiKey: creds.openaiApiKey });
          const { externalThreadId } = await client.startThread({
            cwd: process.cwd(),
            model: params.model,
          });
          await client.startTurn({
            externalThreadId,
            text: params.text,
            model: params.model,
            effort: params.effort,
          });
          drainNextQueued();
          return;
        }

        // Brief yield so browser WebSocket finishes connecting and user visibly observes `Working` state.
        await sleep(75);
        if (controller.cancelled) return;

        const nowMs = Date.now();
        const sandboxId = LOCAL_SANDBOX_ID;
        const quota = user.checkAndRegisterSandboxStart(sandboxId, params.threadId);
        if (!quota.allowed) {
          thread.recordExecutionFailure(params.userId, {
            code: quota.code,
            message: quota.message,
            recovered: false,
            occurredAtMs: nowMs,
          });
          thread.completeRun({
            actorUserId: params.userId,
            runId: params.runId,
            status: "failed",
            errorCode: quota.code,
            errorMessage: quota.message,
          });
          return;
        }

        // Step 1: Hydrate any user-attached GitHub resources + boot shared local sandbox
        const setupStepId = ids.next("tl");
        thread.upsertTimelineItem(params.userId, {
          id: setupStepId,
          runId: params.runId,
          kind: "command_execution",
          title: "Attach sandbox & Mockingbird services",
          status: "running",
          summary: `Connecting ${sandboxId} with Postgres, S3, Stripe, Resend, GitHub & OpenAI emulators`,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        });

        const sandbox = getSandbox(sandboxId, params.userId);
        await sandbox.ensureReady(params.userId);
        sandbox.beginAgentRun(params.userId);
        if (controller.cancelled) {
          sandbox.endAgentRun(params.userId);
          return;
        }

        const attachedIds = await hydrateMessageAttachments(
          params.userId,
          thread,
          params.attachments,
          params.text,
        );

        // Attach Sandbox resource
        const sandboxResId = canonicalResourceId({ type: "sandbox", sandboxId });
        thread.upsertResource(params.userId, {
          id: sandboxResId,
          type: "sandbox",
          displayName: `Sandbox ${sandboxId}`,
          subtitle: "Isolated cloud-compatible execution environment",
          state: "ready",
          resolution: "resolved",
          role: "informational",
          source: "agent_tool",
          availableActions: [
            { kind: "inspect", label: "View logs & checkpoints" },
            { kind: "sleep_sandbox", label: "Checkpoint & sleep" },
          ],
          inspection: defaultInspectionForType("sandbox"),
          metadata: { sandboxId },
          lastSyncedAtMs: nowMs,
          staleAfterMs: null,
          version: nowMs,
        });
        attachedIds.push(sandboxResId);

        // Attach real Mockingbird fleet resource (Postgres + AWS S3 + Stripe + Resend)
        const mbResId = canonicalResourceId({ type: "mockingbird_fleet", sandboxId });
        thread.upsertResource(params.userId, {
          id: mbResId,
          type: "mockingbird_fleet",
          displayName: "Mockingbird (4 services)",
          subtitle: "postgres · aws (S3) · stripe · resend",
          state: "healthy",
          resolution: "resolved",
          role: "informational",
          source: "agent_tool",
          url: `${appOrigin}/mockingbird-dashboard/`,
          availableActions: [
            { kind: "inspect", label: "Open Services viewer" },
            { kind: "reset_fleet", label: "Reset fleet" },
          ],
          inspection: defaultInspectionForType("mockingbird_fleet"),
          metadata: {
            sandboxId,
            services: ["postgres", "aws", "stripe", "resend"],
            dashboardUrl: `${appOrigin}/mockingbird-dashboard/`,
          },
          lastSyncedAtMs: nowMs,
          staleAfterMs: null,
          version: nowMs,
        });
        attachedIds.push(mbResId);

        // Attach isolated-origin Preview resource for Lark Goods
        const previewResId = canonicalResourceId({ type: "preview", sandboxId, port: 3000 });
        const previewTicket = await signPreviewTicket(
          { userId: params.userId, sandboxId, port: 3000, expMs: nowMs + 3_600_000 },
          sessionSecret,
        );
        const previewUrl = `${previewOrigin}/preview/${sandboxId}/3000/?ticket=${encodeURIComponent(previewTicket)}`;
        thread.upsertResource(params.userId, {
          id: previewResId,
          type: "preview",
          displayName: "Lark Goods Preview :3000",
          subtitle: previewOrigin,
          state: "running",
          resolution: "resolved",
          role: "informational",
          source: "agent_tool",
          url: previewUrl,
          availableActions: [{ kind: "open_preview", label: "Open Preview viewer" }],
          inspection: defaultInspectionForType("preview"),
          metadata: { sandboxId, port: 3000, previewUrl },
          lastSyncedAtMs: nowMs,
          staleAfterMs: null,
          version: nowMs,
        });
        attachedIds.push(previewResId);

        thread.upsertTimelineItem(params.userId, {
          id: setupStepId,
          runId: params.runId,
          kind: "command_execution",
          title: "Attach sandbox & Mockingbird services",
          status: "completed",
          summary: `Sandbox ${sandboxId} ready · Lark Goods preview live on ${previewOrigin}`,
          resourceId: mbResId,
          createdAtMs: nowMs,
          updatedAtMs: Date.now(),
        });

        await sleep(60);
        if (controller.cancelled) {
          sandbox.endAgentRun(params.userId);
          return;
        }

        const lower = params.text.toLowerCase();
        const gh = createLocalGitHubClient(creds.githubToken);

        // Step 2: Execute a REAL 4-service checkout against Mockingbird Commerce Fleet when relevant
        let checkoutSummary = "";
        if (
          lower.includes("lark") ||
          lower.includes("checkout") ||
          lower.includes("demo") ||
          lower.includes("verify") ||
          lower.includes("stripe") ||
          lower.includes("test") ||
          lower.includes("preview") ||
          lower.includes("service")
        ) {
          const checkoutStepId = ids.next("tl");
          thread.upsertTimelineItem(params.userId, {
            id: checkoutStepId,
            runId: params.runId,
            kind: "command_execution",
            title: "Run Lark Goods 4-service checkout verification",
            status: "running",
            summary: "POST /api/checkout -> Postgres + Stripe + S3 + Resend",
            resourceId: mbResId,
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
          });

          const checkoutRes = await commerceApp.request("http://lark.local/api/checkout", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              customerEmail: "reviewer@larkgoods.example",
              sku: "LARK-MUG",
              quantity: 1,
            }),
          });
          const checkoutJson = (await checkoutRes.json()) as {
            order?: {
              id: string;
              stripePaymentIntentId: string;
              receiptS3Key: string;
              emailMessageId: string;
            };
          };

          if (checkoutJson.order) {
            checkoutSummary = [
              `Verified live 4-service checkout against Mockingbird:`,
              `- Order \`${checkoutJson.order.id}\` persisted in PostgreSQL`,
              `- Stripe PaymentIntent \`${checkoutJson.order.stripePaymentIntentId}\` succeeded`,
              `- JSON receipt written to S3 at \`${checkoutJson.order.receiptS3Key}\``,
              `- Confirmation email \`${checkoutJson.order.emailMessageId}\` captured in Mockingbird Resend`,
            ].join("\n");
            appendSandboxLog(
              sandboxId,
              `POST /api/checkout -> 201 ${checkoutJson.order.id} (${checkoutJson.order.stripePaymentIntentId})`,
            );
            thread.upsertTimelineItem(params.userId, {
              id: checkoutStepId,
              runId: params.runId,
              kind: "command_execution",
              title: "Verified Lark Goods checkout across Postgres, S3, Stripe, and Resend",
              status: "completed",
              output: checkoutSummary,
              resourceId: mbResId,
              createdAtMs: nowMs,
              updatedAtMs: Date.now(),
            });
          }
        }

        if (controller.cancelled) {
          sandbox.endAgentRun(params.userId);
          return;
        }

        // Step 3: Associate real GitHub Pull Request or Issue from Mockingbird GitHub emulator
        const wantsPrFlow =
          lower.includes("approve") ||
          lower.includes("pr") ||
          lower.includes("pull") ||
          lower.includes("merge") ||
          lower.includes("push") ||
          lower.includes("ci") ||
          lower.includes("review") ||
          lower.includes("tax");
        const wantsApproval =
          lower.includes("approve") || lower.includes("push") || lower.includes("merge");
        const wantsIssueOnly =
          !wantsPrFlow &&
          (lower.includes("issue") || lower.includes("bug") || lower.includes("reproduce"));

        let prSummaryLine = "";
        let issueSummaryLine = "";
        let attachedPrMeta: {
          owner: string;
          repo: string;
          number: number;
          headRef: string;
          headSha: string;
        } | null = null;

        if (wantsPrFlow && gh) {
          const pr = await ensureOpenLarkPr(gh);
          attachedPrMeta = {
            owner: activeLarkPr.owner,
            repo: activeLarkPr.repo,
            number: pr.number,
            headRef: pr.headRef,
            headSha: pr.headSha,
          };
          const prRes = pullRequestToResource({
            owner: activeLarkPr.owner,
            repo: activeLarkPr.repo,
            pr,
            role: "blocking",
            source: "agent_tool",
            nowMs: Date.now(),
          });
          thread.upsertResource(params.userId, prRes);
          attachedIds.push(prRes.id);

          const checks = await gh
            .listCheckRuns(activeLarkPr.owner, activeLarkPr.repo, pr.headSha)
            .catch(() => []);
          for (const check of checks) {
            const checkRes = checkRunToResource({
              owner: activeLarkPr.owner,
              repo: activeLarkPr.repo,
              ref: pr.headSha,
              check,
              role: "blocking",
              source: "agent_tool",
              nowMs: Date.now(),
            });
            thread.upsertResource(params.userId, checkRes);
          }

          prSummaryLine = `Associated **${prRes.displayName}** (*${pr.title}*, branch \`${pr.headRef}\` → \`${pr.baseRef}\`) directly from the Mockingbird GitHub emulator.`;
          appendSandboxLog(
            sandboxId,
            `GitHub emulator synced PR ${prRes.displayName} (${prRes.state})`,
          );
        } else if (wantsIssueOnly && gh) {
          const issues = await gh.listIssues(
            seededGitHub.larkIssue.owner,
            seededGitHub.larkIssue.repo,
            "all",
          );
          const issue = issues.find((i) => i.number === seededGitHub.larkIssue.number) ?? issues[0];
          if (issue) {
            const issueRes = issueToResource({
              owner: seededGitHub.larkIssue.owner,
              repo: seededGitHub.larkIssue.repo,
              issue,
              role: "blocking",
              source: "agent_tool",
              nowMs: Date.now(),
            });
            thread.upsertResource(params.userId, issueRes);
            attachedIds.push(issueRes.id);
            issueSummaryLine = `Associated **${issueRes.displayName}** (*${issue.title}*) from the Mockingbird GitHub emulator.`;
          }
        }

        // Step 4: Build contextual response and stream it through REAL Mockingbird OpenAI `/v1/chat/completions`!
        const targetPrRef = attachedPrMeta ?? activeLarkPr;
        const responseSections = wantsApproval
          ? [
              "Prepared the workspace and verified the live Preview, Mockingbird services, and Pull Request.",
              checkoutSummary,
              prSummaryLine,
              `Requesting your approval before pushing branch \`${targetPrRef.headRef}\` and updating **${targetPrRef.owner}/${targetPrRef.repo}#${targetPrRef.number}**.`,
            ]
          : [
              checkoutSummary ||
                "Started the local sandbox with Mockingbird (`postgres`, `aws`, `stripe`, `resend`, `github`, `openai`) and the live Lark Goods storefront preview.",
              prSummaryLine,
              issueSummaryLine,
              "Open **Lark Goods Preview :3000** or **Mockingbird (4 services)** in the Resources pane to interact with the live app, inspect captured emails, advance the virtual clock, or test simulated GitHub webhooks.",
            ];
        const assistantContent = responseSections.filter(Boolean).join("\n\n");

        const streamed = await streamFromMockingbirdOpenAI({
          userId: params.userId,
          threadId: params.threadId,
          runId: params.runId,
          model: params.model,
          userPrompt: params.text,
          assistantContent,
          controller,
          inlineResourceIds: Array.from(new Set(attachedIds)),
        });

        if (!streamed.completed || controller.cancelled) {
          sandbox.endAgentRun(params.userId);
          return;
        }

        if (wantsApproval) {
          thread.requestApproval(params.userId, {
            id: ids.next("apr"),
            runId: params.runId,
            kind: "command_execution",
            title: `Push branch ${targetPrRef.headRef} & update PR #${targetPrRef.number}`,
            description:
              "Confirm pushing verified changes to GitHub (never bypasses branch protection).",
            command: `git push origin ${targetPrRef.headRef}`,
          });
          sandbox.endAgentRun(params.userId);
          if (activeTurns.get(params.threadId) === controller) {
            activeTurns.delete(params.threadId);
          }
          return;
        }

        sandbox.endAgentRun(params.userId);
        const snapNow = thread.getSnapshot(params.userId);
        const hasOpenBlockingExternalResource = snapNow.resources.some(
          (r) => r.role === "blocking" && r.resolution !== "resolved",
        );

        thread.completeRun({
          actorUserId: params.userId,
          runId: params.runId,
          status: "completed",
          awaitingUserFeedback: !hasOpenBlockingExternalResource,
        });

        drainNextQueued();
      } catch (err) {
        if (controller.cancelled) return;
        const message = err instanceof Error ? err.message : String(err);
        thread.applyAgentEvent(params.userId, params.runId, {
          type: "provider_error",
          code: "LOCAL_EMULATOR_RUN_ERROR",
          message,
          kind: "provider_error",
          recoverable: true,
        });
        thread.completeRun({
          actorUserId: params.userId,
          runId: params.runId,
          status: "failed",
          errorCode: "LOCAL_EMULATOR_RUN_ERROR",
          errorMessage: message,
        });
        if (activeTurns.get(params.threadId) === controller) {
          activeTurns.delete(params.threadId);
        }
      }
    })();
  };

  /**
   * Dispatches a signed GitHub webhook through the REAL `POST /webhooks/github` endpoint
   * with a real HMAC-SHA256 `X-Hub-Signature-256` header and returns delivery & lifecycle results.
   */
  const dispatchSignedWebhook = async (params: {
    userId: string;
    eventName: string;
    deliveryId: string;
    payload: Record<string, unknown>;
    kind?: LocalWebhookSimulationInput["kind"];
  }): Promise<LocalWebhookSimulationResult> => {
    const rawBody = JSON.stringify(params.payload);
    const sig = await hmacSha256Hex(webhookSecret, rawBody);
    const res = await apiApp.fetch(
      new Request(`${appOrigin}/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": params.eventName,
          "x-github-delivery": params.deliveryId,
          "x-hub-signature-256": `sha256=${sig}`,
        },
        body: rawBody,
      }),
    );
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      deliveredThreads?: number;
      deduplicated?: boolean;
      automatedThreadId?: string;
    };

    const user = getUser(params.userId);
    const listed = user.listThreads();
    const affectedThreads = [
      ...listed.attention,
      ...listed.working,
      ...listed.snoozed,
      ...listed.settled,
    ].map((t) => ({
      id: t.id,
      section: t.section,
      statusLabel: t.statusLabel,
    }));

    return {
      ok: res.ok,
      kind: params.kind,
      eventName: params.eventName,
      deliveryId: params.deliveryId,
      deliveredThreads: Number(body.deliveredThreads ?? 0),
      deduplicated: Boolean(body.deduplicated),
      automatedThreadId: body.automatedThreadId,
      summary: `Dispatched signed ${params.eventName} webhook (${body.deliveredThreads ?? 0} thread(s) updated)`,
      affectedThreads,
    };
  };

  const openaiSiwcIssuer = process.env.OPENAI_SIWC_ISSUER ?? "https://auth.openai.com";
  const openaiSiwcClientId = process.env.OPENAI_SIWC_CLIENT_ID ?? null;
  const openaiSiwcStatus = getSiwcFeatureStatus({
    issuer: openaiSiwcIssuer,
    clientId: openaiSiwcClientId,
    redirectUri: `${appOrigin}/auth/openai/callback`,
  });

  const cp: StarlingControlPlane = {
    appOrigin,
    previewOrigin,
    sessionSecret,
    githubWebhookSecret: webhookSecret,
    githubClientId: process.env.GITHUB_CLIENT_ID ?? LOCAL_GITHUB_OAUTH_CLIENT_ID,
    githubClientSecret: process.env.GITHUB_CLIENT_SECRET ?? LOCAL_GITHUB_OAUTH_CLIENT_SECRET,
    openaiSiwcStatus,
    openaiSiwcIssuer,
    openaiSiwcClientId,
    openaiSiwcClientSecret: process.env.OPENAI_SIWC_CLIENT_SECRET ?? null,
    allowLocalDevLogin: true,
    emulatorMode: true,

    async ensureUser(params) {
      const user = getUser(params.userId);
      user.ensureProfile(params);
      if (useMockingbirdGitHub && !user.getCredentials().githubToken) {
        user.updateCredentials({
          githubToken: MOCKINGBIRD_GITHUB_TOKEN,
          githubLogin: MOCKINGBIRD_GITHUB_LOGIN,
        });
      }
      return decorateProfile(user.getProfile(params.userId));
    },
    async getUserProfile(userId) {
      return decorateProfile(getUser(userId).getProfile(userId));
    },
    async updatePreferences(userId, patch) {
      return decorateProfile(getUser(userId).updatePreferences(patch));
    },
    async getUserCredentials(userId) {
      return getUser(userId).getCredentials();
    },
    async updateUserCredentials(userId, patch) {
      getUser(userId).updateCredentials(patch);
    },
    async getUsage(userId) {
      return getUser(userId).getUsageReport();
    },
    async saveOAuthTx(userId, state, provider, payload, expiresAtMs) {
      getUser(userId).saveOAuthTransaction(state, provider, payload, expiresAtMs);
    },
    async consumeOAuthTx(userId, state, provider) {
      return getUser(userId).consumeOAuthTransaction(state, provider);
    },
    async listThreads(userId, search) {
      return getUser(userId).listThreads(search);
    },
    async createThread(params) {
      const profile = getUser(params.userId).getProfile(params.userId);
      const threadId = ids.next("thr");
      threadOwners.set(threadId, params.userId);
      const core = getThread(threadId);
      let snap = core.create({
        threadId,
        userId: params.userId,
        title: params.title ?? "New thread",
        model:
          params.model ?? profile.preferences.defaultModel ?? DEFAULT_USER_PREFERENCES.defaultModel,
        effort:
          params.effort ??
          profile.preferences.defaultEffort ??
          DEFAULT_USER_PREFERENCES.defaultEffort,
      });

      if (params.initialMessage?.trim()) {
        const res = core.submitMessage({
          actorUserId: params.userId,
          commandId: params.commandId ?? ids.next("cmd"),
          text: params.initialMessage,
          model: snap.model,
          effort: snap.effort,
          attachments: params.attachments,
        });
        snap = res.snapshot;
        if (res.action === "started_run" && res.runId) {
          startBackgroundTurn({
            userId: params.userId,
            threadId,
            runId: res.runId,
            text: params.initialMessage,
            model: snap.model,
            effort: snap.effort,
            attachments: params.attachments,
          });
        }
      }
      return snap;
    },
    async getThread(userId, threadId) {
      threadOwners.set(threadId, userId);
      return getThread(threadId).getSnapshot(userId);
    },
    async submitMessage(params) {
      threadOwners.set(params.threadId, params.userId);
      const core = getThread(params.threadId);
      const res = core.submitMessage({
        actorUserId: params.userId,
        commandId: params.commandId,
        text: params.text,
        model: params.model,
        effort: params.effort,
        attachments: params.attachments,
        mode: params.mode,
      });
      if (res.action === "steered") {
        const active = activeTurns.get(params.threadId);
        if (active) active.steerNotes.push(params.text);
      } else if (res.action === "started_run" && res.runId) {
        startBackgroundTurn({
          userId: params.userId,
          threadId: params.threadId,
          runId: res.runId,
          text: params.text,
          model: res.snapshot.model,
          effort: res.snapshot.effort,
          attachments: params.attachments,
        });
      }
      return res;
    },
    async interruptThread(userId, threadId) {
      const active = activeTurns.get(threadId);
      if (active) {
        active.cancelled = true;
        activeTurns.delete(threadId);
        if (active.closeTransport) {
          await active.closeTransport().catch(() => {});
        }
      }
      return getThread(threadId).interruptActiveRun(userId);
    },
    async resolveApproval(params) {
      const core = getThread(params.threadId);
      let snap = core.resolveApproval({
        actorUserId: params.userId,
        approvalId: params.approvalId,
        decision: params.decision,
      });
      const resolved = snap.approvals.find((a) => a.id === params.approvalId);
      if (resolved) {
        if (params.decision === "approved") {
          const creds = getUser(params.userId).getCredentials();
          const gh = createLocalGitHubClient(creds.githubToken);
          const prRes = snap.resources.find((r) => r.type === "github_pr");
          if (gh && prRes?.metadata.owner && prRes.metadata.repo && prRes.metadata.number) {
            await gh
              .createIssueComment(
                prRes.metadata.owner,
                prRes.metadata.repo,
                prRes.metadata.number,
                `Approved and pushed from Starling sandbox (${resolved.command ?? resolved.title}).`,
              )
              .catch(() => {});
          }
        }
        core.recordAssistantMessage({
          actorUserId: params.userId,
          runId: resolved.runId,
          text:
            params.decision === "approved"
              ? `Approved: \`${resolved.command ?? resolved.title}\` executed cleanly. Branch updates pushed to Mockingbird GitHub.`
              : `Denied: \`${resolved.command ?? resolved.title}\` was not executed.`,
        });
        snap = core.completeRun({
          actorUserId: params.userId,
          runId: resolved.runId,
          status: params.decision === "approved" ? "completed" : "cancelled",
          awaitingUserFeedback: params.decision === "denied",
        });
      }
      return snap;
    },
    async snoozeThread(userId, threadId, rule) {
      return getThread(threadId).snooze(userId, rule);
    },
    async unsnoozeThread(userId, threadId) {
      return getThread(threadId).unsnooze(userId);
    },
    async settleThread(params) {
      return getThread(params.threadId).settleManually({
        actorUserId: params.userId,
        acknowledgedObligations: params.acknowledgedObligations,
        note: params.note,
      });
    },
    async reactivateThread(userId, threadId) {
      return getThread(threadId).reactivate(userId);
    },
    async attachResource(userId, threadId, resource) {
      return getThread(threadId).upsertResource(userId, resource);
    },
    async setResourceRole(userId, threadId, resourceId, role) {
      return getThread(threadId).setResourceRole(userId, resourceId, role);
    },
    async inspectThreadSurface(userId, threadId, surface): Promise<InspectionPayload> {
      const snap = getThread(threadId).getSnapshot(userId);
      const sandboxRes = snap.resources.find((r) => r.type === "sandbox");
      const sandboxId = sandboxRes?.metadata.sandboxId ?? LOCAL_SANDBOX_ID;
      const sandbox = getSandbox(sandboxId, userId);
      const sbxSnap = sandbox.getSnapshot(userId);
      const previewTicket = await signPreviewTicket(
        { userId, sandboxId, port: 3000, expMs: Date.now() + 3_600_000 },
        sessionSecret,
      );
      const fleetStatus = commerceFleet.status();
      const rawNotifications = await notificationsHarness.list().catch(() => []);
      const clockRes = await commerceFleet
        .control(new Request("http://fleet.test/__admin/fleet/clock?namespace=default"))
        .then((r) => (r.ok ? (r.json() as Promise<{ now?: string | number; frozen?: boolean }>) : null))
        .catch(() => null);

      const clock =
        clockRes && clockRes.now !== undefined
          ? {
              now:
                typeof clockRes.now === "number"
                  ? new Date(clockRes.now).toISOString()
                  : String(clockRes.now),
              frozen: Boolean(clockRes.frozen),
            }
          : undefined;

      return {
        surface,
        threadId,
        preview: {
          url: `${previewOrigin}/preview/${sandboxId}/3000/?ticket=${encodeURIComponent(previewTicket)}`,
          isolatedOrigin: previewOrigin,
          port: 3000,
          sandboxId,
          sandboxState: sbxSnap.state,
          running: sbxSnap.state === "ready" || sbxSnap.state === "running",
        },
        services: {
          sandboxId,
          fleet: {
            ready: true,
            adminBase: `${appOrigin}/api/threads/${threadId}/mockingbird`,
            dashboardUrl: `${appOrigin}/mockingbird-dashboard/`,
            capabilityVersion: 1,
            clock,
            services: Object.entries(fleetStatus).map(([name, info]) => ({
              name,
              target: name,
              protocol: name === "postgres" ? "postgres" : "http",
              url: `in-process://${name}.mockingbird.test`,
              healthy: info.status !== "failed",
            })),
          },
          notifications: rawNotifications.map((n: any, idx: number) => ({
            id: String(n.id ?? `notif_${idx}`),
            channel: (n.channel as "email" | "sms" | "push" | "chat") ?? "email",
            to: String(n.to ?? ""),
            from:
              typeof n.from === "string"
                ? n.from
                : typeof n.from?.address === "string"
                  ? n.from.address
                  : undefined,
            subject: typeof n.email?.subject === "string" ? n.email.subject : undefined,
            preview: String(n.preview ?? ""),
            createdAt: String(n.createdAt ?? new Date().toISOString()),
          })),
          journal: [],
        },
        changes: {
          files: [
            {
              repo: `${MOCKINGBIRD_GITHUB_LOGIN}/lark-goods`,
              path: "examples/commerce-demo/src/app.ts",
              additions: 14,
              deletions: 2,
              patch:
                "@@ -102,6 +102,18 @@\n+ // Verified 4-service checkout via Mockingbird\n+ // PostgreSQL + S3 + Stripe + Resend",
            },
          ],
        },
        pullRequests: snap.resources.filter((r) => r.type === "github_pr"),
        issues: snap.resources.filter((r) => r.type === "github_issue"),
        checks: snap.resources.filter((r) => r.type === "github_check" || r.type === "github_release"),
        logs: {
          streams: [
            {
              name: "lark-goods (:3000)",
              source: "app",
              lines: sandboxLogs.get(sandboxId) ?? [
                "Lark Goods storefront listening behind isolated preview origin",
              ],
            },
          ],
        },
        artifacts: {
          checkpoints: sandbox.listCheckpoints(userId),
          items: snap.resources.filter((r) => r.type === "artifact"),
        },
      };
    },
    async controlMockingbird(_userId, _threadId, action) {
      if (action.type === "reset") {
        await commerceFleet.control(
          new Request("http://fleet.test/__admin/fleet/namespaces/default/reset", { method: "POST" }),
        );
        await seedCommerceFleet(commerceFleet);
        return { ok: true };
      }
      if (action.type === "clock_advance") {
        const res = await commerceFleet.control(
          new Request("http://fleet.test/__admin/fleet/clock?namespace=default", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ advance: action.value }),
          }),
        );
        return { ok: true, detail: await res.json().catch(() => null) };
      }
      if (action.type === "clock_freeze") {
        const res = await commerceFleet.control(
          new Request("http://fleet.test/__admin/fleet/clock?namespace=default", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ freeze: action.frozen }),
          }),
        );
        return { ok: true, detail: await res.json().catch(() => null) };
      }
      if (action.type === "clock_set") {
        const res = await commerceFleet.control(
          new Request("http://fleet.test/__admin/fleet/clock?namespace=default", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ set: action.value }),
          }),
        );
        return { ok: true, detail: await res.json().catch(() => null) };
      }
      if (action.type === "snapshot_export") {
        const archive = await commerceFleet.export();
        return {
          ok: true,
          detail: { format: archive.format, services: Object.keys(archive.services) },
        };
      }
      if (action.type === "inject_fault") {
        const res = await commerceFleet.fetch(
          action.service,
          new Request(`http://${action.service}.mockingbird.test/__admin/faults`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              status: action.status,
              ...(action.path ? { path: action.path } : {}),
            }),
          }),
        );
        return { ok: true, detail: await res.json().catch(() => ({ status: res.status })) };
      }
      return { ok: true };
    },
    async controlSandbox(userId, sandboxId, action) {
      const sbx = getSandbox(sandboxId, userId);
      if (action === "wake") {
        const quota = getUser(userId).checkAndRegisterSandboxStart(sandboxId, sandboxId);
        if (!quota.allowed) throw new Error(quota.message);
        return sbx.ensureReady(userId);
      }
      if (action === "sleep" || action === "checkpoint") {
        const res = await sbx.checkpointAndSleep(userId);
        getUser(userId).recordSandboxStopped(sandboxId);
        return res.snapshot;
      }
      return sbx.getSnapshot(userId);
    },
    async handleGitHubWebhook(params) {
      let deliveredThreads = 0;
      let deduplicated = false;
      let automatedThreadId: string | undefined;

      for (const [uid, user] of users.entries()) {
        if (!user.recordWebhookDeliveryIfNew(params.deliveryId)) {
          deduplicated = true;
          continue;
        }
        const matched = user.findThreadsByResourceIds(params.effect.lookupResourceIds);
        for (const tid of matched) {
          threadOwners.set(tid, uid);
          getThread(tid).applyWebhookEffect(uid, params.effect);
          deliveredThreads += 1;
        }
        if (params.effect.automatedIssueCandidate) {
          const profile = user.getProfile(uid);
          const c = params.effect.automatedIssueCandidate;
          if (
            isAuthorizedIssueAutomation({
              repoFullName: c.repoFullName,
              authorLogin: c.authorLogin,
              enabledRepos: profile.preferences.issueAutomationRepos,
              trustedActors: profile.preferences.issueAutomationTrustedActors,
            })
          ) {
            const tid = ids.next("thr");
            threadOwners.set(tid, uid);
            const core = getThread(tid);
            core.create({
              threadId: tid,
              userId: uid,
              title: `${c.repoFullName}#${c.issueNumber}: ${c.title}`,
              model: profile.preferences.defaultModel,
              effort: profile.preferences.defaultEffort,
              initialResources: [c.issueResource],
            });
            automatedThreadId = tid;
          }
        }
      }
      return { deliveredThreads, deduplicated, automatedThreadId };
    },
    async listGitHubRepos(userId) {
      const creds = getUser(userId).getCredentials();
      const gh = createLocalGitHubClient(creds.githubToken);
      if (!gh) return [];
      return gh.listRepositories();
    },
    async listGitHubIssues(userId, owner, repo) {
      const creds = getUser(userId).getCredentials();
      const gh = createLocalGitHubClient(creds.githubToken);
      if (!gh) return [];
      return gh.listIssues(owner, repo);
    },
    async listGitHubPulls(userId, owner, repo) {
      const creds = getUser(userId).getCredentials();
      const gh = createLocalGitHubClient(creds.githubToken);
      if (!gh) return [];
      return gh.listPullRequests(owner, repo);
    },
    async connectEmulatorGitHub(userId) {
      const user = getUser(userId);
      user.updateCredentials({
        githubToken: MOCKINGBIRD_GITHUB_TOKEN,
        githubLogin: MOCKINGBIRD_GITHUB_LOGIN,
      });
      return decorateProfile(user.getProfile(userId));
    },
    async simulateLocalWebhook(userId, input) {
      const creds = getUser(userId).getCredentials();
      const gh = createLocalGitHubClient(creds.githubToken);

      let meta: {
        title?: string;
        headRef?: string;
        headSha?: string;
        baseRef?: string;
        htmlUrl?: string;
        authorLogin?: string;
      } = {};

      // Mutate real Mockingbird GitHub runtime state before dispatching the HMAC-signed webhook
      if (input.kind === "issue_reopened") {
        const patchRes = await githubRuntime.fetch(
          new Request(
            `${MOCKINGBIRD_GITHUB_BASE_URL}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/issues/${input.number}`,
            {
              method: "PATCH",
              headers: {
                authorization: `token ${MOCKINGBIRD_GITHUB_TOKEN}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ state: "open", state_reason: "reopened" }),
            },
          ),
        );
        if (patchRes.ok) {
          const issueJson = (await patchRes.json()) as {
            title?: string;
            html_url?: string;
            user?: { login?: string };
          };
          meta = {
            title: issueJson.title,
            htmlUrl: issueJson.html_url,
            authorLogin: issueJson.user?.login,
          };
        }
      } else {
        if (gh) {
          const pr = await gh.getPullRequest(input.owner, input.repo, input.number).catch(() => null);
          if (pr) {
            meta = {
              title: pr.title,
              headRef: pr.headRef,
              headSha: pr.headSha,
              baseRef: pr.baseRef,
              htmlUrl: pr.htmlUrl,
            };
          }
        }
        const sha = input.sha ?? meta.headSha ?? seededGitHub.larkPr.headSha;
        if (input.kind === "pr_merged") {
          const mergeRes = await githubRuntime.fetch(
            new Request(
              `${MOCKINGBIRD_GITHUB_BASE_URL}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls/${input.number}/merge`,
              {
                method: "PUT",
                headers: {
                  authorization: `token ${MOCKINGBIRD_GITHUB_TOKEN}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ merge_method: "squash" }),
              },
            ),
          );
          await mergeRes.text();
        } else if (input.kind === "ci_passed" || input.kind === "ci_failed") {
          const checkRes = await githubRuntime.fetch(
            new Request(
              `${MOCKINGBIRD_GITHUB_BASE_URL}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/check-runs`,
              {
                method: "POST",
                headers: {
                  authorization: `token ${MOCKINGBIRD_GITHUB_TOKEN}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  name: input.checkName ?? "ci/vitest",
                  head_sha: sha,
                  status: "completed",
                  conclusion: input.kind === "ci_passed" ? "success" : "failure",
                }),
              },
            ),
          );
          await checkRes.text();
        } else if (input.kind === "pr_review_requested") {
          const reviewRes = await githubRuntime.fetch(
            new Request(
              `${MOCKINGBIRD_GITHUB_BASE_URL}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls/${input.number}/reviews`,
              {
                method: "POST",
                headers: {
                  authorization: `token ${MOCKINGBIRD_GITHUB_TOKEN}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  event: "REQUEST_CHANGES",
                  body: "Please verify tax rounding edge cases in Mockingbird checkout tests.",
                }),
              },
            ),
          );
          await reviewRes.text();
        }
      }

      const built = buildSimulatedGitHubWebhook(input, meta);
      return dispatchSignedWebhook({
        userId,
        kind: input.kind,
        eventName: built.eventName,
        deliveryId: built.deliveryId,
        payload: built.payload,
      });
    },
    async simulateRawWebhook(userId, input) {
      // Best-effort sync to Mockingbird GitHub emulator when raw webhook payload arrives from UI
      const repoObj = input.payload.repository as
        | { name?: string; full_name?: string; owner?: { login?: string } }
        | undefined;
      const owner = repoObj?.owner?.login ?? repoObj?.full_name?.split("/")[0];
      const repo = repoObj?.name ?? repoObj?.full_name?.split("/")[1];

      if (owner && repo) {
        if (input.eventName === "pull_request") {
          const pr = input.payload.pull_request as { number?: number; merged?: boolean } | undefined;
          if (pr?.number && pr.merged) {
            await githubRuntime
              .fetch(
                new Request(
                  `${MOCKINGBIRD_GITHUB_BASE_URL}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pr.number}/merge`,
                  {
                    method: "PUT",
                    headers: {
                      authorization: `token ${MOCKINGBIRD_GITHUB_TOKEN}`,
                      "content-type": "application/json",
                    },
                    body: JSON.stringify({ merge_method: "squash" }),
                  },
                ),
              )
              .then((r) => r.text())
              .catch(() => {});
          }
        } else if (input.eventName === "check_run") {
          const check = input.payload.check_run as
            | { name?: string; head_sha?: string; status?: string; conclusion?: string }
            | undefined;
          if (check?.head_sha) {
            await githubRuntime
              .fetch(
                new Request(
                  `${MOCKINGBIRD_GITHUB_BASE_URL}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/check-runs`,
                  {
                    method: "POST",
                    headers: {
                      authorization: `token ${MOCKINGBIRD_GITHUB_TOKEN}`,
                      "content-type": "application/json",
                    },
                    body: JSON.stringify({
                      name: check.name ?? "ci/vitest",
                      head_sha: check.head_sha,
                      status: check.status ?? "completed",
                      conclusion: check.conclusion ?? "success",
                    }),
                  },
                ),
              )
              .then((r) => r.text())
              .catch(() => {});
          }
        } else if (input.eventName === "issues") {
          const issue = input.payload.issue as { number?: number; state?: string } | undefined;
          if (issue?.number) {
            await githubRuntime
              .fetch(
                new Request(
                  `${MOCKINGBIRD_GITHUB_BASE_URL}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issue.number}`,
                  {
                    method: "PATCH",
                    headers: {
                      authorization: `token ${MOCKINGBIRD_GITHUB_TOKEN}`,
                      "content-type": "application/json",
                    },
                    body: JSON.stringify({
                      state: issue.state === "closed" ? "closed" : "open",
                      state_reason: input.payload.action === "reopened" ? "reopened" : undefined,
                    }),
                  },
                ),
              )
              .then((r) => r.text())
              .catch(() => {});
          }
        }
      }

      const deliveryId = `dev_${input.eventName}_${Date.now()}_${randomBytes(4).toString("hex")}`;
      return dispatchSignedWebhook({
        userId,
        eventName: input.eventName,
        deliveryId,
        payload: input.payload,
      });
    },
  };

  const apiApp = createStarlingApp(cp);

  /**
   * Localhost Mockingbird GitHub OAuth handler (when `GITHUB_CLIENT_ID` is unset):
   * executes the genuine OAuth authorization -> code -> token exchange -> `/user` flow
   * directly against `@crvouga/mockingbird-service-github`.
   */
  const handleMockingbirdGitHubOAuth = async (
    req: IncomingMessage,
    res: ServerResponse,
    urlPath: string,
  ): Promise<boolean> => {
    if (!useMockingbirdGitHub) return false;
    const url = new URL(req.url ?? "/", appOrigin);

    if (urlPath === "/auth/github/start" && req.method === "GET") {
      const headers = new Headers();
      if (req.headers.cookie) headers.set("cookie", req.headers.cookie);
      const session = await readSession(new Request(url, { headers }), sessionSecret);
      const state = randomBytes(16).toString("hex");
      const txOwner = session?.userId ?? `anon:${state}`;
      await cp.saveOAuthTx(txOwner, state, "github", { redirectAfter: "/" }, Date.now() + 600_000);

      const cbRes = await githubRuntime.fetch(
        new Request(`${MOCKINGBIRD_GITHUB_BASE_URL}/login/oauth/callback`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            login: MOCKINGBIRD_GITHUB_LOGIN,
            redirect_uri: `${appOrigin}/auth/github/callback`,
            scope: "read:user repo",
            state: `${txOwner}|${state}`,
            client_id: LOCAL_GITHUB_OAUTH_CLIENT_ID,
          }).toString(),
        }),
      );
      const location = cbRes.headers.get("location");
      if (!location) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Mockingbird GitHub OAuth redirect missing" }));
        return true;
      }
      res.writeHead(302, { location });
      res.end();
      return true;
    }

    if (urlPath === "/auth/github/callback" && req.method === "GET") {
      const code = url.searchParams.get("code");
      const rawState = url.searchParams.get("state") ?? "";
      if (!code || !rawState.includes("|")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid GitHub OAuth callback" }));
        return true;
      }
      const [txOwner, state] = rawState.split("|", 2) as [string, string];
      const tx = await cp.consumeOAuthTx(txOwner, state, "github");
      if (!tx) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Expired or invalid OAuth state" }));
        return true;
      }

      const tokenRes = await githubRuntime.fetch(
        new Request(`${MOCKINGBIRD_GITHUB_BASE_URL}/login/oauth/access_token`, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({
            client_id: LOCAL_GITHUB_OAUTH_CLIENT_ID,
            client_secret: LOCAL_GITHUB_OAUTH_CLIENT_SECRET,
            code,
          }),
        }),
      );
      const tokenJson = (await tokenRes.json()) as { access_token?: string };
      if (!tokenJson.access_token) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Mockingbird GitHub token exchange failed" }));
        return true;
      }

      validEmulatedGitHubTokens.add(tokenJson.access_token);
      const ghClient = createLocalGitHubClient(tokenJson.access_token)!;
      const ghUser = await ghClient.getAuthenticatedUser();

      const headers = new Headers();
      if (req.headers.cookie) headers.set("cookie", req.headers.cookie);
      const existingSession = await readSession(new Request(url, { headers }), sessionSecret);

      const targetUserId = existingSession?.userId ?? `gh:${ghUser.id}`;
      await cp.ensureUser({
        userId: targetUserId,
        login: existingSession?.login ?? ghUser.login,
        name: ghUser.name ?? "Chris Vouga",
        avatarUrl: ghUser.avatarUrl,
      });
      await cp.updateUserCredentials(targetUserId, {
        githubToken: tokenJson.access_token,
        githubLogin: ghUser.login,
      });

      const cookie = await createSessionCookie(
        {
          userId: targetUserId,
          login: existingSession?.login ?? ghUser.login,
          expMs: Date.now() + SESSION_TTL_MS,
        },
        sessionSecret,
        appOrigin.startsWith("https://"),
      );
      res.writeHead(302, { location: "/", "set-cookie": cookie });
      res.end();
      return true;
    }

    return false;
  };

  /**
   * Serves the live Mockingbird Notifications & State Dashboard at `/mockingbird-dashboard/`.
   */
  const handleMockingbirdDashboard = async (
    req: IncomingMessage,
    res: ServerResponse,
    urlPath: string,
  ): Promise<boolean> => {
    if (urlPath === "/mockingbird-dashboard") {
      res.writeHead(302, { location: "/mockingbird-dashboard/" });
      res.end();
      return true;
    }
    if (!urlPath.startsWith("/mockingbird-dashboard/")) return false;

    const subpath = urlPath.slice("/mockingbird-dashboard".length) || "/";
    if (subpath === "/status.json") {
      const gh = createLocalGitHubClient(MOCKINGBIRD_GITHUB_TOKEN)!;
      const [notifications, repos, larkPulls, larkIssues] = await Promise.all([
        notificationsHarness.list().catch(() => []),
        gh.listRepositories().catch(() => []),
        gh.listPullRequests(MOCKINGBIRD_GITHUB_LOGIN, "lark-goods", "all").catch(() => []),
        gh.listIssues(MOCKINGBIRD_GITHUB_LOGIN, "lark-goods", "all").catch(() => []),
      ]);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify(
          {
            ok: true,
            fleet: commerceFleet.status(),
            notificationsCount: notifications.length,
            notifications,
            github: {
              emulator: "@crvouga/mockingbird-service-github",
              repos: repos.map((r) => r.fullName),
              larkPulls: larkPulls.map((p) => ({
                number: p.number,
                title: p.title,
                state: p.state,
                merged: p.merged,
              })),
              larkIssues: larkIssues.map((i) => ({
                number: i.number,
                title: i.title,
                state: i.state,
              })),
            },
            openai: {
              emulator: "@crvouga/mockingbird-service-openai",
              resources: openaiRuntime.resources(),
            },
          },
          null,
          2,
        ),
      );
      return true;
    }

    const fullUrl = new URL(req.url ?? "/", appOrigin);
    const rewrittenUrl = new URL(`${subpath}${fullUrl.search}`, appOrigin);
    await handleHonoNodeRequest(
      (webReq) => notificationsHarness.fetch(new Request(rewrittenUrl, webReq)),
      req,
      res,
      appOrigin,
    );
    return true;
  };

  // Use Vite dev middleware for instant HMR unless `--built` is passed and dist/ exists.
  const distDir = resolve(process.cwd(), "dist");
  const serveStaticDist = useBuiltAssets && existsSync(join(distDir, "index.html"));
  let vite: ViteDevServer | null = null;

  // 1. Primary Starling IDE & Control-Plane Server (created BEFORE Vite so HMR shares mainServer with zero port 24678 collision!)
  const mainServer = createServer(async (req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

    if (await handleMockingbirdDashboard(req, res, urlPath)) {
      return;
    }

    if (await handleMockingbirdGitHubOAuth(req, res, urlPath)) {
      return;
    }

    if (
      urlPath.startsWith("/api/") ||
      urlPath.startsWith("/auth/") ||
      urlPath.startsWith("/webhooks/") ||
      urlPath === "/healthz"
    ) {
      await handleHonoNodeRequest(apiApp.fetch, req, res, appOrigin);
      return;
    }

    if (vite) {
      vite.middlewares(req, res);
      return;
    }

    serveBuiltAsset(distDir, urlPath, res);
  });

  if (!serveStaticDist) {
    vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server: mainServer },
      },
      appType: "spa",
    });
  }

  mainServer.on("upgrade", async (req, socket) => {
    const proto = String(req.headers["sec-websocket-protocol"] ?? "");
    // Never interfere with Vite's HMR WebSocket upgrades on the shared HTTP server.
    if (vite && proto.includes("vite-hmr")) {
      return;
    }

    const url = new URL(req.url ?? "/", appOrigin);
    const match = /^\/api\/threads\/([^/]+)\/ws$/.exec(url.pathname);
    if (!match) {
      socket.destroy();
      return;
    }
    const headers = new Headers();
    if (req.headers.cookie) headers.set("cookie", req.headers.cookie);
    const session = await readSession(new Request(url, { headers }), sessionSecret);
    if (!session) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    const threadId = decodeURIComponent(match[1]!);
    let initialEvent: ThreadBroadcastEvent | undefined;
    try {
      const snap = getThread(threadId).getSnapshot(session.userId);
      initialEvent = {
        type: "snapshot_updated",
        threadId,
        payload: snap,
        timestampMs: Date.now(),
      };
    } catch {}
    wsHub.attach(threadId, req, socket, initialEvent);
  });

  // 2. Isolated Application Preview Server (separate origin; rejects IDE cookies and verifies HMAC preview ticket)
  const previewServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", previewOrigin);
    const match = /^\/preview\/([^/]+)\/(\d+)(\/.*)?$/.exec(url.pathname);
    if (!match) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Preview route not found");
      return;
    }
    const sandboxId = match[1]!;
    const portStr = match[2]!;
    const subpath = match[3];
    const targetPort = Number(portStr);
    const ticket =
      url.searchParams.get("ticket") ??
      (typeof req.headers["x-starling-preview-ticket"] === "string"
        ? req.headers["x-starling-preview-ticket"]
        : "");

    const verified = await verifyPreviewTicket(
      ticket,
      sessionSecret,
      sandboxId,
      targetPort,
      Date.now(),
    );
    if (!verified.ok) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end(`Preview unauthorized: ${verified.reason}`);
      return;
    }

    const forwardPath = `${subpath || "/"}${url.search}`;
    const body = await readNodeBody(req);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (k.toLowerCase() === "cookie" || k.toLowerCase() === "host") continue; // Never leak IDE cookies
      if (typeof v === "string") headers.set(k, v);
    }
    const webReq = new Request(`http://lark.local${forwardPath}`, {
      method: req.method,
      headers,
      body:
        req.method === "GET" || req.method === "HEAD" ? undefined : (body as unknown as BodyInit),
    });
    const webRes = await commerceApp.fetch(webReq);
    res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
    const ab = await webRes.arrayBuffer();
    res.end(Buffer.from(ab));
  });

  await new Promise<void>((r) => mainServer.listen(port, "127.0.0.1", r));
  await new Promise<void>((r) => previewServer.listen(previewPort, "127.0.0.1", r));

  console.log(`\n  Starling Localhost (Full Mockingbird Emulator Mode) ready`);
  console.log(`  IDE:              ${appOrigin}`);
  console.log(`  Isolated Preview: ${previewOrigin}`);
  console.log(`  MB Dashboard:     ${appOrigin}/mockingbird-dashboard/`);
  console.log(
    `  Mockingbird:      postgres · aws (S3) · stripe · resend · github (${MOCKINGBIRD_GITHUB_LOGIN}/lark-goods#${seededGitHub.larkPr.number}) · openai`,
  );
  console.log(`  SQLite state:     ${stateDir}\n`);

  const shutdown = async () => {
    for (const ctrl of activeTurns.values()) {
      ctrl.cancelled = true;
      await ctrl.closeTransport?.().catch(() => {});
    }
    notificationsHarness.close();
    mainServer.close();
    previewServer.close();
    await vite?.close();
    await commerceFleet.dispose();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function handleHonoNodeRequest(
  handler: (req: Request) => Response | Promise<Response>,
  req: IncomingMessage,
  res: ServerResponse,
  origin: string,
): Promise<void> {
  const url = new URL(req.url ?? "/", origin);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (value !== undefined) {
      headers.set(key, value);
    }
  }
  const body =
    req.method === "GET" || req.method === "HEAD" ? undefined : await readNodeBody(req);
  const webReq = new Request(url, {
    method: req.method,
    headers,
    body: body as unknown as BodyInit | undefined,
  });
  const webRes = await handler(webReq);

  const outHeaders: Record<string, string | string[]> = {};
  webRes.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") {
      const existing = outHeaders["set-cookie"];
      outHeaders["set-cookie"] = Array.isArray(existing)
        ? [...existing, value]
        : existing
          ? [existing, value]
          : [value];
    } else {
      outHeaders[key] = value;
    }
  });
  res.writeHead(webRes.status, outHeaders);

  const contentType = webRes.headers.get("content-type") ?? "";
  if (webRes.body && contentType.includes("text/event-stream")) {
    const reader = webRes.body.getReader();
    req.on("close", () => {
      void reader.cancel().catch(() => {});
    });
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
    } catch {}
    res.end();
    return;
  }

  if (webRes.body) {
    const ab = await webRes.arrayBuffer();
    res.end(Buffer.from(ab));
  } else {
    res.end();
  }
}

function readNodeBody(req: IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    const stream = Readable.from(req);
    stream.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
    stream.on("end", () => resolveBody(Buffer.concat(chunks)));
    stream.on("error", rejectBody);
  });
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".map": "application/json",
};

function serveBuiltAsset(distDir: string, urlPath: string, res: ServerResponse): void {
  const candidate = resolve(distDir, urlPath.replace(/^\/+/, ""));
  const filePath =
    candidate.startsWith(distDir) && existsSync(candidate) && extname(candidate)
      ? candidate
      : join(distDir, "index.html");
  const content = readFileSync(filePath);
  const type = MIME_TYPES[extname(filePath)] ?? "application/octet-stream";
  res.writeHead(200, { "content-type": type });
  res.end(content);
}

main().catch((err) => {
  console.error("Failed to start Starling Localhost:", err);
  process.exit(1);
});
