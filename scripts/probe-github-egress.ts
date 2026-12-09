#!/usr/bin/env node
/**
 * Probe: does a managed sandbox's HTTPS traffic to GitHub reach the control plane's `Outbound` entrypoint,
 * and does it get the user's credential injected? Run it INSIDE a sandbox on a deployed preview, through the
 * thread's `exec_command` tool (it is baked into the sandbox image):
 *
 *   node /usr/local/share/starling/probe-github-egress.ts [owner/repo] [--json]
 *
 * (`owner/repo` is a repository `git ls-remote` should read; it defaults to octocat/Hello-World.)
 * Locally: `node scripts/probe-github-egress.ts` runs the same checks; outside a sandbox they report "NOT intercepted".
 *
 * It sends NO credentials itself. `Outbound` tags every GitHub response with
 *   x-starling-egress: <injected|anonymous|passthrough|denied>; via=<registration that delivered the request>
 * so a header on the response proves interception, and `injected` plus a 200 from `GET /user` proves the
 * credential was added on the way out. The probe covers every client an agent uses: Node's fetch, curl, git
 * and gh, because each trusts certificates differently. `via` also reveals which `interceptOutboundHttps`
 * address spelling the platform honored (`https:host` or `https:host:443`).
 *
 * Exit code 0 only when every required check passed.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

export type EgressOutcome = "injected" | "anonymous" | "passthrough" | "denied";
export interface EgressObservation {
  readonly outcome: EgressOutcome;
  readonly via: string;
}

export type StepStatus = "pass" | "fail" | "info";
export interface StepResult {
  readonly name: string;
  readonly required: boolean;
  readonly status: StepStatus;
  readonly detail: string;
  readonly via?: string;
}

export interface CommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ProbeDeps {
  readonly fetch: typeof fetch;
  readonly run: (command: string, args: readonly string[], env?: Readonly<Record<string, string>>) => Promise<CommandResult>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fileExists: (path: string) => boolean;
}

export interface ProbeReport {
  readonly steps: readonly StepResult[];
  readonly ok: boolean;
  /** `via` values seen on credentialed responses, e.g. `https:host:443`. */
  readonly viaSeen: readonly string[];
  readonly verdict: string;
}

const HEADER = "x-starling-egress";

/** Parses `injected; via=https:host:443` (the value of the egress header). */
export function parseEgressHeader(value: string | null | undefined): EgressObservation | null {
  if (!value) return null;
  const match = /^\s*(injected|anonymous|passthrough|denied)\s*;\s*via=(\S+)/i.exec(value);
  return match ? { outcome: match[1]!.toLowerCase() as EgressOutcome, via: match[2]! } : null;
}

/** Finds the egress header in raw header dumps: `curl -D -`, `gh api -i`, and `GIT_TRACE_CURL` output alike. */
export function findEgressObservation(text: string): EgressObservation | null {
  const match = new RegExp(`${HEADER}:\\s*([^\\r\\n]+)`, "i").exec(text);
  return match ? parseEgressHeader(match[1]) : null;
}

function describeFailure(error: unknown): string {
  const cause = (error as { cause?: { code?: string; message?: string } } | null)?.cause;
  const code = cause?.code ?? (error as { code?: string } | null)?.code;
  const message = cause?.message ?? (error instanceof Error ? error.message : String(error));
  return code ? `${code}: ${message}` : message;
}

/** Turns what one client saw into a verdict for that client. */
export function classify(name: string, input: { status: number | null; observation: EgressObservation | null; error?: string; extra?: string }): StepResult {
  const required = true;
  const { status, observation, error } = input;
  if (error) {
    return { name, required, status: "fail", detail: `request failed (${error}). If this is a certificate error, the client does not trust the interception CA; if it is a connection error, HTTPS is not being routed.` };
  }
  if (!observation) {
    return { name, required, status: "fail", detail: `NOT intercepted: the response carries no ${HEADER} header (HTTP ${status}), so the request reached GitHub directly without a credential.` };
  }
  const via = observation.via;
  switch (observation.outcome) {
    case "injected":
      return status === 200
        ? { name, required, status: "pass", detail: `intercepted, credential injected, GitHub accepted it (HTTP 200) via=${via}`, via }
        : { name, required, status: "fail", detail: `intercepted and a credential was injected, but ${status ? `GitHub answered HTTP ${status} (token expired, revoked or missing scopes?)` : "the client then failed"} via=${via}`, via };
    case "anonymous":
      return { name, required, status: "fail", detail: `intercepted, but the user has no usable GitHub token, so nothing was injected (HTTP ${status}) via=${via}`, via };
    case "denied":
      return { name, required, status: "fail", detail: `intercepted, but the policy denied the request (HTTP ${status}) via=${via}${input.extra ? `: ${input.extra}` : ""}`, via };
    case "passthrough":
      return { name, required, status: "fail", detail: `intercepted but not credentialed (HTTP ${status}) via=${via}`, via };
  }
}

async function fetchProbe(deps: ProbeDeps, name: string, url: string): Promise<StepResult> {
  try {
    const response = await deps.fetch(url, { redirect: "manual", headers: { accept: "application/vnd.github+json", "user-agent": "starling-egress-probe" } });
    const observation = parseEgressHeader(response.headers.get(HEADER));
    const body = observation?.outcome === "denied" ? (await response.text()).slice(0, 200).trim() : undefined;
    return classify(name, { status: response.status, observation, extra: body });
  } catch (error) {
    return classify(name, { status: null, observation: null, error: describeFailure(error) });
  }
}

async function commandProbe(deps: ProbeDeps, name: string, command: string, args: string[], env: Record<string, string> = {}, expectStatus: (r: CommandResult) => number | null): Promise<StepResult> {
  const result = await deps.run(command, args, env);
  if (result.code === 127) {
    return { name, required: false, status: "info", detail: `${command} is not installed in this environment; skipped` };
  }
  const text = `${result.stdout}\n${result.stderr}`;
  const observation = findEgressObservation(text);
  if (!observation) {
    const status = expectStatus(result);
    if (status) return classify(name, { status, observation: null }); // GitHub answered, with no tag: it was never intercepted
    const tail = result.stderr.split("\n").filter((l) => l && !/^\d\d:\d\d:\d\d\.\d+ /.test(l)).slice(-2).join(" | ").slice(0, 240);
    return classify(name, { status: null, observation: null, error: `exit ${result.code}${tail ? `: ${tail}` : ""}` });
  }
  return classify(name, { status: expectStatus(result), observation });
}

function statusFromHeaderDump(text: string): number | null {
  const match = /^HTTP\/[\d.]+\s+(\d{3})/m.exec(text);
  return match ? Number(match[1]) : null;
}

export async function runProbe(deps: ProbeDeps, repo = "octocat/Hello-World"): Promise<ProbeReport> {
  const steps: StepResult[] = [];

  const bundle = deps.env.GIT_SSL_CAINFO ?? deps.env.SSL_CERT_FILE;
  steps.push({
    name: "trust configuration",
    required: false,
    status: bundle && deps.fileExists(bundle) ? "info" : "fail",
    detail: bundle
      ? `${bundle} ${deps.fileExists(bundle) ? "exists" : "is MISSING"} (GIT_SSL_CAINFO=${deps.env.GIT_SSL_CAINFO ?? "unset"}, SSL_CERT_FILE=${deps.env.SSL_CERT_FILE ?? "unset"}, NODE_EXTRA_CA_CERTS=${deps.env.NODE_EXTRA_CA_CERTS ?? "unset"})`
      : "no CA bundle variables are set: run this through the thread's exec_command, which sets them",
  });

  steps.push(await fetchProbe(deps, "node fetch  GET https://api.github.com/user", "https://api.github.com/user"));

  steps.push(
    await commandProbe(deps, "curl        GET https://api.github.com/user", "curl", ["-sS", "-m", "30", "-D", "-", "-o", "/dev/null", "https://api.github.com/user"], {}, (r) => statusFromHeaderDump(r.stdout)),
  );

  steps.push(
    await commandProbe(
      deps,
      `git         ls-remote https://github.com/${repo}.git HEAD`,
      "git",
      ["ls-remote", `https://github.com/${repo}.git`, "HEAD"],
      { GIT_TRACE_CURL: "1", GIT_TRACE_CURL_NO_DATA: "1", GIT_TERMINAL_PROMPT: "0" },
      // A public repo answers 200 whether or not a credential was added; the injected tag plus exit 0 is the proof.
      (r) => (r.code === 0 ? 200 : 0),
    ),
  );

  steps.push(await commandProbe(deps, "gh          api user", "gh", ["api", "user", "--include"], {}, (r) => statusFromHeaderDump(r.stdout)));

  // Controls: what the egress allowlist does to traffic that is not GitHub.
  try {
    const http = await deps.fetch("http://example.com/", { redirect: "manual" });
    const blocked = http.status === 403 && /Starling sandbox egress policy/.test(await http.text());
    steps.push({ name: "control     plain HTTP to example.com is blocked", required: false, status: blocked ? "pass" : "info", detail: blocked ? "blocked by the catch-all (HTTP interception works)" : `HTTP ${http.status}: plain HTTP is not being filtered` });
  } catch (error) {
    steps.push({ name: "control     plain HTTP to example.com is blocked", required: false, status: "info", detail: `request failed (${describeFailure(error)}); treated as blocked` });
  }
  try {
    const https = await deps.fetch("https://example.com/", { redirect: "manual" });
    const filtered = https.status === 403 && /Starling sandbox egress policy/.test(await https.text());
    steps.push({
      name: "control     HTTPS to example.com is blocked",
      required: false,
      status: "info",
      detail: filtered ? "blocked: the egress allowlist covers all HTTPS" : `HTTP ${https.status}: HTTPS to hosts that are not registered for interception is NOT filtered (the allowlist only applies to plain HTTP and the GitHub hosts)`,
    });
  } catch (error) {
    steps.push({ name: "control     HTTPS to example.com is blocked", required: false, status: "info", detail: `request failed (${describeFailure(error)})` });
  }

  const required = steps.filter((s) => s.required);
  const ok = required.length > 0 && required.every((s) => s.status === "pass" || s.status === "info");
  const viaSeen = [...new Set(steps.filter((s) => s.status === "pass" && s.via).map((s) => s.via!))];
  const failed = required.filter((s) => s.status === "fail").map((s) => s.name.split(/\s{2,}/)[0]!.trim());
  const passed = required.filter((s) => s.status === "pass").map((s) => s.name.split(/\s{2,}/)[0]!.trim());
  const verdict = ok
    ? `HTTPS interception and credential injection WORK for ${passed.join(", ")}${viaSeen.length ? `; address spelling that delivered: ${viaSeen.map((v) => v.replace(/^https:/, "")).join(", ")}` : ""}. Only that spelling is proven; the other may be unsupported.${passed.length < 4 ? " Some clients were skipped (not installed), so this is not a full confirmation." : ""}`
    : `NOT CONFIRMED: failed for ${failed.join(", ") || "all clients"}. Do not remove the github_* tools.`;
  return { steps, ok, viaSeen, verdict };
}

export function formatReport(report: ProbeReport): string {
  const mark: Record<StepStatus, string> = { pass: "PASS", fail: "FAIL", info: "INFO" };
  const lines = report.steps.map((s) => `[${mark[s.status]}] ${s.name}\n       ${s.detail}`);
  return `${lines.join("\n")}\n\nVERDICT: ${report.verdict}\n`;
}

function realDeps(): ProbeDeps {
  return {
    fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(30_000) }),
    env: process.env,
    fileExists: existsSync,
    run: (command, args, env = {}) =>
      new Promise((resolve) => {
        const child = spawn(command, [...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c: Buffer) => (stdout += c));
        child.stderr.on("data", (c: Buffer) => (stderr += c));
        child.on("error", (e: NodeJS.ErrnoException) => resolve({ code: e.code === "ENOENT" ? 127 : 1, stdout, stderr: `${stderr}${e.message}` }));
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      }),
  };
}

async function main(argv: string[]): Promise<void> {
  const json = argv.includes("--json");
  const repo = argv.find((a) => /^[\w.-]+\/[\w.-]+$/.test(a));
  const report = await runProbe(realDeps(), repo);
  process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
