import { isDnsHostname, resourceHostname } from "../../domain/hostnames.ts";

/**
 * Minimal Cloudflare REST client for machine provisioning (Tunnel, DNS) and the one-time
 * bootstrap script (Access, R2). `fetch` is injectable. Credentials are only ever sent in the
 * Authorization header and are never included in errors, logs or return values.
 */

export interface CloudflareApiConfig {
  readonly accountId: string;
  readonly apiToken: string;
  readonly zoneId: string;
  /** Hostname suffix appended with a hyphen, e.g. `machines.starling.codes`. */
  readonly machinesDomain: string;
  readonly fetch?: typeof fetch;
  /** Defaults to https://api.cloudflare.com/client/v4 (overridden in tests). */
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
}

export class CloudflareApiError extends Error {
  override readonly name = "CloudflareApiError";
  readonly operation: string;
  /** HTTP status; 0 when the request never completed. */
  readonly status: number;
  readonly codes: readonly number[];
  constructor(operation: string, status: number, codes: readonly number[], detail: string) {
    super(`Cloudflare ${operation} failed (HTTP ${status}${codes.length ? `, code ${codes.join("/")}` : ""})${detail ? `: ${detail}` : ""}`);
    this.operation = operation;
    this.status = status;
    this.codes = codes;
  }
  get notFound(): boolean {
    return this.status === 404;
  }
}

interface Envelope<T> {
  readonly success?: boolean;
  readonly errors?: ReadonlyArray<{ code?: number; message?: string }>;
  readonly result?: T;
}

export interface TunnelInfo {
  readonly id: string;
  readonly token: string | null;
}

export interface AccessServiceTokenResult {
  readonly id: string;
  readonly clientId: string;
  /** Present only when the token was just created or rotated (Cloudflare returns it once). */
  readonly clientSecret: string | null;
  readonly created: boolean;
}

export interface AccessAppResult {
  readonly appId: string;
  readonly policyId: string;
  readonly created: boolean;
}

/** DNS-safe, single-level hostname: `<machineId>-<machinesDomain>`. Underscores become hyphens. */
export function machineHostname(machineId: string, machinesDomain: string): string {
  const label = machineId.toLowerCase().replace(/_/g, "-");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
    throw new Error("Machine id cannot be used as a DNS label.");
  }
  if (!isDnsHostname(machinesDomain)) {
    throw new Error("Invalid machines domain.");
  }
  return resourceHostname(label, machinesDomain);
}

export class CloudflareApi {
  readonly #cfg: CloudflareApiConfig;
  readonly #fetch: typeof fetch;

  constructor(config: CloudflareApiConfig) {
    for (const k of ["accountId", "apiToken", "zoneId", "machinesDomain"] as const) {
      if (!config[k]) throw new Error(`CloudflareApi: ${k} is required`);
    }
    this.#cfg = config;
    this.#fetch = config.fetch ?? ((input, init) => fetch(input, init));
  }

  get machinesDomain(): string {
    return this.#cfg.machinesDomain;
  }

  hostnameFor(machineId: string): string {
    return machineHostname(machineId, this.#cfg.machinesDomain);
  }

  async #call<T>(operation: string, method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.#cfg.baseUrl ?? "https://api.cloudflare.com/client/v4"}${path}`;
    let res: Response;
    try {
      res = await this.#fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${this.#cfg.apiToken}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.#cfg.timeoutMs ?? 15_000),
      });
    } catch (error) {
      // Only the error class is reported: never echo message/URL text from the transport.
      throw new CloudflareApiError(operation, 0, [], error instanceof Error ? error.name : "network error");
    }
    let envelope: Envelope<T> | null = null;
    try {
      envelope = (await res.json()) as Envelope<T>;
    } catch {
      envelope = null;
    }
    if (!res.ok || envelope === null || envelope.success === false) {
      const errors = envelope?.errors ?? [];
      const codes = errors.map((e) => e.code).filter((c): c is number => typeof c === "number");
      const detail = errors
        .map((e) => e.message ?? "")
        .filter(Boolean)
        .join("; ")
        .replaceAll(this.#cfg.apiToken, "[redacted]")
        .slice(0, 300);
      throw new CloudflareApiError(operation, res.ok ? 502 : res.status, codes, detail);
    }
    return envelope.result as T;
  }

  #acct(path: string): string {
    return `/accounts/${encodeURIComponent(this.#cfg.accountId)}${path}`;
  }

  #zone(path: string): string {
    return `/zones/${encodeURIComponent(this.#cfg.zoneId)}${path}`;
  }

  // --- Tunnel -----------------------------------------------------------------------------

  async createTunnel(name: string): Promise<TunnelInfo> {
    const r = await this.#call<{ id: string; token?: string }>("createTunnel", "POST", this.#acct("/cfd_tunnel"), {
      name,
      config_src: "cloudflare",
    });
    if (!r?.id) throw new CloudflareApiError("createTunnel", 502, [], "response missing tunnel id");
    return { id: r.id, token: typeof r.token === "string" && r.token ? r.token : null };
  }

  async getTunnelToken(tunnelId: string): Promise<string> {
    const token = await this.#call<string>("getTunnelToken", "GET", this.#acct(`/cfd_tunnel/${encodeURIComponent(tunnelId)}/token`));
    if (typeof token !== "string" || !token) throw new CloudflareApiError("getTunnelToken", 502, [], "response missing token");
    return token;
  }

  /** Single ingress rule plus the mandatory catch-all. */
  async putTunnelIngress(tunnelId: string, hostname: string, service: string): Promise<void> {
    await this.#call("putTunnelIngress", "PUT", this.#acct(`/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`), {
      config: { ingress: [{ hostname, service }, { service: "http_status:404" }] },
    });
  }

  async disconnectTunnel(tunnelId: string): Promise<void> {
    await this.#call("disconnectTunnel", "DELETE", this.#acct(`/cfd_tunnel/${encodeURIComponent(tunnelId)}/connections`));
  }

  async deleteTunnel(tunnelId: string): Promise<void> {
    await this.#call("deleteTunnel", "DELETE", this.#acct(`/cfd_tunnel/${encodeURIComponent(tunnelId)}`));
  }

  // --- DNS --------------------------------------------------------------------------------

  async createDnsRecord(hostname: string, tunnelId: string): Promise<{ id: string }> {
    const r = await this.#call<{ id: string }>("createDnsRecord", "POST", this.#zone("/dns_records"), {
      type: "CNAME",
      name: hostname,
      content: `${tunnelId}.cfargotunnel.com`,
      proxied: true,
    });
    if (!r?.id) throw new CloudflareApiError("createDnsRecord", 502, [], "response missing record id");
    return { id: r.id };
  }

  async findDnsRecordId(hostname: string): Promise<string | null> {
    const rows = await this.#call<Array<{ id: string; name?: string }>>(
      "findDnsRecordId",
      "GET",
      this.#zone(`/dns_records?type=CNAME&name=${encodeURIComponent(hostname)}`),
    );
    return rows?.find((r) => r.name === undefined || r.name === hostname)?.id ?? null;
  }

  async deleteDnsRecord(recordId: string): Promise<void> {
    await this.#call("deleteDnsRecord", "DELETE", this.#zone(`/dns_records/${encodeURIComponent(recordId)}`));
  }

  // --- R2 / Access (bootstrap script only) --------------------------------------------------

  async ensureR2Bucket(name: string): Promise<{ created: boolean }> {
    try {
      await this.#call("getR2Bucket", "GET", this.#acct(`/r2/buckets/${encodeURIComponent(name)}`));
      return { created: false };
    } catch (error) {
      if (!(error instanceof CloudflareApiError) || !error.notFound) throw error;
    }
    await this.#call("createR2Bucket", "POST", this.#acct("/r2/buckets"), { name });
    return { created: true };
  }

  /**
   * Idempotent. An existing token's secret cannot be read back, so `clientSecret` is null unless
   * the token was created now (or `rotate` is set, which issues a new secret).
   * Creation and lookup are validated against the live API; rotation remains unverified live.
   */
  async ensureAccessServiceToken(name: string, options: { rotate?: boolean } = {}): Promise<AccessServiceTokenResult> {
    const existing = await this.#call<Array<{ id: string; name: string; client_id: string }> | null>(
      "listAccessServiceTokens",
      "GET",
      this.#acct(`/access/service_tokens?name=${encodeURIComponent(name)}&per_page=100`),
    );
    const found = existing?.find((t) => t.name === name);
    if (found && !options.rotate) {
      return { id: found.id, clientId: found.client_id, clientSecret: null, created: false };
    }
    if (found) {
      const r = await this.#call<{ client_id?: string; client_secret: string }>(
        "rotateAccessServiceToken",
        "POST",
        this.#acct(`/access/service_tokens/${encodeURIComponent(found.id)}/rotate`),
      );
      return { id: found.id, clientId: r.client_id ?? found.client_id, clientSecret: r.client_secret, created: false };
    }
    const r = await this.#call<{ id: string; client_id: string; client_secret: string }>(
      "createAccessServiceToken",
      "POST",
      this.#acct("/access/service_tokens"),
      { name, duration: "8760h" },
    );
    return { id: r.id, clientId: r.client_id, clientSecret: r.client_secret, created: true };
  }

  /**
   * Access application on `*-<machinesDomain>` with a single Service Auth policy
   * (decision `non_identity`) that includes only the given service token. Idempotent: an existing
   * app/policy is reconciled in place. Creation and reconciliation are validated against the live API.
   */
  async ensureMachinesAccessApp(params: { name: string; serviceTokenId: string }): Promise<AccessAppResult> {
    const domain = `*-${this.#cfg.machinesDomain}`;
    const apps = await this.#call<Array<{ id: string; domain?: string }> | null>(
      "listAccessApps",
      "GET",
      this.#acct("/access/apps?per_page=100"),
    );
    let appId = apps?.find((a) => a.domain === domain)?.id;
    let created = false;
    if (!appId) {
      const app = await this.#call<{ id: string }>("createAccessApp", "POST", this.#acct("/access/apps"), {
        name: params.name,
        domain,
        type: "self_hosted",
        session_duration: "24h",
        app_launcher_visible: false,
      });
      appId = app.id;
      created = true;
    }
    const policyBody = {
      name: `${params.name} service auth`,
      decision: "non_identity",
      include: [{ service_token: { token_id: params.serviceTokenId } }],
      precedence: 1,
    };
    const policies = await this.#call<Array<{ id: string; name: string }> | null>(
      "listAccessPolicies",
      "GET",
      this.#acct(`/access/apps/${encodeURIComponent(appId)}/policies`),
    );
    const policy = policies?.find((p) => p.name === policyBody.name);
    if (policy) {
      await this.#call("updateAccessPolicy", "PUT", this.#acct(`/access/apps/${encodeURIComponent(appId)}/policies/${encodeURIComponent(policy.id)}`), policyBody);
      return { appId, policyId: policy.id, created };
    }
    const p = await this.#call<{ id: string }>("createAccessPolicy", "POST", this.#acct(`/access/apps/${encodeURIComponent(appId)}/policies`), policyBody);
    return { appId, policyId: p.id, created: true };
  }
}
