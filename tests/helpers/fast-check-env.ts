import fc from "fast-check";

/**
 * Vitest `setupFiles` hook: lets the nightly workflow raise the default number of property-test
 * runs (`FAST_CHECK_NUM_RUNS=5000`). Properties that pass an explicit `numRuns` keep their value.
 */
const PR_DEFAULT_RUNS = 50; // keeps PR verification inside its 1-2 minute budget; nightly raises it
const runs = Number(process.env["FAST_CHECK_NUM_RUNS"]);
fc.configureGlobal({ numRuns: Number.isInteger(runs) && runs > 0 ? runs : PR_DEFAULT_RUNS });
