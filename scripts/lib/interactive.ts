/**
 * Shared helpers for the interactive setup scripts (`setup:github-auth`, `setup:machines`).
 * Secrets are read without echo and only ever passed on via stdin or HTTPS.
 */

import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";

export const c = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
};

export interface RunResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export function run(
  cmd: readonly string[],
  opts: { input?: string; inherit?: boolean; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): RunResult {
  const [bin, ...args] = cmd;
  const res = spawnSync(bin as string, args, {
    input: opts.input,
    encoding: "utf8",
    env: opts.env ?? process.env,
    timeout: opts.timeoutMs,
    stdio: opts.inherit ? "inherit" : ["pipe", "pipe", "pipe"],
  });
  return { ok: res.status === 0, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

export function openUrl(url: string): void {
  const opener =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  try {
    spawn(opener, [url], { stdio: "ignore", detached: true }).unref();
  } catch {
    // The URL is always printed too.
  }
  console.log(`  ${c.cyan(url)}`);
}

export async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(`${question} `)).trim();
  } finally {
    rl.close();
  }
}

export async function pause(message: string): Promise<void> {
  await ask(c.dim(`↵ ${message}`));
}

/** Reads a value without echoing it. */
export function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(`${question} `);
    let value = "";
    stdin.setRawMode?.(true);
    stdin.resume();
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode?.(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          resolve(value.trim());
          return;
        }
        if (ch === "\u0003") process.exit(130);
        if (ch === "\u007f") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

export function step(n: number, title: string): void {
  console.log(`\n${c.bold(`${n}. ${title}`)}`);
}

export function ok(message: string): void {
  console.log(c.green(`✓ ${message}`));
}

export function skip(message: string): void {
  console.log(c.dim(`• ${message}`));
}

export function fail(message: string): never {
  console.error(`\n${c.red("✗")} ${message}`);
  process.exit(1);
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function parseJson<T>(text: string): T | null {
  const start = text.indexOf("{");
  const startArr = text.indexOf("[");
  const from = start === -1 ? startArr : startArr === -1 ? start : Math.min(start, startArr);
  if (from === -1) return null;
  try {
    return JSON.parse(text.slice(from)) as T;
  } catch {
    return null;
  }
}
