#!/usr/bin/env node
/**
 * Starling Architecture & Invariant Static Analyzer (`npm run arch:check`).
 * Runs natively on Node 24/26 TypeScript stripping with zero external build step.
 *
 * Enforces:
 *  1. Zero circular runtime imports across `src/` (type-only imports are erased and ignored)
 *  2. Pure `src/domain/` boundary (no worker/web/sync/integrations/cloudflare/node:fs/child_process/HTTP clients)
 *  3. Zero raw hex (#xxx) or rgb()/rgba()/hsl()/hsla() colors in `src/web/` outside `src/web/styles/theme.css`
 *  4. Zero competing DB, infra, frontend state/query, external AI SDK, or legacy GitHub OAuth dependencies
 *  5. Cloudflare Workers AI built in — zero external AI SDKs or coding-agent runtimes in `src/`; users' own
 *     OpenAI-compatible endpoints are reached only through `src/integrations/model-endpoint/`, and their keys
 *     stay in the User DO's private table, outside sync and agent tool inputs
 *  6. Clerk exclusive authentication & zero integrated viewers in `src/`
 *  7. SQLite replication boundary enforcement (`src/sync/schema.ts`, `primitives.ts`, `react.tsx`)
 *  8. Canonical product vocabulary & glossary integrity (`docs/GLOSSARY.md`, `ThreadSection`, `ThreadsPane.tsx`)
 *  9. Exactly two app-owned Durable Objects (User, Thread) plus the ComputeHost container host;
 *     wrangler.jsonc binds/migrates only those and no competing storage (D1/KV/Hyperdrive/Queues/...)
 * 10. Host-agnostic runtimes and stores import nothing Cloudflare-specific (they run unchanged in the in-process World)
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC_DIR = path.join(ROOT, "src");

interface CheckResult {
  readonly name: string;
  readonly violations: string[];
}

function walkFiles(dir: string, extensions: ReadonlySet<string>): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    const entries = readdirSync(current).sort();
    for (const entry of entries) {
      const fullPath = path.join(current, entry);
      const st = statSync(fullPath);
      if (st.isDirectory()) {
        if (entry === "node_modules" || entry === "dist" || entry === ".git") continue;
        stack.push(fullPath);
      } else if (st.isFile() && extensions.has(path.extname(entry))) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
}

function rel(filePath: string): string {
  return path.relative(ROOT, filePath).split(path.sep).join("/");
}

function stripComments(source: string): string {
  // Replace block and line comments while preserving newlines for accurate line numbers.
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (match, prefix: string) => prefix + " ".repeat(match.length - prefix.length));
}

function extractModuleSpecifiers(source: string, options: { runtimeOnly?: boolean } = {}): string[] {
  const cleaned = stripComments(source);
  const specifiers: string[] = [];
  const staticPattern = /\b(?:import|export)\s+(type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = staticPattern.exec(cleaned)) !== null) {
    const spec = match[2];
    if (!spec) continue;
    // `import type` / `export type` are erased at compile time: they cannot form a runtime cycle.
    if (options.runtimeOnly && match[1]) continue;
    specifiers.push(spec);
  }
  const dynamicPattern = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  while ((match = dynamicPattern.exec(cleaned)) !== null) {
    if (match[1]) specifiers.push(match[1]);
  }
  return specifiers;
}

function resolveSrcImport(fromFile: string, specifier: string): string | null {
  let candidateBase: string | null = null;
  if (specifier.startsWith(".")) {
    candidateBase = path.resolve(path.dirname(fromFile), specifier);
  } else if (specifier.startsWith("@domain/")) {
    candidateBase = path.join(SRC_DIR, "domain", specifier.slice("@domain/".length));
  } else if (specifier.startsWith("@sync/")) {
    candidateBase = path.join(SRC_DIR, "sync", specifier.slice("@sync/".length));
  } else if (specifier.startsWith("@integrations/")) {
    candidateBase = path.join(SRC_DIR, "integrations", specifier.slice("@integrations/".length));
  } else if (specifier.startsWith("@worker/")) {
    candidateBase = path.join(SRC_DIR, "worker", specifier.slice("@worker/".length));
  } else if (specifier.startsWith("@web/")) {
    candidateBase = path.join(SRC_DIR, "web", specifier.slice("@web/".length));
  } else {
    return null;
  }

  const candidates = [
    candidateBase,
    `${candidateBase}.ts`,
    `${candidateBase}.tsx`,
    path.join(candidateBase, "index.ts"),
    path.join(candidateBase, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return path.normalize(candidate);
    }
  }
  return null;
}

function readPackageJson(): {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
} {
  const pkgPath = path.join(ROOT, "package.json");
  return JSON.parse(readFileSync(pkgPath, "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
}

function hasNamedExport(source: string, exportName: string): boolean {
  const escaped = exportName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const directPattern = new RegExp(
    `\\bexport\\s+(?:async\\s+)?(?:const|let|var|function|class|type|interface)\\s+${escaped}\\b`,
  );
  if (directPattern.test(source)) return true;
  const bracePattern = new RegExp(`\\bexport\\s+(?:type\\s+)?\\{[^}]*\\b${escaped}\\b[^}]*\\}`);
  return bracePattern.test(source);
}

// ----------------------------------------------------------------------------
// Check 1: Zero circular imports in src/
// ----------------------------------------------------------------------------
function checkCircularImports(srcFiles: readonly string[]): CheckResult {
  const graph = new Map<string, string[]>();
  for (const file of srcFiles) {
    const content = readFileSync(file, "utf8");
    const specs = extractModuleSpecifiers(content, { runtimeOnly: true });
    const deps: string[] = [];
    for (const spec of specs) {
      const resolved = resolveSrcImport(file, spec);
      if (resolved && resolved.startsWith(SRC_DIR)) {
        deps.push(resolved);
      }
    }
    graph.set(path.normalize(file), deps);
  }

  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  const stack: string[] = [];
  const seenCycles = new Set<string>();
  const violations: string[] = [];

  function dfs(node: string): void {
    color.set(node, GRAY);
    stack.push(node);
    const neighbors = graph.get(node) ?? [];
    for (const next of neighbors) {
      const state = color.get(next) ?? WHITE;
      if (state === GRAY) {
        const idx = stack.indexOf(next);
        if (idx !== -1) {
          const cycleNodes = [...stack.slice(idx), next].map(rel);
          const key = [...cycleNodes.slice(0, -1)].sort().join("|");
          if (!seenCycles.has(key)) {
            seenCycles.add(key);
            violations.push(`Circular import detected: ${cycleNodes.join(" -> ")}`);
          }
        }
      } else if (state === WHITE) {
        dfs(next);
      }
    }
    stack.pop();
    color.set(node, BLACK);
  }

  for (const node of graph.keys()) {
    if ((color.get(node) ?? WHITE) === WHITE) {
      dfs(node);
    }
  }

  return { name: "Zero circular runtime imports in src/ (type-only imports erased)", violations };
}

// ----------------------------------------------------------------------------
// Check 2: Pure src/domain/ boundary
// ----------------------------------------------------------------------------
function checkDomainPurity(): CheckResult {
  const domainDir = path.join(SRC_DIR, "domain");
  const domainFiles = walkFiles(domainDir, new Set([".ts", ".tsx"]));
  const violations: string[] = [];

  const forbiddenExact = new Set([
    "fs",
    "node:fs",
    "fs/promises",
    "node:fs/promises",
    "child_process",
    "node:child_process",
    "http",
    "node:http",
    "https",
    "node:https",
    "net",
    "node:net",
    "axios",
    "got",
    "undici",
    "node-fetch",
    "ky",
    "superagent",
    "openai",
    "hono",
    "react",
    "react-dom",
  ]);

  const forbiddenPrefixes = [
    "node:",
    "cloudflare:",
    "@worker/",
    "@web/",
    "@sync/",
    "@integrations/",
    "@octokit/",
    "@cloudflare/",
    "@clerk/",
    "@sqlite.org/",
    "@heroui/",
  ];

  for (const file of domainFiles) {
    const content = readFileSync(file, "utf8");
    const specs = extractModuleSpecifiers(content);
    for (const spec of specs) {
      if (forbiddenExact.has(spec) || forbiddenPrefixes.some((p) => spec.startsWith(p))) {
        violations.push(`${rel(file)}: forbidden domain import '${spec}'`);
        continue;
      }
      if (spec.startsWith(".")) {
        const resolved = resolveSrcImport(file, spec);
        if (resolved && !resolved.startsWith(domainDir + path.sep)) {
          violations.push(
            `${rel(file)}: domain file must not import outside src/domain/ ('${spec}' -> ${rel(resolved)})`,
          );
        }
      }
    }

    const cleaned = stripComments(content);
    if (/\bfetch\s*\(/.test(cleaned)) {
      violations.push(`${rel(file)}: domain file must not perform direct fetch() I/O`);
    }
  }

  return { name: "Pure src/domain/ isolation boundary", violations };
}

// ----------------------------------------------------------------------------
// Check 3: Zero raw hex or rgb()/hsl() colors in src/web/ outside theme.css
// ----------------------------------------------------------------------------
function checkWebColorTokens(): CheckResult {
  const webDir = path.join(SRC_DIR, "web");
  const themeCss = path.normalize(path.join(webDir, "styles", "theme.css"));
  const webFiles = walkFiles(webDir, new Set([".ts", ".tsx", ".css", ".scss"]));
  const violations: string[] = [];

  // Matches #RGB, #RGBA, #RRGGBB, #RRGGBBAA when used as color literals (not #ui-kit or PR #123 prose).
  const hexColorRegex = /(?:^|[\s:'"`(\[,=])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![A-Za-z0-9_-])/g;
  const funcColorRegex = /\b(?:rgba?|hsla?)\s*\(/gi;

  for (const file of webFiles) {
    if (path.normalize(file) === themeCss) continue;
    const content = readFileSync(file, "utf8");
    const cleaned = stripComments(content);
    const lines = cleaned.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      const hexMatches = line.match(hexColorRegex);
      if (hexMatches) {
        for (const raw of hexMatches) {
          const token = raw.trim().replace(/^['"`(\[,=]+/, "");
          if (/PR\s+$|Issue\s+$/i.test(line.slice(0, Math.max(0, line.indexOf(token))))) {
            continue;
          }
          violations.push(`${rel(file)}:${i + 1}: raw hex color '${token}' outside src/web/styles/theme.css`);
        }
      }
      const funcMatches = line.match(funcColorRegex);
      if (funcMatches) {
        for (const fn of funcMatches) {
          violations.push(`${rel(file)}:${i + 1}: raw color function '${fn})' outside src/web/styles/theme.css`);
        }
      }
    }
  }

  return {
    name: "Zero raw hex/rgb/hsl colors in src/web/ outside theme.css",
    violations,
  };
}

/** Parses wrangler.jsonc (comments and trailing commas are stripped outside of strings only). */
function readWranglerConfig(): Record<string, unknown> | null {
  const wranglerPath = path.join(ROOT, "wrangler.jsonc");
  if (!existsSync(wranglerPath)) return null;
  const text = readFileSync(wranglerPath, "utf8");
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    const n = text[i + 1];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && n === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")) as Record<string, unknown>;
}

// ----------------------------------------------------------------------------
// Check 4: Zero competing DB/infra/state/AI/OAuth dependencies
// ----------------------------------------------------------------------------
function checkNoCompetingInfraDeps(): CheckResult {
  const violations: string[] = [];
  const pkg = readPackageJson();

  const bannedPackages = new Set([
    // Competing databases, ORMs, queues, BaaS
    "prisma",
    "@prisma/client",
    "drizzle-orm",
    "drizzle-kit",
    "typeorm",
    "sequelize",
    "knex",
    "pg",
    "postgres",
    "@neondatabase/serverless",
    "mysql",
    "mysql2",
    "mongodb",
    "mongoose",
    "redis",
    "ioredis",
    "bullmq",
    "@upstash/redis",
    "better-sqlite3",
    "sqlite3",
    "@libsql/client",
    "@supabase/supabase-js",
    "firebase",
    "firebase-admin",
    "@cloudflare/d1",
    "@cloudflare/kv-asset-handler",
    "amqplib",
    "kafkajs",
    // Competing frontend state/query libraries (replaced by SQLite WASM reactive sync)
    "redux",
    "@reduxjs/toolkit",
    "zustand",
    "@tanstack/react-query",
    "swr",
    "mobx",
    "recoil",
    "jotai",
    // External AI SDKs (Cloudflare Workers AI exclusive)
    "openai",
    "@openai/codex",
    "@anthropic-ai/sdk",
    "@google/genai",
    "@google/generative-ai",
    "@crvouga/mockingbird-service-openai",
    // Legacy GitHub OAuth / App packages (Clerk manages GitHub OAuth)
    "@octokit/auth-app",
    "@octokit/oauth-methods",
  ]);

  const sections: readonly (keyof typeof pkg)[] = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ];
  for (const section of sections) {
    const deps = pkg[section];
    if (!deps) continue;
    for (const depName of Object.keys(deps)) {
      if (bannedPackages.has(depName)) {
        violations.push(`package.json (${section}): disallowed dependency '${depName}'`);
      }
    }
  }

  return { name: "Zero competing DB/infra/state dependencies", violations };
}

// ----------------------------------------------------------------------------
// Check 5: Cloudflare Workers AI exclusive — zero external AI coding agent runtimes
// ----------------------------------------------------------------------------
function checkWorkersAiExclusive(srcFiles: readonly string[]): CheckResult {
  const violations: string[] = [];

  const requiredFiles = [
    path.join(SRC_DIR, "domain", "ai-config.ts"),
    path.join(SRC_DIR, "integrations", "workers-ai", "agent.ts"),
  ];
  for (const reqFile of requiredFiles) {
    if (!existsSync(reqFile)) {
      violations.push(`Missing required Workers AI module: ${rel(reqFile)}`);
    }
  }

  const bannedFilePattern = /(?:^|\/)(?:codex|openai|siwc|claude|anthropic|gemini|grok|xai)(?:[._/-]|$)/i;
  const bannedImportPattern =
    /^(?:openai|@openai\/|@anthropic-ai\/|@google\/gen|@google\/generative-ai|xai-sdk|grok|@crvouga\/mockingbird-service-openai)/i;
  const bannedCodePatterns: readonly { label: string; regex: RegExp }[] = [
    {
      label: "external AI coding-agent provider class/adapter",
      regex:
        /\b(?:class|interface|type|function|const)\s+(?:Codex|OpenAI|OpenAi|Siwc|SIWC|Claude|Anthropic|Gemini|Grok|Xai)[A-Za-z0-9_]*(?:Provider|Client|Agent|Adapter|Stub|Transport|Server)\b/,
    },
    {
      label: "external AI providerId literal",
      regex: /\bproviderId\s*[:=]\s*["'](?:codex|openai|claude|anthropic|gemini|grok|xai)["']/i,
    },
    {
      label: "legacy CodingAgentProvider or codex app-server runtime reference",
      regex: /\bCodingAgentProvider\b|\bcodex\s+app-server\b/i,
    },
    {
      label: "disallowed BYOK / external AI API-key or SIWC setting",
      regex:
        /\b(?:openaiApiKey|OPENAI_API_KEY|OPENAI_SIWC_CLIENT_ID|OPENAI_SIWC_CLIENT_SECRET|anthropicApiKey|ANTHROPIC_API_KEY|geminiApiKey|GEMINI_API_KEY|allowApiKeyFallbackOnSubscriptionExhausted|getSiwcFeatureStatus)\b/,
    },
    {
      label: "direct external AI vendor API endpoint",
      regex: /https?:\/\/(?:api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com)/i,
    },
  ];

  for (const file of srcFiles) {
    const relative = rel(file);
    if (bannedFilePattern.test(relative)) {
      violations.push(`${relative}: external AI coding-agent adapter filename is disallowed`);
    }
    const content = readFileSync(file, "utf8");
    for (const spec of extractModuleSpecifiers(content)) {
      if (bannedImportPattern.test(spec)) {
        violations.push(`${relative}: disallowed external AI SDK import '${spec}'`);
      }
    }
    const cleaned = stripComments(content);
    for (const rule of bannedCodePatterns) {
      if (rule.regex.test(cleaned)) {
        violations.push(`${relative}: ${rule.label} detected`);
      }
    }
  }

  // User-supplied endpoints: one client module talks to them, one store method reads their sealed keys,
  // and neither the replicated sync layer nor the agent's tools ever see a key.
  const endpointClientDir = "src/integrations/model-endpoint/";
  for (const file of srcFiles) {
    const relative = rel(file);
    const cleaned = stripComments(readFileSync(file, "utf8"));
    if (
      cleaned.includes("/chat/completions") &&
      !relative.startsWith(endpointClientDir) &&
      relative !== "src/integrations/workers-ai/agent.ts" &&
      !relative.startsWith("src/web/")
    ) {
      violations.push(`${relative}: chat-completions calls belong in ${endpointClientDir} (or the Workers AI REST adapter)`);
    }
    if (cleaned.includes("private_model_endpoint_keys") && relative !== "src/worker/user-store.ts" && relative !== "src/sync/schema.ts") {
      violations.push(`${relative}: sealed model endpoint keys are read only by the User store`);
    }
    if ((relative.startsWith("src/sync/") || relative.startsWith("src/integrations/agent/") || relative.startsWith("src/web/")) &&
        /\b(?:resolveModelEndpoint|getModelEndpointSealedKey|sealSecret|openSecret)\b/.test(cleaned)) {
      violations.push(`${relative}: model endpoint keys must never reach sync, the browser or agent tool inputs`);
    }
  }

  return {
    name: "Workers AI built in; user model endpoints only via model-endpoint client, keys server-side",
    violations,
  };
}

// ----------------------------------------------------------------------------
// Check 6: Clerk exclusive authentication & zero integrated viewers
// ----------------------------------------------------------------------------
function checkClerkAndZeroViewers(srcFiles: readonly string[]): CheckResult {
  const violations: string[] = [];

  const clerkAuthPath = path.join(SRC_DIR, "integrations", "clerk", "auth.ts");
  if (!existsSync(clerkAuthPath)) {
    violations.push("src/integrations/clerk/auth.ts is missing");
  }

  const pkg = readPackageJson();
  if (!pkg.dependencies?.["@clerk/react"]) {
    violations.push("package.json (dependencies): required '@clerk/react' is missing");
  }
  if (!pkg.dependencies?.["@clerk/backend"]) {
    violations.push("package.json (dependencies): required '@clerk/backend' is missing");
  }

  const webDirPrefix = path.normalize(path.join(SRC_DIR, "web")) + path.sep;

  const bannedAuthRules: readonly { label: string; regex: RegExp }[] = [
    { label: "custom GitHub OAuth start route '/auth/github/start'", regex: /\/auth\/github\/start\b/ },
    { label: "custom GitHub OAuth callback route '/auth/github/callback'", regex: /\/auth\/github\/callback\b/ },
    { label: "legacy credential table 'private_github_credentials'", regex: /\bprivate_github_credentials\b/ },
    { label: "legacy OAuth table 'private_oauth_transactions'", regex: /\bprivate_oauth_transactions\b/ },
  ];

  // Resources open by URL: the resource viewer (one sandboxed <iframe>) or a browser tab. No bespoke
  // per-type viewers (code editors, diff viewers …), and no frames anywhere else in the UI.
  const RESOURCE_VIEWER_FILE = path.normalize(path.join(SRC_DIR, "web", "components", "ResourceViewer.tsx"));
  const bannedViewerRules: readonly { label: string; regex: RegExp; webOnly?: boolean }[] = [
    { label: "legacy inspection metadata helper 'defaultInspectionForType'", regex: /\bdefaultInspectionForType\b/ },
    {
      label: "embedded <iframe> outside the resource viewer (src/web/components/ResourceViewer.tsx)",
      regex: /<iframe\b/i,
      webOnly: true,
    },
  ];

  for (const file of srcFiles) {
    const relative = rel(file);
    const normalized = path.normalize(file);
    const isWebFile = normalized.startsWith(webDirPrefix);
    const cleaned = stripComments(readFileSync(file, "utf8"));

    for (const rule of bannedAuthRules) {
      if (rule.regex.test(cleaned)) {
        violations.push(`${relative}: disallowed ${rule.label}`);
      }
    }
    for (const rule of bannedViewerRules) {
      if (rule.webOnly && !isWebFile) continue;
      if (normalized === RESOURCE_VIEWER_FILE && /iframe/.test(rule.label)) {
        if (/<iframe\b/i.test(cleaned) && !/\bsandbox=/.test(cleaned)) {
          violations.push(`${relative}: the resource viewer's <iframe> must set a sandbox attribute`);
        }
        continue;
      }
      if (rule.regex.test(cleaned)) {
        violations.push(`${relative}: disallowed ${rule.label}`);
      }
    }
  }

  return {
    name: "Clerk exclusive authentication & zero integrated viewers",
    violations,
  };
}

// ----------------------------------------------------------------------------
// Check 7: SQLite replication boundary enforcement
// ----------------------------------------------------------------------------
function checkSqliteReplicationBoundary(): CheckResult {
  const violations: string[] = [];

  const schemaPath = path.join(SRC_DIR, "sync", "schema.ts");
  if (!existsSync(schemaPath)) {
    violations.push("src/sync/schema.ts is missing");
  } else {
    const schemaText = stripComments(readFileSync(schemaPath, "utf8"));
    const requiredExports = [
      "REPLICATED_TABLES",
      "PRIVATE_SERVER_TABLES",
      "FORBIDDEN_REPLICATED_COLUMNS",
      "sanitizeRowForReplication",
    ];
    for (const name of requiredExports) {
      if (!hasNamedExport(schemaText, name)) {
        violations.push(`src/sync/schema.ts: missing required replication boundary export '${name}'`);
      }
    }
  }

  const primitivesPath = path.join(SRC_DIR, "sync", "primitives.ts");
  if (!existsSync(primitivesPath)) {
    violations.push("src/sync/primitives.ts is missing");
  } else {
    const text = stripComments(readFileSync(primitivesPath, "utf8"));
    for (const name of ["defineQuery", "defineMutation"]) {
      if (!hasNamedExport(text, name)) {
        violations.push(`src/sync/primitives.ts: missing required sync primitive '${name}'`);
      }
    }
  }

  const reactSyncPath = path.join(SRC_DIR, "sync", "react.tsx");
  if (!existsSync(reactSyncPath)) {
    violations.push("src/sync/react.tsx is missing");
  } else {
    const text = stripComments(readFileSync(reactSyncPath, "utf8"));
    for (const name of ["useQuery", "useMutation"]) {
      if (!hasNamedExport(text, name)) {
        violations.push(`src/sync/react.tsx: missing required React sync hook '${name}'`);
      }
    }
  }

  return { name: "SQLite replication boundary enforcement", violations };
}

// ----------------------------------------------------------------------------
// Check 8: Canonical product vocabulary & glossary integrity
// ----------------------------------------------------------------------------
function checkCanonicalVocabulary(): CheckResult {
  const violations: string[] = [];

  // 8a. docs/GLOSSARY.md exists and contains all required canonical terms (zero-viewer model).
  const glossaryPath = path.join(ROOT, "docs", "GLOSSARY.md");
  if (!existsSync(glossaryPath)) {
    violations.push("docs/GLOSSARY.md is missing");
  } else {
    const glossary = readFileSync(glossaryPath, "utf8");
    const requiredTerms = [
      // Core concepts
      "Thread",
      "Resource",
      "Association",
      "Agent",
      "Message",
      "Run",
      "Sandbox",
      "Checkpoint",
      "Emulator",
      // External & runtime resources
      "Repository",
      "Branch",
      "Pull Request",
      "Issue",
      "Deployment",
      "File",
      "URL",
      "Preview",
      // Thread statuses
      "Attention",
      "Working",
      "Snoozed",
      "Settled",
      // 3-pane mental model
      "Threads",
      "Resources",
    ];
    for (const term of requiredTerms) {
      const pattern = new RegExp(`\\b${term.replace(/\s+/g, "\\s+")}\\b`);
      if (!pattern.test(glossary)) {
        violations.push(`docs/GLOSSARY.md is missing canonical term '${term}'`);
      }
    }
  }

  // 8b. Domain ThreadSection must be strictly attention | working | snoozed | settled.
  const lifecyclePath = path.join(SRC_DIR, "domain", "lifecycle.ts");
  if (!existsSync(lifecyclePath)) {
    violations.push("src/domain/lifecycle.ts is missing");
  } else {
    const lifecycleText = readFileSync(lifecyclePath, "utf8");
    const sectionMatch = lifecycleText.match(/export\s+type\s+ThreadSection\s*=\s*([^;]+);/);
    if (!sectionMatch?.[1]) {
      violations.push("src/domain/lifecycle.ts: missing exported ThreadSection union");
    } else {
      const members = Array.from(sectionMatch[1].matchAll(/["']([^"']+)["']/g)).map((m) => m[1]);
      const expected = ["attention", "working", "snoozed", "settled"];
      if (
        members.length !== expected.length ||
        expected.some((item, idx) => members[idx] !== item)
      ) {
        violations.push(
          `src/domain/lifecycle.ts: ThreadSection must be strictly [${expected.join(", ")}], found [${members.join(", ")}]`,
        );
      }
    }
  }

  // Every lifecycle status belongs in the same navigable thread tree.
  const pane = readFileSync(path.join(SRC_DIR, "web", "components", "ThreadsPane.tsx"), "utf8");
  for (const section of ["attention", "working", "snoozed", "settled"]) {
    if (!pane.includes("props.threads." + section)) violations.push("Thread tree omits " + section);
  }

  return { name: "Canonical product vocabulary & glossary", violations };
}

// ----------------------------------------------------------------------------
// Check 9: Exactly two app-owned Durable Objects (+ the ComputeHost container host); no competing storage
// ----------------------------------------------------------------------------
const APP_DURABLE_OBJECTS = ["Thread", "User"] as const;
const ALLOWED_DURABLE_OBJECT_CLASSES = new Set<string>([...APP_DURABLE_OBJECTS, "ComputeHost"]);
const BANNED_WRANGLER_BINDINGS = [
  "d1_databases",
  "kv_namespaces",
  "hyperdrive",
  "queues",
  "vectorize",
  "analytics_engine_datasets",
  "pipelines",
  "workflows",
  "services",
  "dispatch_namespaces",
];

function checkDurableObjectBudget(srcFiles: readonly string[]): CheckResult {
  const violations: string[] = [];

  // 9a. Source: every class extending DurableObject is on the allow-list, and both app DOs exist.
  const found = new Set<string>();
  for (const file of srcFiles) {
    const cleaned = stripComments(readFileSync(file, "utf8"));
    for (const m of cleaned.matchAll(/\bclass\s+([A-Za-z0-9_]+)\s+extends\s+(?:DurableObject|Agent|Server|Sandbox|DurableObjectBase)\b/g)) {
      const name = m[1] as string;
      found.add(name);
      if (!ALLOWED_DURABLE_OBJECT_CLASSES.has(name)) {
        violations.push(`${rel(file)}: Durable Object class '${name}' is not allowed (only ${[...ALLOWED_DURABLE_OBJECT_CLASSES].join(", ")})`);
      }
    }
  }
  for (const name of ALLOWED_DURABLE_OBJECT_CLASSES) {
    if (!found.has(name)) violations.push(`src/worker: required Durable Object class '${name}' is missing`);
  }

  // 9b. The Worker entry exports exactly those classes.
  const indexPath = path.join(SRC_DIR, "worker", "index.ts");
  if (existsSync(indexPath)) {
    const text = stripComments(readFileSync(indexPath, "utf8"));
    const exported = new Set<string>();
    for (const m of text.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
      for (const part of (m[1] as string).split(",")) {
        const name = part.trim().split(/\s+as\s+/).pop();
        if (name) exported.add(name);
      }
    }
    for (const required of ALLOWED_DURABLE_OBJECT_CLASSES) {
      if (!exported.has(required)) violations.push(`src/worker/index.ts: must export Durable Object class '${required}'`);
    }
    for (const name of exported) {
      if (/DO$/.test(name) && !ALLOWED_DURABLE_OBJECT_CLASSES.has(name)) {
        violations.push(`src/worker/index.ts: exports unexpected Durable Object class '${name}'`);
      }
    }
  }

  // 9c. wrangler.jsonc: bindings, migrations and containers reference only the allowed classes; no competing storage.
  let config: Record<string, unknown> | null = null;
  try {
    config = readWranglerConfig();
  } catch (error) {
    violations.push(`wrangler.jsonc: not parseable (${error instanceof Error ? error.message : String(error)})`);
  }
  if (config) {
    const scopes: { label: string; cfg: Record<string, unknown> }[] = [{ label: "wrangler.jsonc", cfg: config }];
    const envs = (config.env ?? {}) as Record<string, Record<string, unknown>>;
    for (const [envName, cfg] of Object.entries(envs)) scopes.push({ label: `wrangler.jsonc env.${envName}`, cfg });
    for (const { label, cfg } of scopes) {
      for (const binding of BANNED_WRANGLER_BINDINGS) {
        if (binding in cfg) violations.push(`${label}: competing Cloudflare binding '${binding}' is disallowed`);
      }
      const bindings = ((cfg.durable_objects as { bindings?: { class_name: string }[] } | undefined)?.bindings ?? []).map((b) => b.class_name);
      if (cfg !== config || bindings.length > 0) {
        for (const c of bindings) {
          if (!ALLOWED_DURABLE_OBJECT_CLASSES.has(c)) violations.push(`${label}: durable_objects binding for '${c}' is not allowed`);
        }
        for (const c of ALLOWED_DURABLE_OBJECT_CLASSES) {
          if (!bindings.includes(c)) violations.push(`${label}: durable_objects binding for '${c}' is missing`);
        }
      }
      // Live classes after replaying migrations.
      const live = new Set<string>();
      for (const mig of (cfg.migrations ?? []) as { new_sqlite_classes?: string[]; new_classes?: string[]; deleted_classes?: string[]; renamed_classes?: { from: string; to: string }[] }[]) {
        for (const c of [...(mig.new_sqlite_classes ?? []), ...(mig.new_classes ?? [])]) live.add(c);
        for (const c of mig.deleted_classes ?? []) live.delete(c);
        for (const r of mig.renamed_classes ?? []) {
          live.delete(r.from);
          live.add(r.to);
        }
      }
      if (live.size > 0) {
        for (const c of live) if (!ALLOWED_DURABLE_OBJECT_CLASSES.has(c)) violations.push(`${label}: migrations leave unexpected live class '${c}'`);
        for (const c of ALLOWED_DURABLE_OBJECT_CLASSES) if (!live.has(c)) violations.push(`${label}: migrations never create '${c}'`);
      }
    }
  }

  return { name: "Exactly two app Durable Objects (User, Thread) + ComputeHost; no competing storage bindings", violations };
}

// ----------------------------------------------------------------------------
// Check 10: Host-agnostic runtimes import nothing Cloudflare/HTTP-framework specific
// ----------------------------------------------------------------------------
function checkRuntimeHostAgnostic(): CheckResult {
  const violations: string[] = [];
  const files = [
    "worker/user-runtime.ts",
    "worker/thread-runtime.ts",
    "worker/user-store.ts",
    "worker/thread-store.ts",
    "worker/agent-runtime.ts",
    "worker/sandbox-session.ts",
  ];
  const forbidden = ["cloudflare:", "@cloudflare/", "hono", "@clerk/", "react"];
  for (const f of files) {
    const full = path.join(SRC_DIR, f);
    if (!existsSync(full)) {
      violations.push(`src/${f} is missing`);
      continue;
    }
    for (const spec of extractModuleSpecifiers(readFileSync(full, "utf8"))) {
      if (forbidden.some((p) => spec === p || spec.startsWith(p.endsWith(":") || p.endsWith("/") ? p : `${p}/`))) {
        violations.push(`src/${f}: host-agnostic module must not import '${spec}'`);
      }
      if (/\.\/(?:user|thread)-do\.ts$|\.\/env\.ts$|\.\/app\.ts$|\.\/index\.ts$/.test(spec)) {
        violations.push(`src/${f}: host-agnostic module must not import the host adapter '${spec}'`);
      }
    }
  }
  // User DO never runs agent loops: user-runtime/user-store must not import the agent/AI modules.
  for (const f of ["worker/user-runtime.ts", "worker/user-store.ts"]) {
    const full = path.join(SRC_DIR, f);
    if (!existsSync(full)) continue;
    for (const spec of extractModuleSpecifiers(readFileSync(full, "utf8"))) {
      if (/agent-runtime|sandbox-session|workers-ai\/agent|thread-runtime|thread-store/.test(spec)) {
        violations.push(`src/${f}: the User DO must not run agent loops or sandbox sessions (imports '${spec}')`);
      }
    }
  }
  return { name: "Host-agnostic runtimes import no Cloudflare modules; User DO never runs agent loops", violations };
}

function checkSheetAccess(files: readonly string[]): CheckResult {
  const violations: string[] = [];
  for (const file of files) {
    const name = rel(file);
    const source = readFileSync(file, "utf8");
    if (name !== "src/worker/sheets.ts" && source.includes("sheets.googleapis.com")) {
      violations.push(name + " must access Sheets through the scoped broker");
    }
    if ((name.startsWith("src/sync/") || name.startsWith("src/integrations/agent/")) &&
        /\b(?:STARLING_VAULT_KEY|accessToken|vaultKey)\b/.test(source)) {
      violations.push(name + " must never transport Sheet credentials");
    }
  }
  return { name: "Sheet provider access stays in the broker and credentials stay outside sync and agent inputs", violations };
}

function main(): void {
  const startedAt = performance.now();
  const srcFiles = walkFiles(SRC_DIR, new Set([".ts", ".tsx"]));

  const results: CheckResult[] = [
    checkCircularImports(srcFiles),
    checkDomainPurity(),
    checkWebColorTokens(),
    checkNoCompetingInfraDeps(),
    checkWorkersAiExclusive(srcFiles),
    checkClerkAndZeroViewers(srcFiles),
    checkSqliteReplicationBoundary(),
    checkCanonicalVocabulary(),
    checkDurableObjectBudget(srcFiles),
    checkRuntimeHostAgnostic(),
    checkSheetAccess(srcFiles),
  ];

  let totalViolations = 0;
  for (const result of results) {
    if (result.violations.length === 0) {
      process.stdout.write(`PASS  ${result.name}\n`);
    } else {
      totalViolations += result.violations.length;
      process.stdout.write(`FAIL  ${result.name} (${result.violations.length})\n`);
      for (const violation of result.violations) {
        process.stdout.write(`      - ${violation}\n`);
      }
    }
  }

  const elapsedMs = Math.round(performance.now() - startedAt);
  process.stdout.write(
    `\narch:check inspected ${srcFiles.length} source files in ${elapsedMs}ms — ${totalViolations === 0 ? "OK" : `${totalViolations} violation(s)`}\n`,
  );

  if (totalViolations > 0) {
    process.exitCode = 1;
  }
}

main();
