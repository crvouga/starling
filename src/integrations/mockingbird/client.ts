/**
 * Official Mockingbird fleet & service admin HTTP client.
 * Integrates Mockingbird's capability discovery contract (v1), namespace management,
 * state inspection, snapshots, portable archives, virtual clock, faults, latency,
 * request journals, and notifications — never hardcoding service capabilities.
 */

export interface MockingbirdFleetDiscovery {
  readonly capabilityVersion?: number;
  readonly adminBase: string;
  readonly dashboard?: string;
  readonly services: Record<
    string,
    {
      readonly url: string;
      readonly protocol?: string;
      readonly target?: string;
      readonly healthy?: boolean;
      readonly adminUrl?: string;
    }
  >;
  readonly routes?: readonly string[];
}

export interface MockingbirdFleetStatus {
  readonly ready: boolean;
  readonly adminBase: string;
  readonly dashboardUrl?: string;
  readonly capabilityVersion: number;
  readonly services: readonly MockingbirdServiceSummary[];
  readonly clock?: { readonly now: string; readonly frozen: boolean };
}

export interface MockingbirdServiceSummary {
  readonly name: string;
  readonly target: string;
  readonly protocol: string;
  readonly url: string;
  readonly healthy: boolean;
  readonly adminBase?: string;
}

export interface MockingbirdClockCommand {
  readonly action: "set" | "advance" | "freeze" | "unfreeze";
  readonly value?: string | number;
}

export interface MockingbirdFaultConfig {
  readonly service: string;
  readonly path?: string;
  readonly status: number;
  readonly probability?: number;
  readonly message?: string;
}

export interface MockingbirdNotification {
  readonly id: string;
  readonly channel: "email" | "sms" | "push" | "chat";
  readonly to: string;
  readonly from?: string;
  readonly subject?: string;
  readonly preview: string;
  readonly createdAt: string;
  readonly raw?: unknown;
}

export interface MockingbirdClientOptions {
  readonly adminBase: string;
  readonly dashboardBase?: string;
  readonly adminKey?: string;
  readonly fetchImpl?: typeof fetch;
}

export class MockingbirdFleetClient {
  readonly #adminBase: string;
  readonly #dashboardBase?: string;
  readonly #adminKey?: string;
  readonly #fetch: typeof fetch;

  constructor(options: MockingbirdClientOptions) {
    this.#adminBase = options.adminBase.replace(/\/+$/, "");
    this.#dashboardBase = options.dashboardBase?.replace(/\/+$/, "");
    this.#adminKey = options.adminKey;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  #headers(extra?: Record<string, string>): Headers {
    const headers = new Headers(extra);
    if (this.#adminKey) {
      headers.set("x-mockingbird-admin-key", this.#adminKey);
    }
    return headers;
  }

  async #requestJson<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await this.#fetch(url, {
      ...init,
      headers: this.#headers(
        init?.body ? { "content-type": "application/json" } : undefined,
      ),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Mockingbird control call ${url} failed (${res.status}): ${body}`);
    }
    return (await res.json()) as T;
  }

  /**
   * Discover fleet capability contract & running services dynamically from Mockingbird.
   */
  async discover(): Promise<MockingbirdFleetDiscovery> {
    const raw = await this.#requestJson<Record<string, unknown>>(this.#adminBase);
    const servicesRaw = (raw.services ?? {}) as Record<
      string,
      { url?: string; protocol?: string; target?: string; healthy?: boolean; adminUrl?: string }
    >;
    const services: MockingbirdFleetDiscovery["services"] = {};
    for (const [name, entry] of Object.entries(servicesRaw)) {
      services[name] = {
        url: entry.url ?? "",
        protocol: entry.protocol ?? "http",
        target: entry.target ?? name,
        healthy: entry.healthy ?? true,
        adminUrl: entry.adminUrl,
      };
    }
    return {
      capabilityVersion: Number(raw.capabilityVersion ?? 1),
      adminBase: this.#adminBase,
      dashboard: typeof raw.dashboard === "string" ? raw.dashboard : this.#dashboardBase,
      services,
      routes: Array.isArray(raw.routes) ? raw.routes.map(String) : undefined,
    };
  }

  async status(): Promise<MockingbirdFleetStatus> {
    const raw = await this.#requestJson<Record<string, unknown>>(`${this.#adminBase}/status`);
    const servicesMap = (raw.services ?? {}) as Record<string, Record<string, unknown>>;
    const services: MockingbirdServiceSummary[] = Object.entries(servicesMap).map(
      ([name, svc]) => ({
        name,
        target: String(svc.target ?? name),
        protocol: String(svc.protocol ?? "http"),
        url: String(svc.url ?? ""),
        healthy: svc.healthy !== false && svc.status !== "failed",
        adminBase: typeof svc.adminBase === "string" ? svc.adminBase : undefined,
      }),
    );
    return {
      ready: raw.ready !== false,
      adminBase: this.#adminBase,
      dashboardUrl: this.#dashboardBase,
      capabilityVersion: Number(raw.capabilityVersion ?? 1),
      services,
      clock: raw.clock as MockingbirdFleetStatus["clock"],
    };
  }

  async waitUntilIdle(namespace = "default"): Promise<{ idle: boolean; detail?: unknown }> {
    const res = await this.#fetch(
      `${this.#adminBase}/wait-until-idle?namespace=${encodeURIComponent(namespace)}`,
      { method: "POST", headers: this.#headers() },
    );
    if (res.status === 409) {
      return { idle: false, detail: await res.json().catch(() => null) };
    }
    if (!res.ok) {
      throw new Error(`wait-until-idle failed (${res.status})`);
    }
    return { idle: true };
  }

  async reset(namespace = "default", services?: readonly string[]): Promise<void> {
    await this.#requestJson(
      `${this.#adminBase}/namespaces/${encodeURIComponent(namespace)}/reset`,
      {
        method: "POST",
        body: JSON.stringify(services ? { services } : {}),
      },
    );
  }

  async getClock(namespace = "default"): Promise<{ now: string; frozen: boolean }> {
    return this.#requestJson(
      `${this.#adminBase}/clock?namespace=${encodeURIComponent(namespace)}`,
    );
  }

  async updateClock(
    command: MockingbirdClockCommand,
    namespace = "default",
  ): Promise<{ now: string; frozen: boolean }> {
    const payload =
      command.action === "set"
        ? { set: command.value }
        : command.action === "advance"
          ? { advance: command.value }
          : command.action === "freeze"
            ? { freeze: true }
            : { freeze: false };
    return this.#requestJson(
      `${this.#adminBase}/clock?namespace=${encodeURIComponent(namespace)}`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  }

  async createSnapshot(
    namespace = "default",
    label?: string,
  ): Promise<{ id: string; label?: string }> {
    return this.#requestJson(
      `${this.#adminBase}/namespaces/${encodeURIComponent(namespace)}/snapshots`,
      {
        method: "POST",
        body: JSON.stringify(label ? { label } : {}),
      },
    );
  }

  async restoreSnapshot(snapshotId: string, namespace = "default"): Promise<void> {
    await this.#requestJson(
      `${this.#adminBase}/namespaces/${encodeURIComponent(namespace)}/snapshots/${encodeURIComponent(snapshotId)}/restore`,
      { method: "POST", body: "{}" },
    );
  }

  /**
   * Export a portable archive for durable R2 persistence across sandbox sleep/wake.
   */
  async exportArchive(options?: {
    namespace?: string;
    allNamespaces?: boolean;
    services?: readonly string[];
  }): Promise<unknown> {
    const query = options?.namespace
      ? `?namespace=${encodeURIComponent(options.namespace)}`
      : "";
    return this.#requestJson(`${this.#adminBase}/archives/export${query}`, {
      method: "POST",
      body: JSON.stringify({
        allNamespaces: options?.allNamespaces ?? false,
        services: options?.services,
      }),
    });
  }

  async importArchive(archive: unknown, namespace?: string): Promise<void> {
    await this.#requestJson(`${this.#adminBase}/archives/import`, {
      method: "POST",
      body: JSON.stringify(namespace ? { archive, namespace } : { archive }),
    });
  }

  async inspectServiceState(serviceBaseUrl: string): Promise<unknown> {
    return this.#requestJson(`${serviceBaseUrl.replace(/\/+$/, "")}/__admin/state`);
  }

  async inspectServiceJournal(serviceBaseUrl: string): Promise<unknown> {
    return this.#requestJson(`${serviceBaseUrl.replace(/\/+$/, "")}/__admin/journal`);
  }

  async injectFault(serviceBaseUrl: string, fault: Omit<MockingbirdFaultConfig, "service">): Promise<void> {
    await this.#requestJson(`${serviceBaseUrl.replace(/\/+$/, "")}/__admin/faults`, {
      method: "POST",
      body: JSON.stringify(fault),
    });
  }

  async setLatency(serviceBaseUrl: string, delayMs: number): Promise<void> {
    await this.#requestJson(`${serviceBaseUrl.replace(/\/+$/, "")}/__admin/latency`, {
      method: "PUT",
      body: JSON.stringify({ delayMs }),
    });
  }

  async listNotifications(): Promise<readonly MockingbirdNotification[]> {
    if (!this.#dashboardBase) return [];
    const res = await this.#fetch(`${this.#dashboardBase}/api/notifications`, {
      headers: this.#headers(),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { notifications?: MockingbirdNotification[] } | MockingbirdNotification[];
    return Array.isArray(data) ? data : (data.notifications ?? []);
  }
}
