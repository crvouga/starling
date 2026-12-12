import { z } from "zod";

/** Bounded traversal of references. Scope is always supplied by the authenticated host. */
export const ResourceQuerySchema = z.strictObject({
  reference: z.string().min(1).max(2048).optional(),
  type: z.string().min(1).max(64).optional(),
  text: z.string().max(256).optional(),
  depth: z.number().int().min(0).max(5).optional(),
  offset: z.number().int().min(0).max(10000).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type ResourceQuery = z.infer<typeof ResourceQuerySchema>;
