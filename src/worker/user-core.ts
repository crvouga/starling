import {
  addSandboxUsage,
  checkComputeQuota,
  CONTAINER_PROFILES,
  createEmptyUsageCounters,
  estimateMonthlyCost,
  type CostBreakdown,
  type QuotaDecision,
  type UsageCounters,
} from "../domain/cost.ts";
import type { ThreadSection } from "../domain/lifecycle.ts";
import type { ThreadSummary } from "../domain/thread.ts";
import {
  DEFAULT_USER_PREFERENCES,
  systemClock,
  type Clock,
  type ProviderAuthMode,
  type UserPreferences,
} from "../domain/types.ts";
import type { SqlStoragePort } from "./storage.ts";

export interface UserProfile {
  readonly userId: string;
  readonly login: string;
  readonly name: string | null;
  readonly avatarUrl: string | null;
  readonly githubConnected: boolean;
  readonly githubLogin: string | null;
  readonly aiProviderMode: ProviderAuthMode;
  readonly aiProviderLabel: string;
  readonly preferences: UserPreferences;
}

export interface StoredProviderCredentials {
  readonly githubToken?: string | null;
  readonly githubLogin?: string | null;
  readonly openaiApiKey?: string | null;
  readonly openaiSiwcAccessToken?: string | null;
  readonly openaiSiwcRefreshToken?: string | null;
  readonly openaiSiwcAccountId?: string | null;
  readonly openaiSiwcPlanType?: string | null;
  readonly openaiSiwcExpiresAtMs?: number | null;
}

export interface UserUsageReport {
  readonly counters: UsageCounters;
  readonly cost: CostBreakdown;
  readonly activeSandboxes: readonly string[];
  readonly maxConcurrentSandboxes: number;
  readonly monthlyBudgetUsd: number;
}

export class UserCore {
  readonly #sql: SqlStoragePort;
  readonly #clock: Clock;

  constructor(sql: SqlStoragePort, clock: Clock = systemClock) {
    this.#sql = sql;
    this.#clock = clock;
    this.#initSchema();
  }

  #initSchema(): void {
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS user_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        user_id TEXT NOT NULL,
        login TEXT NOT NULL,
        name TEXT,
        avatar_url TEXT,
        preferences_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS provider_credentials (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        payload_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS thread_index (
        thread_id TEXT PRIMARY KEY,
        section TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        summary_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_thread_section_updated
        ON thread_index(section, updated_at_ms DESC);
      CREATE TABLE IF NOT EXISTS resource_thread_index (
        resource_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (resource_id, thread_id)
      );
      CREATE TABLE IF NOT EXISTS active_sandboxes (
        sandbox_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        started_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS usage_monthly (
        period_key TEXT PRIMARY KEY,
        counters_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_transactions (
        state TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        delivery_id TEXT PRIMARY KEY,
        received_at_ms INTEGER NOT NULL
      );
    `);
  }

  ensureProfile(params: {
    userId: string;
    login: string;
    name?: string | null;
    avatarUrl?: string | null;
  }): UserProfile {
    const rows = this.#sql
      .exec<{
        user_id: string;
        login: string;
        name: string | null;
        avatar_url: string | null;
        preferences_json: string;
      }>("SELECT user_id, login, name, avatar_url, preferences_json FROM user_meta WHERE id = 1")
      .toArray();

    const nowMs = this.#clock.now();
    if (rows.length === 0) {
      this.#sql.exec(
        "INSERT INTO user_meta (id, user_id, login, name, avatar_url, preferences_json, updated_at_ms) VALUES (1, ?, ?, ?, ?, ?, ?)",
        params.userId,
        params.login,
        params.name ?? null,
        params.avatarUrl ?? null,
        JSON.stringify(DEFAULT_USER_PREFERENCES),
        nowMs,
      );
    } else if (params.login && rows[0]!.login !== params.login) {
      this.#sql.exec(
        "UPDATE user_meta SET login = ?, name = COALESCE(?, name), avatar_url = COALESCE(?, avatar_url), updated_at_ms = ? WHERE id = 1",
        params.login,
        params.name ?? null,
        params.avatarUrl ?? null,
        nowMs,
      );
    }
    return this.getProfile(params.userId);
  }

  getProfile(fallbackUserId = "anonymous"): UserProfile {
    const rows = this.#sql
      .exec<{
        user_id: string;
        login: string;
        name: string | null;
        avatar_url: string | null;
        preferences_json: string;
      }>("SELECT user_id, login, name, avatar_url, preferences_json FROM user_meta WHERE id = 1")
      .toArray();

    const creds = this.getCredentials();
    const meta = rows[0];
    const prefs: UserPreferences = meta
      ? { ...DEFAULT_USER_PREFERENCES, ...(JSON.parse(meta.preferences_json) as Partial<UserPreferences>) }
      : DEFAULT_USER_PREFERENCES;

    const aiProviderMode: ProviderAuthMode = creds.openaiSiwcAccessToken
      ? "openai_siwc"
      : creds.openaiApiKey
        ? "openai_api_key"
        : "none";

    const aiProviderLabel =
      aiProviderMode === "openai_siwc"
        ? `ChatGPT (${creds.openaiSiwcPlanType ?? "plan"})`
        : aiProviderMode === "openai_api_key"
          ? "OpenAI API key"
          : "Not connected";

    return {
      userId: meta?.user_id ?? fallbackUserId,
      login: meta?.login ?? fallbackUserId,
      name: meta?.name ?? null,
      avatarUrl: meta?.avatar_url ?? null,
      githubConnected: Boolean(creds.githubToken),
      githubLogin: creds.githubLogin ?? null,
      aiProviderMode,
      aiProviderLabel,
      preferences: prefs,
    };
  }

  updatePreferences(patch: Partial<UserPreferences>): UserProfile {
    const profile = this.getProfile();
    const next: UserPreferences = {
      ...profile.preferences,
      ...patch,
      allowApiKeyFallbackOnSubscriptionExhausted: false,
    };
    this.#sql.exec(
      "UPDATE user_meta SET preferences_json = ?, updated_at_ms = ? WHERE id = 1",
      JSON.stringify(next),
      this.#clock.now(),
    );
    return this.getProfile(profile.userId);
  }

  getCredentials(): StoredProviderCredentials {
    const rows = this.#sql
      .exec<{ payload_json: string }>("SELECT payload_json FROM provider_credentials WHERE id = 1")
      .toArray();
    if (rows.length === 0) return {};
    return JSON.parse(rows[0]!.payload_json) as StoredProviderCredentials;
  }

  updateCredentials(patch: Partial<StoredProviderCredentials>): void {
    const current = this.getCredentials();
    const next: StoredProviderCredentials = { ...current, ...patch };
    this.#sql.exec(
      "INSERT INTO provider_credentials (id, payload_json, updated_at_ms) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, updated_at_ms = excluded.updated_at_ms",
      JSON.stringify(next),
      this.#clock.now(),
    );
  }

  upsertThreadSummary(summary: ThreadSummary, resourceIds: readonly string[]): void {
    this.#sql.exec(
      "INSERT INTO thread_index (thread_id, section, updated_at_ms, summary_json) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET section = excluded.section, updated_at_ms = excluded.updated_at_ms, summary_json = excluded.summary_json",
      summary.id,
      summary.section,
      summary.updatedAtMs,
      JSON.stringify(summary),
    );
    this.#sql.exec("DELETE FROM resource_thread_index WHERE thread_id = ?", summary.id);
    const nowMs = this.#clock.now();
    for (const resourceId of resourceIds) {
      this.#sql.exec(
        "INSERT OR REPLACE INTO resource_thread_index (resource_id, thread_id, updated_at_ms) VALUES (?, ?, ?)",
        resourceId,
        summary.id,
        nowMs,
      );
    }
  }

  deleteThreadFromIndex(threadId: string): void {
    this.#sql.exec("DELETE FROM thread_index WHERE thread_id = ?", threadId);
    this.#sql.exec("DELETE FROM resource_thread_index WHERE thread_id = ?", threadId);
  }

  listThreads(search?: string): {
    attention: ThreadSummary[];
    working: ThreadSummary[];
    snoozed: ThreadSummary[];
    settled: ThreadSummary[];
    total: number;
  } {
    const rows = this.#sql
      .exec<{ summary_json: string }>(
        "SELECT summary_json FROM thread_index ORDER BY updated_at_ms DESC LIMIT 250",
      )
      .toArray();

    const needle = search?.trim().toLowerCase() ?? "";
    const grouped: Record<ThreadSection, ThreadSummary[]> = {
      attention: [],
      working: [],
      snoozed: [],
      settled: [],
    };
    let total = 0;

    for (const row of rows) {
      const parsed = JSON.parse(row.summary_json) as ThreadSummary;
      const section: ThreadSection =
        (parsed.section as string) === "ready" ? "attention" : parsed.section;
      const summary: ThreadSummary =
        section === parsed.section ? parsed : { ...parsed, section };
      if (needle.length > 0) {
        const hay = `${summary.title} ${summary.statusLabel} ${summary.resourceBadges.join(" ")}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      grouped[section].push(summary);
      total += 1;
    }
    return { ...grouped, total };
  }

  findThreadsByResourceIds(resourceIds: readonly string[]): string[] {
    if (resourceIds.length === 0) return [];
    const found = new Set<string>();
    for (const resourceId of resourceIds) {
      const rows = this.#sql
        .exec<{ thread_id: string }>(
          "SELECT thread_id FROM resource_thread_index WHERE resource_id = ?",
          resourceId,
        )
        .toArray();
      for (const row of rows) found.add(row.thread_id);
    }
    return Array.from(found);
  }

  saveOAuthTransaction(
    state: string,
    provider: "github" | "openai_siwc",
    payload: Record<string, unknown>,
    expiresAtMs: number,
  ): void {
    this.#sql.exec("DELETE FROM oauth_transactions WHERE expires_at_ms < ?", this.#clock.now());
    this.#sql.exec(
      "INSERT OR REPLACE INTO oauth_transactions (state, provider, payload_json, expires_at_ms) VALUES (?, ?, ?, ?)",
      state,
      provider,
      JSON.stringify(payload),
      expiresAtMs,
    );
  }

  consumeOAuthTransaction(
    state: string,
    provider: "github" | "openai_siwc",
  ): Record<string, unknown> | null {
    const nowMs = this.#clock.now();
    const rows = this.#sql
      .exec<{ payload_json: string; expires_at_ms: number }>(
        "SELECT payload_json, expires_at_ms FROM oauth_transactions WHERE state = ? AND provider = ?",
        state,
        provider,
      )
      .toArray();
    this.#sql.exec("DELETE FROM oauth_transactions WHERE state = ?", state);
    if (rows.length === 0 || rows[0]!.expires_at_ms < nowMs) return null;
    return JSON.parse(rows[0]!.payload_json) as Record<string, unknown>;
  }

  recordWebhookDeliveryIfNew(deliveryId: string): boolean {
    const existing = this.#sql
      .exec<{ delivery_id: string }>(
        "SELECT delivery_id FROM webhook_deliveries WHERE delivery_id = ?",
        deliveryId,
      )
      .toArray();
    if (existing.length > 0) return false;
    const nowMs = this.#clock.now();
    this.#sql.exec(
      "INSERT INTO webhook_deliveries (delivery_id, received_at_ms) VALUES (?, ?)",
      deliveryId,
      nowMs,
    );
    // Keep 7 days of replay protection keys.
    this.#sql.exec(
      "DELETE FROM webhook_deliveries WHERE received_at_ms < ?",
      nowMs - 7 * 24 * 60 * 60 * 1_000,
    );
    return true;
  }

  checkAndRegisterSandboxStart(sandboxId: string, threadId: string): QuotaDecision {
    const active = this.#listActiveSandboxIds();
    if (active.includes(sandboxId)) return { allowed: true };

    const profile = this.getProfile();
    const usage = this.getUsageReport();
    const decision = checkComputeQuota({
      activeSandboxes: active.length,
      maxConcurrentSandboxes: profile.preferences.maxConcurrentSandboxes,
      estimatedMonthlyUsd: usage.cost.totalVariableUsd,
      monthlyBudgetUsd: profile.preferences.monthlyBudgetUsd,
    });
    if (!decision.allowed) return decision;

    this.#sql.exec(
      "INSERT OR REPLACE INTO active_sandboxes (sandbox_id, thread_id, started_at_ms) VALUES (?, ?, ?)",
      sandboxId,
      threadId,
      this.#clock.now(),
    );
    return { allowed: true };
  }

  recordSandboxStopped(sandboxId: string): number {
    const rows = this.#sql
      .exec<{ started_at_ms: number }>(
        "SELECT started_at_ms FROM active_sandboxes WHERE sandbox_id = ?",
        sandboxId,
      )
      .toArray();
    this.#sql.exec("DELETE FROM active_sandboxes WHERE sandbox_id = ?", sandboxId);
    if (rows.length === 0) return 0;
    const activeSeconds = Math.max(0, (this.#clock.now() - rows[0]!.started_at_ms) / 1000);
    this.recordUsage({ sandboxActiveSeconds: activeSeconds });
    return activeSeconds;
  }

  recordUsage(delta: {
    workerRequests?: number;
    doRequests?: number;
    doSqliteRowsWritten?: number;
    doSqliteRowsRead?: number;
    sandboxActiveSeconds?: number;
    r2StorageBytesDelta?: number;
    r2ClassAOps?: number;
    r2ClassBOps?: number;
    agentInputTokens?: number;
    agentOutputTokens?: number;
  }): UsageCounters {
    const periodKey = this.#currentPeriodKey();
    let counters = this.#loadUsage(periodKey);
    if (delta.sandboxActiveSeconds) {
      counters = addSandboxUsage(counters, delta.sandboxActiveSeconds, CONTAINER_PROFILES.basic);
    }
    counters = {
      ...counters,
      workerRequests: counters.workerRequests + (delta.workerRequests ?? 0),
      doRequests: counters.doRequests + (delta.doRequests ?? 0),
      doSqliteRowsWritten: counters.doSqliteRowsWritten + (delta.doSqliteRowsWritten ?? 0),
      doSqliteRowsRead: counters.doSqliteRowsRead + (delta.doSqliteRowsRead ?? 0),
      r2StorageBytes: Math.max(0, counters.r2StorageBytes + (delta.r2StorageBytesDelta ?? 0)),
      r2ClassAOps: counters.r2ClassAOps + (delta.r2ClassAOps ?? 0),
      r2ClassBOps: counters.r2ClassBOps + (delta.r2ClassBOps ?? 0),
      agentInputTokens: counters.agentInputTokens + (delta.agentInputTokens ?? 0),
      agentOutputTokens: counters.agentOutputTokens + (delta.agentOutputTokens ?? 0),
    };
    this.#sql.exec(
      "INSERT INTO usage_monthly (period_key, counters_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(period_key) DO UPDATE SET counters_json = excluded.counters_json, updated_at_ms = excluded.updated_at_ms",
      periodKey,
      JSON.stringify(counters),
      this.#clock.now(),
    );
    return counters;
  }

  getUsageReport(): UserUsageReport {
    const periodKey = this.#currentPeriodKey();
    const counters = this.#loadUsage(periodKey);
    const profile = this.getProfile();
    const cost = estimateMonthlyCost(counters, CONTAINER_PROFILES.basic, false);
    return {
      counters,
      cost,
      activeSandboxes: this.#listActiveSandboxIds(),
      maxConcurrentSandboxes: profile.preferences.maxConcurrentSandboxes,
      monthlyBudgetUsd: profile.preferences.monthlyBudgetUsd,
    };
  }

  #listActiveSandboxIds(): string[] {
    return this.#sql
      .exec<{ sandbox_id: string }>("SELECT sandbox_id FROM active_sandboxes")
      .toArray()
      .map((r) => r.sandbox_id);
  }

  #currentPeriodKey(): string {
    return new Date(this.#clock.now()).toISOString().slice(0, 7);
  }

  #loadUsage(periodKey: string): UsageCounters {
    const rows = this.#sql
      .exec<{ counters_json: string }>(
        "SELECT counters_json FROM usage_monthly WHERE period_key = ?",
        periodKey,
      )
      .toArray();
    if (rows.length === 0) return createEmptyUsageCounters(periodKey);
    return JSON.parse(rows[0]!.counters_json) as UsageCounters;
  }
}
