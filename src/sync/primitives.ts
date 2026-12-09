import type { z } from "zod";
import type { SqlStoragePort } from "../worker/storage.ts";
import type { ReplicatedTable } from "./schema.ts";

export interface QueryDefinition<TParams, TResult> {
  readonly kind: "query";
  readonly name: string;
  readonly tables: readonly ReplicatedTable[];
  readonly run: (sql: SqlStoragePort, params: TParams) => TResult;
}

export interface MutationDefinition<TInput, TResult = void> {
  readonly kind: "mutation";
  readonly name: string;
  /**
   * Which authoritative Durable Object executes the mutation.
   *  - `user`:   the User DO runs `optimistic` itself inside one SQLite transaction.
   *  - `thread`: the Thread DO executes a typed handler; `optimistic` is the client-side preview only.
   * Thread mutations carry `threadId` in their input and are routed to that thread.
   */
  readonly source: MutationSource;
  readonly inputSchema: z.ZodType<TInput>;
  readonly tables: readonly ReplicatedTable[];
  readonly optimistic?: (sql: SqlStoragePort, input: TInput, ctx: OptimisticMutationContext) => void;
  readonly _resultType?: TResult;
}

export type MutationSource = "user" | "thread";

export interface OptimisticMutationContext {
  readonly mutationId: string;
  readonly userId: string;
  readonly nowMs: number;
  readonly defaultModel: string;
}

export function defineQuery<TParams, TResult>(spec: {
  name: string;
  tables: readonly ReplicatedTable[];
  run: (sql: SqlStoragePort, params: TParams) => TResult;
}): QueryDefinition<TParams, TResult> {
  return {
    kind: "query",
    ...spec,
  };
}

export function defineMutation<TInput, TResult = void>(spec: {
  name: string;
  source: MutationSource;
  inputSchema: z.ZodType<TInput>;
  tables: readonly ReplicatedTable[];
  optimistic?: (sql: SqlStoragePort, input: TInput, ctx: OptimisticMutationContext) => void;
}): MutationDefinition<TInput, TResult> {
  return {
    kind: "mutation",
    ...spec,
  };
}
