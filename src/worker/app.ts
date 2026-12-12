import { SheetClientRequestSchema } from "../domain/sheets.ts";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { isDnsHostname, resourceHostname } from "../domain/hostnames.ts";
import { allowsFraming, isKnownUnframeableUrl, resolveResourceDestinationUrl } from "../domain/resources.ts";
import {
  AuthorizationError,
  constantTimeEqual,
  hmacSha256Hex,
  signPreviewTicket,
  verifyCsrfOrigin,
  verifyGitHubWebhookSignature,
  verifyPreviewTicket,
} from "../domain/security.ts";
import {
  isClerkConfigured,
  verifySignedWebhookUserParam,
} from "../integrations/clerk/auth.ts";
import { parseGitHubWebhookEvent } from "../integrations/github/webhooks.ts";
import { MUTATION_REGISTRY } from "../sync/mutations.ts";
import type {
  LocalWebhookSimulationInput,
  StarlingControlPlane,
} from "./control-plane.ts";
import { handleEnrollRequest, isMachinesNotConfiguredMessage } from "./machines.ts";
import { MAX_UPLOAD_BYTES, formatBytes } from "../domain/uploads.ts";
import { UploadTooLargeError } from "./uploads.ts";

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
    if (c.req.path.startsWith("/resources/")) {
      // Standalone resource pages are shown in the IDE's resource viewer (same origin only).
      c.header("X-Frame-Options", "SAMEORIGIN");
    } else if (!c.req.path.startsWith("/preview/")) {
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
      // Setting names only (never values), so `npm run setup:machines` can confirm a deploy took.
      ...(cp.machinesMissingSettings
        ? { machines: { ready: cp.machinesMissingSettings.length === 0, missing: cp.machinesMissingSettings } }
        : {}),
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

  // ---------- One sync protocol, independent revisions per source ----------

  const authed = async (c: Context) => {
    const auth = await cp.authenticateRequest(c.req.raw);
    return auth.authenticated ? auth : null;
  };
  const sinceRevOf = (c: Context) => {
    const n = Number(c.req.query("sinceRev") ?? "0");
    return Number.isFinite(n) ? n : 0;
  };

  app.get("/api/sync/user/snapshot", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    return c.json(await cp.getUserSnapshot(auth.userId));
  });
  app.get("/api/sync/user/pull", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    return c.json(await cp.pullUserSince(auth.userId, sinceRevOf(c)));
  });
  app.get("/api/sync/user/ws", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    return cp.connectUserSocket(auth.userId, c.req.raw);
  });

  // Thread sources are read on demand (opening a thread), never all at startup.
  app.get("/api/sync/threads/:id/snapshot", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    try {
      return c.json(await cp.getThreadSnapshot(auth.userId, c.req.param("id")));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });
  app.get("/api/sync/threads/:id/pull", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    try {
      return c.json(await cp.pullThreadSince(auth.userId, c.req.param("id"), sinceRevOf(c)));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });
  app.get("/api/sync/threads/:id/ws", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    try {
      return await cp.connectThreadSocket(auth.userId, c.req.param("id"), c.req.raw);
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.post("/api/sync/mutate", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    const parsed = SyncMutateSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    if (!(parsed.data.name in MUTATION_REGISTRY)) {
      return c.json({ error: `Unknown mutation '${parsed.data.name}'` }, 400);
    }
    try {
      return c.json(
        await cp.executeSyncMutation({
          userId: auth.userId,
          mutationId: parsed.data.mutationId,
          name: parsed.data.name,
          input: parsed.data.input,
        }),
      );
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  // ---------- Compute (Settings → Compute) ----------

  app.post("/api/compute/machines", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    const parsed = z.object({ name: z.string().min(1).max(60) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    try {
      return c.json(await cp.beginMachineEnrollment(auth.userId, parsed.data.name));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });
  app.post("/api/compute/machines/:id/verify", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    try {
      return c.json(await cp.verifyMachine(auth.userId, c.req.param("id")));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });
  app.delete("/api/compute/machines/:id", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    try {
      return c.json(await cp.revokeMachine(auth.userId, c.req.param("id")));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  // Unauthenticated by design: the single-use credential in the path IS the authorization. Every
  // failure mode is the same 404 so the endpoint reveals nothing about tokens.
  app.get("/enroll/:token", (c) =>
    handleEnrollRequest({
      request: c.req.raw,
      token: c.req.param("token"),
      resolveUser: (userId) => ({ enroll: (tokenHash) => cp.enrollMachine(userId, tokenHash) }),
    }),
  );

  app.post("/api/threads/:id/sandbox/sleep", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    try {
      return c.json(await cp.sleepSandbox(auth.userId, c.req.param("id")));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  // ---------- Previews: signed, per-sandbox/port origin ----------

  app.post("/api/threads/:id/preview", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    const parsed = z
      .object({ port: z.number().int().min(1024).max(65_535) })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const sandboxId = await cp.getThreadSandboxId(auth.userId, c.req.param("id"));
    if (!sandboxId) return c.json({ error: "This thread has no sandbox yet" }, 404);
    const expMs = Date.now() + PREVIEW_TICKET_TTL_MS;
    const ticket = await signPreviewTicket(
      { userId: auth.userId, sandboxId, port: parsed.data.port, expMs },
      cp.previewSigningSecret,
    );
    const preview = new URL(cp.previewOrigin);
    preview.hostname = resourceHostname(`${sandboxId}-${parsed.data.port}`, preview.hostname);
    preview.pathname = "/";
    preview.search = new URLSearchParams({ ticket }).toString();
    return c.json({
      url: preview.toString(),
      expiresAtMs: expMs,
    });
  });

  // ---------- Model endpoints (Settings → Models) ----------
  // API keys are accepted here and never returned. Failures carry the endpoint's own explanation.

  const endpointReply = (c: Context, out: { ok: boolean; status?: number; error?: string; code?: string }) =>
    out.ok
      ? c.json(out)
      : c.json({ error: out.error, code: out.code }, (out.status ?? 500) as 400 | 404 | 422 | 503);
  const jsonBody = async (c: Context): Promise<unknown> => {
    try {
      return await c.req.json();
    } catch {
      return undefined;
    }
  };

  app.get("/api/model-endpoints", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    return c.json({ endpoints: await cp.listModelEndpoints(auth.userId) });
  });
  app.post("/api/model-endpoints/discover", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    return endpointReply(c, await cp.discoverModelEndpointModels(auth.userId, await jsonBody(c)));
  });
  app.post("/api/model-endpoints", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    return endpointReply(c, await cp.createModelEndpoint(auth.userId, await jsonBody(c)));
  });
  app.patch("/api/model-endpoints/:id", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    return endpointReply(c, await cp.updateModelEndpoint(auth.userId, c.req.param("id"), await jsonBody(c)));
  });
  app.post("/api/model-endpoints/:id/test", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    return endpointReply(c, await cp.testModelEndpoint(auth.userId, c.req.param("id"), await jsonBody(c)));
  });
  app.delete("/api/model-endpoints/:id", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    return endpointReply(c, await cp.deleteModelEndpoint(auth.userId, c.req.param("id")));
  });

  // ---------- External automation ----------

  app.get("/api/automation/credentials", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    return c.json({ credentials: await cp.listAutomationCredentials(auth.userId) });
  });
  app.post("/api/automation/credentials", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    const parsed = z.object({ label: z.string().min(1).max(80) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    return c.json(await cp.createAutomationCredential(auth.userId, parsed.data.label));
  });
  app.delete("/api/automation/credentials/:id", async (c) => {
    const auth = await authed(c);
    if (!auth) return c.json({ error: "Unauthorized" }, 401);
    await cp.revokeAutomationCredential(auth.userId, c.req.param("id"));
    return c.json({ ok: true });
  });
  // Bearer-authenticated (no browser session): external systems start a thread with a prompt.
  app.post("/api/automation/threads", async (c) => {
    const secret = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1]?.trim() ?? "";
    const userId = parseAutomationSecretUserId(secret);
    if (!userId || !(await cp.verifyAutomationSecret(userId, secret))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const parsed = z
      .object({
        prompt: z.string().min(1).max(20_000),
        title: z.string().min(1).max(120).optional(),
        idempotencyKey: z.string().min(1).max(100).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const opId = `auto_${parsed.data.idempotencyKey ?? crypto.randomUUID()}`;
    return c.json(
      await cp.createAutomatedThread(userId, {
        opId,
        title: parsed.data.title ?? parsed.data.prompt.slice(0, 80),
        prompt: parsed.data.prompt,
      }),
      201,
    );
  });

  // ---------- Standalone Resource Browser-Tab Destination ----------

  app.get("/resources/:threadId/:resourceId", async (c) => {
    const auth = await cp.authenticateRequest(c.req.raw);
    if (!auth.authenticated) return c.text("Sign in required to open this resource", 401);
    const threadId = c.req.param("threadId");
    const resourceId = c.req.param("resourceId");
    try {
      const resource = await cp.getThreadResource(auth.userId, threadId, resourceId);
      if (!resource) return c.text("Resource not found", 404);
      const dest = resolveResourceDestinationUrl(resource, threadId, "");
      if (!dest.startsWith("/resources/")) return c.redirect(dest, 302);
      let content = `State: ${resource.state}`;
      let downloadHref: string | undefined;
      const links: { label: string; href: string }[] = [];
      let subtitle = resource.subtitle;
      const uploadId = resource.metadata.artifactKey?.startsWith("upload:") ? resource.metadata.artifactKey.slice("upload:".length) : null;
      if (resource.type === "artifact" && uploadId) {
        const found = await cp.readUpload(auth.userId, uploadId);
        if (!found) return c.text("File not found", 404);
        downloadHref = `/api/uploads/${encodeURIComponent(uploadId)}`;
        subtitle = `Uploaded file · ${formatBytes(found.record.size)} · ${found.record.contentType}`;
        content = previewUploadText(found.record.contentType, found.body);
      } else if (resource.type === "artifact" && resource.metadata.artifactKey) {
        try {
          const file = await cp.readThreadFile(auth.userId, threadId, resource.metadata.artifactKey);
          content = file ? file.content + (file.truncated ? "\n\n[Showing the first 256 KiB]" : "")
            : "The workspace is asleep or has not started. Ask the agent to resume work, then reload this view.";
        } catch (err) {
          content = err instanceof Error ? err.message : "This file could not be read.";
        }
      } else if (resource.type === "folder" || resource.type === "process" || resource.type === "service") {
        const child = resource.type === "folder" ? c.req.query("path") ?? "" : "";
        const name = resource.displayName;
        try {
          const view = await cp.inspectThreadWorkspace(auth.userId, threadId, resource.type === "folder"
            ? { kind: "folder", name, child } : { kind: resource.type, name });
          content = view?.content ?? "The workspace is asleep or has not started. Ask the agent to resume it, then reload.";
          if (child) {
            subtitle = child;
            links.push({ label: "↑ Parent folder", href: "?path=" + encodeURIComponent(child.split("/").slice(0, -1).join("/")) });
          }
          for (const entry of view?.entries ?? []) {
            links.push({ label: entry.name + (entry.directory ? "/" : ""), href: "?path=" + encodeURIComponent(child ? child + "/" + entry.name : entry.name) });
          }
        } catch {
          content = "Could not open this workspace item. Check its name and reload.";
        }
      } else if (resource.type === "sandbox") {
        // Read durable command output; opening a view must never acquire compute.
        const snapshot = await cp.getThreadSnapshot(auth.userId, threadId);
        const commands = (snapshot.tables.timeline_items ?? [])
          .filter((item) => ["exec_command", "process_start", "process_stop", "process_logs"].includes(String(item.title)))
          .sort((a, b) => Number(a.seq) - Number(b.seq)).slice(-20);
        content = "Recent commands\n\n" + (commands.length ? commands.map((item) =>
          [item.summary || "Command", commandOutput(item.output)].filter(Boolean).join("\n"),
        ).join("\n\n────────────────────\n\n") : "Command output will appear here when the agent uses this workspace.");
      }
      return c.html(
        renderStandaloneResourceHtml({
          title: resource.displayName,
          subtitle,
          content,
          downloadHref,
          links,
        }),
        200,
        { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'", "Cache-Control": "no-store" },
      );
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  // ---------- Resource viewer: can this URL be shown in a frame? ----------

  app.get("/api/frame-check", async (c) => {
    const auth = await cp.authenticateRequest(c.req.raw);
    if (!auth.authenticated) return c.json({ error: "Unauthorized" }, 401);
    const parsed = z.string().url().max(2048).safeParse(c.req.query("url"));
    if (!parsed.success) return c.json({ error: "A valid http(s) url is required" }, 400);
    return c.json(await checkFrameable(parsed.data, cp.appOrigin), 200, { "cache-control": "private, max-age=600" });
  });

  // ---------- Uploads: files dropped into the chat input ----------
  // Stored in R2 under the signed-in user's own tenant prefix; the key never comes from the request.

  // The only browser write path accepts a saved immutable script reference, never inline code.
  app.post("/api/sheets", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const auth = await authed(c);
    if (!auth) return c.json({error:"Unauthorized"},401);
    if (!/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? "") ||
        Number(c.req.header("content-length") ?? 0) > 16384) return c.json({error:"Invalid request"},400);
    const parsed = SheetClientRequestSchema.safeParse(await c.req.json().catch(()=>null));
    if (!parsed.success) return c.json({error:"Check the spreadsheet, range and credential details."},400);
    const input = parsed.data;
    try {
      if (input.action !== "run") return c.json(await cp.sheetAction(auth.userId,input));
      const file = await cp.getThreadResource(auth.userId,input.threadId,input.scriptId);
      const key = file?.metadata.artifactKey;
      if (file?.type !== "artifact" || !key?.startsWith("upload:") || file.id !== "artifact:"+key)
        return c.json({error:"Select a saved script attached to this thread."},404);
      const upload = await cp.readUpload(auth.userId,key.slice(7));
      if (!upload || upload.record.size > 32768 || !/\.sheet\.json$/i.test(upload.record.name))
        return c.json({error:"Select a saved .sheet.json file under 32 KiB."},400);
      const script = new TextDecoder("utf-8",{fatal:true}).decode(upload.body);
      return c.json(await cp.sheetAction(auth.userId,{...input,script}));
    } catch {
      return c.json({error:input.action === "run"
        ? "Could not verify the change. Inspect the range and history before retrying."
        : "Sheet unavailable. Check the connection and authorized range."},400);
    }
  });

  app.post("/api/uploads", async (c) => {
    const auth = await cp.authenticateRequest(c.req.raw);
    if (!auth.authenticated) return c.json({ error: "Unauthorized" }, 401);
    const declared = Number(c.req.header("content-length") ?? "0");
    if (declared > MAX_UPLOAD_BYTES) return c.json({ error: uploadTooLargeMessage() }, 413);
    const name = c.req.query("name") ?? "";
    if (!name.trim()) return c.json({ error: "A file name is required" }, 400);
    try {
      const body = await c.req.arrayBuffer();
      if (body.byteLength === 0) return c.json({ error: "The file is empty" }, 400);
      const record = await cp.saveUpload(auth.userId, {
        name,
        contentType: c.req.header("content-type") ?? undefined,
        body,
      });
      return c.json(record, 201);
    } catch (err) {
      if (err instanceof UploadTooLargeError) return c.json({ error: err.message }, 413);
      return mapDomainError(c, err);
    }
  });

  app.get("/api/uploads/:id", async (c) => {
    const auth = await cp.authenticateRequest(c.req.raw);
    if (!auth.authenticated) return c.text("Sign in required to open this file", 401);
    const found = await cp.readUpload(auth.userId, c.req.param("id"));
    if (!found) return c.text("File not found", 404);
    // Always a download, never rendered on the app's origin.
    return new Response(found.body, {
      status: 200,
      headers: {
        "content-type": found.record.contentType,
        "content-length": String(found.record.size),
        "content-disposition": `attachment; filename="${found.record.name.replace(/[^A-Za-z0-9._-]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(found.record.name)}`,
        "content-security-policy": "default-src 'none'; sandbox",
        "cache-control": "private, no-store",
      },
    });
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

  return app;
}

const PREVIEW_TICKET_TTL_MS = 60 * 60 * 1_000;
const PREVIEW_COOKIE = "starling_preview";

/** `sbx-abc123-3000-preview.example.com` → sandbox `sbx-abc123`, port 3000. */
export function parsePreviewHost(hostname: string, previewDomain: string): { sandboxId: string; port: number } | null {
  const host = hostname.toLowerCase();
  const suffix = `-${previewDomain.toLowerCase()}`;
  if (!isDnsHostname(host) || !host.endsWith(suffix)) return null;
  const m = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)-(\d{4,5})$/.exec(host.slice(0, -suffix.length));
  if (!m) return null;
  const port = Number(m[2]);
  return port >= 1024 && port <= 65_535 ? { sandboxId: m[1]!, port } : null;
}

/**
 * Authenticated HTTP + WebSocket preview of a logical sandbox, on an isolated origin per
 * sandbox/port. The URL names the LOGICAL sandbox; the current compute assignment is resolved on
 * every request, so previews survive relocation between backends. A sleeping sandbox is never
 * woken by a preview request (no unauthorized allocation).
 */
export async function handlePreviewRequest(
  cp: Pick<StarlingControlPlane, "previewSigningSecret" | "resolvePreview">,
  request: Request,
  target: { sandboxId: string; port: number },
): Promise<Response> {
  const url = new URL(request.url);
  const queryTicket = url.searchParams.get("ticket");
  const cookieTicket = readCookie(request, PREVIEW_COOKIE);
  const ticket = queryTicket ?? cookieTicket ?? request.headers.get("x-starling-preview-ticket") ?? "";
  const verified = await verifyPreviewTicket(ticket, cp.previewSigningSecret, target.sandboxId, target.port, Date.now());
  if (!verified.ok) return new Response(verified.reason, { status: 401 });

  const isUpgrade = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
  if (queryTicket && !isUpgrade) {
    // Exchange the URL ticket for a host-only cookie and drop it from the address bar / referrers.
    url.searchParams.delete("ticket");
    const maxAge = Math.max(1, Math.floor((verified.payload.expMs - Date.now()) / 1000));
    return new Response(null, {
      status: 302,
      headers: {
        location: url.toString(),
        "set-cookie": `${PREVIEW_COOKIE}=${queryTicket}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }

  const sandbox = await cp.resolvePreview(verified.payload.userId, target.sandboxId);
  if (!sandbox) {
    return new Response("This sandbox is asleep. Open its thread to resume it.", {
      status: 503,
      headers: { "retry-after": "5", "cache-control": "no-store" },
    });
  }
  // The ticket is ours, not the app's: never forward it into the sandbox.
  const headers = new Headers(request.headers);
  headers.delete("x-starling-preview-ticket");
  const cookies = (headers.get("cookie") ?? "")
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith(`${PREVIEW_COOKIE}=`));
  if (cookies.length > 0) headers.set("cookie", cookies.join("; "));
  else headers.delete("cookie");
  url.searchParams.delete("ticket");
  return sandbox.fetch(target.port, new Request(url, new Request(request, { headers })));
}

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=") || null;
  }
  return null;
}

/** Automation secrets are `sta_<base64url(userId)>.<random>`; the prefix only routes to the owning User DO. */
export function parseAutomationSecretUserId(secret: string): string | null {
  const m = /^sta_([A-Za-z0-9_-]{1,700})\.[0-9a-f]{64}$/.exec(secret);
  if (!m) return null;
  try {
    const padded = m[1]!.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(m[1]!.length / 4) * 4, "=");
    const userId = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0)));
    return userId.length > 0 ? userId : null;
  } catch {
    return null;
  }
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
  if (isMachinesNotConfiguredMessage(message)) {
    return c.json({ error: message }, 503);
  }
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

function uploadTooLargeMessage(): string {
  return `Files can be at most ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB`;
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

/** Tool output is already redacted at persistence; render terminal output as text, never HTML. */
function commandOutput(output: unknown): string {
  if (typeof output !== "string") return "";
  try {
    const value = JSON.parse(output);
    if (value && typeof value === "object") {
      const text = [value.stdout, value.stderr, value.logs].filter((part) => typeof part === "string").join("\n");
      if (text) return text;
      if (typeof value.exitCode === "number") return `Exit code: ${value.exitCode}`;
    }
  } catch {}
  return output;
}

/** The first 256 KiB of a text upload; anything else is only described (it is never rendered). */
function previewUploadText(contentType: string, body: ArrayBuffer): string {
  const MAX = 256 * 1024;
  const looksText = /^text\//.test(contentType) || /(json|xml|yaml|javascript|typescript|csv|markdown|toml|x-sh)/.test(contentType);
  if (!looksText) return "No preview for this kind of file. Use Download to open it.";
  const text = new TextDecoder().decode(body.byteLength > MAX ? body.slice(0, MAX) : body);
  return body.byteLength > MAX ? `${text}\n\n[Showing the first 256 KiB]` : text;
}

function renderStandaloneResourceHtml(params: {
  title: string;
  subtitle: string;
  content: string;
  /** Same-origin, tenant-scoped download of an uploaded file. */
  downloadHref?: string;
  links?: readonly { label: string; href: string }[];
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
    ${params.downloadHref ? `<p><a href="${escapeHtml(params.downloadHref)}" target="_blank" rel="noopener">Download</a></p>` : ""}
  </header>
  <main>
    ${(params.links ?? []).map(({label, href}) => `<a style="display:block;padding:6px;overflow-wrap:anywhere" href="${escapeHtml(href)}">${escapeHtml(label)}</a>`).join("")}
    ${params.content ? `<pre>${escapeHtml(params.content)}</pre>` : ""}
  </main>
</body>
</html>`;
}


const FRAME_CHECK_TTL_MS = 10 * 60 * 1000;
const FRAME_CHECK_TIMEOUT_MS = 5_000;
const frameCheckCache = new Map<string, { result: FrameCheckResult; expiresAtMs: number }>();

export interface FrameCheckResult {
  readonly embeddable: boolean;
  /** Why it can't be framed, in words a person understands. */
  readonly reason?: string;
}

/**
 * Asks the page itself (its X-Frame-Options and CSP frame-ancestors headers, after redirects) whether
 * the app origin may frame it. Cached per URL for a few minutes. Only http(s) URLs are fetched, and
 * only response headers are read.
 */
export async function checkFrameable(url: string, appOrigin: string, fetchImpl: typeof fetch = fetch): Promise<FrameCheckResult> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return { embeddable: false, reason: "Not a valid link" };
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    return { embeddable: false, reason: "Only web pages can be shown here" };
  }
  if (isKnownUnframeableUrl(url)) {
    return { embeddable: false, reason: `${target.hostname} doesn't allow being shown inside other sites` };
  }
  const now = Date.now();
  const cached = frameCheckCache.get(url);
  if (cached && cached.expiresAtMs > now) return cached.result;

  let result: FrameCheckResult;
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      headers: { accept: "text/html,*/*;q=0.8" },
      signal: AbortSignal.timeout(FRAME_CHECK_TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => undefined);
    const embeddable = allowsFraming(
      {
        xFrameOptions: res.headers.get("x-frame-options"),
        contentSecurityPolicy: res.headers.get("content-security-policy"),
      },
      appOrigin,
    );
    result = embeddable
      ? { embeddable: true }
      : { embeddable: false, reason: `${new URL(res.url || url).hostname} doesn't allow being shown inside other sites` };
  } catch {
    // Unreachable from the server (private network, timeout …): let the browser try; the viewer
    // always offers "Open in new tab".
    result = { embeddable: true };
  }
  frameCheckCache.set(url, { result, expiresAtMs: now + FRAME_CHECK_TTL_MS });
  if (frameCheckCache.size > 500) frameCheckCache.delete(frameCheckCache.keys().next().value!);
  return result;
}
