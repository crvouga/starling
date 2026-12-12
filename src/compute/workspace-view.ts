import { isSafeRelativePath } from "../domain/checkpoint.ts";
import { redactSecrets } from "../domain/security.ts";
import type { ExecutionPort } from "./port.ts";
import { readWorkspaceText } from "./workspace-file.ts";

export interface WorkspaceView {
  readonly content: string;
  readonly entries?: readonly { name: string; directory: boolean }[];
}
export type WorkspaceTarget =
  | { kind: "folder"; name: string; child: string }
  | { kind: "process"; name: string }
  | { kind: "service"; name: string };

// Resolve from a workspace-relative path. Never follow links while descending a folder.
// Directory reads use the checked descriptor. Stop after 500 entries even on a huge mount.
const LIST = `
const fs = require("node:fs");
const path = require("node:path");
const root = fs.realpathSync(process.cwd());
const target = path.resolve(root, process.argv[1]);
if (fs.realpathSync(target) !== target) throw Error("Link");
const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
const proc = "/proc/self/fd/" + fd;
if (fs.realpathSync(proc) !== target) throw Error("Path changed");
if (fs.fstatSync(fd).isFile()) {
  console.log("null");
} else {
  const dir = fs.opendirSync(proc);
  const entries = [];
  let item;
  while (entries.length < 500 && (item = dir.readSync())) {
    if (item.isFile() || item.isDirectory()) entries.push({name:item.name,directory:item.isDirectory()});
  }
  console.log(JSON.stringify({entries, truncated: !!dir.readSync()}));
  dir.closeSync();
}
fs.closeSync(fd);
`;

export async function inspectWorkspace(port: ExecutionPort, target: WorkspaceTarget): Promise<WorkspaceView> {
  const { name } = target;
  if (target.kind === "process") {
    const process = (await port.listProcesses()).find((item) => item.name === name);
    if (!process) return { content: "This process is not registered in the active workspace." };
    const logs = await port.processLogs(name, 200);
    return { content: [
      process.running ? "Running" : "Stopped", process.port && "Port " + process.port,
      process.cwd, "\nRecent output", redactSecrets(logs.slice(-65536)) || "No output yet.",
    ].filter(Boolean).join("\n") };
  }
  if (target.kind === "service") {
    const result = await port.exec(["node", "/usr/local/bin/sandbox-supervisor.mjs", "mockingbird", "status"],
      { cwd: "/workspace", timeoutMs: 10000, maxOutputBytes: 65536 });
    if (result.exitCode || result.truncated) throw new Error("Service status unavailable");
    const status = JSON.parse(result.stdout);
    const services = Object.keys(status.services ?? {});
    const present = services.some((key) => key.toLowerCase() === name.toLowerCase());
    const summary = !status.running ? "Emulators are stopped." : !present ? "This service is not listed by the emulator."
      : status.ready ? "Service listed · Emulator ready" : "Service listed · Emulator not ready";
    return { content: [summary, services.length ? "Available services\n" + services.join("\n") : "",
      "This view reports local emulators. It does not connect to a production account."].filter(Boolean).join("\n\n") };
  }
  const folder = name.replace(/^\/workspace(?:\/|$)/, "").replace(/\/+$/, "") || ".";
  const child = target.child;
  if ((folder !== "." && !isSafeRelativePath(folder)) || (child && !isSafeRelativePath(child))) throw new Error("Invalid folder path");
  const path = child ? (folder === "." ? child : folder + "/" + child) : folder;
  const result = await port.exec(["node", "-e", LIST, "--", path], { cwd: "/workspace", timeoutMs: 10000, maxOutputBytes: 512 * 1024 });
  if (result.exitCode || result.truncated) throw new Error("Folder unavailable");
  const data = JSON.parse(result.stdout);
  if (data === null) {
    const file = await readWorkspaceText(port, "/workspace/" + path);
    return { content: file.content + (file.truncated ? "\n[Showing the first 256 KiB]" : "") };
  }
  if (!Array.isArray(data.entries)) throw new Error("Invalid listing");
  const entries = data.entries.filter((entry: { name: string }) =>
    typeof entry?.name === "string" && !entry.name.includes("/") && isSafeRelativePath(entry.name));
  entries.sort((a: {name: string; directory: boolean}, b: typeof a) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
  return { entries, content: data.truncated ? "Showing the first 500 entries." : entries.length ? "" : "Empty folder" };
}
