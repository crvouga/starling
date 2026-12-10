/**
 * Ports for the Localhost scripts. Starting Localhost replaces whatever still holds its port: almost
 * always an earlier Localhost (often from another checkout) that was closed without stopping.
 */
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";

export function portFree(port: number): Promise<boolean> {
  const server = createServer();
  return new Promise((done) => {
    server.once("error", () => done(false));
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
  });
}

function output(command: string, args: readonly string[]): string {
  const result = spawnSync(command, args, { encoding: "utf8" });
  return result.status === 0 ? result.stdout : "";
}

/** PIDs listening on a local TCP port (`lsof` on macOS and Linux, `ss` where there is no lsof). */
export function portListeners(port: number): number[] {
  const pids = new Set<number>();
  for (const line of output("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]).split("\n")) {
    const pid = Number(line.trim());
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  if (pids.size === 0) {
    for (const match of output("ss", ["-ltnpH", `sport = :${port}`]).matchAll(/pid=(\d+)/g)) {
      pids.add(Number(match[1]));
    }
  }
  pids.delete(process.pid);
  return [...pids];
}

function commandLine(pid: number): string {
  return output("ps", ["-o", "args=", "-p", String(pid)]).trim();
}

function processGroup(pid: number): number | null {
  const pgid = Number(output("ps", ["-o", "pgid=", "-p", String(pid)]).trim());
  return Number.isInteger(pgid) && pgid > 1 ? pgid : null;
}

/** A process of a Starling dev server: `wrangler dev` and its workerd, or one of the two Localhost scripts. */
const STARLING_DEV_PROCESS = /(?:\/workerd\b|\/wrangler\b|scripts\/dev-(?:real|server)\.ts\b)/;

/** The checkout a dev process runs from (`…/node_modules/…` or `…/scripts/dev-*.ts`). */
function checkoutOf(command: string): string | null {
  return /(\/\S+?)\/(?:node_modules\/|scripts\/dev-(?:real|server)\.ts)/.exec(command)?.[1] ?? null;
}

function signal(target: number, sig: NodeJS.Signals): void {
  try {
    process.kill(target, sig);
  } catch {
    // Already gone, or not ours to stop: the port check that follows tells.
  }
}

/**
 * Stops one port holder. A Starling dev server goes with its whole process group (wrangler, workerd
 * and their helpers start as one group) and with the frontend watcher of the same checkout, which
 * holds no port and would otherwise keep rebuilding forever. Anything else is stopped alone.
 */
function stopHolder(pid: number, command: string, sig: NodeJS.Signals): void {
  if (!STARLING_DEV_PROCESS.test(command)) {
    signal(pid, sig);
    return;
  }
  const own = processGroup(process.pid);
  const group = processGroup(pid);
  if (group !== null && group !== own) signal(-group, sig);
  else signal(pid, sig);

  const checkout = checkoutOf(command);
  if (!checkout) return;
  const watcher = `${checkout}/node_modules/.bin/vite build --watch`;
  for (const line of output("ps", ["-eo", "pid=,args="]).split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match || !match[2]!.includes(watcher)) continue;
    const watcherPid = Number(match[1]);
    const watcherGroup = processGroup(watcherPid);
    if (watcherGroup !== null && watcherGroup !== own) signal(-watcherGroup, sig);
    else signal(watcherPid, sig);
  }
}

async function waitUntilFree(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await portFree(port)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 150));
  }
}

function describe(pid: number, command: string): string {
  const name = command.split(/\s+/)[0]?.split("/").pop() || "a process";
  const checkout = STARLING_DEV_PROCESS.test(command) ? checkoutOf(command) : null;
  return checkout ? `an earlier Localhost in ${checkout} (${name}, pid ${pid})` : `${name} (pid ${pid})`;
}

/**
 * Makes `port` available: if something listens on it, says what and stops it (SIGTERM, then SIGKILL
 * for whatever ignores that). Resolves to whether the port is free now.
 */
export async function freePort(
  port: number,
  say: (message: string) => void,
  options: { readonly graceMs?: number } = {},
): Promise<boolean> {
  if (await portFree(port)) return true;
  const holders = portListeners(port).map((pid) => ({ pid, command: commandLine(pid) }));
  if (holders.length === 0) return false;
  for (const holder of holders) {
    say(`Port ${port} is held by ${describe(holder.pid, holder.command)}. Stopping it…`);
    stopHolder(holder.pid, holder.command, "SIGTERM");
  }
  if (await waitUntilFree(port, options.graceMs ?? 5_000)) return true;
  for (const pid of portListeners(port)) stopHolder(pid, commandLine(pid), "SIGKILL");
  return waitUntilFree(port, 3_000);
}
