import { configureGlobal } from "fast-check";

const DEFAULT_RUNS = 100;
const FIXED_SEED = 20_261_228;

const fuzzRuns = Number(process.env.FUZZ_RUNS);

// A fixed seed keeps `bun run test` reproducible. `bun run test:fuzz` drops it
// so every gauntlet run explores inputs the last one did not.
configureGlobal(
  fuzzRuns > 0
    ? { numRuns: fuzzRuns }
    : { numRuns: DEFAULT_RUNS, seed: FIXED_SEED }
);
