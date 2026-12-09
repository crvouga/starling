import { Hono } from "hono";
import { z } from "zod";
import {
  AuthorizationError,
  constantTimeEqual,
  hmacSha256Hex,
  verifyCsrfOrigin,
  verifyGitHubWebhookSignature,
  verifyPreviewTicket,
} from "../domain/security.ts";
import { parseGitHubWebhookEvent } from "../integrations/github/webhooks.ts";
import {
  buildSiwcAuthorizationUrl,
  createSiwcTransaction,
  exchangeSiwcCode,
} from "../integrations/openai/siwc.ts";
import type {
  LocalWebhookSimulationInput,
  StarlingControlPlane,
} from "./control-plane.ts";

const SESSION_COOKIE_NAME = "starling_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

interface SessionPayload {
  readonly userId: string;
  readonly login: string;
  readonly expMs: number;
}

const CreateThreadSchema = z.object({
  title: z.string().max(120).optional(),
  initialMessage: z.string().max(50_000).optional(),
  commandId: z.string().min(1).max(128).optional(),
  model: z.string().min(1).max(128).optional(),
  effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
  attachments: z
    .array(
      z.object({
        kind: z.enum(["github_repo", "github_pr", "github_issue", "image", "file"]),
        label: z.string().min(1).max(200),
        resourceId: z.string().optional(),
        url: z.string().optional(),
        artifactKey: z.string().optional(),
        mimeType: z.string().optional(),
      }),
    )
    .optional(),
});

const SubmitMessageSchema = z.object({
  commandId: z.string().min(1).max(128).optional(),
  text: z.string().min(1).max(50_000),
  model: z.string().min(1).max(128).optional(),
  effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
  mode: z.enum(["send", "queue", "steer"]).optional(),
  attachments: CreateThreadSchema.shape.attachments,
});

const SnoozeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("until_time"),
    wakeAtMs: z.number().int().positive(),
    reason: z.string().max(200).optional(),
  }),
  z.object({
    kind: z.literal("until_event"),
    eventTypes: z
      .array(
        z.enum([
          "ci_completed",
          "ci_failed",
          "pr_reviewed",
          "pr_merged",
          "agent_completed",
          "approval_requested",
          "resource_reopened",
          "any_resource_change",
        ]),
      )
      .min(1),
    resourceId: z.string().optional(),
    reason: z.string().max(200).optional(),
  }),
]);

const SettleSchema = z.object({
  acknowledgedObligations: z.array(z.string()),
  note: z.string().max(500).optional(),
});

const ApprovalSchema = z.object({
  decision: z.enum(["approved", "denied"]),
});

const UpdatePreferencesSchema = z.object({
  theme: z.enum(["system", "light", "dark"]).optional(),
  defaultModel: z.string().min(1).max(128).optional(),
  defaultEffort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
  inactivityTimeoutMs: z.number().int().min(60_000).max(24 * 60 * 60 * 1_000).optional(),
  maxConcurrentSandboxes: z.number().int().min(1).max(10).optional(),
  monthlyBudgetUsd: z.number().min(1).max(1000).optional(),
  issueAutomationRepos: z.array(z.string().max(140)).max(20).optional(),
  issueAutomationTrustedActors: z.array(z.string().max(80)).max(50).optional(),
});

const ApiKeySchema = z.object({
  apiKey: z.string().min(10).max(512),
});

const MockingbirdControlSchema = z.discriminatedUnion("type", [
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
  owner: z.string().min(1).max(120),
  repo: z.string().min(1).max(120),
  number: z.number().int().positive(),
  sha: z.string().min(1).max(64).optional(),
  checkName: z.string().min(1).max(120).optional(),
});

const RawEmulatorWebhookSchema = z.object({
  eventName: z.enum(["check_run", "pull_request", "pull_request_review", "issues", "release"]),
  payload: z.record(z.string(), z.unknown()),
});

export function createStarlingApp(cp: StarlingControlPlane) {
  const app = new Hono();

  // Security headers on every control-plane response.
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "same-origin");
    if (!c.req.path.startsWith("/preview/")) {
      c.header("X-Frame-Options", "DENY");
    }
  });

  // CSRF check on state-changing API & Auth routes (excludes webhooks which use HMAC signatures).
  app.use("/api/*", async (c, next) => {
    const check = verifyCsrfOrigin({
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
      timestamp: new Date().toISOString(),
    }),
  );

  // ---------- Authentication ----------

  app.post("/auth/local", async (c) => {
    if (!cp.allowLocalDevLogin) {
      return c.json({ error: "Local development login is disabled in production" }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as { login?: string; name?: string };
    const login = (body.login ?? "developer").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "developer";
    const userId = `local:${login}`;
    const profile = await cp.ensureUser({
      userId,
      login,
      name: body.name ?? "Local Developer",
    });
    const cookie = await createSessionCookie(
      { userId: profile.userId, login: profile.login, expMs: Date.now() + SESSION_TTL_MS },
      cp.sessionSecret,
      cp.appOrigin.startsWith("https://"),
    );
    c.header("Set-Cookie", cookie);
    return c.json({ authenticated: true, profile });
  });

  app.get("/auth/github/start", async (c) => {
    if (!cp.githubClientId) {
      return c.json(
        {
          error:
            "GitHub OAuth / App credentials (GITHUB_CLIENT_ID) are not configured on this deployment.",
        },
        503,
      );
    }
    const session = await readSession(c.req.raw, cp.sessionSecret);
    const state = randomToken(24);
    const txOwner = session?.userId ?? `anon:${state}`;
    await cp.saveOAuthTx(txOwner, state, "github", { redirectAfter: "/" }, Date.now() + 600_000);
    const authUrl = new URL("https://github.com/login/oauth/authorize");
    authUrl.searchParams.set("client_id", cp.githubClientId);
    authUrl.searchParams.set("redirect_uri", `${cp.appOrigin}/auth/github/callback`);
    authUrl.searchParams.set("scope", "read:user repo");
    authUrl.searchParams.set("state", `${txOwner}|${state}`);
    return c.redirect(authUrl.toString(), 302);
  });

  app.get("/auth/github/callback", async (c) => {
    const code = c.req.query("code");
    const rawState = c.req.query("state") ?? "";
    if (!code || !rawState.includes("|") || !cp.githubClientId || !cp.githubClientSecret) {
      return c.json({ error: "Invalid GitHub OAuth callback" }, 400);
    }
    const [txOwner, state] = rawState.split("|", 2) as [string, string];
    const tx = await cp.consumeOAuthTx(txOwner, state, "github");
    if (!tx) return c.json({ error: "Expired or invalid OAuth state" }, 400);

    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({
        client_id: cp.githubClientId,
        client_secret: cp.githubClientSecret,
        code,
      }),
    });
    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson.access_token) {
      return c.json({ error: "GitHub token exchange failed" }, 502);
    }

    const userRes = await fetch("https://api.github.com/user", {
      headers: {
        authorization: `Bearer ${tokenJson.access_token}`,
        "user-agent": "starling-ide/1.0",
      },
    });
    const ghUser = (await userRes.json()) as {
      id: number;
      login: string;
      name?: string;
      avatar_url?: string;
    };
    const userId = `gh:${ghUser.id}`;
    await cp.ensureUser({
      userId,
      login: ghUser.login,
      name: ghUser.name ?? null,
      avatarUrl: ghUser.avatar_url ?? null,
    });
    await cp.updateUserCredentials(userId, {
      githubToken: tokenJson.access_token,
      githubLogin: ghUser.login,
    });

    const cookie = await createSessionCookie(
      { userId, login: ghUser.login, expMs: Date.now() + SESSION_TTL_MS },
      cp.sessionSecret,
      cp.appOrigin.startsWith("https://"),
    );
    c.header("Set-Cookie", cookie);
    return c.redirect("/", 302);
  });

  app.get("/auth/openai/start", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Sign in required" }, 401);
    if (!cp.openaiSiwcStatus.enabled || !cp.openaiSiwcClientId) {
      return c.json(
        {
          error: cp.openaiSiwcStatus.blocker,
          partnerApplicationUrl: cp.openaiSiwcStatus.partnerApplicationUrl,
        },
        501,
      );
    }
    const redirectUri = `${cp.appOrigin}/auth/openai/callback`;
    const tx = await createSiwcTransaction(redirectUri, Date.now());
    await cp.saveOAuthTx(
      session.userId,
      tx.state,
      "openai_siwc",
      { codeVerifier: tx.codeVerifier, nonce: tx.nonce, redirectUri },
      tx.expiresAtMs,
    );
    const url = buildSiwcAuthorizationUrl(
      {
        issuer: cp.openaiSiwcIssuer,
        clientId: cp.openaiSiwcClientId,
        clientSecret: cp.openaiSiwcClientSecret,
        redirectUri,
      },
      tx,
    );
    return c.redirect(url, 302);
  });

  app.get("/auth/openai/callback", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Sign in required" }, 401);
    const code = c.req.query("code");
    const state = c.req.query("state");
    if (!code || !state || !cp.openaiSiwcClientId) {
      return c.json({ error: "Invalid OpenAI SIWC callback" }, 400);
    }
    const tx = await cp.consumeOAuthTx(session.userId, state, "openai_siwc");
    if (!tx) return c.json({ error: "Invalid or expired SIWC transaction" }, 400);

    const tokens = await exchangeSiwcCode({
      config: {
        issuer: cp.openaiSiwcIssuer,
        clientId: cp.openaiSiwcClientId,
        clientSecret: cp.openaiSiwcClientSecret,
        redirectUri: String(tx.redirectUri),
      },
      code,
      codeVerifier: String(tx.codeVerifier),
    });

    await cp.updateUserCredentials(session.userId, {
      openaiSiwcAccessToken: tokens.access_token,
      openaiSiwcRefreshToken: tokens.refresh_token ?? null,
      openaiSiwcExpiresAtMs: Date.now() + tokens.expires_in * 1000,
      openaiSiwcPlanType: "chatgpt_plan",
    });
    return c.redirect("/?connected=openai", 302);
  });

  app.post("/auth/logout", (c) => {
    c.header(
      "Set-Cookie",
      `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    );
    return c.json({ ok: true });
  });

  // ---------- Session / Settings / Provider Connections ----------

  app.get("/api/me", async (c) => {
    const session = await readSession(c.req.raw, cp.sessionSecret);
    if (!session) {
      return c.json({
        authenticated: false,
        allowLocalDevLogin: cp.allowLocalDevLogin,
        emulatorMode: Boolean(cp.emulatorMode),
        githubOAuthConfigured: Boolean(cp.githubClientId),
        openaiSiwc: cp.openaiSiwcStatus,
      });
    }
    const profile = await cp.getUserProfile(session.userId);
    return c.json({
      authenticated: true,
      profile,
      allowLocalDevLogin: cp.allowLocalDevLogin,
      emulatorMode: Boolean(cp.emulatorMode),
      githubOAuthConfigured: Boolean(cp.githubClientId),
      openaiSiwc: cp.openaiSiwcStatus,
    });
  });

  app.patch("/api/settings", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const parsed = UpdatePreferencesSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const profile = await cp.updatePreferences(session.userId, parsed.data);
    return c.json({ profile });
  });

  app.post("/api/providers/openai/api-key", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const parsed = ApiKeySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "API key must be at least 10 characters" }, 400);
    await cp.updateUserCredentials(session.userId, { openaiApiKey: parsed.data.apiKey.trim() });
    const profile = await cp.getUserProfile(session.userId);
    return c.json({ profile });
  });

  app.delete("/api/providers/openai", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    await cp.updateUserCredentials(session.userId, {
      openaiApiKey: null,
      openaiSiwcAccessToken: null,
      openaiSiwcRefreshToken: null,
    });
    const profile = await cp.getUserProfile(session.userId);
    return c.json({ profile });
  });

  app.get("/api/usage", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    return c.json(await cp.getUsage(session.userId));
  });

  // ---------- Threads (flat 4-section workflow API) ----------

  app.get("/api/threads", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const search = c.req.query("q") ?? undefined;
    return c.json(await cp.listThreads(session.userId, search));
  });

  app.post("/api/threads", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const parsed = CreateThreadSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const thread = await cp.createThread({
      userId: session.userId,
      ...parsed.data,
    });
    return c.json({ thread }, 201);
  });

  app.get("/api/threads/:id", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    try {
      const thread = await cp.getThread(session.userId, c.req.param("id"));
      return c.json({ thread });
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.get("/api/threads/:id/ws", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    if (!cp.connectThreadWebSocket) {
      return c.json({ error: "WebSocket transport not configured" }, 501);
    }
    return cp.connectThreadWebSocket(session.userId, c.req.param("id"), c.req.raw);
  });

  app.post("/api/threads/:id/messages", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const parsed = SubmitMessageSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    try {
      const result = await cp.submitMessage({
        userId: session.userId,
        threadId: c.req.param("id"),
        commandId: parsed.data.commandId ?? randomToken(16),
        text: parsed.data.text,
        model: parsed.data.model,
        effort: parsed.data.effort,
        attachments: parsed.data.attachments,
        mode: parsed.data.mode,
      });
      return c.json(result);
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.post("/api/threads/:id/interrupt", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    try {
      const thread = await cp.interruptThread(session.userId, c.req.param("id"));
      return c.json({ thread });
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.post("/api/threads/:id/approvals/:approvalId", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const parsed = ApprovalSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    try {
      const thread = await cp.resolveApproval({
        userId: session.userId,
        threadId: c.req.param("id"),
        approvalId: c.req.param("approvalId"),
        decision: parsed.data.decision,
      });
      return c.json({ thread });
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.post("/api/threads/:id/snooze", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const parsed = SnoozeSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    try {
      const rule = { ...parsed.data, createdAtMs: Date.now() };
      const thread = await cp.snoozeThread(session.userId, c.req.param("id"), rule);
      return c.json({ thread });
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.delete("/api/threads/:id/snooze", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    try {
      const thread = await cp.unsnoozeThread(session.userId, c.req.param("id"));
      return c.json({ thread });
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.post("/api/threads/:id/settle", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const parsed = SettleSchema.safeParse(await c.req.json().catch(() => ({ acknowledgedObligations: [] })));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    try {
      const thread = await cp.settleThread({
        userId: session.userId,
        threadId: c.req.param("id"),
        acknowledgedObligations: parsed.data.acknowledgedObligations,
        note: parsed.data.note,
      });
      return c.json({ thread });
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.post("/api/threads/:id/reactivate", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    try {
      const thread = await cp.reactivateThread(session.userId, c.req.param("id"));
      return c.json({ thread });
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.patch("/api/threads/:id/resources/:resourceId/role", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as { role?: string };
    if (body.role !== "blocking" && body.role !== "informational") {
      return c.json({ error: "role must be 'blocking' or 'informational'" }, 400);
    }
    try {
      const thread = await cp.setResourceRole(
        session.userId,
        c.req.param("id"),
        decodeURIComponent(c.req.param("resourceId")),
        body.role,
      );
      return c.json({ thread });
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  // Contextual resource inspection endpoint (called lazily on demand).
  app.get("/api/threads/:id/inspect/:surface", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    try {
      const inspection = await cp.inspectThreadSurface(
        session.userId,
        c.req.param("id"),
        c.req.param("surface"),
      );
      return c.json(inspection);
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.post("/api/threads/:id/mockingbird", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const parsed = MockingbirdControlSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    try {
      return c.json(await cp.controlMockingbird(session.userId, c.req.param("id"), parsed.data));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.post("/api/sandboxes/:id/:action", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const action = c.req.param("action");
    if (action !== "wake" && action !== "sleep" && action !== "checkpoint" && action !== "status") {
      return c.json({ error: "Invalid sandbox action" }, 400);
    }
    try {
      const sandbox = await cp.controlSandbox(session.userId, c.req.param("id"), action);
      return c.json({ sandbox });
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  // ---------- GitHub Discovery (for Composer attachments) ----------

  app.get("/api/github/repos", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    return c.json({ repos: await cp.listGitHubRepos(session.userId) });
  });

  app.get("/api/github/repos/:owner/:repo/issues", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    return c.json({
      issues: await cp.listGitHubIssues(session.userId, c.req.param("owner"), c.req.param("repo")),
    });
  });

  app.get("/api/github/repos/:owner/:repo/pulls", async (c) => {
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    return c.json({
      pulls: await cp.listGitHubPulls(session.userId, c.req.param("owner"), c.req.param("repo")),
    });
  });

  // ---------- Localhost Emulator Dev Routes (strictly disabled in production) ----------

  const handleLocalWebhookSimulation = async (c: any) => {
    if (!cp.allowLocalDevLogin) {
      return c.json({ error: "Local webhook simulator is disabled in production" }, 403);
    }
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const rawJson = await c.req.json().catch(() => null);

    const rawParsed = RawEmulatorWebhookSchema.safeParse(rawJson);
    if (rawParsed.success) {
      if (cp.simulateRawWebhook) {
        try {
          return c.json(await cp.simulateRawWebhook(session.userId, rawParsed.data));
        } catch (err) {
          return mapDomainError(c, err);
        }
      }
      const deliveryId = `dev_${Date.now()}_${randomToken(6)}`;
      const rawBody = JSON.stringify(rawParsed.data.payload);
      const sig = await hmacSha256Hex(cp.githubWebhookSecret, rawBody);
      const webhookRes = await app.fetch(
        new Request(`${cp.appOrigin}/webhooks/github`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-github-event": rawParsed.data.eventName,
            "x-github-delivery": deliveryId,
            "x-hub-signature-256": `sha256=${sig}`,
          },
          body: rawBody,
        }),
      );
      const webhookJson = (await webhookRes.json().catch(() => ({}))) as Record<string, unknown>;
      return c.json(
        {
          ok: webhookRes.ok,
          eventName: rawParsed.data.eventName,
          deliveryId,
          ...webhookJson,
        },
        webhookRes.status as 200,
      );
    }

    const kindParsed = SimulateWebhookSchema.safeParse(rawJson);
    if (!kindParsed.success) {
      return c.json({ error: kindParsed.error.flatten() }, 400);
    }

    if (cp.simulateLocalWebhook) {
      try {
        return c.json(await cp.simulateLocalWebhook(session.userId, kindParsed.data));
      } catch (err) {
        return mapDomainError(c, err);
      }
    }

    const built = buildSimulatedGitHubWebhook(kindParsed.data);
    const rawBody = JSON.stringify(built.payload);
    const sig = await hmacSha256Hex(cp.githubWebhookSecret, rawBody);
    const webhookRes = await app.fetch(
      new Request(`${cp.appOrigin}/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": built.eventName,
          "x-github-delivery": built.deliveryId,
          "x-hub-signature-256": `sha256=${sig}`,
        },
        body: rawBody,
      }),
    );
    const webhookJson = (await webhookRes.json().catch(() => ({}))) as Record<string, unknown>;
    return c.json(
      {
        ok: webhookRes.ok,
        kind: kindParsed.data.kind,
        eventName: built.eventName,
        deliveryId: built.deliveryId,
        ...webhookJson,
      },
      webhookRes.status as 200,
    );
  };

  app.post("/api/dev/simulate-webhook", handleLocalWebhookSimulation);
  app.post("/api/emulator/webhook", handleLocalWebhookSimulation);

  app.post("/api/emulator/github/connect", async (c) => {
    if (!cp.allowLocalDevLogin) {
      return c.json({ error: "Local GitHub emulator connect is disabled in production" }, 403);
    }
    const session = await requireSession(c.req.raw, cp.sessionSecret);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    if (!cp.connectEmulatorGitHub) {
      return c.json({ error: "GitHub emulator connect not available" }, 501);
    }
    const profile = await cp.connectEmulatorGitHub(session.userId);
    return c.json({ ok: true, profile });
  });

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

    const result = await cp.handleGitHubWebhook({
      deliveryId,
      eventName,
      effect,
      rawPayload: payload,
    });
    return c.json({ ok: true, ...result });
  });

  // ---------- Isolated-origin preview handler ----------
  // Preview traffic is verified ONLY via short-lived HMAC preview ticket, NEVER IDE session cookies.
  app.all("/preview/:sandboxId/:port/*", async (c) => {
    const sandboxId = c.req.param("sandboxId");
    const port = Number(c.req.param("port"));
    const ticket = c.req.query("ticket") ?? c.req.header("x-starling-preview-ticket") ?? "";
    const verified = await verifyPreviewTicket(
      ticket,
      cp.sessionSecret,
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

export async function createSessionCookie(
  payload: SessionPayload,
  secret: string,
  secure: boolean,
): Promise<string> {
  const encoded = btoa(JSON.stringify(payload)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const sig = await hmacSha256Hex(secret, `session:${encoded}`);
  const value = `${encoded}.${sig}`;
  const flags = [
    `${SESSION_COOKIE_NAME}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    ...(secure ? ["Secure"] : []),
  ];
  return flags.join("; ");
}

export async function readSession(
  request: Request,
  secret: string,
): Promise<SessionPayload | null> {
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) return null;
  const cookies = cookieHeader.split(";").map((part) => part.trim());
  const match = cookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
  if (!match) return null;
  const token = match.slice(`${SESSION_COOKIE_NAME}=`.length);
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts as [string, string];
  const expectedSig = await hmacSha256Hex(secret, `session:${encoded}`);
  const enc = new TextEncoder();
  if (!constantTimeEqual(enc.encode(providedSig), enc.encode(expectedSig))) return null;
  try {
    const padded = encoded.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(encoded.length / 4) * 4, "=");
    const payload = JSON.parse(atob(padded)) as SessionPayload;
    if (payload.expMs <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

async function requireSession(request: Request, secret: string): Promise<SessionPayload | null> {
  return readSession(request, secret);
}

function mapDomainError(c: { json: (body: unknown, status?: any) => Response }, err: unknown): Response {
  if (err instanceof AuthorizationError) {
    return c.json({ error: err.message }, 403);
  }
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes("not found") || message.includes("does not exist")) {
    return c.json({ error: message }, 404);
  }
  if (message.includes("requires explicitly acknowledging") || message.includes("ACTIVE_AGENT_RUNNING")) {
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
            html_url: meta?.htmlUrl ?? `https://github.com/${input.owner}/${input.repo}/pull/${input.number}`,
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
            html_url: meta?.htmlUrl ?? `https://github.com/${input.owner}/${input.repo}/pull/${input.number}`,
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
            html_url: meta?.htmlUrl ?? `https://github.com/${input.owner}/${input.repo}/issues/${input.number}`,
            user: { login: meta?.authorLogin ?? input.owner },
            labels: [{ name: "bug" }],
          },
        },
      };
  }
}
