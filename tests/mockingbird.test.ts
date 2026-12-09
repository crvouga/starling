import { afterEach, describe, expect, it } from "vitest";
import {
  createFleet,
  postgresParticipant,
} from "@crvouga/mockingbird-fleet/in-process";
import { createRuntime as createAwsRuntime } from "@crvouga/mockingbird-service-aws";
import { Database, Snapshot } from "@crvouga/mockingbird-service-postgres";
import { createRuntime as createResendRuntime } from "@crvouga/mockingbird-service-resend";
import { createRuntime as createStripeRuntime } from "@crvouga/mockingbird-service-stripe";
import { discoverProjectEnvironment } from "../src/domain/project-config.ts";
import { MockingbirdFleetClient } from "../src/integrations/mockingbird/client.ts";

interface FleetHarness {
  readonly fleet: ReturnType<typeof buildFourServiceFleet>;
  readonly client: MockingbirdFleetClient;
  readonly routedFetch: typeof fetch;
}

function buildFourServiceFleet() {
  return createFleet({
    services: {
      stripe: {
        version: "3.23.1",
        target: "stripe",
        protocol: "http",
        create: () => createStripeRuntime({ seed: 101 }),
      },
      resend: {
        version: "3.21.1",
        target: "resend",
        protocol: "http",
        create: () => createResendRuntime({ seed: 101 }),
      },
      aws: {
        version: "0.21.1",
        target: "aws",
        protocol: "http",
        create: () =>
          createAwsRuntime({
            seed: 101,
            fixtures: {
              s3: {
                buckets: [{ name: "starling-artifacts" }],
              },
            },
          }),
      },
      postgres: {
        version: "3.27.1",
        target: "postgres",
        protocol: "postgres",
        create: () =>
          postgresParticipant({
            create: () => new Database(),
            decode: (bytes) => Snapshot.decode(bytes),
            database: "app",
          }),
      },
    },
  });
}

function createFleetHarness(): FleetHarness {
  const fleet = buildFourServiceFleet();

  const routedFetch: typeof fetch = (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname === "fleet.local") {
      return fleet.control(req);
    }
    const serviceName = url.hostname.split(".")[0];
    if (!serviceName) {
      throw new Error(`Unable to determine service from host: ${url.hostname}`);
    }
    return fleet.fetch(serviceName, req);
  };

  const client = new MockingbirdFleetClient({
    adminBase: "http://fleet.local/__admin/fleet",
    fetchImpl: routedFetch,
  });

  return { fleet, client, routedFetch };
}

async function consumeJson<T>(res: Response): Promise<T> {
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${text}`);
  }
  return JSON.parse(text) as T;
}

describe("Starling dependency auto-discovery (discoverProjectEnvironment)", () => {
  it("detects Postgres, Redis, S3, Stripe, Resend, and app-side OpenAI into deterministic fleet & Starling configs", () => {
    const report = discoverProjectEnvironment({
      packageJson: {
        name: "commerce-app",
        scripts: {
          dev: "vite",
          build: "tsc && vite build",
          test: "vitest run",
        },
        dependencies: {
          pg: "^8.14.0",
          ioredis: "^5.6.0",
          "@aws-sdk/client-s3": "^3.750.0",
          stripe: "^17.7.0",
          resend: "^4.8.0",
          openai: "^4.85.0",
        },
      },
      envExampleKeys: [
        "DATABASE_URL",
        "REDIS_URL",
        "S3_BUCKET",
        "STRIPE_SECRET_KEY",
        "RESEND_API_KEY",
        "APP_OPENAI_BASE_URL",
      ],
      availableMockingbirdServices: [
        "postgres",
        "redis",
        "aws",
        "stripe",
        "resend",
        "openai",
      ],
    });

    expect(report.unsupportedDependencies).toHaveLength(0);

    const services = report.detectedServices.map((d) => d.mockingbirdService);
    expect(services).toEqual([
      "postgres",
      "redis",
      "aws",
      "stripe",
      "resend",
      "openai",
    ]);

    expect(report.generatedMockingbirdConfig.control.port).toBe(9000);
    expect(report.generatedMockingbirdConfig.services.postgres).toEqual({
      port: 9001,
      protocol: "postgres",
      database: "app",
    });
    expect(report.generatedMockingbirdConfig.services.redis).toEqual({
      port: 9002,
      protocol: "redis",
    });
    expect(report.generatedMockingbirdConfig.services.aws?.port).toBe(9003);
    expect(report.generatedMockingbirdConfig.services.stripe?.port).toBe(9004);
    expect(report.generatedMockingbirdConfig.services.resend?.port).toBe(9005);
    expect(report.generatedMockingbirdConfig.services.openai?.port).toBe(9006);

    // Application-side OpenAI emulation stays strictly separate from Starling's agent inference credentials.
    const openaiDep = report.detectedServices.find(
      (d) => d.mockingbirdService === "openai",
    );
    expect(openaiDep?.envMapping).toEqual({
      APP_OPENAI_BASE_URL: "{{services.openai.url}}/v1",
      APP_OPENAI_API_KEY: "sk-app-emulated-mockingbird",
    });

    expect(report.generatedStarlingConfig.buildCommand).toBe("npm run build");
    expect(report.generatedStarlingConfig.testCommand).toBe("npm test");
    expect(report.generatedStarlingConfig.processes).toHaveLength(1);
    expect(report.generatedStarlingConfig.processes[0]).toMatchObject({
      name: "app",
      command: "npm run dev",
      port: 3000,
      preview: true,
    });
  });

  it("reports actionable compatibility errors for unsupported MongoDB and Kafka without ever falling back to production", () => {
    const report = discoverProjectEnvironment({
      packageJson: {
        name: "legacy-broker-app",
        dependencies: {
          pg: "^8.14.0",
          mongoose: "^8.9.0",
          kafkajs: "^2.2.4",
        },
      },
      envExampleKeys: ["DATABASE_URL", "MONGODB_URI", "KAFKA_BROKERS"],
    });

    expect(report.detectedServices.map((d) => d.mockingbirdService)).toEqual([
      "postgres",
    ]);
    expect(Object.keys(report.generatedMockingbirdConfig.services)).toEqual([
      "postgres",
    ]);

    expect(report.unsupportedDependencies).toHaveLength(2);
    const mongo = report.unsupportedDependencies.find(
      (d) => d.dependencyName === "mongoose",
    );
    const kafka = report.unsupportedDependencies.find(
      (d) => d.dependencyName === "kafkajs",
    );

    expect(mongo).toBeDefined();
    expect(mongo?.supported).toBe(false);
    expect(mongo?.mockingbirdService).toBeNull();
    expect(mongo?.envMapping).toEqual({});
    expect(mongo?.compatibilityError).toMatch(/MongoDB/i);
    expect(mongo?.compatibilityError).toMatch(/Do not fall back to production/i);

    expect(kafka).toBeDefined();
    expect(kafka?.supported).toBe(false);
    expect(kafka?.mockingbirdService).toBeNull();
    expect(kafka?.envMapping).toEqual({});
    expect(kafka?.compatibilityError).toMatch(/Kafka/i);
    expect(kafka?.compatibilityError).toMatch(/production/i);
  });

  it("refuses production fallback when a known service emulator is absent from availableMockingbirdServices", () => {
    const report = discoverProjectEnvironment({
      packageJson: {
        dependencies: {
          stripe: "^17.7.0",
          twilio: "^5.4.0",
        },
      },
      availableMockingbirdServices: ["stripe"],
    });

    expect(report.detectedServices.map((d) => d.mockingbirdService)).toEqual([
      "stripe",
    ]);
    expect(report.unsupportedDependencies).toHaveLength(1);
    expect(report.unsupportedDependencies[0]).toMatchObject({
      dependencyName: "twilio",
      mockingbirdService: "twilio",
      supported: false,
    });
    expect(report.unsupportedDependencies[0]?.compatibilityError).toContain(
      "@crvouga/mockingbird-service-twilio",
    );
    expect(report.generatedMockingbirdConfig.services.twilio).toBeUndefined();
  });
});

describe("Mockingbird real in-process fleet lifecycle (Stripe + Resend + AWS S3 + Postgres)", () => {
  const activeHarnesses: FleetHarness[] = [];

  afterEach(async () => {
    while (activeHarnesses.length > 0) {
      const harness = activeHarnesses.pop();
      if (harness) {
        await harness.fleet.dispose();
      }
    }
  });

  function setupHarness(): FleetHarness {
    const harness = createFleetHarness();
    activeHarnesses.push(harness);
    return harness;
  }

  it("exposes health, capability discovery manifest, idle status, and state inspection across all 4 services", async () => {
    const { fleet, client } = setupHarness();

    // Fleet-level readiness health endpoint
    const healthRes = await fleet.control(
      new Request("http://fleet.local/__admin/health"),
    );
    const health = await consumeJson<{
      status: string;
      services: Record<string, { status: string }>;
    }>(healthRes);
    expect(health.status).toBe("ready");
    expect(Object.keys(health.services).sort()).toEqual([
      "aws",
      "postgres",
      "resend",
      "stripe",
    ]);

    // Fleet capability discovery manifest (v1)
    const manifestRes = await fleet.control(
      new Request("http://fleet.local/__admin/fleet"),
    );
    const manifestPayload = await consumeJson<{
      manifest: {
        version: number;
        state: string;
        adminBase: string;
        services: Record<string, { protocol: string; target?: string }>;
      };
    }>(manifestRes);
    expect(manifestPayload.manifest.version).toBe(1);
    expect(manifestPayload.manifest.state).toBe("ready");
    expect(manifestPayload.manifest.services.postgres?.protocol).toBe("postgres");
    expect(manifestPayload.manifest.services.stripe?.protocol).toBe("http");
    expect(manifestPayload.manifest.services.resend?.protocol).toBe("http");
    expect(manifestPayload.manifest.services.aws?.protocol).toBe("http");

    // Starling's MockingbirdFleetClient status + waitUntilIdle
    const status = await client.status();
    expect(status.ready).toBe(true);
    expect(status.services.map((s) => s.name).sort()).toEqual([
      "aws",
      "postgres",
      "resend",
      "stripe",
    ]);
    expect(status.services.every((s) => s.healthy)).toBe(true);
    expect(await client.waitUntilIdle("default")).toEqual({ idle: true });

    // Per-service health & admin state inspection
    for (const svc of ["stripe", "resend", "aws"] as const) {
      const svcHealthRes = await fleet.fetch(
        svc,
        new Request(`http://${svc}.local/__admin/health`),
      );
      const svcHealth = await consumeJson<{ status: string }>(svcHealthRes);
      expect(svcHealth.status).toBe("ok");

      const state = (await client.inspectServiceState(
        `http://${svc}.local`,
      )) as { namespace: string; collections: unknown[] };
      expect(state.namespace).toBe("default");
      expect(Array.isArray(state.collections)).toBe(true);
    }
  });

  it("isolates state across namespaces for Stripe, Resend, AWS S3, and Postgres", async () => {
    const { fleet } = setupHarness();

    // Create two isolated namespaces
    for (const ns of ["tenant-alpha", "tenant-beta"]) {
      const createRes = await fleet.control(
        new Request(`http://fleet.local/__admin/fleet/namespaces/${ns}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );
      expect(createRes.status).toBe(201);
      await createRes.text();
    }

    // Mutate all 4 services ONLY in tenant-alpha
    const alphaCustomer = await consumeJson<{ id: string; email: string }>(
      await fleet.fetch(
        "stripe",
        new Request("http://stripe.local/v1/customers", {
          method: "POST",
          headers: {
            authorization: "Bearer sk_test_isolation",
            "content-type": "application/x-www-form-urlencoded",
            "x-mockingbird-namespace": "tenant-alpha",
          },
          body: "email=alpha@starling.test&name=Alpha+User",
        }),
      ),
    );

    const alphaEmail = await consumeJson<{ id: string }>(
      await fleet.fetch(
        "resend",
        new Request("http://resend.local/emails", {
          method: "POST",
          headers: {
            authorization: "Bearer re_test_isolation",
            "content-type": "application/json",
            "x-mockingbird-namespace": "tenant-alpha",
          },
          body: JSON.stringify({
            from: "Starling <noreply@starling.test>",
            to: ["alpha@starling.test"],
            subject: "Alpha receipt",
            text: "Order confirmed for Alpha",
          }),
        }),
      ),
    );

    const putAlphaRes = await fleet.fetch(
      "aws",
      new Request(
        "http://aws.local/starling-artifacts/alpha/invoice.json",
        {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            "x-mockingbird-namespace": "tenant-alpha",
          },
          body: JSON.stringify({ tenant: "alpha", totalCents: 4900 }),
        },
      ),
    );
    expect(putAlphaRes.status).toBe(200);
    await putAlphaRes.text();

    await fleet.run("postgres", (pg) => {
      const alphaDb = pg.value("tenant-alpha");
      alphaDb.exec(
        "CREATE TABLE tenant_records (id serial PRIMARY KEY, tenant text NOT NULL, ref text NOT NULL)",
      );
      alphaDb.query(
        `INSERT INTO tenant_records (tenant, ref) VALUES ('alpha', '${alphaCustomer.id}')`,
      );
    });

    // Verify tenant-alpha sees all of its own mutations
    const alphaGetCus = await consumeJson<{ email: string }>(
      await fleet.fetch(
        "stripe",
        new Request(`http://stripe.local/v1/customers/${alphaCustomer.id}`, {
          headers: {
            authorization: "Bearer sk_test_isolation",
            "x-mockingbird-namespace": "tenant-alpha",
          },
        }),
      ),
    );
    expect(alphaGetCus.email).toBe("alpha@starling.test");

    const alphaGetEmail = await consumeJson<{ subject: string }>(
      await fleet.fetch(
        "resend",
        new Request(`http://resend.local/emails/${alphaEmail.id}`, {
          headers: {
            authorization: "Bearer re_test_isolation",
            "x-mockingbird-namespace": "tenant-alpha",
          },
        }),
      ),
    );
    expect(alphaGetEmail.subject).toBe("Alpha receipt");

    // Verify tenant-beta CANNOT see any tenant-alpha mutations
    const betaCusRes = await fleet.fetch(
      "stripe",
      new Request(`http://stripe.local/v1/customers/${alphaCustomer.id}`, {
        headers: {
          authorization: "Bearer sk_test_isolation",
          "x-mockingbird-namespace": "tenant-beta",
        },
      }),
    );
    expect(betaCusRes.status).toBe(404);
    await betaCusRes.text();

    const betaMailRes = await fleet.fetch(
      "resend",
      new Request(`http://resend.local/emails/${alphaEmail.id}`, {
        headers: {
          authorization: "Bearer re_test_isolation",
          "x-mockingbird-namespace": "tenant-beta",
        },
      }),
    );
    expect(betaMailRes.status).toBe(404);
    await betaMailRes.text();

    const betaOutbox = await consumeJson<{ messages: unknown[] }>(
      await fleet.fetch(
        "resend",
        new Request("http://resend.local/__admin/outbox", {
          headers: { "x-mockingbird-namespace": "tenant-beta" },
        }),
      ),
    );
    expect(betaOutbox.messages).toHaveLength(0);

    const betaObjRes = await fleet.fetch(
      "aws",
      new Request("http://aws.local/starling-artifacts/alpha/invoice.json", {
        headers: { "x-mockingbird-namespace": "tenant-beta" },
      }),
    );
    expect(betaObjRes.status).toBe(404);
    await betaObjRes.text();

    await fleet.run("postgres", (pg) => {
      const betaDb = pg.value("tenant-beta");
      expect(() => betaDb.query("SELECT * FROM tenant_records")).toThrow();
    });

    // Deleting default namespace is rejected (409), while non-default namespace deletes cleanly
    const delDefault = await fleet.control(
      new Request("http://fleet.local/__admin/fleet/namespaces/default", {
        method: "DELETE",
      }),
    );
    expect(delDefault.status).toBe(409);
    await delDefault.text();

    const delBeta = await fleet.control(
      new Request("http://fleet.local/__admin/fleet/namespaces/tenant-beta", {
        method: "DELETE",
      }),
    );
    expect(delBeta.status).toBe(200);
    await delBeta.text();
  });

  it("synchronizes virtual clock controls (set, freeze, advance) across Stripe, Resend, AWS, and Postgres", async () => {
    const { fleet, client } = setupHarness();

    const targetIso = "2026-06-15T10:00:00.000Z";
    const targetMs = Date.parse(targetIso);

    await client.updateClock({ action: "set", value: targetIso }, "default");
    await client.updateClock({ action: "freeze" }, "default");

    const frozenState = (await client.getClock("default")) as unknown as {
      now: number;
      frozen: boolean;
      services: Record<string, { now: number; frozen: boolean }>;
    };
    expect(frozenState.frozen).toBe(true);
    expect(Math.abs(frozenState.now - targetMs)).toBeLessThan(1_000);
    for (const svc of ["stripe", "resend", "aws", "postgres"]) {
      expect(frozenState.services[svc]?.frozen).toBe(true);
    }

    // Advance virtual clock by 2 hours without sleeping
    await client.updateClock({ action: "advance", value: "2h" }, "default");

    const advancedState = (await client.getClock("default")) as unknown as {
      now: number;
      frozen: boolean;
      services: Record<string, { now: number; frozen: boolean }>;
    };
    const expectedAfterAdvanceMs = targetMs + 2 * 60 * 60 * 1_000;
    expect(advancedState.frozen).toBe(true);
    expect(Math.abs(advancedState.now - expectedAfterAdvanceMs)).toBeLessThan(
      1_000,
    );

    // Verify Postgres SQL now() reflects the exact advanced virtual time
    await fleet.run("postgres", (pg) => {
      const rows = pg
        .value("default")
        .query("SELECT now() AS current_ts") as Array<{ current_ts: Date | string }>;
      const pgDate = new Date(rows[0]!.current_ts);
      expect(Math.abs(pgDate.getTime() - expectedAfterAdvanceMs)).toBeLessThan(
        1_000,
      );
    });

    // Verify Stripe customer created under the frozen virtual clock receives the virtual created timestamp
    const customer = await consumeJson<{ id: string; created: number }>(
      await fleet.fetch(
        "stripe",
        new Request("http://stripe.local/v1/customers", {
          method: "POST",
          headers: {
            authorization: "Bearer sk_test_clock",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "email=clock@starling.test",
        }),
      ),
    );
    expect(customer.created).toBe(Math.floor(expectedAfterAdvanceMs / 1000));
  });

  it("supports fault injection, one-shot vendor presets, and measurable latency injection", async () => {
    const { fleet, client } = setupHarness();

    // 1. Custom HTTP 503 fault via MockingbirdFleetClient.injectFault
    await client.injectFault("http://stripe.local", {
      path: "/v1/customers",
      status: 503,
    });

    const faultedRes = await fleet.fetch(
      "stripe",
      new Request("http://stripe.local/v1/customers", {
        method: "POST",
        headers: {
          authorization: "Bearer sk_test_fault",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "email=faulted@starling.test",
      }),
    );
    expect(faultedRes.status).toBe(503);
    await faultedRes.text();

    // Clear faults on Stripe and verify normal operation returns
    const clearFaultsRes = await fleet.fetch(
      "stripe",
      new Request("http://stripe.local/__admin/faults", { method: "DELETE" }),
    );
    expect(clearFaultsRes.ok).toBe(true);
    await clearFaultsRes.text();

    const recoveredRes = await fleet.fetch(
      "stripe",
      new Request("http://stripe.local/v1/customers", {
        method: "POST",
        headers: {
          authorization: "Bearer sk_test_fault",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "email=recovered@starling.test",
      }),
    );
    expect(recoveredRes.status).toBe(200);
    await recoveredRes.text();

    // 2. Resend vendor preset fault (`send_429`, count: 1) -> 429 once, then 200
    const presetRes = await fleet.fetch(
      "resend",
      new Request("http://resend.local/__admin/faults", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ preset: "send_429", count: 1 }),
      }),
    );
    expect(presetRes.status).toBe(201);
    await presetRes.text();

    const rateLimited = await fleet.fetch(
      "resend",
      new Request("http://resend.local/emails", {
        method: "POST",
        headers: {
          authorization: "Bearer re_test_fault",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: "Starling <noreply@starling.test>",
          to: ["retry@starling.test"],
          subject: "Attempt 1",
          text: "Should rate limit",
        }),
      }),
    );
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get("retry-after")).toBeTruthy();
    await rateLimited.text();

    const retryOk = await fleet.fetch(
      "resend",
      new Request("http://resend.local/emails", {
        method: "POST",
        headers: {
          authorization: "Bearer re_test_fault",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: "Starling <noreply@starling.test>",
          to: ["retry@starling.test"],
          subject: "Attempt 2",
          text: "Should succeed after preset retires",
        }),
      }),
    );
    expect(retryOk.status).toBe(200);
    await retryOk.text();

    // 3. Latency injection via MockingbirdFleetClient.setLatency (real wall delay + journal check)
    await client.setLatency("http://stripe.local", 40);

    const startMs = performance.now();
    const delayedRes = await fleet.fetch(
      "stripe",
      new Request("http://stripe.local/v1/customers", {
        headers: { authorization: "Bearer sk_test_fault" },
      }),
    );
    const elapsedMs = performance.now() - startMs;
    expect(delayedRes.status).toBe(200);
    await delayedRes.text();
    expect(elapsedMs).toBeGreaterThanOrEqual(30);

    // Request journal records injected delayMs
    const journal = await consumeJson<{
      requests: Array<{ path: string; delayMs?: number; status: number }>;
    }>(
      await fleet.fetch(
        "stripe",
        new Request("http://stripe.local/__admin/requests"),
      ),
    );
    const delayedEntry = journal.requests.find(
      (r) => r.path === "/v1/customers" && r.status === 200 && (r.delayMs ?? 0) >= 40,
    );
    expect(delayedEntry).toBeDefined();
  });

  it("verifies named snapshots and exact portable archive export -> reset -> import consistency across Stripe, Resend, AWS S3, and Postgres", async () => {
    const { fleet, client } = setupHarness();

    // Freeze virtual clock to a known instant before seeding
    const seedTimeIso = "2026-08-01T15:30:00.000Z";
    await client.updateClock({ action: "set", value: seedTimeIso }, "default");
    await client.updateClock({ action: "freeze" }, "default");

    // Seed coordinated multi-service business state (e-commerce checkout flow)
    const customer = await consumeJson<{ id: string; email: string; name: string }>(
      await fleet.fetch(
        "stripe",
        new Request("http://stripe.local/v1/customers", {
          method: "POST",
          headers: {
            authorization: "Bearer sk_test_roundtrip",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "email=grace@starling.test&name=Grace+Hopper",
        }),
      ),
    );

    const email = await consumeJson<{ id: string }>(
      await fleet.fetch(
        "resend",
        new Request("http://resend.local/emails", {
          method: "POST",
          headers: {
            authorization: "Bearer re_test_roundtrip",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            from: "Orders <orders@starling.test>",
            to: ["grace@starling.test"],
            subject: "Order #1001 Confirmed",
            html: '<p>Receipt ready: <a href="https://shop.starling.test/orders/1001">View order</a></p>',
          }),
        }),
      ),
    );

    const receiptPayload = {
      orderId: 1001,
      customerId: customer.id,
      emailId: email.id,
      amountCents: 12900,
      currency: "usd",
    };
    const s3Put = await fleet.fetch(
      "aws",
      new Request("http://aws.local/starling-artifacts/receipts/1001.json", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(receiptPayload),
      }),
    );
    expect(s3Put.status).toBe(200);
    await s3Put.text();

    await fleet.run("postgres", (pg) => {
      const db = pg.value("default");
      db.exec(`
        CREATE TABLE checkout_orders (
          id integer PRIMARY KEY,
          stripe_customer_id text NOT NULL,
          resend_email_id text NOT NULL,
          s3_receipt_key text NOT NULL,
          amount_cents integer NOT NULL
        )
      `);
      db.query(
        `INSERT INTO checkout_orders (id, stripe_customer_id, resend_email_id, s3_receipt_key, amount_cents)
         VALUES (1001, '${customer.id}', '${email.id}', 'receipts/1001.json', 12900)`,
      );
    });

    // 1. Named snapshot -> mutate -> restore -> verify rollback
    const snapshot = await client.createSnapshot("default", "after-order-1001");
    expect(snapshot.id).toBeTruthy();

    const tempCustomer = await consumeJson<{ id: string }>(
      await fleet.fetch(
        "stripe",
        new Request("http://stripe.local/v1/customers", {
          method: "POST",
          headers: {
            authorization: "Bearer sk_test_roundtrip",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "email=ephemeral@starling.test",
        }),
      ),
    );
    await fleet.run("postgres", (pg) => {
      pg.value("default").query(
        `INSERT INTO checkout_orders (id, stripe_customer_id, resend_email_id, s3_receipt_key, amount_cents)
         VALUES (1002, '${tempCustomer.id}', 'none', 'none', 500)`,
      );
    });

    await client.restoreSnapshot(snapshot.id, "default");

    const ephemeralCheck = await fleet.fetch(
      "stripe",
      new Request(`http://stripe.local/v1/customers/${tempCustomer.id}`, {
        headers: { authorization: "Bearer sk_test_roundtrip" },
      }),
    );
    expect(ephemeralCheck.status).toBe(404);
    await ephemeralCheck.text();

    await fleet.run("postgres", (pg) => {
      const rows = pg
        .value("default")
        .query("SELECT id FROM checkout_orders ORDER BY id");
      expect(rows).toEqual([{ id: 1001 }]);
    });

    // 2. Portable archive export (mockingbird.fleet/v1 with SHA-256)
    const exportedArchive = (await client.exportArchive({
      namespace: "default",
    })) as {
      format: string;
      sha256: string;
      namespaces: Record<
        string,
        {
          clock: { now: number; frozen: boolean };
          services: Record<string, { protocol: string; state: unknown }>;
        }
      >;
    };

    expect(exportedArchive.format).toBe("mockingbird.fleet/v1");
    expect(exportedArchive.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(
      Object.keys(exportedArchive.namespaces.default!.services).sort(),
    ).toEqual(["aws", "postgres", "resend", "stripe"]);

    // Verify archive inspect endpoint validates the archive
    const inspectRes = await fleet.control(
      new Request("http://fleet.local/__admin/fleet/archives/inspect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ archive: exportedArchive }),
      }),
    );
    expect(inspectRes.status).toBe(200);
    const inspected = await consumeJson<{ format: string; sha256: string }>(
      inspectRes,
    );
    expect(inspected.sha256).toBe(exportedArchive.sha256);

    // 3. Reset namespace and prove ALL 4 services were wiped
    await client.reset("default");

    const stripeAfterReset = await fleet.fetch(
      "stripe",
      new Request(`http://stripe.local/v1/customers/${customer.id}`, {
        headers: { authorization: "Bearer sk_test_roundtrip" },
      }),
    );
    expect(stripeAfterReset.status).toBe(404);
    await stripeAfterReset.text();

    const resendAfterReset = await fleet.fetch(
      "resend",
      new Request(`http://resend.local/emails/${email.id}`, {
        headers: { authorization: "Bearer re_test_roundtrip" },
      }),
    );
    expect(resendAfterReset.status).toBe(404);
    await resendAfterReset.text();

    const awsAfterReset = await fleet.fetch(
      "aws",
      new Request("http://aws.local/starling-artifacts/receipts/1001.json"),
    );
    expect(awsAfterReset.status).toBe(404);
    await awsAfterReset.text();

    await fleet.run("postgres", (pg) => {
      expect(() =>
        pg.value("default").query("SELECT * FROM checkout_orders"),
      ).toThrow();
    });

    // 4. Tampered archive checksum must be rejected (integrity verification)
    const tamperedArchive = {
      ...exportedArchive,
      sha256: "0".repeat(64),
    };
    const tamperedRes = await fleet.control(
      new Request("http://fleet.local/__admin/fleet/archives/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ archive: tamperedArchive }),
      }),
    );
    expect(tamperedRes.status).toBe(400);
    await tamperedRes.text();

    // 5. Import valid portable archive and assert exact round-trip consistency across all 4 services
    await client.importArchive(exportedArchive, "default");

    // Re-export immediately after import and diff against the original archive:
    // HTTP services (stripe, resend, aws) + fleet clock have zero drift.
    const reExportedArchive = await client.exportArchive({
      namespace: "default",
    });
    const diffRes = await fleet.control(
      new Request("http://fleet.local/__admin/fleet/archives/diff", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          left: exportedArchive,
          right: reExportedArchive,
        }),
      }),
    );
    expect(diffRes.status).toBe(200);
    const diff = await consumeJson<{
      format: string;
      total: number;
      changes: Array<{ service: string; path: string; kind: string }>;
    }>(diffRes);
    expect(diff.format).toBe("mockingbird.fleet-diff/v1");
    expect(
      diff.changes.filter((change) => change.service !== "postgres"),
    ).toEqual([]);

    const restoredCustomer = await consumeJson<{
      id: string;
      email: string;
      name: string;
    }>(
      await fleet.fetch(
        "stripe",
        new Request(`http://stripe.local/v1/customers/${customer.id}`, {
          headers: { authorization: "Bearer sk_test_roundtrip" },
        }),
      ),
    );
    expect(restoredCustomer).toMatchObject({
      id: customer.id,
      email: "grace@starling.test",
      name: "Grace Hopper",
    });

    const restoredEmail = await consumeJson<{
      id: string;
      to: string[];
      subject: string;
      html: string;
    }>(
      await fleet.fetch(
        "resend",
        new Request(`http://resend.local/emails/${email.id}`, {
          headers: { authorization: "Bearer re_test_roundtrip" },
        }),
      ),
    );
    expect(restoredEmail.id).toBe(email.id);
    expect(restoredEmail.to).toEqual(["grace@starling.test"]);
    expect(restoredEmail.subject).toBe("Order #1001 Confirmed");
    expect(restoredEmail.html).toContain("https://shop.starling.test/orders/1001");

    const restoredLinks = await consumeJson<{ links: string[] }>(
      await fleet.fetch(
        "resend",
        new Request(`http://resend.local/__admin/outbox/${email.id}/links`),
      ),
    );
    expect(restoredLinks.links).toEqual([
      "https://shop.starling.test/orders/1001",
    ]);

    const restoredS3 = await consumeJson<typeof receiptPayload>(
      await fleet.fetch(
        "aws",
        new Request("http://aws.local/starling-artifacts/receipts/1001.json"),
      ),
    );
    expect(restoredS3).toEqual(receiptPayload);

    await fleet.run("postgres", (pg) => {
      const rows = pg
        .value("default")
        .query("SELECT * FROM checkout_orders ORDER BY id");
      expect(rows).toEqual([
        {
          id: 1001,
          stripe_customer_id: customer.id,
          resend_email_id: email.id,
          s3_receipt_key: "receipts/1001.json",
          amount_cents: 12900,
        },
      ]);
    });

    // Verify virtual clock survived the archive round-trip
    const restoredClock = (await client.getClock("default")) as unknown as {
      now: number;
      frozen: boolean;
    };
    expect(restoredClock.frozen).toBe(true);
    expect(Math.abs(restoredClock.now - Date.parse(seedTimeIso))).toBeLessThan(
      1_000,
    );
  });
});
