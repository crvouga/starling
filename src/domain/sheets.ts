import { z } from "zod";

const cellPattern = /^([A-Z]{1,3})([1-9]\d{0,6})$/;
export function sheetPoint(cell: string) {
  const match = cellPattern.exec(cell);
  if (!match) throw new Error("Invalid A1 cell");
  let col = 0;
  for (const letter of match[1]!) col = col * 26 + letter.charCodeAt(0) - 64;
  return { col, row: Number(match[2]) };
}

// Explicit tab and finite rectangle only. Never accept named ranges or open-ended rows.
export function sheetBounds(range: string) {
  const match = /^([A-Za-z0-9_][A-Za-z0-9_ -]{0,99})!([A-Z]{1,3}[1-9]\d{0,6})(?::([A-Z]{1,3}[1-9]\d{0,6}))?$/.exec(range);
  if (!match) return null;
  const start = sheetPoint(match[2]!);
  const end = sheetPoint(match[3] ?? match[2]!);
  const width = end.col - start.col + 1;
  const height = end.row - start.row + 1;
  if (width < 1 || height < 1 || width * height > 1000) return null;
  return { tab: match[1]!, start, width, height };
}

const id = z.string().regex(/^[\w.:-]{1,256}$/);
const existing = { threadId: id, credentialId: z.uuid() };
const script = z.string().min(1).max(32_768);
const shared = [
  z.strictObject({
    action: z.literal("connect"), threadId: id,
    spreadsheetId: z.string().regex(/^[\w-]{1,200}$/),
    range: z.string().max(128).refine((value) => !!sheetBounds(value)),
    accessToken: z.string().regex(/^[A-Za-z0-9._~+/-]{1,8192}={0,2}$/),
  }),
  z.strictObject({ action: z.literal("inspect"), ...existing }),
  z.strictObject({ action: z.literal("history"), ...existing }),
  z.strictObject({ action: z.literal("revoke"), ...existing }),
] as const;
const run = z.strictObject({ action: z.literal("run"), ...existing, scriptId: id });
export const SheetClientRequestSchema = z.discriminatedUnion("action", [...shared, run]);
export type SheetClientRequest = z.infer<typeof SheetClientRequestSchema>;
export const SheetRequestSchema = z.discriminatedUnion("action", [
  ...shared, run.extend({ script }),
]);
export type SheetRequest = z.infer<typeof SheetRequestSchema>;

export const SheetScriptSchema = script.transform((text, ctx) => {
  try { return JSON.parse(text) as unknown; }
  catch {
    ctx.addIssue({ code: "custom", message: "Invalid sheet script" });
    return z.NEVER;
  }
}).pipe(z.strictObject({
  version: z.literal(1),
  steps: z.array(z.strictObject({
    action: z.literal("set"),
    cell: z.string().regex(cellPattern),
    value: z.union([z.string().max(2048).refine((s) => !/^[\s\p{C}]*[=+@-]/u.test(s)), z.number(), z.boolean()]),
  })).min(1).max(100).refine((steps) => new Set(steps.map((s) => s.cell)).size === steps.length),
}));

export type SheetValue = string | number | boolean;
export interface SheetEvent {
  actor?: "agent" | "user";
  action: Exclude<SheetRequest["action"], "history">;
  scriptId: string | null;
  userId: string;
  atMs: number;
  success: boolean;
}
export interface SheetResult {
  credentialId: string;
  spreadsheetId: string;
  range: string;
  values?: SheetValue[][];
  before?: SheetValue[][];
  simulated: boolean;
  revoked?: boolean;
  history?: SheetEvent[];
}
