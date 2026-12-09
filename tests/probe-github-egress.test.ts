import { describe, expect, it } from "vitest";
import { classify, findEgressObservation, formatReport, parseEgressHeader, runProbe, type CommandResult, type ProbeDeps } from "../scripts/probe-github-egress.ts";

const TAG = (outcome: string, via: string) => `${outcome}; via=${via}`;

/** A sandbox where every client's HTTPS to GitHub is (or is not) delivered to Outbound. */
function world(options: { header?: string | null; status?: number; fetchError?: unknown; gitCode?: number; missing?: string[]; httpsFiltered?: boolean } = {}): ProbeDeps {
  const header = options.header === undefined ? TAG("injected", "https:host:443") : options.header;
  const status = options.status ?? 200;
  return {
    env: { GIT_SSL_CAINFO: "/etc/ssl/certs/starling-ca-bundle.crt", SSL_CERT_FILE: "/etc/ssl/certs/starling-ca-bundle.crt" },
    fileExists: () => true,
    fetch: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("http://example.com")) return new Response("Blocked by Starling sandbox egress policy: x\n", { status: 403 });
      if (url.startsWith("https://example.com")) {
        return options.httpsFiltered ? new Response("Blocked by Starling sandbox egress policy: x\n", { status: 403 }) : new Response("ok");
      }
      if (options.fetchError) throw options.fetchError;
      return new Response("{}", { status, headers: header ? { "x-starling-egress": header } : {} });
    }) as typeof fetch,
    run: async (command): Promise<CommandResult> => {
      if (options.missing?.includes(command)) return { code: 127, stdout: "", stderr: `${command}: not found` };
      const tag = header ? `x-starling-egress: ${header}\r\n` : "";
      if (command === "curl") return { code: 0, stdout: `HTTP/2 ${status}\r\n${tag}\r\n`, stderr: "" };
      if (command === "gh") return { code: status === 200 ? 0 : 1, stdout: `HTTP/2.0 ${status} OK\r\n${tag}\r\n{}`, stderr: "" };
      // git: GIT_TRACE_CURL prints response headers on stderr
      return { code: options.gitCode ?? 0, stdout: "abc\tHEAD\n", stderr: `12:00:00.000000 http.c:753  <= Recv header: HTTP/2 ${status}\n12:00:00.000001 http.c:753  <= Recv header: ${tag.trim()}\n` };
    },
  };
}

describe("egress header parsing", () => {
  it("parses outcome and via, and finds the header in curl, gh and git trace output", () => {
    expect(parseEgressHeader("injected; via=https:host:443")).toEqual({ outcome: "injected", via: "https:host:443" });
    expect(parseEgressHeader("denied; via=http")).toEqual({ outcome: "denied", via: "http" });
    expect(parseEgressHeader("garbage")).toBeNull();
    expect(parseEgressHeader(null)).toBeNull();
    expect(findEgressObservation("HTTP/2 200\r\nX-Starling-Egress: injected; via=https:host\r\n\r\n")).toEqual({ outcome: "injected", via: "https:host" });
    expect(findEgressObservation("12:00 http.c:753  <= Recv header: x-starling-egress: anonymous; via=https:host\n")).toEqual({ outcome: "anonymous", via: "https:host" });
    expect(findEgressObservation("nothing here")).toBeNull();
  });
});

describe("classify", () => {
  it("passes only when intercepted, injected and accepted by GitHub", () => {
    expect(classify("c", { status: 200, observation: { outcome: "injected", via: "https:host" } }).status).toBe("pass");
    for (const [status, outcome] of [[401, "injected"], [200, "anonymous"], [403, "denied"], [200, "passthrough"]] as const) {
      expect(classify("c", { status, observation: { outcome, via: "https:host" } }).status, `${status} ${outcome}`).toBe("fail");
    }
  });

  it("says plainly when traffic was not intercepted, or the client failed", () => {
    expect(classify("c", { status: 401, observation: null }).detail).toMatch(/NOT intercepted/);
    expect(classify("c", { status: null, observation: null, error: "UNABLE_TO_VERIFY_LEAF_SIGNATURE: x" }).detail).toMatch(/certificate/);
  });
});

describe("probe run", () => {
  it("confirms when node, curl, git and gh all see an injected credential, and reports the address spelling", async () => {
    const report = await runProbe(world());
    expect(report.ok).toBe(true);
    expect(report.viaSeen).toEqual(["https:host:443"]);
    expect(report.verdict).toContain("node fetch, curl, git, gh");
    expect(report.verdict).toContain("host:443");
    expect(formatReport(report)).toContain("VERDICT: HTTPS interception and credential injection WORK");
  });

  it("fails when HTTPS reaches GitHub directly (interception is HTTP-only)", async () => {
    const report = await runProbe(world({ header: null, status: 401 }));
    expect(report.ok).toBe(false);
    expect(report.verdict).toMatch(/NOT CONFIRMED/);
    expect(report.steps.filter((s) => s.required).every((s) => s.status === "fail" && /NOT intercepted/.test(s.detail))).toBe(true);
  });

  it("fails on a certificate error, and when the user has no token", async () => {
    const tls = await runProbe(world({ fetchError: Object.assign(new TypeError("fetch failed"), { cause: { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE", message: "unable to verify the first certificate" } }) }));
    expect(tls.ok).toBe(false);
    expect(tls.steps[1]!.detail).toContain("UNABLE_TO_VERIFY_LEAF_SIGNATURE");

    const anonymous = await runProbe(world({ header: TAG("anonymous", "https:host"), status: 401 }));
    expect(anonymous.ok).toBe(false);
    expect(anonymous.steps.find((s) => s.name.startsWith("curl"))!.detail).toMatch(/no usable GitHub token/);
  });

  it("fails when git cannot complete even though the request was tagged", async () => {
    const report = await runProbe(world({ gitCode: 128 }));
    expect(report.ok).toBe(false);
    expect(report.steps.find((s) => s.name.startsWith("git"))!.status).toBe("fail");
  });

  it("skips a client that is not installed, and says the confirmation is partial", async () => {
    const report = await runProbe(world({ missing: ["gh"] }));
    expect(report.ok).toBe(true);
    expect(report.steps.find((s) => s.name.startsWith("gh"))!.status).toBe("info");
    expect(report.verdict).toContain("not a full confirmation");
  });

  it("reports whether HTTPS to other hosts is filtered, without failing the probe", async () => {
    const open = await runProbe(world());
    expect(open.steps.find((s) => s.name.includes("HTTPS to example.com"))!.detail).toMatch(/NOT filtered/);
    const filtered = await runProbe(world({ httpsFiltered: true }));
    expect(filtered.steps.find((s) => s.name.includes("HTTPS to example.com"))!.detail).toMatch(/covers all HTTPS/);
    expect(filtered.ok).toBe(true);
  });
});
