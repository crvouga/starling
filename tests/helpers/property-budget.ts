/**
 * Run counts and timeouts for property tests whose run count follows `FAST_CHECK_NUM_RUNS`
 * (50 on PRs, 5000 nightly). A fixed Vitest timeout cannot fit both, so the timeout is derived
 * from the run count instead.
 */

/**
 * The PR default, or the nightly `FAST_CHECK_NUM_RUNS` when set. `nightlyCap` bounds properties
 * whose single run is expensive (a whole sync rig, many event-loop turns), so the nightly job
 * stays inside its time budget.
 */
export function propertyRuns(prDefault: number, nightlyCap = Number.POSITIVE_INFINITY): number {
  const env = Number(process.env["FAST_CHECK_NUM_RUNS"]);
  return Number.isInteger(env) && env > 0 ? Math.min(env, nightlyCap) : prDefault;
}

/**
 * Vitest timeout for `runs` runs. `msPerRun` is a ceiling, not an estimate: roughly 5x the time
 * one run takes on a laptop, which leaves room for slower CI runners. Never below the 30s default.
 */
export function propertyTimeout(runs: number, msPerRun: number): number {
  return Math.max(30_000, Math.ceil(runs * msPerRun));
}
