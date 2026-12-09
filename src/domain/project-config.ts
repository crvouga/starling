import { z } from "zod";

export const ProcessSpecSchema = z.object({
  name: z.string().min(1).max(64),
  command: z.string().min(1),
  cwd: z.string().default("."),
  port: z.number().int().min(1024).max(65535).optional(),
  healthPath: z.string().default("/"),
  preview: z.boolean().default(false),
  env: z.record(z.string(), z.string()).default({}),
});

export const StarlingProjectConfigSchema = z.object({
  version: z.literal(1).default(1),
  packageManager: z.enum(["npm", "pnpm", "bun", "yarn"]).default("npm"),
  installCommand: z.string().min(1).default("npm ci"),
  buildCommand: z.string().min(1).optional(),
  testCommand: z.string().min(1).optional(),
  mockingbirdConfig: z.string().default("mockingbird.json"),
  cacheKeyFiles: z
    .array(z.string())
    .default(["package-lock.json", "pnpm-lock.yaml", "bun.lock"]),
  processes: z.array(ProcessSpecSchema).default([]),
});

export type ProcessSpec = z.infer<typeof ProcessSpecSchema>;
export type StarlingProjectConfig = z.infer<typeof StarlingProjectConfigSchema>;

export interface DiscoveredDependency {
  readonly dependencyName: string;
  readonly mockingbirdService: string | null;
  readonly protocol: "http" | "postgres" | "redis";
  readonly envMapping: Record<string, string>;
  readonly supported: boolean;
  readonly compatibilityError?: string;
}

export interface DependencyDiscoveryReport {
  readonly detectedServices: readonly DiscoveredDependency[];
  readonly unsupportedDependencies: readonly DiscoveredDependency[];
  readonly generatedMockingbirdConfig: {
    readonly control: { readonly port: number };
    readonly services: Record<string, { readonly port: number; readonly protocol?: string; readonly database?: string }>;
  };
  readonly generatedStarlingConfig: StarlingProjectConfig;
}

interface DependencyRule {
  readonly packages: readonly string[];
  readonly envHints: readonly string[];
  readonly service: string | null;
  readonly protocol: "http" | "postgres" | "redis";
  readonly envMapping: Record<string, string>;
  readonly unsupportedReason?: string;
}

const DEPENDENCY_RULES: readonly DependencyRule[] = [
  {
    packages: ["pg", "postgres", "@neondatabase/serverless", "drizzle-orm", "@prisma/client"],
    envHints: ["DATABASE_URL", "POSTGRES_URL", "PGHOST"],
    service: "postgres",
    protocol: "postgres",
    envMapping: { DATABASE_URL: "{{services.postgres.url}}" },
  },
  {
    packages: ["ioredis", "redis", "bullmq"],
    envHints: ["REDIS_URL", "REDIS_HOST"],
    service: "redis",
    protocol: "redis",
    envMapping: { REDIS_URL: "{{services.redis.url}}" },
  },
  {
    packages: ["@aws-sdk/client-s3", "@aws-sdk/client-sqs", "@aws-sdk/client-sts"],
    envHints: ["AWS_ENDPOINT_URL_S3", "S3_ENDPOINT", "S3_BUCKET"],
    service: "aws",
    protocol: "http",
    envMapping: {
      AWS_ENDPOINT_URL_S3: "{{services.aws.url}}",
      AWS_ACCESS_KEY_ID: "mb_test_access_key",
      AWS_SECRET_ACCESS_KEY: "mb_test_secret_key",
      AWS_REGION: "us-east-1",
    },
  },
  {
    packages: ["stripe"],
    envHints: ["STRIPE_SECRET_KEY", "STRIPE_API_BASE"],
    service: "stripe",
    protocol: "http",
    envMapping: {
      STRIPE_API_BASE: "{{services.stripe.url}}",
      STRIPE_SECRET_KEY: "sk_test_mockingbird",
    },
  },
  {
    packages: ["resend"],
    envHints: ["RESEND_API_KEY", "RESEND_BASE_URL"],
    service: "resend",
    protocol: "http",
    envMapping: {
      RESEND_BASE_URL: "{{services.resend.url}}",
      RESEND_API_KEY: "re_test_mockingbird",
    },
  },
  {
    packages: ["twilio"],
    envHints: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN"],
    service: "twilio",
    protocol: "http",
    envMapping: {
      TWILIO_API_BASE: "{{services.twilio.url}}",
      TWILIO_ACCOUNT_SID: "AC00000000000000000000000000000000",
      TWILIO_AUTH_TOKEN: "mockingbird_twilio_token",
    },
  },
  {
    packages: ["@aws-sdk/client-cognito-identity-provider"],
    envHints: ["COGNITO_USER_POOL_ID", "COGNITO_ENDPOINT"],
    service: "cognito",
    protocol: "http",
    envMapping: { COGNITO_ENDPOINT: "{{services.cognito.url}}" },
  },
  {
    // Application-side OpenAI API emulation is strictly separate from Starling's coding-agent inference.
    packages: ["openai"],
    envHints: ["APP_OPENAI_BASE_URL"],
    service: "openai",
    protocol: "http",
    envMapping: {
      APP_OPENAI_BASE_URL: "{{services.openai.url}}/v1",
      APP_OPENAI_API_KEY: "sk-app-emulated-mockingbird",
    },
  },
  {
    packages: ["mongodb", "mongoose"],
    envHints: ["MONGODB_URI"],
    service: null,
    protocol: "http",
    envMapping: {},
    unsupportedReason:
      "MongoDB has no verified Mockingbird emulator package installed. Do not fall back to production MongoDB; configure an explicit emulated adapter or compatible PostgreSQL/SQLite service.",
  },
  {
    packages: ["kafkajs", "@confluentinc/kafka-javascript"],
    envHints: ["KAFKA_BROKERS"],
    service: null,
    protocol: "http",
    envMapping: {},
    unsupportedReason:
      "Apache Kafka is not supported by the installed Mockingbird fleet. Refusing to fall back to production brokers.",
  },
];

/**
 * Pure repository dependency discovery.
 * Inspects package.json + .env.example keys + scripts and produces a deterministic
 * Mockingbird fleet config, Starling project config, and explicit unsupported dependency errors.
 */
export function discoverProjectEnvironment(params: {
  packageJson?: {
    name?: string;
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  envExampleKeys?: readonly string[];
  availableMockingbirdServices?: readonly string[];
}): DependencyDiscoveryReport {
  const pkg = params.packageJson ?? {};
  const allDeps = new Set<string>([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ]);
  const envKeys = new Set<string>(params.envExampleKeys ?? []);
  const available = params.availableMockingbirdServices
    ? new Set(params.availableMockingbirdServices)
    : null;

  const detectedServices: DiscoveredDependency[] = [];
  const unsupportedDependencies: DiscoveredDependency[] = [];
  const fleetServices: Record<
    string,
    { port: number; protocol?: string; database?: string }
  > = {};

  let nextPort = 9001;
  for (const rule of DEPENDENCY_RULES) {
    const matchedPkg = rule.packages.find((p) => allDeps.has(p));
    const matchedEnv = rule.envHints.find((k) => envKeys.has(k));
    if (!matchedPkg && !matchedEnv) continue;

    const depLabel = matchedPkg ?? matchedEnv!;
    if (rule.service === null) {
      unsupportedDependencies.push({
        dependencyName: depLabel,
        mockingbirdService: null,
        protocol: rule.protocol,
        envMapping: {},
        supported: false,
        compatibilityError: rule.unsupportedReason,
      });
      continue;
    }

    if (available !== null && !available.has(rule.service)) {
      unsupportedDependencies.push({
        dependencyName: depLabel,
        mockingbirdService: rule.service,
        protocol: rule.protocol,
        envMapping: {},
        supported: false,
        compatibilityError: `Mockingbird emulator '@crvouga/mockingbird-service-${rule.service}' is not installed in the sandbox fleet. Install it or add it to mockingbird.json instead of falling back to production.`,
      });
      continue;
    }

    detectedServices.push({
      dependencyName: depLabel,
      mockingbirdService: rule.service,
      protocol: rule.protocol,
      envMapping: rule.envMapping,
      supported: true,
    });

    if (rule.protocol === "postgres") {
      fleetServices[rule.service] = {
        port: nextPort++,
        protocol: "postgres",
        database: "app",
      };
    } else if (rule.protocol === "redis") {
      fleetServices[rule.service] = { port: nextPort++, protocol: "redis" };
    } else {
      fleetServices[rule.service] = { port: nextPort++ };
    }
  }

  const scripts = pkg.scripts ?? {};
  const processes: ProcessSpec[] = [];
  if (scripts.dev) {
    processes.push({
      name: "app",
      command: "npm run dev",
      cwd: ".",
      port: 3000,
      healthPath: "/health",
      preview: true,
      env: {},
    });
  } else if (scripts.start) {
    processes.push({
      name: "app",
      command: "npm start",
      cwd: ".",
      port: 3000,
      healthPath: "/health",
      preview: true,
      env: {},
    });
  }

  const generatedStarlingConfig = StarlingProjectConfigSchema.parse({
    version: 1,
    packageManager: "npm",
    installCommand: "npm ci",
    buildCommand: scripts.build ? "npm run build" : undefined,
    testCommand: scripts.test ? "npm test" : undefined,
    mockingbirdConfig: "mockingbird.json",
    processes,
  });

  return {
    detectedServices,
    unsupportedDependencies,
    generatedMockingbirdConfig: {
      control: { port: 9000 },
      services: fleetServices,
    },
    generatedStarlingConfig,
  };
}
