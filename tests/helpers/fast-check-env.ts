import fc from "fast-check";

/**
 * Vitest `setupFiles` hook: lets the nightly workflow raise the default number of property-test
 * runs (`FAST_CHECK_NUM_RUNS=5000`). Properties that pass an explicit `numRuns` keep their value.
 */
const runs = Number(process.env["FAST_CHECK_NUM_RUNS"]);
if (Number.isInteger(runs) && runs > 0) fc.configureGlobal({ numRuns: runs });
