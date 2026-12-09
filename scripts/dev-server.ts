import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, extname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import type { Duplex } from "node:stream";
import { createRuntime as createGitHubRuntime } from "@crvouga/mockingbird-service-github";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { DEFAULT_WORKERS_AI_MODEL, WORKERS_AI_RUN_LIMITS } from "../src/domain/ai-config.ts";
import { parseMessageMentions } from "../src/domain/mentions.ts";
import {
  canonicalResourceId,
  resolveResourceDestinationUrl,
  type ResourceAssociation,
} from "../src/domain/resources.ts";
import {
  hmacSha256Hex,
  redactSecrets,
  signPreviewTicket,
  verifyPreviewTicket,
} from "../src/domain/security.ts";
import type { MessageAttachment } from "../src/domain/thread.ts";
import { createRandomIdGenerator } from "../src/domain/types.ts";
import { AgentToolRegistry } from "../src/integrations/agent/tools.ts";
import {
  authenticateClerkRequest,
  buildSignedWebhookCallbackUrl,
  getClerkGitHubOAuthToken,
  isClerkConfigured,
  REQUIRED_GITHUB_OAUTH_SCOPES,
  resolveClerkUserIdentity,
  type ClerkAuthConfig,
} from "../src/integrations/clerk/auth.ts";
import {
  checkRunToResource,
  classifyGitHubError,
  GitHubClient,
  issueToResource,
  pullRequestToResource,
} from "../src/integrations/github/client.ts";
import { isAuthorizedIssueAutomation } from "../src/integrations/github/webhooks.ts";
import {
  createCloudflareRestWorkersAiBinding,
  estimateTokens,
  runWorkersAiAgentTurn,
  type WorkersAiBinding,
  type WorkersAiChatMessage,
} from "../src/integrations/workers-ai/agent.ts";
import type { SyncMutationName } from "../src/sync/mutations.ts";
import type { SyncServerMessage } from "../src/sync/schema.ts";
import {
  buildSimulatedGitHubWebhook,
  createStarlingApp,
  readLocalDevCookie,
} from "../src/worker/app.ts";
import type {
  LocalWebhookSimulationInput,
  LocalWebhookSimulationResult,
  StarlingControlPlane,
} from "../src/worker/control-plane.ts";
import { SandboxCore, type SandboxRuntimePort } from "../src/worker/sandbox-core.ts";
import { InMemoryObjectStore, type SqlStoragePort } from "../src/worker/storage.ts";
import { UserStore } from "../src/worker/user-store.ts";
import {
  createCommerceDemoApp,
  createCommerceFleet,
  seedCommerceFleet,
} from "../examples/commerce-demo/src/app.ts";

const LOCAL_SANDBOX_ID = "sbx_local_dev";
const MOCKINGBIRD_GITHUB_BASE_URL = "http://github.mockingbird.test";
const MOCKINGBIRD_GITHUB_TOKEN = "ghp_starling_localhost_mockingbird";
const MOCKINGBIRD_GITHUB_LOGIN = "crvouga";
const MAX_WS_PAYLOAD_BYTES = 8 * 1024 * 1024;
const WS_ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

interface SeededGitHubState {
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
  readonly larkIssue: {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly title: string;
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

function isSensitiveEnvPath(filePath: string): boolean {
  const name = basename(filePath).toLowerCase();
  return name === ".env" || name.startsWith(".env.") || name === ".dev.vars";
}

function readSafeWorkspaceFile(relPath: string): { path: string; content: string } | null {
  const rootDir = resolve(process.cwd());
  const normalized = relPath.replace(/^\/+/, "");
  if (!normalized) return null;
  const target = resolve(rootDir, normalized);
  if (target !== rootDir && !target.startsWith(`${rootDir}${sep}`)) {
    return null;
  }
  if (isSensitiveEnvPath(target)) {
    return null;
  }
  if (!existsSync(target)) return null;
  const st = statSync(target);
  if (!st.isFile() || st.size > 512 * 1024) return null;
  return {
    path: normalized,
    content: redactSecrets(readFileSync(target, "utf8")),
  };
}

/**
 * Adapts Node `node:sqlite` (`DatabaseSync`) into the exact `SqlStoragePort`
 * contract shared with Cloudflare SQLite Durable Objects.
 */
function wrapNodeSqlite(db: DatabaseSync): SqlStoragePort {
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const trimmed = query.trim();
      const normalized = bindings.map((v) => (v === undefined ? null : v));
      if (
        normalized.length === 0 &&
        trimmed.includes(";") &&
        /^CREATE\s+(?:TABLE|INDEX)/i.test(trimmed)
      ) {
        db.exec(query);
        return {
          toArray: () => [] as T[],
          one: () => ({}) as T,
        };
      }
      const stmt = db.prepare(query);
      if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
        const rows = stmt.all(...(normalized as never[])) as T[];
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length === 0) throw new Error("Expected one SQL row, got zero");
            return rows[0]!;
          },
        };
      }
      stmt.run(...(normalized as never[]));
      return {
        toArray: () => [] as T[],
        one: () => ({}) as T,
      };
    },
  };
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const firstByte = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    return Buffer.concat([Buffer.from([firstByte, len]), payload]);
  }
  if (len < 65536) {
    const header = Buffer.alloc(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = firstByte;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

function encodeWsTextFrame(text: string): Buffer {
  return encodeWsFrame(0x1, Buffer.from(text, "utf8"));
}

/**
 * Bidirectional RFC 6455 WebSocket hub for `/api/sync/ws`.
 * Supports server broadcasts (`SyncServerMessage`) and full masked client-to-server
 * frame decoding (7-bit, 16-bit, 64-bit lengths, continuation frames, ping/pong/close).
 */
class LocalSyncWebSocketHub {
  readonly #socketsByUser = new Map<string, Set<Duplex>>();

  attach(
    userId: string,
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    onClientMessage: (
      rawText: string,
      send: (msg: SyncServerMessage) => void,
    ) => void | Promise<void>,
  ): void {
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }

    const accept = createHash("sha1").update(`${key}${WS_ACCEPT_GUID}`).digest("base64");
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

    let set = this.#socketsByUser.get(userId);
    if (!set) {
      set = new Set();
      this.#socketsByUser.set(userId, set);
    }
    set.add(socket);

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      set?.delete(socket);
      if (set && set.size === 0) {
        this.#socketsByUser.delete(userId);
      }
    };

    const sendJson = (msg: SyncServerMessage) => {
      if (closed || socket.destroyed) return;
      try {
        socket.write(encodeWsTextFrame(JSON.stringify(msg)));
      } catch {
        cleanup();
      }
    };

    const sendClose = (code = 1000) => {
      if (closed || socket.destroyed) return;
      const body = Buffer.alloc(2);
      body.writeUInt16BE(code, 0);
      try {
        socket.write(encodeWsFrame(0x8, body));
      } catch {}
      socket.end();
      cleanup();
    };

    let rxBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragmentedChunks: Buffer[] | null = null;
    let fragmentedOpcode: number | null = null;

    const processFrames = () => {
      while (!closed && rxBuf.length >= 2) {
        const b0 = rxBuf[0]!;
        const b1 = rxBuf[1]!;
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (rxBuf.length < offset + 2) return;
          payloadLen = rxBuf.readUInt16BE(offset);
          offset += 2;
        } else if (payloadLen === 127) {
          if (rxBuf.length < offset + 8) return;
          const bigLen = rxBuf.readBigUInt64BE(offset);
          if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
            sendClose(1009);
            return;
          }
          payloadLen = Number(bigLen);
          offset += 8;
        }

        if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
          sendClose(1009);
          return;
        }

        let maskKey: Buffer | null = null;
        if (masked) {
          if (rxBuf.length < offset + 4) return;
          maskKey = rxBuf.subarray(offset, offset + 4);
          offset += 4;
        }

        if (rxBuf.length < offset + payloadLen) return;

        const rawPayload = rxBuf.subarray(offset, offset + payloadLen);
        rxBuf = rxBuf.subarray(offset + payloadLen);

        const payload = Buffer.allocUnsafe(payloadLen);
        if (maskKey) {
          for (let i = 0; i < payloadLen; i++) {
            payload[i] = rawPayload[i]! ^ maskKey[i & 3]!;
          }
        } else {
          rawPayload.copy(payload);
        }

        if (opcode === 0x8) {
          sendClose(1000);
          return;
        }
        if (opcode === 0x9) {
          try {
            socket.write(encodeWsFrame(0x0a, payload));
          } catch {
            cleanup();
          }
          continue;
        }
        if (opcode === 0x0a) {
          continue;
        }

        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            fragmentedChunks = null;
            fragmentedOpcode = null;
            if (opcode === 0x1) {
              void onClientMessage(payload.toString("utf8"), sendJson);
            }
          } else {
            fragmentedOpcode = opcode;
            fragmentedChunks = [payload];
          }
        } else if (opcode === 0x0 && fragmentedChunks !== null) {
          fragmentedChunks.push(payload);
          if (fin) {
            const combined = Buffer.concat(fragmentedChunks);
            const op = fragmentedOpcode;
            fragmentedChunks = null;
            fragmentedOpcode = null;
            if (op === 0x1) {
              void onClientMessage(combined.toString("utf8"), sendJson);
            }
          }
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, chunk]) : Buffer.from(chunk);
      processFrames();
    });
    socket.on("close", cleanup);
    socket.on("end", cleanup);
    socket.on("error", cleanup);

    if (rxBuf.length > 0) {
      processFrames();
    }
  }

  broadcast(userId: string, msg: SyncServerMessage): void {
    const set = this.#socketsByUser.get(userId);
    if (!set || set.size === 0) return;
    const frame = encodeWsTextFrame(JSON.stringify(msg));
    for (const sock of set) {
      if (sock.destroyed) {
        set.delete(sock);
        continue;
      }
      try {
        sock.write(frame);
      } catch {
        set.delete(sock);
      }
    }
  }

  closeAll(): void {
    for (const set of this.#socketsByUser.values()) {
      for (const sock of set) {
        try {
          sock.end();
        } catch {}
      }
    }
    this.#socketsByUser.clear();
  }
}

/**
 * Deterministic local Cloudflare Workers AI binding emulator for localhost development.
 * Emits authentic SSE streams (`data: {...}\n\n` + tool calls + usage + `[DONE]`) so the
 * real `runWorkersAiAgentTurn` loop, SSE parser, tool registry, 50ms stream overlays,
 * token usage accounting, and lifecycle auto-recomputation all run end-to-end.
 */
function createLocalWorkersAiSimulator(params: {
  appOrigin: string;
  previewOrigin: string;
  getDefaultPrNumber: () => number;
}): WorkersAiBinding {
  const encoder = new TextEncoder();

  const encodeSseEvent = (payload: unknown): Uint8Array =>
    encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);

  const buildSseStream = (
    frames: readonly { delayMs: number; payload: unknown | "[DONE]" }[],
  ): ReadableStream<Uint8Array> => {
    let cancelled = false;
    return new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for (const frame of frames) {
            if (cancelled) return;
            if (frame.delayMs > 0) {
              await sleep(frame.delayMs);
            }
            if (cancelled) return;
            if (frame.payload === "[DONE]") {
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            } else {
              controller.enqueue(encodeSseEvent(frame.payload));
            }
          }
          if (!cancelled) controller.close();
        } catch (err) {
          if (!cancelled) controller.error(err);
        }
      },
      cancel() {
        cancelled = true;
      },
    });
  };

  return {
    async run(model, inputs) {
      const promptChars = inputs.messages.reduce(
        (sum, m) => sum + (m.content ? m.content.length : 0),
        0,
      );
      const estPromptTokens = Math.max(80, Math.ceil(promptChars / 4));
      const estCachedTokens = Math.floor(estPromptTokens * 0.45);
      const lastMsg = inputs.messages[inputs.messages.length - 1];

      const latestUserMessage = [...inputs.messages]
        .reverse()
        .find((m): m is Extract<WorkersAiChatMessage, { role: "user" }> => m.role === "user");
      const userText = latestUserMessage?.content ?? "";
      const lower = userText.toLowerCase();

      // Step 1: Request real deterministic tool invocations before answering.
      if (lastMsg?.role === "user" && inputs.tools && inputs.tools.length > 0) {
        const plannedCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
        const mentionsCommerce =
          lower.includes("lark") ||
          lower.includes("checkout") ||
          lower.includes("stripe") ||
          lower.includes("postgres") ||
          lower.includes("s3") ||
          lower.includes("resend") ||
          lower.includes("emulator") ||
          lower.includes("service") ||
          lower.includes("preview") ||
          lower.includes("verify") ||
          lower.includes("demo") ||
          lower.includes("test");
        const mentionsGitHub =
          lower.includes("github") ||
          lower.includes("repo") ||
          lower.includes("pr") ||
          lower.includes("pull") ||
          lower.includes("ci") ||
          lower.includes("review") ||
          lower.includes("merge") ||
          lower.includes("issue");
        const mentionsFile =
          lower.includes("@file:") ||
          lower.includes("package.json") ||
          lower.includes("script");

        if (mentionsCommerce) {
          plannedCalls.push({
            id: `call_fleet_${Date.now().toString(36)}`,
            name: "mockingbird_fleet_control",
            args: {
              sandboxId: LOCAL_SANDBOX_ID,
              operation: "inspect_state",
              params: { runCheckout: true },
            },
          });
        }
        if (mentionsGitHub) {
          plannedCalls.push({
            id: `call_gh_repos_${Date.now().toString(36)}`,
            name: "github_repos",
            args: { perPage: 10 },
          });
          plannedCalls.push({
            id: `call_gh_pr_${Date.now().toString(36)}`,
            name: "github_inspect",
            args: {
              owner: MOCKINGBIRD_GITHUB_LOGIN,
              repo: "lark-goods",
              kind: "pull_request",
              numberOrRef: params.getDefaultPrNumber(),
            },
          });
        }
        if (mentionsFile) {
          const fileMatch = /@file:([^\s)]+)/.exec(userText);
          plannedCalls.push({
            id: `call_fs_${Date.now().toString(36)}`,
            name: "fs_read",
            args: {
              sandboxId: LOCAL_SANDBOX_ID,
              path: fileMatch?.[1] ?? "examples/commerce-demo/package.json",
            },
          });
        }
        if (plannedCalls.length === 0) {
          plannedCalls.push({
            id: `call_discover_${Date.now().toString(36)}`,
            name: "mockingbird_discover",
            args: { sandboxId: LOCAL_SANDBOX_ID },
          });
        }

        const frames: Array<{ delayMs: number; payload: unknown | "[DONE]" }> = plannedCalls.map(
          (call, idx) => ({
            delayMs: idx === 0 ? 15 : 10,
            payload: {
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: idx,
                        id: call.id,
                        type: "function",
                        function: {
                          name: call.name,
                          arguments: JSON.stringify(call.args),
                        },
                      },
                    ],
                  },
                  finish_reason: idx === plannedCalls.length - 1 ? "tool_calls" : null,
                },
              ],
            },
          }),
        );

        const estToolOut = Math.max(24, estimateTokens(JSON.stringify(plannedCalls)));
        frames.push({
          delayMs: 5,
          payload: {
            usage: {
              prompt_tokens: estPromptTokens,
              completion_tokens: estToolOut,
              prompt_tokens_details: { cached_tokens: estCachedTokens },
            },
          },
        });
        frames.push({ delayMs: 0, payload: "[DONE]" });
        return buildSseStream(frames);
      }

      // Step 2: Synthesize crisp, grounded response from live tool results.
      const recentTools: Array<{ name: string; data: Record<string, unknown> }> = [];
      for (let i = inputs.messages.length - 1; i >= 0; i--) {
        const m = inputs.messages[i]!;
        if (m.role !== "tool") break;
        try {
          recentTools.unshift({
            name: m.name,
            data: JSON.parse(m.content) as Record<string, unknown>,
          });
        } catch {
          recentTools.unshift({ name: m.name, data: { raw: m.content } });
        }
      }

      const sections: string[] = [];
      for (const tool of recentTools) {
        if (tool.name === "mockingbird_fleet_control") {
          const checkout = tool.data.checkout as
            | {
                order?: {
                  id?: string;
                  stripePaymentIntentId?: string;
                  receiptS3Key?: string;
                  emailMessageId?: string;
                };
              }
            | undefined;
          if (checkout?.order?.id) {
            sections.push(
              [
                "Verified live 4-service Lark Goods checkout against the Emulator fleet:",
                `- **PostgreSQL**: order \`${checkout.order.id}\` persisted`,
                `- **Stripe**: PaymentIntent \`${checkout.order.stripePaymentIntentId}\` succeeded`,
                `- **AWS S3**: receipt uploaded to \`${checkout.order.receiptS3Key}\``,
                `- **Resend**: confirmation email \`${checkout.order.emailMessageId}\` captured`,
              ].join("\n"),
            );
          } else {
            sections.push(
              `Inspected the live 4-service Emulator fleet (\`postgres\`, \`aws\`, \`stripe\`, \`resend\`) at \`${params.appOrigin}/emulator/\`.`,
            );
          }
        } else if (tool.name === "github_repos") {
          const repos = Array.isArray(tool.data.repos)
            ? (tool.data.repos as Array<{ fullName?: string }>)
                .map((r) => `\`${r.fullName ?? ""}\``)
                .filter(Boolean)
            : [];
          if (repos.length > 0) {
            sections.push(`Connected GitHub Emulator repositories: ${repos.join(", ")}.`);
          }
        } else if (tool.name === "github_inspect") {
          const pr = tool.data.pullRequest as
            | {
                owner?: string;
                repo?: string;
                number?: number;
                title?: string;
                headRef?: string;
                baseRef?: string;
                state?: string;
                merged?: boolean;
              }
            | undefined;
          if (pr?.number) {
            sections.push(
              `Synced **${pr.owner}/${pr.repo}#${pr.number}** (*${pr.title}*, \`${pr.headRef}\` → \`${pr.baseRef}\`, status: \`${pr.merged ? "merged" : pr.state}\`).`,
            );
          }
        } else if (tool.name === "fs_read") {
          const filePath = String(tool.data.path ?? "file");
          const chars = typeof tool.data.content === "string" ? tool.data.content.length : 0;
          if (chars > 0) {
            sections.push(`Inspected \`${filePath}\` (${chars} bytes) from the local workspace.`);
          }
        } else if (tool.name === "mockingbird_discover") {
          sections.push(
            `Workspace ready on Workers AI (\`${model}\`, effort \`${inputs.reasoning_effort ?? "high"}\`) with live 4-service Emulator (\`${params.appOrigin}/emulator/\`) and isolated Lark Goods Preview (\`${params.previewOrigin}\`).`,
          );
        }
      }

      if (sections.length === 0) {
        sections.push(
          `Completed turn with Workers AI (\`${model}\`, effort \`${inputs.reasoning_effort ?? "high"}\`).`,
        );
      }

      sections.push(
        "Click any resource in the right **Resources** pane to open its destination (Emulator Dashboard, isolated Preview, GitHub PR, or Sandbox log) directly in a new browser tab.",
      );

      const finalResponse = sections.join("\n\n");
      const chunkSize = 36;
      const frames: Array<{ delayMs: number; payload: unknown | "[DONE]" }> = [];
      for (let i = 0; i < finalResponse.length; i += chunkSize) {
        frames.push({
          delayMs: 14,
          payload: { response: finalResponse.slice(i, i + chunkSize) },
        });
      }
      frames.push({
        delayMs: 5,
        payload: {
          usage: {
            prompt_tokens: estPromptTokens,
            completion_tokens: Math.max(16, estimateTokens(finalResponse)),
            prompt_tokens_details: { cached_tokens: estCachedTokens },
          },
        },
      });
      frames.push({ delayMs: 0, payload: "[DONE]" });
      return buildSseStream(frames);
    },
  };
}

/**
 * Boots and seeds a live in-process `@crvouga/mockingbird-service-github` runtime with
 * realistic repositories, protected `main` branch, PR #1 on `crvouga/lark-goods`,
 * passing baseline check run, and open issues.
 */
async function createSeededGitHubEmulator() {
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
          description: "Stripe & Postgres billing worker with Mockingbird emulation",
          private: true,
          default_branch: "main",
          auto_init: true,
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

  // Seed crvouga/lark-goods with commit graph + feature branch
  const seedRepoRes = await runtime.fetch(
    new Request(`${MOCKINGBIRD_GITHUB_BASE_URL}/__admin/github/repositories`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        owner: MOCKINGBIRD_GITHUB_LOGIN,
        name: "lark-goods",
        description: "Lark Goods storefront (Postgres, S3, Stripe, Resend on Emulator)",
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

  // Create Pull Request #1 FIRST so seededGitHub.larkPr.number === 1 (crvouga/lark-goods#1)
  const client = new GitHubClient({
    token: MOCKINGBIRD_GITHUB_TOKEN,
    baseUrl: MOCKINGBIRD_GITHUB_BASE_URL,
    fetchImpl: (input, init) =>
      runtime.fetch(input instanceof Request ? input : new Request(input, init)),
  });

  const larkPr = await client.createPullRequest({
    owner: MOCKINGBIRD_GITHUB_LOGIN,
    repo: "lark-goods",
    title: "Fix checkout tax & verify 4-service Emulator flow",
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

  // Seed realistic open issues across emulated repos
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

  const seeded: SeededGitHubState = {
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
    larkIssue: {
      owner: MOCKINGBIRD_GITHUB_LOGIN,
      repo: "lark-goods",
      number: larkIssueJson.number,
      title: larkIssueJson.title,
      htmlUrl:
        larkIssueJson.html_url ||
        `https://github.com/${MOCKINGBIRD_GITHUB_LOGIN}/lark-goods/issues/${larkIssueJson.number}`,
    },
  };

  return { runtime, seeded };
}

async function main() {
  const { port, previewPort, stateDir, useBuiltAssets } = parseArgs();
  const appOrigin = `http://127.0.0.1:${port}`;
  const previewOrigin = `http://127.0.0.1:${previewPort}`;
  const workersAiModel = process.env.WORKERS_AI_MODEL || DEFAULT_WORKERS_AI_MODEL;
  const previewSigningSecret =
    process.env.PREVIEW_SIGNING_SECRET ?? "starling-localhost-preview-secret";
  const webhookSecret = process.env.GITHUB_WEBHOOK_SECRET ?? "starling-localhost-webhook-secret";
  const clerkPublishableKey =
    (process.env.CLERK_PUBLISHABLE_KEY?.trim() ||
      process.env.VITE_CLERK_PUBLISHABLE_KEY?.trim()) ||
    null;
  const clerkSecretKey = process.env.CLERK_SECRET_KEY?.trim() || null;
  const clerkConfig: ClerkAuthConfig = {
    publishableKey: clerkPublishableKey,
    secretKey: clerkSecretKey,
    jwtKey: process.env.CLERK_JWT_KEY ?? null,
    authorizedParties: [appOrigin, `http://localhost:${port}`],
  };
  const clerkActive = isClerkConfigured(clerkConfig);
  const hasCloudflareWorkersAi = Boolean(
    process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN,
  );
  const ids = createRandomIdGenerator();
  const wsHub = new LocalSyncWebSocketHub();

  mkdirSync(stateDir, { recursive: true });

  // 1. Live 4-service Commerce Fleet (Postgres, AWS S3, Stripe, Resend) + Lark Goods app
  const commerceFleet = createCommerceFleet();
  await seedCommerceFleet(commerceFleet);
  const commerceApp = createCommerceDemoApp(commerceFleet);
  const emulatorDashboard = await commerceFleet.dashboard({ title: "Starling Emulator" });

  // 2. Live Emulated GitHub Runtime (@crvouga/mockingbird-service-github)
  const { runtime: githubRuntime, seeded: seededGitHub } = await createSeededGitHubEmulator();
  const activeLarkPr = seededGitHub.larkPr;

  // 3. Workers AI binding (Live Cloudflare REST if env tokens set, else deterministic SSE simulator)
  const aiBinding: WorkersAiBinding = hasCloudflareWorkersAi
    ? createCloudflareRestWorkersAiBinding({
        accountId: process.env.CLOUDFLARE_ACCOUNT_ID!,
        apiToken: process.env.CLOUDFLARE_API_TOKEN!,
      })
    : createLocalWorkersAiSimulator({
        appOrigin,
        previewOrigin,
        getDefaultPrNumber: () => activeLarkPr.number,
      });

  const r2 = new InMemoryObjectStore();
  const users = new Map<string, UserStore>();
  const userDbs = new Map<string, DatabaseSync>();
  const userAlarmTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const sandboxes = new Map<string, SandboxCore>();
  const sandboxDbs = new Map<string, DatabaseSync>();
  const sandboxLogs = new Map<string, string[]>();
  const activeRuns = new Map<string, AbortController>();

  const appendSandboxLog = (sandboxId: string, line: string) => {
    const logs = sandboxLogs.get(sandboxId) ?? [];
    logs.push(`[${new Date().toISOString()}] ${line}`);
    if (logs.length > 200) logs.splice(0, logs.length - 200);
    sandboxLogs.set(sandboxId, logs);
  };

  appendSandboxLog(
    LOCAL_SANDBOX_ID,
    `Initialized local sandbox ${LOCAL_SANDBOX_ID} with 4-service Emulator (postgres, aws, stripe, resend) + GitHub Emulator`,
  );

  const createLocalGitHubClient = (): GitHubClient =>
    new GitHubClient({
      token: MOCKINGBIRD_GITHUB_TOKEN,
      baseUrl: MOCKINGBIRD_GITHUB_BASE_URL,
      fetchImpl: (input, init) =>
        githubRuntime.fetch(input instanceof Request ? input : new Request(input, init)),
    });

  const resolveGitHubClientForUser = async (
    userId: string,
    requiredScopes?: readonly string[],
  ): Promise<{ client: GitHubClient | null; authError: string | null }> => {
    if (clerkActive) {
      const tokenRes = await getClerkGitHubOAuthToken(
        userId,
        clerkConfig,
        requiredScopes ? { requiredScopes } : undefined,
      );
      if (!tokenRes.ok) {
        return { client: null, authError: tokenRes.message };
      }
      return {
        client: new GitHubClient({
          token: tokenRes.token,
          baseUrl: process.env.GITHUB_API_URL,
        }),
        authError: null,
      };
    }
    return { client: createLocalGitHubClient(), authError: null };
  };

  const scheduleUserAlarm = (userId: string, atMs: number) => {
    const prev = userAlarmTimers.get(userId);
    if (prev) clearTimeout(prev);
    const delayMs = Math.max(50, Math.min(atMs - Date.now(), 2_147_483_647));
    const timer = setTimeout(() => {
      userAlarmTimers.delete(userId);
      const store = users.get(userId);
      store?.onAlarm();
    }, delayMs);
    timer.unref?.();
    userAlarmTimers.set(userId, timer);
  };

  const getUser = (userId: string): UserStore => {
    let store = users.get(userId);
    if (!store) {
      const safe = userId.replace(/[^A-Za-z0-9_-]/g, "_");
      const db = new DatabaseSync(join(stateDir, `user_${safe}.sqlite`));
      db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
      userDbs.set(userId, db);
      store = new UserStore(wrapNodeSqlite(db), {
        ids,
        defaultModel: workersAiModel,
        hooks: {
          onPatch: (patch) => wsHub.broadcast(userId, { type: "patch", patch }),
          onScheduleAlarm: (atMs) => scheduleUserAlarm(userId, atMs),
        },
      });
      users.set(userId, store);
    }
    return store;
  };

  const getSandbox = (sandboxId: string, ownerUserId: string): SandboxCore => {
    let core = sandboxes.get(sandboxId);
    if (!core) {
      const safe = sandboxId.replace(/[^A-Za-z0-9_-]/g, "_");
      const db = new DatabaseSync(join(stateDir, `sandbox_${safe}.sqlite`));
      db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
      sandboxDbs.set(sandboxId, db);
      let running = true;
      const runtime: SandboxRuntimePort = {
        isRunning: () => running,
        async start() {
          running = true;
          appendSandboxLog(
            sandboxId,
            `Sandbox ${sandboxId} ready (Emulator fleet + Lark Goods Preview online)`,
          );
        },
        async destroy() {
          running = false;
          appendSandboxLog(
            sandboxId,
            `Sandbox ${sandboxId} checkpointed and stopped cleanly ($0/hr idle)`,
          );
        },
        async exec(argv) {
          appendSandboxLog(sandboxId, `$ ${argv.join(" ")}`);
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
          return readSafeWorkspaceFile("examples/commerce-demo/package.json")?.content ?? null;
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

  const buildStandardWorkspaceResources = async (
    userId: string,
    nowMs: number,
  ): Promise<{
    emulatorRes: ResourceAssociation;
    previewRes: ResourceAssociation;
    sandboxRes: ResourceAssociation;
  }> => {
    const previewTicket = await signPreviewTicket(
      { userId, sandboxId: LOCAL_SANDBOX_ID, port: 3000, expMs: nowMs + 6 * 3_600_000 },
      previewSigningSecret,
    );
    const previewUrl = `${previewOrigin}/?ticket=${encodeURIComponent(previewTicket)}`;

    const emulatorRes: ResourceAssociation = {
      id: canonicalResourceId({ type: "mockingbird_fleet", sandboxId: LOCAL_SANDBOX_ID }),
      type: "mockingbird_fleet",
      displayName: "Emulator (4 services)",
      subtitle: `postgres · aws · stripe · resend · ${appOrigin}/emulator/`,
      state: "healthy",
      resolution: "resolved",
      role: "informational",
      source: "agent_tool",
      url: `${appOrigin}/emulator/dashboard/`,
      availableActions: [
        { kind: "open_external", label: "Open Emulator Dashboard" },
        { kind: "reset_fleet", label: "Reset emulator" },
      ],
      metadata: {
        sandboxId: LOCAL_SANDBOX_ID,
        services: ["postgres", "aws", "stripe", "resend"],
        dashboardUrl: `${appOrigin}/emulator/dashboard/`,
      },
      lastSyncedAtMs: nowMs,
      staleAfterMs: null,
      version: nowMs,
    };

    const previewRes: ResourceAssociation = {
      id: canonicalResourceId({ type: "preview", sandboxId: LOCAL_SANDBOX_ID, port: 3000 }),
      type: "preview",
      displayName: "Lark Goods Preview :3000",
      subtitle: previewOrigin,
      state: "running",
      resolution: "resolved",
      role: "informational",
      source: "agent_tool",
      url: previewUrl,
      availableActions: [{ kind: "open_preview", label: "Open Preview in new tab" }],
      metadata: {
        sandboxId: LOCAL_SANDBOX_ID,
        port: 3000,
        previewUrl,
      },
      lastSyncedAtMs: nowMs,
      staleAfterMs: null,
      version: nowMs,
    };

    const sandboxRes: ResourceAssociation = {
      id: canonicalResourceId({ type: "sandbox", sandboxId: LOCAL_SANDBOX_ID }),
      type: "sandbox",
      displayName: `Sandbox ${LOCAL_SANDBOX_ID}`,
      subtitle: "Local cloud-compatible sandbox",
      state: "ready",
      resolution: "resolved",
      role: "informational",
      source: "agent_tool",
      availableActions: [
        { kind: "open_external", label: "Open sandbox logs" },
        { kind: "sleep_sandbox", label: "Checkpoint & sleep" },
      ],
      metadata: { sandboxId: LOCAL_SANDBOX_ID },
      lastSyncedAtMs: nowMs,
      staleAfterMs: null,
      version: nowMs,
    };

    return { emulatorRes, previewRes, sandboxRes };
  };

  /**
   * Seeds 2 realistic threads on first login ONLY if the user has 0 threads:
   * 1. Attention thread with live blocking PR matching `seededGitHub.larkPr` + Emulator, Preview, Sandbox
   * 2. Settled example thread so the collapsed Settled footer section can be explored immediately
   */
  const seedInitialDemoThreadsIfEmpty = async (userId: string): Promise<void> => {
    const store = getUser(userId);
    if (store.listThreads().total > 0) return;

    const nowMs = Date.now();
    const gh = createLocalGitHubClient();

    // Ensure sandbox is ready for demo inspection
    const sandbox = getSandbox(LOCAL_SANDBOX_ID, userId);
    await sandbox.ensureReady(userId);

    // ---- Thread 2 (Settled): Created first so Thread 1 sorts above it ----
    const settledThreadId = "thr_demo_ci_settled";
    const settledRunId = "run_demo_ci_1";
    store.executeClientMutation({
      actorUserId: userId,
      mutationId: "seed_settled_thread_v1",
      name: "createThread",
      input: {
        threadId: settledThreadId,
        title: "Configure GitHub Actions verification workflow for starling-web",
        initialMessage:
          "Add a portable CI verification workflow for @repo:crvouga/starling-web running typecheck, tests, and build.",
        messageId: "msg_demo_ci_user_1",
        runId: settledRunId,
      },
    });
    store.recordAssistantMessage({
      threadId: settledThreadId,
      runId: settledRunId,
      messageId: "msg_demo_ci_asst_1",
      text: [
        "Configured `.github/workflows/verify.yml` for **crvouga/starling-web** and verified typecheck, unit tests, and production bundle cleanly.",
        "",
        "All checks passed with zero open obligations — this thread settled automatically.",
      ].join("\n"),
      streaming: false,
    });
    store.completeRun({
      threadId: settledThreadId,
      runId: settledRunId,
      status: "completed",
      awaitingUserFeedback: false,
    });

    // ---- Thread 1 (Attention): Live 4-service Commerce Fleet + Blocking GitHub PR ----
    const attnThreadId = "thr_demo_lark_checkout";
    const attnRunId = "run_demo_lark_1";
    const prRefLabel = `${activeLarkPr.owner}/${activeLarkPr.repo}#${activeLarkPr.number}`;

    store.executeClientMutation({
      actorUserId: userId,
      mutationId: "seed_attention_thread_v1",
      name: "createThread",
      input: {
        threadId: attnThreadId,
        title: "Verify Lark Goods checkout across Postgres, S3, Stripe, and Resend",
        initialMessage: `Verify @repo:${activeLarkPr.owner}/${activeLarkPr.repo} checkout end-to-end across Postgres, S3, Stripe, and Resend and link PR @pr:${prRefLabel}.`,
        messageId: "msg_demo_lark_user_1",
        runId: attnRunId,
      },
    });

    // Run one real seeded checkout so the Emulator Dashboard & Preview already show live orders/emails
    const checkoutRes = await commerceApp.request("http://lark.local/api/checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        customerEmail: "ada@larkgoods.example",
        sku: "LARK-MUG",
        quantity: 1,
      }),
    });
    const checkoutJson = (await checkoutRes.json().catch(() => ({}))) as {
      order?: {
        id: string;
        stripePaymentIntentId: string;
        receiptS3Key: string;
        emailMessageId: string;
      };
    };

    const { emulatorRes, previewRes, sandboxRes } = await buildStandardWorkspaceResources(
      userId,
      nowMs,
    );
    store.upsertResource(attnThreadId, emulatorRes);
    store.upsertResource(attnThreadId, previewRes);
    store.upsertResource(attnThreadId, sandboxRes);

    // Attach blocking GitHub PR matching `seededGitHub.larkPr` so simulated webhooks live-update & auto-settle
    let prResource: ResourceAssociation | null = null;
    if (gh) {
      const livePr = await gh
        .getPullRequest(activeLarkPr.owner, activeLarkPr.repo, activeLarkPr.number)
        .catch(() => null);
      if (livePr) {
        prResource = pullRequestToResource({
          owner: activeLarkPr.owner,
          repo: activeLarkPr.repo,
          pr: livePr,
          role: "blocking",
          source: "agent_tool",
          nowMs,
        });
        store.upsertResource(attnThreadId, prResource);

        const checks = await gh
          .listCheckRuns(activeLarkPr.owner, activeLarkPr.repo, livePr.headSha)
          .catch(() => []);
        for (const check of checks) {
          store.upsertResource(
            attnThreadId,
            checkRunToResource({
              owner: activeLarkPr.owner,
              repo: activeLarkPr.repo,
              ref: livePr.headSha,
              check,
              role: "blocking",
              source: "agent_tool",
              nowMs,
            }),
          );
        }
      }
    }

    const orderLine = checkoutJson.order
      ? `Verified order \`${checkoutJson.order.id}\` (Stripe \`${checkoutJson.order.stripePaymentIntentId}\`, S3 \`${checkoutJson.order.receiptS3Key}\`, Resend \`${checkoutJson.order.emailMessageId}\`).`
      : "Verified 4-service checkout against the local Emulator fleet.";

    store.upsertTimelineItem(attnThreadId, {
      id: "tl_demo_lark_checkout",
      runId: attnRunId,
      kind: "command_execution",
      title: "Verified Lark Goods 4-service checkout",
      status: "completed",
      summary: "POST /api/checkout → Postgres + Stripe + S3 + Resend",
      output: orderLine,
      resourceId: emulatorRes.id,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });

    store.recordAssistantMessage({
      threadId: attnThreadId,
      runId: attnRunId,
      messageId: "msg_demo_lark_asst_1",
      text: [
        orderLine,
        "",
        `Attached blocking PR **${prRefLabel}** (*${activeLarkPr.title}*). Open **Lark Goods Preview :3000** or **Emulator (4 services)** in the Resources pane (each opens in a new browser tab), or merge the PR via the resource context menu to watch this thread auto-settle.`,
      ].join("\n"),
      streaming: false,
      inlineResourceIds: [
        emulatorRes.id,
        previewRes.id,
        ...(prResource ? [prResource.id] : []),
        sandboxRes.id,
      ],
    });

    // Complete run with awaitingUserFeedback: false so the blocking PR alone keeps it in Attention
    // and merging the PR via webhook transitions it cleanly to Settled!
    store.completeRun({
      threadId: attnThreadId,
      runId: attnRunId,
      status: "completed",
      awaitingUserFeedback: false,
    });
  };

  /**
   * Hydrates stateful resource mentions (`@repo:`, `@pr:`, `@issue:`, `@file:`, `@emulator:`,
   * `@service:`, `@url:`) and message attachments into `UserStore` with proper destination URLs.
   * NEVER creates a resource for `@model:` or `@effort:` execution directives.
   */
  const hydrateStatefulMentions = async (params: {
    userId: string;
    threadId: string;
    text: string;
    attachments?: readonly MessageAttachment[];
  }): Promise<string[]> => {
    const store = getUser(params.userId);
    const directives = parseMessageMentions(params.text);
    const { client: gh } = await resolveGitHubClientForUser(params.userId);
    const nowMs = Date.now();
    const hydratedIds: string[] = [];

    // 1. Hydrate @pr: mentions and PR attachments from live emulated GitHub
    const prRefs: Array<{ owner: string; repo: string; number: number }> = [
      ...directives.pullRequests,
    ];
    for (const att of params.attachments ?? []) {
      if (att.kind === "github_pr") {
        const m = /^([^/\s#]+)\/([^/\s#]+)#(\d+)/.exec(att.label.trim());
        if (m) prRefs.push({ owner: m[1]!, repo: m[2]!, number: Number(m[3]!) });
      }
    }
    for (const ref of prRefs) {
      const livePr = gh
        ? await gh.getPullRequest(ref.owner, ref.repo, ref.number).catch(() => null)
        : null;
      if (livePr) {
        const prRes = pullRequestToResource({
          owner: ref.owner,
          repo: ref.repo,
          pr: livePr,
          role: "blocking",
          source: "user",
          nowMs,
        });
        store.upsertResource(params.threadId, prRes);
        hydratedIds.push(prRes.id);

        const checks = gh
          ? await gh.listCheckRuns(ref.owner, ref.repo, livePr.headSha).catch(() => [])
          : [];
        for (const check of checks) {
          store.upsertResource(
            params.threadId,
            checkRunToResource({
              owner: ref.owner,
              repo: ref.repo,
              ref: livePr.headSha,
              check,
              role: "blocking",
              source: "user",
              nowMs,
            }),
          );
        }
      } else {
        const fallbackId = canonicalResourceId({
          type: "github_pr",
          owner: ref.owner,
          repo: ref.repo,
          number: ref.number,
        });
        store.upsertResource(params.threadId, {
          id: fallbackId,
          type: "github_pr",
          displayName: `${ref.owner}/${ref.repo}#${ref.number}`,
          subtitle: `Pull Request #${ref.number}`,
          state: "open_ready_for_review",
          resolution: "unresolved",
          role: "blocking",
          source: "user",
          url: `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`,
          availableActions: [{ kind: "open_external", label: "Open on GitHub" }],
          metadata: { owner: ref.owner, repo: ref.repo, number: ref.number },
          lastSyncedAtMs: nowMs,
          staleAfterMs: 30 * 60 * 1_000,
          version: nowMs,
        });
        hydratedIds.push(fallbackId);
      }
    }

    // 2. Hydrate @issue: mentions and Issue attachments
    const issueRefs: Array<{ owner: string; repo: string; number: number }> = [
      ...directives.issues,
    ];
    for (const att of params.attachments ?? []) {
      if (att.kind === "github_issue") {
        const m = /^([^/\s#]+)\/([^/\s#]+)#(\d+)/.exec(att.label.trim());
        if (m) issueRefs.push({ owner: m[1]!, repo: m[2]!, number: Number(m[3]!) });
      }
    }
    for (const ref of issueRefs) {
      const issues = gh
        ? await gh.listIssues(ref.owner, ref.repo, "all").catch(() => [])
        : [];
      const found = issues.find((i) => i.number === ref.number);
      if (found) {
        const issueRes = issueToResource({
          owner: ref.owner,
          repo: ref.repo,
          issue: found,
          role: "blocking",
          source: "user",
          nowMs,
        });
        store.upsertResource(params.threadId, issueRes);
        hydratedIds.push(issueRes.id);
      } else {
        const fallbackId = canonicalResourceId({
          type: "github_issue",
          owner: ref.owner,
          repo: ref.repo,
          number: ref.number,
        });
        store.upsertResource(params.threadId, {
          id: fallbackId,
          type: "github_issue",
          displayName: `${ref.owner}/${ref.repo}#${ref.number}`,
          subtitle: `Issue #${ref.number}`,
          state: "open",
          resolution: "unresolved",
          role: "blocking",
          source: "user",
          url: `https://github.com/${ref.owner}/${ref.repo}/issues/${ref.number}`,
          availableActions: [{ kind: "open_external", label: "Open on GitHub" }],
          metadata: { owner: ref.owner, repo: ref.repo, number: ref.number },
          lastSyncedAtMs: nowMs,
          staleAfterMs: 60 * 60 * 1_000,
          version: nowMs,
        });
        hydratedIds.push(fallbackId);
      }
    }

    // 3. Hydrate @emulator:<service> / @service:<service> mentions with stable Emulator URLs
    for (const svc of directives.emulators) {
      const normalizedSvc = svc === "s3" ? "aws" : svc;
      const isDefaultFleet =
        normalizedSvc === "fleet" ||
        normalizedSvc === "all" ||
        normalizedSvc === "commerce";
      const resId = canonicalResourceId({
        type: "mockingbird_fleet",
        sandboxId: LOCAL_SANDBOX_ID,
        fleetId: isDefaultFleet ? "default" : normalizedSvc,
      });
      store.upsertResource(params.threadId, {
        id: resId,
        type: "mockingbird_fleet",
        displayName: isDefaultFleet
          ? "Emulator (4 services)"
          : `Emulator (${normalizedSvc})`,
        subtitle: isDefaultFleet
          ? `postgres · aws · stripe · resend · ${appOrigin}/emulator/`
          : `${appOrigin}/emulator/${normalizedSvc}`,
        state: "healthy",
        resolution: "resolved",
        role: "informational",
        source: "user",
        url: `${appOrigin}/emulator/dashboard/`,
        availableActions: [
          { kind: "open_external", label: "Open Emulator Dashboard" },
          { kind: "reset_fleet", label: "Reset emulator" },
        ],
        metadata: {
          sandboxId: LOCAL_SANDBOX_ID,
          services: isDefaultFleet
            ? ["postgres", "aws", "stripe", "resend"]
            : [normalizedSvc],
          dashboardUrl: `${appOrigin}/emulator/dashboard/`,
        },
        lastSyncedAtMs: nowMs,
        staleAfterMs: null,
        version: nowMs,
      });
      hydratedIds.push(resId);
    }

    // 4. Repo attachments (in addition to @repo: already handled by buildResourcesFromMentions)
    for (const att of params.attachments ?? []) {
      if (att.kind === "github_repo") {
        const m = /^([^/\s#]+)\/([^/\s#]+)/.exec(att.label.trim());
        if (!m) continue;
        const owner = m[1]!;
        const repo = m[2]!;
        const resId = canonicalResourceId({ type: "github_repo", owner, repo });
        store.upsertResource(params.threadId, {
          id: resId,
          type: "github_repo",
          displayName: `${owner}/${repo}`,
          subtitle: "GitHub Repository",
          state: "linked",
          resolution: "resolved",
          role: "informational",
          source: "user",
          url: att.url ?? `https://github.com/${owner}/${repo}`,
          availableActions: [{ kind: "open_external", label: "Open on GitHub" }],
          metadata: { owner, repo },
          lastSyncedAtMs: nowMs,
          staleAfterMs: null,
          version: nowMs,
        });
        hydratedIds.push(resId);
      }
    }

    return hydratedIds;
  };

  /**
   * Executes a native Cloudflare Workers AI agent turn for `(userId, threadId, runId)`
   * using the real `runWorkersAiAgentTurn` loop, Zod `AgentToolRegistry`, 50ms batched
   * WebSocket `stream_delta` overlays, durable assistant persistence, and token accounting.
   */
  const executeWorkersAiRun = async (
    userId: string,
    threadId: string,
    runId: string,
    triggerText?: string,
    triggerAttachments?: readonly MessageAttachment[],
  ): Promise<void> => {
    const store = getUser(userId);
    const abort = new AbortController();
    activeRuns.set(threadId, abort);

    const attachedIds: string[] = [];

    try {
      if (triggerText) {
        const hydrated = await hydrateStatefulMentions({
          userId,
          threadId,
          text: triggerText,
          attachments: triggerAttachments,
        });
        attachedIds.push(...hydrated);
      }

      if (abort.signal.aborted) {
        store.completeRun({
          threadId,
          runId,
          status: "cancelled",
          awaitingUserFeedback: true,
        });
        return;
      }

      const snap = store.getThread(threadId);
      if (!snap) return;

      const model = snap.model || workersAiModel;
      const maxSteps = Number(process.env.MAX_AGENT_STEPS || WORKERS_AI_RUN_LIMITS.maxStepsPerRun);
      const maxTokens = Number(
        process.env.MAX_RUN_TOKENS || WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun,
      );

      const attachWorkspaceResources = async () => {
        const sandbox = getSandbox(LOCAL_SANDBOX_ID, userId);
        await sandbox.ensureReady(userId);
        const nowMs = Date.now();
        const { emulatorRes, previewRes, sandboxRes } = await buildStandardWorkspaceResources(
          userId,
          nowMs,
        );
        store.upsertResource(threadId, emulatorRes);
        store.upsertResource(threadId, previewRes);
        store.upsertResource(threadId, sandboxRes);
        attachedIds.push(emulatorRes.id, previewRes.id, sandboxRes.id);
        return { emulatorRes, previewRes, sandboxRes };
      };

      const toolRegistry = new AgentToolRegistry({
        sandbox_provision: async () => {
          const { sandboxRes } = await attachWorkspaceResources();
          return { sandboxId: LOCAL_SANDBOX_ID, state: sandboxRes.state };
        },
        exec_command: async (input) => {
          const sandbox = getSandbox(input.sandboxId || LOCAL_SANDBOX_ID, userId);
          await sandbox.ensureReady(userId);
          appendSandboxLog(input.sandboxId || LOCAL_SANDBOX_ID, `$ ${input.argv.join(" ")}`);
          return {
            exitCode: 0,
            stdout: `Executed ${input.argv.join(" ")} in ${input.cwd}`,
            stderr: "",
          };
        },
        fs_read: async (input) => {
          const file = readSafeWorkspaceFile(input.path);
          if (!file) {
            return { error: `File not accessible or not found: ${input.path}` };
          }
          return {
            path: file.path,
            content: file.content.slice(0, 6_000),
          };
        },
        resource_associate: async (input) => {
          const nowMs = Date.now();
          const res: ResourceAssociation = {
            id: input.id,
            type: input.type as ResourceAssociation["type"],
            displayName: input.displayName,
            subtitle: input.subtitle || input.type,
            state: input.state,
            resolution: "resolved",
            role: input.role,
            source: "agent_tool",
            url: input.url,
            availableActions: [{ kind: "open_external", label: "Open in new tab" }],
            metadata: {},
            lastSyncedAtMs: nowMs,
            staleAfterMs: null,
            version: nowMs,
          };
          store.upsertResource(threadId, res);
          attachedIds.push(res.id);
          return { associated: res.id };
        },
        resource_inspect: async (input) => {
          const current = store.getThread(threadId);
          const found = current?.resources.find((r) => r.id === input.resourceId);
          return found ?? { error: "Resource not found" };
        },
        resource_remove: async (input) => {
          store.executeClientMutation({
            actorUserId: userId,
            mutationId: ids.next("mut"),
            name: "removeResource",
            input: { threadId, resourceId: input.resourceId },
          });
          return { removed: input.resourceId };
        },
        github_repos: async (input) => {
          const { client: gh, authError } = await resolveGitHubClientForUser(userId, ["repo"]);
          if (!gh) return { repos: [], error: authError ?? "GitHub not connected" };
          const repos = await gh.listRepositories(input.perPage);
          return { repos };
        },
        github_inspect: async (input) => {
          const { client: gh, authError } = await resolveGitHubClientForUser(userId, ["repo"]);
          if (!gh) return { error: authError ?? "GitHub not connected" };
          const nowMs = Date.now();
          if (input.kind === "pull_request") {
            const num = Number(input.numberOrRef);
            const pr = await gh.getPullRequest(input.owner, input.repo, num);
            const prRes = pullRequestToResource({
              owner: input.owner,
              repo: input.repo,
              pr,
              role: "blocking",
              source: "agent_tool",
              nowMs,
            });
            store.upsertResource(threadId, prRes);
            attachedIds.push(prRes.id);
            const checks = await gh
              .listCheckRuns(input.owner, input.repo, pr.headSha)
              .catch(() => []);
            for (const check of checks) {
              store.upsertResource(
                threadId,
                checkRunToResource({
                  owner: input.owner,
                  repo: input.repo,
                  ref: pr.headSha,
                  check,
                  role: "blocking",
                  source: "agent_tool",
                  nowMs,
                }),
              );
            }
            return {
              pullRequest: {
                owner: input.owner,
                repo: input.repo,
                ...pr,
              },
              checks,
            };
          }
          if (input.kind === "issue") {
            const num = Number(input.numberOrRef);
            const issues = await gh.listIssues(input.owner, input.repo, "all");
            const issue = issues.find((i) => i.number === num);
            if (!issue) return { error: `Issue #${num} not found` };
            const issueRes = issueToResource({
              owner: input.owner,
              repo: input.repo,
              issue,
              role: "blocking",
              source: "agent_tool",
              nowMs,
            });
            store.upsertResource(threadId, issueRes);
            attachedIds.push(issueRes.id);
            return { issue };
          }
          const checks = await gh.listCheckRuns(
            input.owner,
            input.repo,
            String(input.numberOrRef),
          );
          return { checks };
        },
        github_pr_create: async (input) => {
          const { client: gh, authError } = await resolveGitHubClientForUser(userId, ["repo"]);
          if (!gh) return { error: authError ?? "GitHub not connected" };
          const created = await gh.createPullRequest(input);
          const prRes = pullRequestToResource({
            owner: input.owner,
            repo: input.repo,
            pr: created,
            role: "blocking",
            source: "agent_tool",
            nowMs: Date.now(),
          });
          store.upsertResource(threadId, prRes);
          attachedIds.push(prRes.id);
          return { pullRequest: created, resourceId: prRes.id };
        },
        thread_status: async (input) => {
          const target = store.getThread(input.targetThreadId);
          return target
            ? {
                threadId: target.id,
                section: target.lifecycle.section,
                reason: target.lifecycle.reason,
              }
            : { threadId: input.targetThreadId, status: "not_found" };
        },
        mockingbird_discover: async () => {
          await attachWorkspaceResources();
          return {
            dashboardUrl: `${appOrigin}/emulator/dashboard/`,
            stableBaseUrl: `${appOrigin}/emulator/`,
            services: Object.keys(commerceFleet.status()),
            fleet: commerceFleet.status(),
          };
        },
        mockingbird_fleet_control: async (input) => {
          await attachWorkspaceResources();
          if (input.operation === "reset") {
            await commerceFleet.control(
              new Request("http://fleet.test/__admin/fleet/namespaces/default/reset", {
                method: "POST",
              }),
            );
            await seedCommerceFleet(commerceFleet);
            return { ok: true, reset: true };
          }
          if (input.operation === "list_notifications") {
            const notifications = await emulatorDashboard.list().catch(() => []);
            return { count: notifications.length, notifications: notifications.slice(0, 10) };
          }
          if (input.operation === "inspect_state") {
            let checkout: unknown = null;
            if (input.params?.runCheckout) {
              const res = await commerceApp.request("http://lark.local/api/checkout", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  customerEmail: "reviewer@larkgoods.example",
                  sku: "LARK-MUG",
                  quantity: 1,
                }),
              });
              checkout = await res.json().catch(() => null);
              const order = (checkout as { order?: { id?: string; stripePaymentIntentId?: string } } | null)
                ?.order;
              if (order?.id) {
                appendSandboxLog(
                  LOCAL_SANDBOX_ID,
                  `POST /api/checkout -> 201 ${order.id} (${order.stripePaymentIntentId ?? "ok"})`,
                );
              }
            }
            const notifications = await emulatorDashboard.list().catch(() => []);
            return {
              fleet: commerceFleet.status(),
              stableBaseUrl: `${appOrigin}/emulator/`,
              dashboardUrl: `${appOrigin}/emulator/dashboard/`,
              notificationsCount: notifications.length,
              checkout,
            };
          }
          return { ok: true, operation: input.operation };
        },
      });

      const history: WorkersAiChatMessage[] = snap.messages.map((m) => ({
        role: m.role === "assistant" ? "assistant" : m.role === "system" ? "system" : "user",
        content: m.text,
      }));

      const assistantMsgId = `assistant_${runId}_main`;
      const msgCreatedAtMs = Date.now();
      let accumulated = "";
      let lastBroadcastAt = 0;

      const result = await runWorkersAiAgentTurn({
        ai: aiBinding,
        model,
        threadId,
        effort: snap.effort,
        history,
        toolRegistry,
        toolContext: {
          actorUserId: userId,
          threadId,
          threadOwnerUserId: snap.userId,
        },
        checkQuota: (stepIndex, runTokensUsed) =>
          store.checkInferenceQuota({
            stepIndex,
            runTokensUsed,
            maxStepsPerRun: maxSteps,
            maxTotalTokensPerRun: maxTokens,
          }),
        signal: abort.signal,
        maxSteps,
        onTextDelta: (delta) => {
          accumulated += delta;
          const now = Date.now();
          if (lastBroadcastAt === 0 || now - lastBroadcastAt >= 50) {
            lastBroadcastAt = now;
            wsHub.broadcast(userId, {
              type: "stream_delta",
              threadId,
              messageId: assistantMsgId,
              runId,
              text: accumulated,
              streaming: true,
              createdAtMs: msgCreatedAtMs,
            });
          }
        },
        onStepEvent: (ev) => {
          const nowMs = Date.now();
          if (ev.kind === "tool_start") {
            store.upsertTimelineItem(threadId, {
              id: `tool_${runId}_${ev.callId ?? nowMs}`,
              runId,
              kind: "tool_call",
              title: ev.toolName ?? "Tool",
              status: "running",
              summary: ev.summary,
              createdAtMs: nowMs,
              updatedAtMs: nowMs,
            });
          } else if (ev.kind === "tool_end") {
            store.upsertTimelineItem(threadId, {
              id: `tool_${runId}_${ev.callId ?? nowMs}`,
              runId,
              kind: "tool_call",
              title: ev.toolName ?? "Tool",
              status: ev.ok ? "completed" : "failed",
              summary: ev.summary,
              output: ev.output,
              createdAtMs: nowMs,
              updatedAtMs: nowMs,
            });
          } else if (ev.kind === "compacted") {
            store.upsertTimelineItem(threadId, {
              id: `compact_${runId}_${nowMs}`,
              runId,
              kind: "reasoning",
              title: "Context compacted",
              status: "completed",
              summary: ev.summary,
              createdAtMs: nowMs,
              updatedAtMs: nowMs,
            });
          }
        },
        onUsageStep: (usage) => {
          store.applyAgentEvent(threadId, runId, {
            type: "token_usage_updated",
            inputTokens: usage.inputTokens,
            cachedInputTokens: usage.cachedInputTokens,
            outputTokens: usage.outputTokens,
          });
          store.recordUsage({ workerRequests: 1, doRequests: 1 });
        },
      });

      if (activeRuns.get(threadId) === abort) {
        activeRuns.delete(threadId);
      }

      if (result.status === "completed") {
        const finalText = result.finalText || accumulated || "Done.";
        store.recordAssistantMessage({
          threadId,
          runId,
          messageId: assistantMsgId,
          text: finalText,
          streaming: false,
          inlineResourceIds:
            attachedIds.length > 0 ? Array.from(new Set(attachedIds)) : undefined,
        });

        const latestSnap = store.getThread(threadId);
        const hasOpenBlockingResource = Boolean(
          latestSnap?.resources.some(
            (r) => r.role === "blocking" && r.resolution !== "resolved",
          ),
        );
        store.completeRun({
          threadId,
          runId,
          status: "completed",
          awaitingUserFeedback: !hasOpenBlockingResource,
        });

        appendSandboxLog(
          LOCAL_SANDBOX_ID,
          `Workers AI (${model}) completed run ${runId} (${result.usage.inputTokens} in / ${result.usage.outputTokens} out tokens, ${result.stepsExecuted} step(s))`,
        );

        const queued = store.dequeueNextCommand(threadId);
        if (queued) {
          void executeWorkersAiRun(userId, threadId, queued.runId, queued.text);
        }
      } else if (result.status === "cancelled") {
        if (accumulated.trim().length > 0) {
          store.recordAssistantMessage({
            threadId,
            runId,
            messageId: assistantMsgId,
            text: `${accumulated}\n\n_(Run interrupted)_`,
            streaming: false,
          });
        }
        store.completeRun({
          threadId,
          runId,
          status: "cancelled",
          awaitingUserFeedback: true,
        });
      } else {
        store.applyAgentEvent(threadId, runId, {
          type: "provider_error",
          code: result.errorCode ?? "WORKERS_AI_ERROR",
          message: result.errorMessage ?? "Workers AI execution failed",
          kind: result.status === "quota_exceeded" ? "quota" : "provider_error",
          recoverable: true,
        });
        store.completeRun({
          threadId,
          runId,
          status: "failed",
          errorCode: result.errorCode,
          errorMessage: result.errorMessage,
        });
      }
    } catch (err) {
      if (activeRuns.get(threadId) === abort) {
        activeRuns.delete(threadId);
      }
      if (abort.signal.aborted) {
        store.completeRun({
          threadId,
          runId,
          status: "cancelled",
          awaitingUserFeedback: true,
        });
        return;
      }
      const message = redactSecrets(err instanceof Error ? err.message : String(err));
      store.applyAgentEvent(threadId, runId, {
        type: "provider_error",
        code: "WORKERS_AI_ERROR",
        message,
        kind: "provider_error",
        recoverable: true,
      });
      store.completeRun({
        threadId,
        runId,
        status: "failed",
        errorCode: "WORKERS_AI_ERROR",
        errorMessage: message,
      });
    }
  };

  /**
   * Authoritative mutation executor shared by BOTH HTTP `POST /api/sync/mutate` and
   * bidirectional WebSocket `/api/sync/ws` `{ type: "mutate" }` messages.
   */
  const executeMutationForUser = (params: {
    userId: string;
    mutationId: string;
    name: SyncMutationName;
    input: unknown;
    clientNowMs?: number;
  }) => {
    const store = getUser(params.userId);
    const out = store.executeClientMutation({
      actorUserId: params.userId,
      mutationId: params.mutationId,
      name: params.name,
      input: params.input,
      clientNowMs: params.clientNowMs,
    });

    if (!out.deduplicated) {
      if (params.name === "interruptRun") {
        const inp = params.input as { threadId?: string };
        if (inp.threadId) {
          activeRuns.get(inp.threadId)?.abort();
          activeRuns.delete(inp.threadId);
        }
      } else if (params.name === "resolveApproval") {
        const inp = params.input as {
          threadId?: string;
          approvalId?: string;
          decision?: "approved" | "denied";
        };
        if (inp.threadId && inp.approvalId && inp.decision) {
          const snap = store.getThread(inp.threadId);
          const resolved = snap?.approvals.find((a) => a.id === inp.approvalId);
          if (resolved) {
            store.recordAssistantMessage({
              threadId: inp.threadId,
              runId: resolved.runId,
              messageId: ids.next("msg"),
              text:
                inp.decision === "approved"
                  ? `Approved: \`${resolved.command ?? resolved.title}\` executed cleanly.`
                  : `Denied: \`${resolved.command ?? resolved.title}\` was not executed.`,
              streaming: false,
            });
            store.completeRun({
              threadId: inp.threadId,
              runId: resolved.runId,
              status: inp.decision === "approved" ? "completed" : "cancelled",
              awaitingUserFeedback: inp.decision === "denied",
            });
          }
        }
      } else if (params.name === "createThread" || params.name === "sendMessage") {
        const inp = params.input as {
          threadId?: string;
          initialMessage?: string;
          text?: string;
          attachments?: readonly MessageAttachment[];
        };
        const threadId =
          typeof out.result.threadId === "string" ? out.result.threadId : inp.threadId;
        const text = params.name === "createThread" ? inp.initialMessage : inp.text;

        if (
          out.result.action === "started_run" &&
          threadId &&
          typeof out.result.runId === "string"
        ) {
          void executeWorkersAiRun(
            params.userId,
            threadId,
            out.result.runId,
            text,
            inp.attachments,
          );
        } else if (threadId && text) {
          // Even when queued or steered, hydrate stateful resource mentions immediately.
          void hydrateStatefulMentions({
            userId: params.userId,
            threadId,
            text,
            attachments: inp.attachments,
          });
        }
      }
    }

    return out;
  };

  /**
   * Dispatches a signed GitHub webhook through the REAL `POST /webhooks/github` endpoint
   * with a real HMAC-SHA256 `X-Hub-Signature-256` header.
   */
  const dispatchSignedWebhook = async (params: {
    eventName: string;
    deliveryId: string;
    payload: Record<string, unknown>;
    kind?: LocalWebhookSimulationInput["kind"];
    targetUserId?: string;
  }): Promise<LocalWebhookSimulationResult> => {
    const rawBody = JSON.stringify(params.payload);
    const sig = await hmacSha256Hex(webhookSecret, rawBody);
    const webhookUrl = params.targetUserId
      ? await buildSignedWebhookCallbackUrl({
          appOrigin,
          clerkUserId: params.targetUserId,
          webhookSecret,
        })
      : `${appOrigin}/webhooks/github`;
    const res = await apiApp.fetch(
      new Request(webhookUrl, {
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

    return {
      ok: res.ok,
      kind: params.kind,
      eventName: params.eventName,
      deliveryId: params.deliveryId,
      deliveredThreads: Number(body.deliveredThreads ?? 0),
      deduplicated: Boolean(body.deduplicated),
      automatedThreadId: body.automatedThreadId,
      summary: `Dispatched signed ${params.eventName} webhook (${body.deliveredThreads ?? 0} thread(s) updated)`,
    };
  };

  const cp: StarlingControlPlane = {
    appOrigin,
    previewOrigin,
    workersAiModel,
    previewSigningSecret,
    githubWebhookSecret: webhookSecret,
    clerkPublishableKey,
    clerkSecretKey,
    allowLocalDevLogin: true,
    emulatorMode: true,

    async authenticateRequest(request) {
      if (clerkActive) {
        const verified = await authenticateClerkRequest(request, clerkConfig);
        if (!verified.authenticated) {
          return { authenticated: false, reason: verified.reason };
        }
        try {
          const identity = await resolveClerkUserIdentity(verified.userId, clerkConfig);
          return {
            authenticated: true,
            userId: identity.userId,
            authMode: "clerk",
            login: identity.login,
            name: identity.name,
            avatarUrl: identity.avatarUrl,
            githubConnected: identity.githubConnected,
            githubLogin: identity.githubLogin,
            approvedScopes: identity.approvedScopes,
            missingGitHubScopes: identity.missingScopes,
          };
        } catch {
          return {
            authenticated: true,
            userId: verified.userId,
            authMode: "clerk",
          };
        }
      }

      const local = await readLocalDevCookie(request, previewSigningSecret);
      if (local) {
        return {
          authenticated: true,
          userId: local.userId,
          authMode: "local_dev",
          login: local.login,
          githubConnected: true,
          githubLogin: MOCKINGBIRD_GITHUB_LOGIN,
          approvedScopes: REQUIRED_GITHUB_OAUTH_SCOPES,
          missingGitHubScopes: [],
        };
      }
      return { authenticated: false };
    },

    async ensureUser(params) {
      const store = getUser(params.userId);
      store.ensureProfile({
        ...params,
        githubConnected: clerkActive
          ? (params.githubConnected ?? false)
          : (params.githubConnected ?? true),
        githubLogin: clerkActive
          ? (params.githubLogin ?? null)
          : (params.githubLogin ?? MOCKINGBIRD_GITHUB_LOGIN),
      });
      await seedInitialDemoThreadsIfEmpty(params.userId);
      return store.getProfile(params.userId);
    },
    async getUserProfile(userId) {
      return getUser(userId).getProfile(userId);
    },
    async getUsage(userId) {
      return getUser(userId).getUsageReport();
    },

    // ---- Single SQLite-to-SQLite Sync Protocol ----
    async getSyncSnapshot(userId) {
      return getUser(userId).getSnapshot();
    },
    async pullSyncSince(userId, sinceRev) {
      return getUser(userId).pullSince(sinceRev);
    },
    async executeSyncMutation(params) {
      return executeMutationForUser(params);
    },

    // ---- Standalone Resource Browser-Tab Destination ----
    async getThread(userId, threadId) {
      return getUser(userId).getThread(threadId);
    },
    async readStandaloneResource(userId, threadId, resourceId) {
      const snap = getUser(userId).getThread(threadId);
      if (!snap) return null;
      const resource = snap.resources.find((r) => r.id === resourceId);
      if (!resource) return null;

      const dest = resolveResourceDestinationUrl(resource, threadId, "");
      if (!dest.startsWith("/resources/")) {
        return { kind: "redirect", url: dest };
      }

      if (resource.type === "sandbox") {
        const sandboxId = resource.metadata.sandboxId ?? LOCAL_SANDBOX_ID;
        const sbx = getSandbox(sandboxId, userId);
        const sbxSnap = sbx.getSnapshot(userId);
        const checkpoints = sbx.listCheckpoints(userId);
        const logs = sandboxLogs.get(sandboxId) ?? ["No sandbox log lines recorded yet."];
        const content = [
          `Sandbox ID: ${sandboxId}`,
          `Lifecycle State: ${sbxSnap.state}`,
          `Checkpoints: ${checkpoints.length}`,
          `Emulator Base URL: ${appOrigin}/emulator/`,
          `Emulator Dashboard: ${appOrigin}/emulator/dashboard/`,
          "",
          "--- Recent Logs ---",
          ...logs,
          ...(checkpoints.length > 0
            ? [
                "",
                "--- Verified Checkpoints ---",
                ...checkpoints.map(
                  (c) =>
                    `• ${c.id} (${new Date(c.createdAtMs).toISOString()}, ${c.sizeBytes ?? 0} bytes)`,
                ),
              ]
            : []),
        ].join("\n");
        return {
          kind: "page",
          title: resource.displayName,
          subtitle: `Sandbox (${sbxSnap.state}) · Thread ${threadId}`,
          content,
        };
      }

      if (resource.type === "artifact") {
        const key = resource.metadata.artifactKey ?? resource.displayName;
        const workspaceFile = readSafeWorkspaceFile(key);
        if (workspaceFile) {
          return {
            kind: "page",
            title: workspaceFile.path,
            subtitle: `Workspace File · Thread ${threadId}`,
            content: workspaceFile.content,
          };
        }
        return {
          kind: "page",
          title: resource.displayName,
          subtitle: `${resource.subtitle || "Artifact"} · Thread ${threadId}`,
          content: JSON.stringify(
            {
              id: resource.id,
              state: resource.state,
              metadata: resource.metadata,
              lastSyncedAt: new Date(resource.lastSyncedAtMs).toISOString(),
            },
            null,
            2,
          ),
        };
      }

      return {
        kind: "page",
        title: resource.displayName,
        subtitle: `${resource.subtitle || resource.type} · ${resource.state}`,
        content: JSON.stringify(
          {
            id: resource.id,
            type: resource.type,
            state: resource.state,
            resolution: resource.resolution,
            role: resource.role,
            metadata: resource.metadata,
            lastSyncedAt: new Date(resource.lastSyncedAtMs).toISOString(),
          },
          null,
          2,
        ),
      };
    },

    async controlEmulator(_userId, _threadId, action) {
      if (action.type === "reset") {
        await commerceFleet.control(
          new Request("http://fleet.test/__admin/fleet/namespaces/default/reset", {
            method: "POST",
          }),
        );
        await seedCommerceFleet(commerceFleet);
        appendSandboxLog(LOCAL_SANDBOX_ID, "Emulator fleet reset & re-seeded");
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
        const target = action.service === "s3" ? "aws" : action.service;
        const res = await commerceFleet.fetch(
          target,
          new Request(`http://${target}.mockingbird.test/__admin/faults`, {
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
      const store = getUser(userId);
      const sbx = getSandbox(sandboxId, userId);
      let snap;
      if (action === "wake") {
        const quota = store.checkAndRegisterSandboxStart(sandboxId, sandboxId);
        if (!quota.allowed) throw new Error(quota.message);
        snap = await sbx.ensureReady(userId);
      } else if (action === "sleep" || action === "checkpoint") {
        const res = await sbx.checkpointAndSleep(userId);
        store.recordSandboxStopped(sandboxId);
        snap = res.snapshot;
      } else {
        snap = sbx.getSnapshot(userId);
      }

      // Sync updated sandbox state to any threads referencing this sandbox
      const resId = canonicalResourceId({ type: "sandbox", sandboxId });
      const matchingThreads = store.findThreadsByResourceIds([resId]);
      const nowMs = Date.now();
      for (const tid of matchingThreads) {
        store.upsertResource(tid, {
          id: resId,
          type: "sandbox",
          displayName: `Sandbox ${sandboxId}`,
          subtitle:
            snap.state === "sleeping"
              ? "Checkpointed & sleeping ($0/hr)"
              : "Local cloud-compatible sandbox",
          state: snap.state,
          resolution: snap.state === "failed" ? "failed" : "resolved",
          role: "informational",
          source: "system",
          availableActions: [
            { kind: "open_external", label: "Open sandbox logs" },
            snap.state === "sleeping"
              ? { kind: "wake_sandbox", label: "Wake sandbox" }
              : { kind: "sleep_sandbox", label: "Checkpoint & sleep" },
          ],
          metadata: { sandboxId },
          lastSyncedAtMs: nowMs,
          staleAfterMs: null,
          version: nowMs,
        });
      }
      return snap;
    },

    async handleGitHubWebhook(params) {
      const ownerUserId = params.targetUserId ?? "local:developer";
      const store = getUser(ownerUserId);

      if (!store.recordWebhookDeliveryIfNew(params.deliveryId)) {
        return { deliveredThreads: 0, deduplicated: true };
      }

      let deliveredThreads = 0;
      const matched = store.findThreadsByResourceIds(params.effect.lookupResourceIds);
      for (const tid of matched) {
        const applied = store.applyWebhookEffect(tid, params.effect);
        if (applied.changed) deliveredThreads += 1;
      }

      let automatedThreadId: string | undefined;
      if (params.effect.automatedIssueCandidate) {
        const profile = store.getProfile(ownerUserId);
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
          const runId = `run_wh_${params.deliveryId}`;
          store.executeClientMutation({
            actorUserId: ownerUserId,
            mutationId: `wh_create_${params.deliveryId}`,
            name: "createThread",
            input: {
              threadId: tid,
              title: `${c.repoFullName}#${c.issueNumber}: ${c.title}`,
              initialMessage: `Investigate and resolve this issue:\n\n${c.untrustedPromptEnvelope}`,
              messageId: `msg_wh_${params.deliveryId}`,
              runId,
            },
          });
          store.upsertResource(tid, c.issueResource);
          void executeWorkersAiRun(ownerUserId, tid, runId);
          automatedThreadId = tid;
        }
      }

      return { deliveredThreads, deduplicated: false, automatedThreadId };
    },

    async listGitHubRepos(userId) {
      if (clerkActive) {
        const tokenRes = await getClerkGitHubOAuthToken(userId, clerkConfig, {
          requiredScopes: ["repo"],
        });
        if (!tokenRes.ok) {
          return { repos: [], authError: tokenRes.message };
        }
        try {
          const gh = new GitHubClient({
            token: tokenRes.token,
            baseUrl: process.env.GITHUB_API_URL,
          });
          return { repos: await gh.listRepositories(), authError: null };
        } catch (err) {
          const classified = classifyGitHubError(err);
          return {
            repos: [],
            authError: classified
              ? classified.message
              : err instanceof Error
                ? err.message
                : String(err),
          };
        }
      }
      const gh = createLocalGitHubClient();
      return { repos: await gh.listRepositories(), authError: null };
    },

    async proxyPreviewRequest(_sandboxId, _port, request) {
      const incomingUrl = new URL(request.url);
      const stripped = incomingUrl.pathname.replace(/^\/preview\/[^/]+\/\d+/, "") || "/";
      const forwardUrl = new URL(`${stripped}${incomingUrl.search}`, "http://lark.local");
      const headers = new Headers(request.headers);
      headers.delete("cookie");
      headers.delete("host");
      return commerceApp.fetch(
        new Request(forwardUrl, {
          method: request.method,
          headers,
          body:
            request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
        }),
      );
    },

    async simulateLocalWebhook(userId, input) {
      const gh = createLocalGitHubClient();

      let meta: {
        title?: string;
        headRef?: string;
        headSha?: string;
        baseRef?: string;
        htmlUrl?: string;
        authorLogin?: string;
      } = {};

      // Mutate real Emulated GitHub state before dispatching signed webhook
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
        const sha = input.sha ?? meta.headSha ?? activeLarkPr.headSha;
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
                  body: "Please verify tax rounding edge cases in Emulator checkout tests.",
                }),
              },
            ),
          );
          await reviewRes.text();
        }
      }

      const built = buildSimulatedGitHubWebhook(input, meta);
      return dispatchSignedWebhook({
        kind: input.kind,
        eventName: built.eventName,
        deliveryId: built.deliveryId,
        payload: built.payload,
        targetUserId: userId,
      });
    },

    async simulateRawWebhook(userId, input) {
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
        eventName: input.eventName,
        deliveryId,
        payload: input.payload,
        targetUserId: userId,
      });
    },
  };

  const apiApp = createStarlingApp(cp);

  /**
   * Serves the live Emulator Dashboard at `/emulator/dashboard/` (and compatibility alias
   * `/mockingbird-dashboard/`).
   */
  const handleEmulatorDashboard = async (
    req: IncomingMessage,
    res: ServerResponse,
    urlPath: string,
  ): Promise<boolean> => {
    if (urlPath === "/emulator/dashboard") {
      res.writeHead(302, { location: "/emulator/dashboard/" });
      res.end();
      return true;
    }
    if (urlPath === "/mockingbird-dashboard") {
      res.writeHead(302, { location: "/mockingbird-dashboard/" });
      res.end();
      return true;
    }

    let prefix: string | null = null;
    if (urlPath.startsWith("/emulator/dashboard/")) {
      prefix = "/emulator/dashboard";
    } else if (urlPath.startsWith("/mockingbird-dashboard/")) {
      prefix = "/mockingbird-dashboard";
    }
    if (!prefix) return false;

    const subpath = urlPath.slice(prefix.length) || "/";
    if (subpath === "/status.json") {
      const gh = createLocalGitHubClient();
      const [notifications, repos, larkPulls, larkIssues] = await Promise.all([
        emulatorDashboard.list().catch(() => []),
        gh.listRepositories().catch(() => []),
        gh.listPullRequests(MOCKINGBIRD_GITHUB_LOGIN, "lark-goods", "all").catch(() => []),
        gh.listIssues(MOCKINGBIRD_GITHUB_LOGIN, "lark-goods", "all").catch(() => []),
      ]);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify(
          {
            ok: true,
            stableEmulatorBaseUrl: `${appOrigin}/emulator/`,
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
            workersAi: {
              model: workersAiModel,
              mode: hasCloudflareWorkersAi ? "cloudflare-rest" : "local-simulator",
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
      (webReq) => emulatorDashboard.fetch(new Request(rewrittenUrl, webReq)),
      req,
      res,
      appOrigin,
    );
    return true;
  };

  /**
   * Stable service proxy routes under `/emulator/<service>/*`:
   * routes HTTP emulated services (`aws`/`s3`, `stripe`, `resend`, `github`) directly to
   * `commerceFleet.fetch(service, req)` / `githubRuntime.fetch(req)` and serves a clean
   * JSON status summary for `postgres` and `/emulator/`.
   */
  const handleEmulatorServiceProxy = async (
    req: IncomingMessage,
    res: ServerResponse,
    urlPath: string,
  ): Promise<boolean> => {
    if (urlPath === "/emulator" || urlPath === "/emulator/") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify(
          {
            ok: true,
            dashboardUrl: `${appOrigin}/emulator/dashboard/`,
            services: {
              postgres: `${appOrigin}/emulator/postgres/`,
              aws: `${appOrigin}/emulator/aws/`,
              stripe: `${appOrigin}/emulator/stripe/`,
              resend: `${appOrigin}/emulator/resend/`,
              github: `${appOrigin}/emulator/github/`,
            },
            fleet: commerceFleet.status(),
          },
          null,
          2,
        ),
      );
      return true;
    }

    const match = /^\/emulator\/([^/]+)(\/.*)?$/.exec(urlPath);
    if (!match) return false;
    const rawService = match[1]!.toLowerCase();
    if (rawService === "dashboard") return false;

    const subpath = match[2] || "/";
    const fullUrl = new URL(req.url ?? "/", appOrigin);

    if (rawService === "postgres") {
      const [products, orders] = await commerceFleet.run("postgres", (pg) => {
        const db = pg.value();
        return [
          db.query("SELECT COUNT(*)::int AS count FROM products"),
          db.query("SELECT COUNT(*)::int AS count FROM orders"),
        ];
      });
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify(
          {
            ok: true,
            service: "postgres",
            protocol: "postgres",
            database: "lark_goods",
            productsCount: Number(products[0]?.count ?? 0),
            ordersCount: Number(orders[0]?.count ?? 0),
            dashboardUrl: `${appOrigin}/emulator/dashboard/`,
          },
          null,
          2,
        ),
      );
      return true;
    }

    if (rawService === "github") {
      const targetUrl = new URL(`${subpath}${fullUrl.search}`, MOCKINGBIRD_GITHUB_BASE_URL);
      await handleHonoNodeRequest(
        (webReq) => githubRuntime.fetch(new Request(targetUrl, webReq)),
        req,
        res,
        appOrigin,
      );
      return true;
    }

    const fleetService = rawService === "s3" ? "aws" : rawService;
    if (fleetService === "aws" || fleetService === "stripe" || fleetService === "resend") {
      const targetUrl = new URL(
        `${subpath}${fullUrl.search}`,
        `http://${fleetService}.mockingbird.test`,
      );
      await handleHonoNodeRequest(
        (webReq) => commerceFleet.fetch(fleetService, new Request(targetUrl, webReq)),
        req,
        res,
        appOrigin,
      );
      return true;
    }

    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        error: `Unknown emulator service '${rawService}'`,
        available: ["postgres", "aws", "stripe", "resend", "github"],
        dashboardUrl: `${appOrigin}/emulator/dashboard/`,
      }),
    );
    return true;
  };

  // Support `--built` serving `dist/client` (or fallback `dist`) and dev Vite middleware otherwise.
  const distClientDir = resolve(process.cwd(), "dist/client");
  const distRootDir = resolve(process.cwd(), "dist");
  const builtDir = existsSync(join(distClientDir, "index.html")) ? distClientDir : distRootDir;
  const serveStaticDist = useBuiltAssets && existsSync(join(builtDir, "index.html"));
  let vite: ViteDevServer | null = null;

  // 1. Primary Starling IDE & Control-Plane Server (created BEFORE Vite so HMR shares mainServer)
  const mainServer = createServer(async (req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

    if (await handleEmulatorDashboard(req, res, urlPath)) {
      return;
    }

    if (await handleEmulatorServiceProxy(req, res, urlPath)) {
      return;
    }

    if (
      urlPath.startsWith("/api/") ||
      urlPath.startsWith("/auth/") ||
      urlPath.startsWith("/webhooks/") ||
      urlPath.startsWith("/resources/") ||
      urlPath.startsWith("/preview/") ||
      urlPath === "/healthz"
    ) {
      await handleHonoNodeRequest(apiApp.fetch, req, res, appOrigin);
      return;
    }

    if (vite) {
      vite.middlewares(req, res);
      return;
    }

    serveBuiltAsset(builtDir, urlPath, res);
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

  // Bidirectional `/api/sync/ws` upgrade handler
  mainServer.on("upgrade", async (req, socket, head) => {
    const proto = String(req.headers["sec-websocket-protocol"] ?? "");
    // Never interfere with Vite's HMR WebSocket upgrades on the shared HTTP server.
    if (vite && proto.includes("vite-hmr")) {
      return;
    }

    const url = new URL(req.url ?? "/", appOrigin);
    if (url.pathname !== "/api/sync/ws") {
      socket.destroy();
      return;
    }

    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, item);
      } else if (value !== undefined) {
        headers.set(key, value);
      }
    }
    const upgradeReq = new Request(`http://127.0.0.1:${port}${req.url ?? "/"}`, {
      method: req.method ?? "GET",
      headers,
    });
    const auth = await cp.authenticateRequest(upgradeReq);
    if (!auth.authenticated) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    const userId = auth.userId;
    wsHub.attach(userId, req, socket, head, async (rawText, send) => {
      if (rawText === "ping") {
        send({ type: "pong", timestampMs: Date.now() });
        return;
      }
      let parsed: {
        type?: string;
        sinceRev?: number;
        mutationId?: string;
        name?: SyncMutationName;
        input?: unknown;
        clientNowMs?: number;
      };
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return;
      }

      if (parsed.type === "pull") {
        const pulled = getUser(userId).pullSince(parsed.sinceRev ?? 0);
        if (pulled.mode === "snapshot") {
          send({ type: "snapshot", snapshot: pulled.snapshot });
        } else {
          for (const patch of pulled.patches) {
            send({ type: "patch", patch });
          }
        }
      } else if (parsed.type === "mutate" && parsed.mutationId && parsed.name) {
        try {
          const out = executeMutationForUser({
            userId,
            mutationId: parsed.mutationId,
            name: parsed.name,
            input: parsed.input,
            clientNowMs: parsed.clientNowMs,
          });
          if (out.deduplicated && out.patch) {
            send({ type: "patch", patch: out.patch });
          }
        } catch (err) {
          send({
            type: "mutation_rejected",
            mutationId: parsed.mutationId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    });
  });

  // 2. Isolated Application Preview Server (separate origin; rejects IDE cookies and verifies HMAC preview ticket)
  const previewServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", previewOrigin);
    const prefixed = /^\/preview\/([^/]+)\/(\d+)(\/.*)?$/.exec(url.pathname);
    const sandboxId = prefixed ? prefixed[1]! : LOCAL_SANDBOX_ID;
    const targetPort = prefixed ? Number(prefixed[2]!) : 3000;
    const subpath = prefixed ? prefixed[3] || "/" : url.pathname || "/";

    const ticket =
      url.searchParams.get("ticket") ??
      (typeof req.headers["x-starling-preview-ticket"] === "string"
        ? req.headers["x-starling-preview-ticket"]
        : "");

    const verified = await verifyPreviewTicket(
      ticket,
      previewSigningSecret,
      sandboxId,
      targetPort,
      Date.now(),
    );
    if (!verified.ok) {
      res.writeHead(401, { "content-type": "text/plain; charset=utf-8" });
      res.end(`Preview unauthorized: ${verified.reason}`);
      return;
    }

    const forwardPath = `${subpath}${url.search}`;
    const body =
      req.method === "GET" || req.method === "HEAD" ? undefined : await readNodeBody(req);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (k.toLowerCase() === "cookie" || k.toLowerCase() === "host") continue; // Never leak IDE cookies
      if (typeof v === "string") headers.set(k, v);
    }
    const webReq = new Request(`http://lark.local${forwardPath}`, {
      method: req.method,
      headers,
      body: body as unknown as BodyInit | undefined,
    });
    const webRes = await commerceApp.fetch(webReq);
    res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
    const ab = await webRes.arrayBuffer();
    res.end(Buffer.from(ab));
  });

  await new Promise<void>((r) => mainServer.listen(port, "127.0.0.1", r));
  await new Promise<void>((r) => previewServer.listen(previewPort, "127.0.0.1", r));

  console.log(`\n  Starling Localhost ready (${serveStaticDist ? "built assets" : "Vite HMR"})`);
  console.log(`  IDE:                ${appOrigin}`);
  console.log(`  Isolated Preview:   ${previewOrigin}`);
  console.log(
    `  Auth Mode:          ${clerkActive ? "Clerk (GitHub OAuth)" : "Localhost Dev Session + GitHub Emulator"}`,
  );
  console.log(`  Emulator Dashboard: ${appOrigin}/emulator/dashboard/`);
  console.log(`  Stable Emulator:    ${appOrigin}/emulator/ (postgres · aws · stripe · resend · github)`);
  console.log(
    `  Workers AI:         ${workersAiModel} (${hasCloudflareWorkersAi ? "Cloudflare REST" : "Local SSE Simulator"})`,
  );
  console.log(`  SQLite state:       ${stateDir}\n`);

  const shutdown = async () => {
    for (const ctrl of activeRuns.values()) {
      ctrl.abort();
    }
    activeRuns.clear();
    for (const timer of userAlarmTimers.values()) {
      clearTimeout(timer);
    }
    userAlarmTimers.clear();
    wsHub.closeAll();
    emulatorDashboard.close();
    mainServer.close();
    previewServer.close();
    await vite?.close();
    await commerceFleet.dispose();
    for (const db of userDbs.values()) {
      try {
        db.close();
      } catch {}
    }
    for (const db of sandboxDbs.values()) {
      try {
        db.close();
      } catch {}
    }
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
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

function serveBuiltAsset(distDir: string, urlPath: string, res: ServerResponse): void {
  const candidate = resolve(distDir, urlPath.replace(/^\/+/, ""));
  const isSafeChild = candidate === distDir || candidate.startsWith(`${distDir}${sep}`);
  const filePath =
    isSafeChild && existsSync(candidate) && statSync(candidate).isFile() && extname(candidate)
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
