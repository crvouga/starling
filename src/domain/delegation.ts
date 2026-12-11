import { z } from "zod";

export const SubtaskSchema = z.object({
  title: z.string().trim().min(1).max(120),
  instruction: z.string().trim().min(1).max(20_000),
});

export const SwarmSchema = z.object({
  name: z.string().trim().min(1).max(80),
  tasks: z.array(SubtaskSchema).min(2).max(8),
});

export const DelegationSchema = z.object({
  parentThreadId: z.string().min(1).max(128),
  assignment: z.union([SwarmSchema, SubtaskSchema]),
});

export type Delegation = z.infer<typeof DelegationSchema>;
