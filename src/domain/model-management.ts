import { z } from "zod";
import { WORKERS_AI_EVALUATED_CANDIDATES } from "./ai-config.ts";
import { parseEndpointModelRef } from "./model-endpoints.ts";

const WORKERS_AI_MODEL_IDS = new Set(WORKERS_AI_EVALUATED_CANDIDATES.map(({ id }) => id));

/** A Workers AI model id, or a model on one of the user's endpoints (`endpoint:<id>/<model>`, as `list` returns). */
const ModelIdSchema = z.string().min(1).max(300).refine(
  (id) => WORKERS_AI_MODEL_IDS.has(id) || parseEndpointModelRef(id) !== null,
  { message: "Use a model id returned by the list action." },
);

export const ModelManagementSchema = z.strictObject({
  action: z.enum(["list", "create", "update", "delete", "select"]),
  name: z.string().trim().min(1).max(64).regex(/^[^\u0000-\u001f\u007f]+$/).optional(),
  model: ModelIdSchema.optional(),
  effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
  targetThreadId: z.string().min(1).max(128).optional(),
}).superRefine(({ action, model, name, effort, targetThreadId }, ctx) => {
  const valid = {
    list: !name && !model && !effort,
    create: name && model,
    update: name && (model || effort),
    delete: name && !model && !effort,
    select: Boolean(name) !== Boolean(model),
  };
  if (!valid[action] || (targetThreadId && action !== "select" && action !== "list")) {
    ctx.addIssue({ code: "custom", message: "Create with name and model, update by name with model or effort, delete by name, or select by either name or model. Only list and select accept targetThreadId." });
  }
});
