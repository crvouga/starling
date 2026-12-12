import { parseIssueNumber } from "../domain/mentions.ts";
import { agentResourceAssociation } from "../domain/resource-actions.ts";
import { canonicalResourceId, type ResourceAssociation } from "../domain/resources.ts";
import type { ThreadToUserOp, ThreadToUserResult } from "../domain/ops.ts";
import { AgentToolRegistry } from "../integrations/agent/tools.ts";
import { buildSignedWebhookCallbackUrl } from "../integrations/clerk/auth.ts";
import {
  deploymentToResource,
  issueToResource,
  pullRequestToResource,
  releaseToResource,
  type GitHubClient,
} from "../integrations/github/client.ts";
import { MAX_UPLOAD_BYTES, uploadObjectKey } from "../domain/uploads.ts";
import { storeUpload, UploadTooLargeError } from "./uploads.ts";
import { cloneIntoSandbox, pushFromSandbox } from "./git-broker.ts";
import type { ObjectStorePort } from "./storage.ts";
import type { SandboxSession } from "./sandbox-session.ts";

const MAX_READ_BYTES = 256 * 1024;
const SUPERVISOR = "/usr/local/bin/sandbox-supervisor.mjs";

const FILE_TYPES: Record<string, string> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  html: "text/html",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  mp4: "video/mp4",
  webm: "video/webm",
  zip: "application/zip",
};

export interface ThreadStatusView {
  readonly threadId: string;
  readonly section?: string;
  readonly statusLabel?: string;
  readonly status?: "not_found";
}

export interface AgentRuntimeDeps {
  readonly userId: string;
  readonly threadId: string;
  readonly session: SandboxSession;
  /** The bucket holding the user's uploads (`tenants/<user>/uploads/<id>`). */
  readonly objects: ObjectStorePort;
  readonly callUser: (op: ThreadToUserOp) => Promise<ThreadToUserResult>;
  readonly onPublished?: (id:string)=>void;
  readonly inspectSheet?: (credentialId:string)=>Promise<unknown>;
  readonly queryResources?: (query:import("../domain/resource-query.ts").ResourceQuery, threadId?:string) => Promise<unknown>;
  readonly resources: (targetThreadId?: string) => Promise<readonly ResourceAssociation[]>;
  readonly threadStatus: (threadId: string, includeMessages?: boolean, offset?: number) => Promise<ThreadStatusView>;
  readonly github: () => Promise<GitHubClient>;
  readonly newId: (prefix: string) => string;
  readonly now: () => number;
  readonly webhookSecret: string;
  readonly appOrigin: string;
}

/**
 * Binds the agent's orthogonal tool primitives to this thread's runtime. Execution tools go through
 * the logical `SandboxSession` (compute is provisioned lazily and the agent never learns which
 * backend serves it); everything touching user-owned metadata is a typed operation to the User DO.
 */
export function createThreadToolRegistry(d: AgentRuntimeDeps): AgentToolRegistry {
  const associate = async (resource: ResourceAssociation, newUploadId?: string, threadId = d.threadId): Promise<void> => {
    const result = await d.callUser({
      kind: "associate_resource",
      opId: `assoc:${d.newId("res")}`,
      threadId,
      sourceThreadId: d.threadId,
      resource,
    });
    if (result.status === "denied") {
      // Only a definitive denial is safe to roll back. The durable outbox retries transient failures.
      if (newUploadId) await d.objects.delete(uploadObjectKey(d.userId, newUploadId));
      throw new Error(result.message);
    }
  };

  const sandboxResource = (sandboxId: string): ResourceAssociation => ({
    id: canonicalResourceId({ type: "sandbox", sandboxId }),
    type: "sandbox",
    displayName: "Workspace",
    subtitle: "Sandbox",
    state: "ready",
    resolution: "resolved",
    role: "informational",
    source: "agent_tool",
    availableActions: [{ kind: "sleep_sandbox", label: "Checkpoint & sleep" }],
    metadata: { sandboxId },
    lastSyncedAtMs: d.now(),
    staleAfterMs: null,
    version: d.now(),
  });

  const associateProcessAndPreview = async (name: string, port: number | null | undefined, running: boolean): Promise<void> => {
    const sandboxId = d.session.sandboxId;
    if (!sandboxId) return;
    await associate({
      id: "process:" + name, type: "process", displayName: name,
      subtitle: port == null ? "Workspace process" : "Port " + port,
      state: running ? "running" : "stopped", resolution: "resolved",
      role: "informational", source: "agent_tool", availableActions: [],
      metadata: { sandboxId, port: port ?? undefined },
      lastSyncedAtMs: d.now(), staleAfterMs: null, version: d.now(),
    });
    if (port == null) return;
    await associate({
      id: canonicalResourceId({ type: "preview", sandboxId, port }),
      type: "preview",
      displayName: name,
      subtitle: `Port ${port}`,
      state: running ? "running" : "stopped",
      resolution: "resolved",
      role: "informational",
      source: "agent_tool",
      availableActions: [{ kind: "open_preview", label: "Open preview" }],
      // The viewer obtains a fresh signed URL on every open; never persist a ticket.
      metadata: { sandboxId, port },
      lastSyncedAtMs: d.now(),
      staleAfterMs: null,
      version: d.now(),
    });
  };

  let sandboxAssociated = false;
  const withSandbox = async <T>(
    fn: (port: Parameters<Parameters<SandboxSession["use"]>[0]>[0]) => Promise<T>,
    options?: { mutates?: boolean },
  ): Promise<T> => {
    const out = await d.session.use(fn, options);
    if (!sandboxAssociated && d.session.sandboxId) {
      sandboxAssociated = true;
      await associate(sandboxResource(d.session.sandboxId));
    }
    return out;
  };

  const gh = async () => d.github();
  const repoResource = (
    kind: "pr" | "issue",
    owner: string,
    repo: string,
    value: never,
    role: "blocking" | "informational",
  ) =>
    kind === "pr"
      ? pullRequestToResource({ owner, repo, pr: value, role, source: "agent_tool", nowMs: d.now() })
      : issueToResource({ owner, repo, issue: value, role, source: "agent_tool", nowMs: d.now() });

  return new AgentToolRegistry({
    exec_command: (input) =>
      withSandbox((p) => p.exec(input.argv, { cwd: input.cwd, timeoutMs: input.timeoutMs })),
    process_start: (input) =>
      withSandbox(async (p) => {
        const result = await p.startProcess({ name: input.name, command: input.command, cwd: input.cwd, port: input.port });
        await associateProcessAndPreview(input.name, input.port, result.running);
        return result;
      }),
    process_stop: (input) => withSandbox(async (p) => {
      const process = (await p.listProcesses()).find((entry) => entry.name === input.name);
      await p.stopProcess(input.name);
      await associateProcessAndPreview(input.name, process?.port, false);
      return { stopped: input.name };
    }),
    process_logs: (input) =>
      withSandbox((p) => p.processLogs(input.name, input.tailLines).then((logs) => ({ logs })), { mutates: false }),
    fs_read: (input) =>
      withSandbox(
        async (p) => {
          const bytes = await p.readFile(input.path);
          const truncated = bytes.byteLength > MAX_READ_BYTES;
          return {
            content: new TextDecoder().decode(truncated ? bytes.subarray(0, MAX_READ_BYTES) : bytes),
            truncated,
          };
        },
        { mutates: false },
      ),
    fs_write: (input) => withSandbox((p) => p.writeFile(input.path, input.content).then(() => ({ written: input.path }))),
    upload_to_sandbox: async (input) => {
      // The key is derived from the thread's owner: an id from another tenant simply does not exist here.
      const object = await d.objects.get(uploadObjectKey(d.userId, input.uploadId));
      if (!object) throw new Error(`Upload ${input.uploadId} was not found for this user`);
      const name = object.customMetadata?.name ?? "file";
      const path = input.path ?? `/workspace/uploads/${name}`;
      if (!path.startsWith("/workspace/") || path.split("/").includes("..")) {
        throw new Error("The destination must be inside /workspace");
      }
      const bytes = new Uint8Array(await object.arrayBuffer());
      await withSandbox(async (p) => {
        await p.exec(["mkdir", "-p", path.slice(0, path.lastIndexOf("/"))], { cwd: "/workspace", timeoutMs: 30_000 });
        await p.writeFile(path, bytes);
      });
      return { path, name, size: bytes.byteLength, contentType: object.customMetadata?.contentType ?? "application/octet-stream" };
    },
    publish_file: async ({ path, name, contentType, evidence }) => {
      if (!path.startsWith("/workspace/") || path.split("/").includes("..") || path.endsWith("/") || path.includes("\0")) {
        throw new Error("Choose a file inside /workspace");
      }
      const bytes = await withSandbox((p) => p.readFile(path), { mutates: false });
      if (!bytes.byteLength) throw new Error("Cannot publish an empty file");
      if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new UploadTooLargeError();
      const filename = name ?? path.slice(path.lastIndexOf("/") + 1);
      const extension = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
      const record = await storeUpload(d.objects, d.userId, {
        name: filename,
        contentType: contentType ?? (extension && Object.hasOwn(FILE_TYPES, extension) ? FILE_TYPES[extension] : undefined),
        // Preserve the exact view, even if the port returned a slice of a larger buffer.
        body: bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength
          ? bytes.buffer
          : new Uint8Array(bytes).buffer,
      });
      const artifactKey = `upload:${record.id}`;
      const resourceId = canonicalResourceId({ type: "artifact", artifactId: artifactKey });
      const now = d.now();
      await associate({
        id: resourceId,
        type: "artifact",
        displayName: record.name,
        subtitle: evidence ?? "Generated file",
        state: "ready",
        resolution: "resolved",
        role: "informational",
        source: "agent_tool",
        availableActions: [{ kind: "open_external", label: "Download file" }],
        metadata: { artifactKey, mimeType: record.contentType, sizeBytes: record.size },
        lastSyncedAtMs: now,
        staleAfterMs: null,
        version: now,
      }, record.id);
      d.onPublished?.(resourceId);
      return {
        resourceId,
        uploadId: record.id,
        name: record.name,
        size: record.size,
        contentType: record.contentType,
        downloadUrl: new URL(`/api/uploads/${record.id}`, d.appOrigin).href,
        ...(/^image\/(png|jpeg|gif|webp)$/.test(record.contentType) && {
          inlineMarkdown: `![${(evidence ?? record.name).replace(/[\\[\]\r\n]/g, " ")}](/api/uploads/${record.id})`,
        }),
      };
    },
    sandbox_provision: async () => {
      const sandboxId = await withSandbox(async () => d.session.sandboxId);
      return { sandboxId };
    },

    thread_manage: async (request) => {
      const result = await d.callUser({ kind: "thread_manage", opId: d.newId("manage"), threadId: d.threadId, request });
      if (result.status !== "ok") throw new Error(result.status === "denied" ? result.message : "Unexpected thread response");
      return result.value;
    },
    resource_update: async (request) => {
      const result = await d.callUser({ kind: "resource_update", opId: d.newId("update"), threadId: d.threadId, request });
      if (result.status !== "ok") throw new Error(result.status === "denied" ? result.message : "Unexpected resource response");
      return result.value;
    },
    model_manage: async (request) => {
      const result = await d.callUser({
        kind: "model_manage",
        opId: d.newId("model"),
        threadId: d.threadId,
        request,
      });
      if (result.status !== "ok") throw new Error(result.status === "denied" ? result.message : "Unexpected model response");
      return result.value;
    },
    thread_create_child: async (input) => {
      const childThreadId = d.newId("thr");
      const result = await d.callUser({
        kind: "create_child_thread",
        opId: `child:${childThreadId}`,
        parentThreadId: d.threadId,
        childThreadId,
        title: input.title,
        prompt: input.instruction,
      });
      if (result.status === "denied") throw new Error(result.message);
      return { threadId: childThreadId };
    },
    thread_send: async (input) => {
      const res = await d.callUser({
        kind: "send_to_thread",
        opId: `send:${d.newId("snd")}`,
        fromThreadId: d.threadId,
        targetThreadId: input.targetThreadId,
        text: input.instruction,
      });
      if (res.status === "denied") throw new Error(res.message);
      return { delivered: true };
    },
    thread_status: (input) => d.threadStatus(input.targetThreadId, input.includeMessages, input.offset),

    resource_inspect: async ({ resourceId, targetThreadId, query }) => {
      if (query) {
        if (!d.queryResources || resourceId) throw new Error("Supply query separately from resourceId");
        return {resources:await d.queryResources(query,targetThreadId)};
      }
      const resources = await d.resources(targetThreadId);
      if (resourceId) {
        const resource = resources.find((r) => r.id === resourceId);
        if (!resource) throw new Error("Resource not found in this thread");
        const credentialId = resource.metadata.credentialId;
        if (credentialId && resource.id === "sheets:"+credentialId && d.inspectSheet) {
          if (targetThreadId && targetThreadId !== d.threadId) throw new Error("Inspect this sheet in its connected thread.");
          return {...resource,sheet:await d.inspectSheet(credentialId)};
        }
        return resource;
      }
      return { resources: resources.map(({ id, type, displayName, state, subtitle }) => ({ id, type, displayName, state, subtitle })) };
    },
    resource_associate: async (input) => {
      const res = agentResourceAssociation(input, d.now());
      await associate(res, undefined, input.targetThreadId);
      return { associated: res.id };
    },
    resource_remove: async (input) => {
      const result = await d.callUser({
        kind: "remove_resource",
        sourceThreadId: d.threadId,
        opId: `rm:${d.newId("rm")}`,
        threadId: input.targetThreadId ?? d.threadId,
        resourceId: input.resourceId,
      });
      if (result.status === "denied") throw new Error(result.message);
      return { removed: input.resourceId };
    },

    github_repos: async (input) => ({ repos: await (await gh()).listRepositories(input.perPage) }),
    github_clone: async (input) => {
      const client = await gh();
      const out = await withSandbox((p) =>
        cloneIntoSandbox(p, client, {
          owner: input.owner,
          repo: input.repo,
          branch: input.branch,
          targetDir: input.targetDir,
        }),
      );
      await associate({
        id: canonicalResourceId({ type: "github_repo", owner: input.owner, repo: input.repo }),
        type: "github_repo",
        displayName: `${input.owner}/${input.repo}`,
        subtitle: out.branch,
        state: "active",
        resolution: "resolved",
        role: "informational",
        source: "agent_tool",
        url: `https://github.com/${input.owner}/${input.repo}`,
        availableActions: [{ kind: "open_external", label: "Open on GitHub" }],
        metadata: { owner: input.owner, repo: input.repo, branch: out.branch },
        lastSyncedAtMs: d.now(),
        staleAfterMs: null,
        version: d.now(),
      });
      return out;
    },
    github_push: async (input) => {
      const client = await gh();
      return withSandbox((p) =>
        pushFromSandbox(p, client, {
          owner: input.owner,
          repo: input.repo,
          branch: input.branch,
          message: input.message,
          repoDir: input.repoDir,
        }),
      );
    },
    github_repo_create: async (input) => {
      const created = await (await gh()).createRepository(input);
      await associate({
        id: canonicalResourceId({ type: "github_repo", owner: created.owner, repo: created.name }),
        type: "github_repo",
        displayName: created.fullName,
        subtitle: created.description ?? "GitHub repository",
        state: "active",
        resolution: "resolved",
        role: "informational",
        source: "agent_tool",
        url: created.htmlUrl,
        availableActions: [{ kind: "open_external", label: "Open on GitHub" }],
        metadata: { owner: created.owner, repo: created.name, branch: created.defaultBranch },
        lastSyncedAtMs: d.now(),
        staleAfterMs: null,
        version: d.now(),
      });
      return created;
    },
    github_branch_create: async (input) => (await gh()).createBranch(input),
    github_inspect: async (input) => {
      const client = await gh();
      const number = parseIssueNumber(input.numberOrRef);
      if (input.kind === "pull_request") {
        // Not a number: a branch, so the pull request whose head it is.
        const ref = String(input.numberOrRef).trim().replace(/^[^:\s]+:/, "");
        const pullNumber =
          number ?? (await client.listPullRequests(input.owner, input.repo, "all")).find((p) => p.headRef === ref)?.number;
        if (!pullNumber) {
          throw new Error(`No pull request in ${input.owner}/${input.repo} matches "${input.numberOrRef}". Pass its number.`);
        }
        const pr = await client.getPullRequest(input.owner, input.repo, pullNumber);
        await associate(repoResource("pr", input.owner, input.repo, pr as never, "blocking"));
        return pr;
      }
      if (input.kind === "checks") {
        // A pull request number means that pull request's head commit.
        const ref = number ? (await client.getPullRequest(input.owner, input.repo, number)).headSha : String(input.numberOrRef);
        return { checks: await client.listCheckRuns(input.owner, input.repo, ref) };
      }
      if (!number) throw new Error(`"${input.numberOrRef}" is not an issue number.`);
      return client.getIssue(input.owner, input.repo, number);
    },
    github_pr_create: async (input) => {
      const client = await gh();
      // The default branch is not always "main".
      const base = input.base ?? (await client.getBranchHead(input.owner, input.repo)).branch;
      const pr = await client.createPullRequest({ ...input, base });
      await associate(repoResource("pr", input.owner, input.repo, pr as never, "blocking"));
      return pr;
    },
    github_pr_merge: async (input) => {
      const client = await gh();
      const target = { owner: input.owner, repo: input.repo, pullNumber: input.pullNumber };
      const result = input.auto
        ? await client.enableAutoMerge({
            ...target,
            mergeMethod: input.method.toUpperCase() as "SQUASH" | "MERGE" | "REBASE",
          })
        : await client.mergePullRequest({ ...target, method: input.method });
      // Show the pull request's new state on the thread now; the webhook confirms it later.
      const pr = await client.getPullRequest(input.owner, input.repo, input.pullNumber);
      await associate(repoResource("pr", input.owner, input.repo, pr as never, "blocking"));
      return result;
    },
    github_issue_manage: async (input) => {
      const client = await gh();
      if (input.action === "comment" && input.issueNumber && input.body) {
        await client.createIssueComment(input.owner, input.repo, input.issueNumber, input.body);
        return { commented: true };
      }
      const issue =
        input.action === "create"
          ? await client.createIssue({
              owner: input.owner,
              repo: input.repo,
              title: input.title ?? "Issue",
              body: input.body,
              labels: input.labels,
            })
          : await client.updateIssueState({
              owner: input.owner,
              repo: input.repo,
              issueNumber: input.issueNumber!,
              state: input.action === "close" ? "closed" : "open",
              stateReason: input.stateReason,
            });
      await associate(repoResource("issue", input.owner, input.repo, issue as never, "blocking"));
      return issue;
    },
    github_workflow_runs: async (input) => ({ runs: await (await gh()).listWorkflowRuns(input) }),
    github_webhooks: async (input) => {
      const client = await gh();
      if (input.action === "list") return { webhooks: await client.listWebhooks(input.owner, input.repo) };
      const callbackUrl =
        input.callbackUrl ??
        (await buildSignedWebhookCallbackUrl({
          appOrigin: d.appOrigin,
          clerkUserId: d.userId,
          webhookSecret: d.webhookSecret,
        }));
      return client.ensureRepositoryWebhook({
        owner: input.owner,
        repo: input.repo,
        callbackUrl,
        secret: d.webhookSecret,
        events: input.events,
      });
    },
    github_deployments: async (input) => {
      const client = await gh();
      const nowMs = d.now();
      const deployments = input.kind === "releases" ? [] : await client.listDeployments(input.owner, input.repo, input.perPage);
      const releases = input.kind === "deployments" ? [] : await client.listReleases(input.owner, input.repo, input.perPage);
      for (const deployment of deployments.slice(0, 3)) {
        await associate(
          deploymentToResource({ owner: input.owner, repo: input.repo, deployment, role: "informational", source: "agent_tool", nowMs }),
        );
      }
      for (const release of releases.slice(0, 3)) {
        await associate(
          releaseToResource({ owner: input.owner, repo: input.repo, release, role: "informational", source: "agent_tool", nowMs }),
        );
      }
      return { deployments, releases };
    },

    mockingbird_fleet_control: ({ operation }) => withSandbox(async (port) => {
      const snapshot = "/workspace/emulator-snapshot.json";
      const args = operation === "export_archive" ? ["export", "--out=" + snapshot]
        : operation === "import_archive" ? ["import", "--in=" + snapshot] : [operation];
      const result = await port.exec(["node", SUPERVISOR, "mockingbird", ...args], { cwd: "/workspace", timeoutMs: 120_000 });
      if (result.exitCode !== 0 || result.truncated || (operation !== "start" && operation !== "stop")) return result;

      // The supervisor reports public service names. Never store the admin endpoint or credentials.
      const existing = (await d.resources()).filter((r) => r.type === "service" && !r.url);
      const started = operation === "start" ? JSON.parse(result.stdout).services : [];
      const services = new Set(existing.map((r) => r.displayName));
      if (Array.isArray(started)) {
        for (const name of started) if (typeof name === "string" && /^[\w.-]+$/.test(name)) services.add(name);
      }
      for (const name of services) {
        const running = Array.isArray(started) && started.includes(name);
        const now = d.now();
        await associate({
          type: "service", id: "service:" + name, displayName: name, subtitle: "Emulated service",
          state: running ? "running" : "stopped", resolution: "resolved", role: "informational",
          source: "agent_tool", availableActions: [], metadata: { services: [name] },
          lastSyncedAtMs: now, version: now, staleAfterMs: null,
        });
      }
      return result;
    }),
    mockingbird_discover: () =>
      withSandbox((p) => p.exec(["node", SUPERVISOR, "mockingbird", "status"], { cwd: "/workspace", timeoutMs: 30_000 }), {
        mutates: false,
      }),
  });
}
