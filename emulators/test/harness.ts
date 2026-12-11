import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";

export const root = join(import.meta.dirname, "..");
export const KEY = "test-key-0123456789abcdef";

export async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  server.close();
  await once(server, "close");
  return port;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  // The whole group: wrangler leaves workerd behind when it alone is killed.
  process.kill(-child.pid!, "SIGTERM");
  await once(child, "exit");
}

async function until(ready: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (await ready().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${what} did not start`);
}

/** The real Worker in workerd, keeping its Durable Objects in `directory`. */
export async function startService(directory: string, vars: Record<string, string> = {}) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const args = ["wrangler", "dev", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(await freePort()), "--persist-to", directory];
  for (const [name, value] of Object.entries(vars)) args.push("--var", `${name}:${value}`);
  const child = spawn("npx", args, {
    cwd: root,
    env: { ...process.env, WRANGLER_HIDE_BANNER: "true" },
    stdio: ["ignore", "ignore", "inherit"],
    detached: true,
  });
  await until(async () => (await fetch(`${origin}/healthz`)).ok, "the service");
  return {
    origin,
    stop: () => stop(child),
    call: (emulator: string, path: string, init: RequestInit = {}, key = KEY) =>
      fetch(origin + path, {
        redirect: "manual",
        ...init,
        headers: { "x-emulator": emulator, "x-emulator-key": key, ...(init.headers as Record<string, string>) },
      }),
  };
}

export async function startBridge(origin: string, emulators: string[]) {
  const ports: Record<string, number> = {};
  for (const name of emulators) ports[name] = await freePort();
  const child = spawn("node", [join(root, "bridge.mjs"), ...emulators.map((name) => `${name}=${ports[name]}`)], {
    env: { ...process.env, EMULATOR_KEY: KEY, EMULATOR_ORIGIN: origin },
    stdio: ["ignore", "pipe", "inherit"],
    detached: true,
  });
  let listening = 0;
  child.stdout!.on("data", (text: Buffer) => (listening += text.toString().split("\n").length - 1));
  await until(async () => listening === emulators.length, "the bridge");
  return { ports, stop: () => stop(child) };
}
