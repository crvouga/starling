import { Hono, type Context } from "hono";
import { z } from "zod";
import { resolveResourceDestinationUrl } from "../domain/resources.ts";
import {
  AuthorizationError,
  constantTimeEqual,
  hmacSha256Hex,
  verifyCsrfOrigin,
  verifyGitHubWebhookSignature,
  verifyPreviewTicket,
} from "../domain/security.ts";
import {
  isClerkConfigured,
  verifySignedWebhookUserParam,
} from "../integrations/clerk/auth.ts";
import { parseGitHubWebhookEvent } from "../integrations/github/webhooks.ts";
import { MUTATION_REGISTRY, type SyncMutationName } from "../sync/mutations.ts";
import type {
  LocalWebhookSimulationInput,
  StarlingControlPlane,
} from "./control-plane.ts";

const LOCAL_DEV_COOKIE_NAME = "starling_local_dev";
const LOCAL_DEV_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

export interface LocalDevSessionPayload {
  readonly userId: string;
  readonly login: string;
  readonly expMs: number;
}

const SyncMutateSchema = z.object({
  mutationId: z.string().min(1).max(128),
  name: z.string().min(1).max(64),
  input: z.unknown(),
  clientNowMs: z.number().int().positive().optional(),
});

const EmulatorControlSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("reset") }),
  z.object({ type: z.literal("clock_advance"), value: z.union([z.string(), z.number()]) }),
  z.object({ type: z.literal("clock_freeze"), frozen: z.boolean() }),
  z.object({ type: z.literal("clock_set"), value: z.string().min(1) }),
  z.object({ type: z.literal("snapshot_export") }),
  z.object({
    type: z.literal("inject_fault"),
    service: z.string().min(1),
    status: z.number().int().min(400).max(599),
    path: z.string().optional(),
  }),
]);

const SimulateWebhookSchema = z.object({
  kind: z.enum([
    "pr_merged",
    "ci_passed",
    "ci_failed",
    "pr_review_requested",
    "issue_reopened",
  ]),
  owner: z.string().min(1).max(100),
  repo: z.string().min(1).max(100),
  number: z.number().int().positive(),
  sha: z.string().min(7).max(64).optional(),
  checkName: z.string().min(1).max(120).optional(),
});

const RawWebhookSimulationSchema = z.object({
  eventName: z.enum(["check_run", "pull_request", "pull_request_review", "issues", "release"]),
  payload: z.record(z.string(), z.unknown()),
});

export function createStarlingApp(cp: StarlingControlPlane) {
  const app = new Hono();
  const clerkActive = isClerkConfigured({
    secretKey: cp.clerkSecretKey,
    publishableKey: cp.clerkPublishableKey,
  });

  // Security headers on every control-plane response.
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "same-origin");
    if (!c.req.path.startsWith("/preview/")) {
      c.header("X-Frame-Options", "DENY");
    }
  });

  // CSRF check on state-changing API routes (webhooks use HMAC-SHA256 signatures).
  app.use("/api/*", async (c, next) => {
    const check = [cp.appOrigin, ...(cp.additionalOrigins ?? [])]
      .map((expectedOrigin) =>
        verifyCsrfOrigin({
          method: c.req.method,
          originHeader: c.req.header("origin") ?? null,
          secFetchSite: c.req.header("sec-fetch-site") ?? null,
          expectedOrigin,
        }),
      )
      .find((r) => r.ok) ?? verifyCsrfOrigin({
      method: c.req.method,
      originHeader: c.req.header("origin") ?? null,
      secFetchSite: c.req.header("sec-fetch-site") ?? null,
      expectedOrigin: cp.appOrigin,
    });
    if (!check.ok) {
      return c.json({ error: check.reason }, 403);
    }
    await next();
  });

  app.get("/healthz", (c) =>
    c.json({
      ok: true,
      service: "starling",
      origin: cp.appOrigin,
      previewOrigin: cp.previewOrigin,
      workersAiModel: cp.workersAiModel,
      authMode: clerkActive ? "clerk" : cp.allowLocalDevLogin ? "local_dev" : "unconfigured",
      timestamp: new Date().toISOString(),
    }),
  );

  // ---------- Localhost Dev Mode Session (Strictly Disabled When Clerk Is Active / In Prod) ----------

  const handleLocalLogin = async (c: Context) => {
    if (!cp.allowLocalDevLogin || clerkActive) {
      return c.json(
        { error: "Local development login is disabled; sign in with GitHub via Clerk" },
        403,
      );
    }
    const body = (await c.req.json().catch(() => ({}))) as { login?: string; name?: string };
    const login =
      (body.login ?? "developer").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "developer";
    const userId = `local:${login}`;
    const profile = await cp.ensureUser({
      userId,
      login,
      name: body.name ?? "Local Developer",
      githubConnected: true,
      githubLogin: login,
    });
    const cookie = await createLocalDevCookie(
      { userId: profile.userId, login: profile.login, expMs: Date.now() + LOCAL_DEV_TTL_MS },
      cp.previewSigningSecret,
      cp.appOrigin.startsWith("https://"),
    );
    c.header("Set-Cookie", cookie);
    return c.json({ ok: true, authenticated: true, profile });
  };

  app.post("/auth/local", handleLocalLogin);
  app.post("/auth/dev/login", handleLocalLogin);

  app.post("/auth/logout", (c) => {
    c.header(
      "Set-Cookie",
      `${LOCAL_DEV_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    );
    return c.json({ ok: true });
  });

  // ---------- Authenticated Bootstrap ----------

  app.get("/api/me", async (c) => {
    const authMode = clerkActive ? "clerk" : cp.allowLocalDevLogin ? "local_dev" : "unconfigured";
    const auth = await cp.authenticateRequest(c.req.raw);
    if (!auth.authenticated) {
      return c.json({
        authenticated: false,
        authError: auth.reason ?? null,
        workersAiModel: cp.workersAiModel,
        authMode,
        clerkPublishableKey: cp.clerkPublishableKey,
        allowLocalDevLogin: cp.allowLocalDevLogin && !clerkActive,
        emulatorMode: Boolean(cp.emulatorMode),
      });
    }

    const profile =
      auth.login !== undefined
        ? await cp.ensureUser({
            userId: auth.userId,
            login: auth.login,
            name: auth.name ?? null,
            avatarUrl: auth.avatarUrl ?? null,
            githubConnected: auth.githubConnected,
            githubLogin: auth.githubLogin ?? null,
          })
        : await cp.getUserProfile(auth.userId);

    return c.json({
      authenticated: true,
      profile,
      workersAiModel: cp.workersAiModel,
      authMode: auth.authMode,
      clerkPublishableKey: cp.clerkPublishableKey,
      allowLocalDevLogin: cp.allowLocalDevLogin && !clerkActive,
      emulatorMode: Boolean(cp.emulatorMode),
      githubOAuthScopes: auth.approvedScopes,
      missingGitHubScopes: auth.missingGitHubScopes,
      githubAuthError: auth.githubAuthError ?? null,
    });
  });

  // ---------- Single SQLite-to-SQLite Synchronization Protocol ----------

  app.get("/api/sync/snapshot", async (c) => {
    const auth = await cp.authenticateRequest(c.req.raw);
    if (!auth.authenticated) return c.json({ error: "Unauthorized" }, 401);
    return c.json(await cp.getSyncSnapshot(auth.userId));
  });

  app.get("/api/sync/pull", async (c) => {
    const auth = await cp.authenticateRequest(c.req.raw);
    if (!auth.authenticated) return c.json({ error: "Unauthorized" }, 401);
    const sinceRev = Number(c.req.query("sinceRev") ?? "0");
    return c.json(await cp.pullSyncSince(auth.userId, Number.isFinite(sinceRev) ? sinceRev : 0));
  });

  app.post("/api/sync/mutate", async (c) => {
    const auth = await cp.authenticateRequest(c.req.raw);
    if (!auth.authenticated) return c.json({ error: "Unauthorized" }, 401);
    const parsed = SyncMutateSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    if (!(parsed.data.name in MUTATION_REGISTRY)) {
      return c.json({ error: `Unknown mutation '${parsed.data.name}'` }, 400);
    }
    try {
      const out = await cp.executeSyncMutation({
        userId: auth.userId,
        mutationId: parsed.data.mutationId,
        name: parsed.data.name as SyncMutationName,
        input: parsed.data.input,
        clientNowMs: parsed.data.clientNowMs,
      });
      return c.json(out);
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.get("/api/sync/ws", async (c) => {
    const auth = await cp.authenticateRequest(c.req.raw);
    if (!auth.authenticated) return c.json({ error: "Unauthorized" }, 401);
    if (!cp.connectSyncWebSocket) {
      return c.json({ error: "Sync WebSocket transport unavailable" }, 501);
    }
    return cp.connectSyncWebSocket(auth.userId, c.req.raw);
  });

  // ---------- Standalone Resource Browser-Tab Destination ----------

  app.get("/resources/:threadId/:resourceId", async (c) => {
    const auth = await cp.authenticateRequest(c.req.raw);
    if (!auth.authenticated) return c.text("Sign in required to open this resource", 401);
    const threadId = c.req.param("threadId");
    const resourceId = decodeURIComponent(c.req.param("resourceId"));
    try {
      if (cp.readStandaloneResource) {
        const resolved = await cp.readStandaloneResource(auth.userId, threadId, resourceId);
        if (!resolved) return c.text("Resource not found", 404);
        if (resolved.kind === "redirect") return c.redirect(resolved.url, 302);
        return c.html(
          renderStandaloneResourceHtml({
            title: resolved.title,
            subtitle: resolved.subtitle,
            content: resolved.content,
          }),
          200,
          { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'" },
        );
      }

      const snap = await cp.getThread(auth.userId, threadId);
      if (!snap) return c.text("Thread not found", 404);
      const resource = snap.resources.find((r) => r.id === resourceId);
      if (!resource) return c.text("Resource not found", 404);
      const dest = resolveResourceDestinationUrl(resource, threadId, "");
      if (!dest.startsWith("/resources/")) {
        return c.redirect(dest, 302);
      }
      const details = [
        `Resource ID: ${resource.id}`,
        `Type: ${resource.type}`,
        `State: ${resource.state} (${resource.resolution})`,
        `Role: ${resource.role}`,
        `Synced: ${new Date(resource.lastSyncedAtMs).toISOString()}`,
        "",
        "Metadata:",
        JSON.stringify(resource.metadata, null, 2),
      ].join("\n");
      return c.html(
        renderStandaloneResourceHtml({
          title: resource.displayName,
          subtitle: resource.subtitle,
          content: details,
        }),
        200,
        { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'" },
      );
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  // ---------- Usage, External Discovery & Privileged Controls ----------

  app.get("/api/usage", async (c) => {
    const auth = await cp.authenticateRequest(c.req.raw);
    if (!auth.authenticated) return c.json({ error: "Unauthorized" }, 401);
    return c.json(await cp.getUsage(auth.userId));
  });

  app.get("/api/github/repos", async (c) => {
    const auth = await cp.authenticateRequest(c.req.raw);
    if (!auth.authenticated) return c.json({ error: "Unauthorized" }, 401);
    return c.json(await cp.listGitHubRepos(auth.userId));
  });

  app.post("/api/threads/:id/emulator", async (c) => {
    const auth = await cp.authenticateRequest(c.req.raw);
    if (!auth.authenticated) return c.json({ error: "Unauthorized" }, 401);
    const parsed = EmulatorControlSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    try {
      return c.json(await cp.controlEmulator(auth.userId, c.req.param("id"), parsed.data));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.post("/api/sandboxes/:id/:action", async (c) => {
    const auth = await cp.authenticateRequest(c.req.raw);
    if (!auth.authenticated) return c.json({ error: "Unauthorized" }, 401);
    const action = c.req.param("action");
    if (action !== "wake" && action !== "sleep" && action !== "checkpoint" && action !== "status") {
      return c.json({ error: "Invalid sandbox action" }, 400);
    }
    try {
      const sandbox = await cp.controlSandbox(auth.userId, c.req.param("id"), action);
      return c.json({ sandbox });
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  // ---------- Localhost Emulator Testing Endpoints ----------

  const handleLocalWebhookSimulation = async (c: Context) => {
    if (!cp.allowLocalDevLogin) {
      return c.json({ error: "Local webhook simulation is disabled in production" }, 403);
    }
    const auth = await cp.authenticateRequest(c.req.raw);
    if (!auth.authenticated) return c.json({ error: "Unauthorized" }, 401);
    const body = await c.req.json().catch(() => null);
    const parsedSimple = SimulateWebhookSchema.safeParse(body);
    if (parsedSimple.success) {
      if (!cp.simulateLocalWebhook) {
        return c.json({ error: "Webhook simulator unavailable" }, 501);
      }
      return c.json(await cp.simulateLocalWebhook(auth.userId, parsedSimple.data));
    }
    const parsedRaw = RawWebhookSimulationSchema.safeParse(body);
    if (parsedRaw.success) {
      if (!cp.simulateRawWebhook) {
        return c.json({ error: "Raw webhook simulator unavailable" }, 501);
      }
      return c.json(await cp.simulateRawWebhook(auth.userId, parsedRaw.data));
    }
    return c.json({ error: parsedSimple.error.flatten() }, 400);
  };

  app.post("/api/dev/simulate-webhook", handleLocalWebhookSimulation);
  app.post("/api/emulator/webhook", handleLocalWebhookSimulation);

  // ---------- Verified GitHub Webhooks ----------

  app.post("/webhooks/github", async (c) => {
    const rawBody = await c.req.text();
    const signature = c.req.header("x-hub-signature-256") ?? null;
    const deliveryId = c.req.header("x-github-delivery") ?? "";
    const eventName = c.req.header("x-github-event") ?? "";

    if (!deliveryId || !eventName) {
      return c.json({ error: "Missing required GitHub webhook headers" }, 400);
    }

    const valid = await verifyGitHubWebhookSignature({
      secret: cp.githubWebhookSecret,
      rawBody,
      signatureHeader: signature,
    });
    if (!valid) {
      return c.json({ error: "Invalid webhook signature" }, 401);
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Malformed JSON webhook body" }, 400);
    }

    const effect = parseGitHubWebhookEvent({
      eventName,
      deliveryId,
      payload,
      receivedAtMs: Date.now(),
    });
    if (!effect) {
      return c.json({ ignored: true, eventName });
    }

    const targetUserId = await verifySignedWebhookUserParam({
      requestUrl: c.req.url,
      webhookSecret: cp.githubWebhookSecret,
    });

    const result = await cp.handleGitHubWebhook({
      deliveryId,
      eventName,
      effect,
      rawPayload: payload,
      targetUserId,
    });
    return c.json({ ok: true, ...result });
  });

  // ---------- Isolated-Origin Preview Proxy ----------

  app.all("/preview/:sandboxId/:port/*", async (c) => {
    const sandboxId = c.req.param("sandboxId");
    const port = Number(c.req.param("port"));
    const ticket = c.req.query("ticket") ?? c.req.header("x-starling-preview-ticket") ?? "";
    const verified = await verifyPreviewTicket(
      ticket,
      cp.previewSigningSecret,
      sandboxId,
      port,
      Date.now(),
    );
    if (!verified.ok) {
      return c.json({ error: verified.reason }, 401);
    }
    if (!cp.proxyPreviewRequest) {
      return c.json({ error: "Preview proxy unavailable" }, 503);
    }
    return cp.proxyPreviewRequest(sandboxId, port, c.req.raw);
  });

  return app;
}

/**
 * Signed localhost-only dev cookie used EXCLUSIVELY when `ALLOW_LOCAL_DEV_LOGIN=true`
 * and Clerk keys are absent during local emulator development or E2E testing.
 */
export async function createLocalDevCookie(
  payload: LocalDevSessionPayload,
  secret: string,
  secure: boolean,
): Promise<string> {
  const encoded = btoa(JSON.stringify(payload))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const sig = await hmacSha256Hex(secret, `local_dev:${encoded}`);
  const value = `${encoded}.${sig}`;
  const flags = [
    `${LOCAL_DEV_COOKIE_NAME}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(LOCAL_DEV_TTL_MS / 1000)}`,
    ...(secure ? ["Secure"] : []),
  ];
  return flags.join("; ");
}

export async function readLocalDevCookie(
  request: Request,
  secret: string,
): Promise<LocalDevSessionPayload | null> {
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) return null;
  const cookies = cookieHeader.split(";").map((part) => part.trim());
  const match = cookies.find((c) => c.startsWith(`${LOCAL_DEV_COOKIE_NAME}=`));
  if (!match) return null;
  const token = match.slice(`${LOCAL_DEV_COOKIE_NAME}=`.length);
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts as [string, string];
  const expectedSig = await hmacSha256Hex(secret, `local_dev:${encoded}`);
  const enc = new TextEncoder();
  if (!constantTimeEqual(enc.encode(providedSig), enc.encode(expectedSig))) return null;
  try {
    const padded = encoded
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(encoded.length / 4) * 4, "=");
    const payload = JSON.parse(atob(padded)) as LocalDevSessionPayload;
    if (payload.expMs <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function mapDomainError(
  c: { json: (body: unknown, status?: any) => Response },
  err: unknown,
): Response {
  if (err instanceof AuthorizationError) {
    return c.json({ error: err.message }, 403);
  }
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes("not found") || message.includes("does not exist")) {
    return c.json({ error: message }, 404);
  }
  if (
    message.includes("requires explicitly acknowledging") ||
    message.includes("ACTIVE_AGENT_RUNNING")
  ) {
    return c.json({ error: message }, 409);
  }
  return c.json({ error: message }, 500);
}

function randomToken(bytesCount: number): string {
  const bytes = new Uint8Array(bytesCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function buildSimulatedGitHubWebhook(
  input: LocalWebhookSimulationInput,
  meta?: {
    readonly title?: string;
    readonly headRef?: string;
    readonly headSha?: string;
    readonly baseRef?: string;
    readonly htmlUrl?: string;
    readonly authorLogin?: string;
  },
): {
  readonly eventName: "pull_request" | "check_run" | "pull_request_review" | "issues";
  readonly deliveryId: string;
  readonly payload: Record<string, unknown>;
} {
  const nowIso = new Date().toISOString();
  const deliveryId = `dev_${input.kind}_${Date.now()}_${randomToken(4)}`;
  const repository = {
    name: input.repo,
    full_name: `${input.owner}/${input.repo}`,
    owner: { login: input.owner },
  };
  const sha = input.sha ?? meta?.headSha ?? "2222222222222222222222222222222222222222";
  const headRef = meta?.headRef ?? "fix/checkout-tax";
  const baseRef = meta?.baseRef ?? "main";

  switch (input.kind) {
    case "pr_merged":
      return {
        eventName: "pull_request",
        deliveryId,
        payload: {
          action: "closed",
          repository,
          pull_request: {
            number: input.number,
            title: meta?.title ?? `PR #${input.number}`,
            state: "closed",
            merged: true,
            draft: false,
            updated_at: nowIso,
            html_url:
              meta?.htmlUrl ?? `https://github.com/${input.owner}/${input.repo}/pull/${input.number}`,
            head: { ref: headRef, sha },
            base: { ref: baseRef },
          },
        },
      };

    case "ci_passed":
    case "ci_failed":
      return {
        eventName: "check_run",
        deliveryId,
        payload: {
          action: "completed",
          repository,
          check_run: {
            id: Math.floor(Date.now() % 1_000_000),
            name: input.checkName ?? "ci/vitest",
            head_sha: sha,
            status: "completed",
            conclusion: input.kind === "ci_passed" ? "success" : "failure",
            completed_at: nowIso,
            html_url: `https://github.com/${input.owner}/${input.repo}/runs/${Math.floor(Date.now() % 1_000_000)}`,
            pull_requests: [{ number: input.number }],
          },
        },
      };

    case "pr_review_requested":
      return {
        eventName: "pull_request_review",
        deliveryId,
        payload: {
          action: "submitted",
          repository,
          review: {
            state: "changes_requested",
            submitted_at: nowIso,
            user: { login: meta?.authorLogin ?? "octocat" },
          },
          pull_request: {
            number: input.number,
            title: meta?.title ?? `PR #${input.number}`,
            state: "open",
            merged: false,
            draft: false,
            updated_at: nowIso,
            html_url:
              meta?.htmlUrl ?? `https://github.com/${input.owner}/${input.repo}/pull/${input.number}`,
            head: { ref: headRef, sha },
            base: { ref: baseRef },
          },
        },
      };

    case "issue_reopened":
      return {
        eventName: "issues",
        deliveryId,
        payload: {
          action: "reopened",
          repository,
          issue: {
            number: input.number,
            title: meta?.title ?? `Issue #${input.number}`,
            state: "open",
            state_reason: "reopened",
            updated_at: nowIso,
            html_url:
              meta?.htmlUrl ??
              `https://github.com/${input.owner}/${input.repo}/issues/${input.number}`,
            user: { login: meta?.authorLogin ?? input.owner },
            labels: [{ name: "bug" }],
          },
        },
      };
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderStandaloneResourceHtml(params: {
  title: string;
  subtitle: string;
  content: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(params.title)} · Starling</title>
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; line-height: 1.5; background: Canvas; color: CanvasText; }
    header { padding: 14px 20px; border-bottom: 1px solid color-mix(in srgb, CanvasText 14%, transparent); display: flex; flex-direction: column; gap: 2px; }
    h1 { margin: 0; font-size: 15px; font-weight: 600; }
    p { margin: 0; font-size: 12px; opacity: 0.7; }
    main { padding: 20px; max-width: 960px; }
    pre { margin: 0; padding: 14px 16px; border-radius: 10px; border: 1px solid color-mix(in srgb, CanvasText 14%, transparent); overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; white-space: pre-wrap; word-break: break-word; }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(params.title)}</h1>
    <p>${escapeHtml(params.subtitle)}</p>
  </header>
  <main><pre>${escapeHtml(params.content)}</pre></main>
</body>
</html>`;
}
