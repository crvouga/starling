import { z } from "zod";

const threadId = z.string().min(1).max(128);
export const ThreadManagementSchema = z.strictObject({
  action: z.enum(["list", "trash", "create", "rename", "move", "delete", "restore"]),
  targetThreadId: threadId.optional(),
  parentThreadId: threadId.nullable().optional(),
  title: z.string().trim().min(1).max(120).optional(),
  offset: z.number().int().min(0).optional(),
}).superRefine(({ action, targetThreadId, parentThreadId, title, offset }, ctx) => {
  const listing = action === "list" || action === "trash";
  if (Boolean(targetThreadId) !== (!listing && action !== "create") ||
      Boolean(title) !== (action === "create" || action === "rename") ||
      (parentThreadId !== undefined) !== (action === "move") || (!listing && offset !== undefined)) {
    ctx.addIssue({ code: "custom", message: "Use title for create or rename, targetThreadId for edits, and parentThreadId (null for root) for move." });
  }
});

export const ResourceUpdateSchema = z.strictObject({
  resourceId: z.string().min(1),
  targetThreadId: threadId.optional(),
  displayName: z.string().trim().min(1).max(256).optional(),
  subtitle: z.string().max(512).optional(),
  role: z.enum(["blocking", "informational"]).optional(),
});
