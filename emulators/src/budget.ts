import { DurableObject } from "cloudflare:workers";
import type { Env } from "./worker.ts";

/**
 * The ceiling on what a free service can cost its owner. Every running emulator leases ten
 * minutes at a time from this one object, which stops granting at a daily total.
 */
export class Budget extends DurableObject<Env> {
  lease(caller: string): boolean {
    const { sql } = this.ctx.storage;
    sql.exec("CREATE TABLE IF NOT EXISTS used (day TEXT, caller TEXT, leases INTEGER, PRIMARY KEY (day, caller))");
    const day = new Date().toISOString().slice(0, 10);
    sql.exec("DELETE FROM used WHERE day <> ?", day);
    const used = (who: string) =>
      sql.exec<{ leases: number }>("SELECT leases FROM used WHERE caller = ?", who).toArray()[0]?.leases ?? 0;
    if (used("everyone") >= Number(this.env.LEASES_PER_DAY)) return false;
    if (used(caller) >= Number(this.env.LEASES_PER_DAY_PER_IP)) return false;
    for (const who of ["everyone", caller]) {
      sql.exec(
        "INSERT INTO used VALUES (?, ?, 1) ON CONFLICT (day, caller) DO UPDATE SET leases = leases + 1",
        day,
        who,
      );
    }
    return true;
  }
}
