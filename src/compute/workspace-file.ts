import { isSafeRelativePath } from "../domain/checkpoint.ts";
import type { ExecutionPort } from "./port.ts";

export interface WorkspaceTextFile {
  readonly content: string;
  readonly truncated: boolean;
}

export const WORKSPACE_VIEW_BYTES = 256 * 1024;

// A bounded read through an argv command, never interpolated shell code. Validate the opened
// descriptor as well as the path so symlinks cannot expose files outside the workspace.
const READ_TEXT = `
const fs = require('node:fs');
const path = require('node:path');
const root = fs.realpathSync(process.cwd());
const target = fs.realpathSync(path.resolve(root, process.argv[1]));
if (!target.startsWith(root + path.sep)) throw new Error('Outside workspace');
const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
try {
  if (!fs.fstatSync(fd).isFile()) throw new Error('Not a regular file');
  if (!fs.realpathSync('/proc/self/fd/' + fd).startsWith(root + path.sep)) throw new Error('Outside workspace');
  const limit = Number(process.argv[2]);
  const buffer = Buffer.alloc(limit + 1);
  let size = 0;
  while (size < buffer.length) {
    const read = fs.readSync(fd, buffer, size, buffer.length - size, null);
    if (!read) break;
    size += read;
  }
  const bytes = buffer.subarray(0, Math.min(size, limit));
  if (bytes.includes(0)) throw new Error('Binary file');
  process.stdout.write(JSON.stringify({ content: bytes.toString('utf8'), truncated: size > limit }));
} finally { fs.closeSync(fd); }
`;

/** Reads an attached text file from existing compute; it never allocates or wakes a sandbox. */
export async function readWorkspaceText(port: ExecutionPort, filePath: string): Promise<WorkspaceTextFile> {
  // File mentions historically remove the leading slash from /workspace paths.
  const relative = filePath.replace(/^\/?workspace\//, "");
  if (!isSafeRelativePath(relative)) throw new Error("Choose a file inside the workspace.");
  const result = await port.exec(["node", "-e", READ_TEXT, "--", relative, String(WORKSPACE_VIEW_BYTES)], {
    cwd: "/workspace", timeoutMs: 10_000, maxOutputBytes: WORKSPACE_VIEW_BYTES * 6 + 1024,
  });
  if (result.exitCode !== 0 || result.truncated) {
    if (result.stderr.includes("Binary file")) throw new Error("Binary files cannot be displayed as text.");
    throw new Error("This file could not be read. It may be missing or outside the workspace.");
  }
  const value: unknown = JSON.parse(result.stdout);
  if (!value || typeof value !== "object" || !("content" in value) || typeof value.content !== "string" || !("truncated" in value) || typeof value.truncated !== "boolean") {
    throw new Error("The workspace returned an unreadable file.");
  }
  return { content: value.content, truncated: value.truncated };
}
