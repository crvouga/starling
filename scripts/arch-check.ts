#!/usr/bin/env node
/**
 * Starling Architecture & Invariant Static Analyzer (`npm run arch:check`).
 * Runs natively on Node 24/26 TypeScript stripping with zero external build step.
 *
 * Enforces:
 *  1. Zero circular imports across `src/` (including `@sync/` alias)
 *  2. Pure `src/domain/` boundary (no worker/web/sync/integrations/cloudflare/node:fs/child_process/HTTP clients)
 *  3. Zero raw hex (#xxx) or rgb()/rgba()/hsl()/hsla() colors in `src/web/` outside `src/web/styles/theme.css`
 *  4. Zero competing DB, infra, frontend state/query, external AI SDK, or legacy GitHub OAuth dependencies
 *  5. Cloudflare Workers AI exclusive — zero external AI coding agent runtimes or BYOK API-key settings in `src/`
 *  6. Clerk exclusive authentication & zero integrated viewers in `src/`
 *  7. SQLite replication boundary enforcement (`src/sync/schema.ts`, `primitives.ts`, `react.tsx`)
 *  8. Canonical product vocabulary & glossary integrity (`docs/GLOSSARY.md`, `ThreadSection`, `ThreadsPane.tsx`)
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

function extractModuleSpecifiers(source: string): string[] {
  const cleaned = stripComments(source);
  const specifiers: string[] = [];
  const patterns: readonly RegExp[] = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const regex of patterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(cleaned)) !== null) {
      const spec = match[1];
      if (spec) specifiers.push(spec);
    }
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
    const specs = extractModuleSpecifiers(content);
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

  return { name: "Zero circular imports in src/", violations };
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

  const wranglerPath = path.join(ROOT, "wrangler.jsonc");
  if (existsSync(wranglerPath)) {
    const wranglerText = stripComments(readFileSync(wranglerPath, "utf8"));
    const bannedBindings = ["d1_databases", "kv_namespaces", "hyperdrive", "queues"];
    for (const binding of bannedBindings) {
      if (new RegExp(`"${binding}"\\s*:`).test(wranglerText)) {
        violations.push(`wrangler.jsonc: competing Cloudflare storage/queue binding '${binding}' is disallowed`);
      }
    }
    if (/"ThreadDO"\b|"THREADS"\b/.test(wranglerText)) {
      violations.push("wrangler.jsonc: legacy ThreadDO/THREADS binding is disallowed (2-DO architecture: UserDO + SandboxDO only)");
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

  return {
    name: "Cloudflare Workers AI exclusive — zero external AI coding agent runtimes",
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

  const bannedViewerRules: readonly { label: string; regex: RegExp; webOnly?: boolean }[] = [
    { label: "integrated viewer symbol 'ResourceViewer'", regex: /\bResourceViewer\b/ },
    { label: "legacy inspection metadata helper 'defaultInspectionForType'", regex: /\bdefaultInspectionForType\b/ },
    { label: "embedded <iframe> element in src/web/", regex: /<iframe\b/i, webOnly: true },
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

  // 8c. UI sidebar sections in ThreadsPane.tsx must be strictly Attention, Working, Snoozed, Settled.
  const threadsPanePath = path.join(SRC_DIR, "web", "components", "ThreadsPane.tsx");
  if (!existsSync(threadsPanePath)) {
    violations.push("src/web/components/ThreadsPane.tsx is missing");
  } else {
    const paneText = readFileSync(threadsPanePath, "utf8");
    const sectionsBlock = paneText.match(/const\s+SECTIONS[\s\S]*?=\s*\[([\s\S]*?)\];/);
    if (!sectionsBlock?.[1]) {
      violations.push("src/web/components/ThreadsPane.tsx: missing SECTIONS constant");
    } else {
      const labels = Array.from(sectionsBlock[1].matchAll(/label:\s*["']([^"']+)["']/g)).map(
        (m) => m[1],
      );
      const expectedLabels = ["Attention", "Working", "Snoozed", "Settled"];
      if (
        labels.length !== expectedLabels.length ||
        expectedLabels.some((lbl, idx) => labels[idx] !== lbl)
      ) {
        violations.push(
          `src/web/components/ThreadsPane.tsx: sidebar sections must be strictly [${expectedLabels.join(", ")}], found [${labels.join(", ")}]`,
        );
      }
    }
  }

  return { name: "Canonical product vocabulary & glossary", violations };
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
