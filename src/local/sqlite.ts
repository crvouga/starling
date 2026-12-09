import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { SqlCursor, SqlStoragePort } from "../worker/storage.ts";

/** Adapts `node:sqlite` to the Durable Object `SqlStoragePort` used by `UserStore`. */
export function wrapNodeSqlite(db: DatabaseSync): SqlStoragePort {
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T> {
      const trimmed = query.trim();
      const statements = trimmed.split(";").map((s) => s.trim()).filter(Boolean);
      const noRows = (): SqlCursor<T> => ({
        toArray: () => [],
        one: () => {
          throw new Error("Statement returned no rows");
        },
      });
      if (bindings.length === 0 && (statements.length > 1 || /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(trimmed))) {
        db.exec(trimmed);
        return noRows();
      }
      const stmt = db.prepare(trimmed);
      const normalized = bindings.map((b) => (b === undefined ? null : b) as SQLInputValue);
      if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
        const rows = stmt.all(...normalized) as T[];
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length === 0) throw new Error("Expected row");
            return rows[0]!;
          },
        };
      }
      stmt.run(...normalized);
      return noRows();
    },
  };
}
