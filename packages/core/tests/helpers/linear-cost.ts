import { expect } from "vitest";

// The large input is GROWTH times the small one. Linear code takes about GROWTH times
// longer and quadratic code about GROWTH squared, so MAX_RATIO sits between the two.
const GROWTH = 8;
const MAX_RATIO = 24;
const MIN_ROUNDS = 3;
// Other load on the machine only adds time, so more rounds clear up noise but not real growth.
const MAX_ROUNDS = 10;
const MIN_SAMPLE_MS = 20;

/** Mean CPU milliseconds per run. CPU time leaves out the time that other processes take. */
async function sample(run: () => unknown): Promise<number> {
  // Lets the worker answer Vitest, which gives up on a worker that is silent for 60 s.
  await new Promise((resolve) => setImmediate(resolve));
  const start = process.cpuUsage();
  let runs = 0;
  let elapsed = 0;
  do {
    await run();
    runs++;
    const { user, system } = process.cpuUsage(start);
    elapsed = (user + system) / 1000;
  } while (elapsed < MIN_SAMPLE_MS);
  return elapsed / runs;
}

/**
 * Compares the cost of an input with the cost of one GROWTH times larger. No wall-clock limit:
 * CI runners differ too much. `smallSize` must be large enough for the input to dominate.
 */
export async function expectLinearCost(
  run: (input: string) => unknown,
  input: (size: number) => string,
  smallSize: number,
): Promise<void> {
  const small = input(smallSize);
  const large = input(smallSize * GROWTH);
  await run(small);
  let bestSmall = Number.POSITIVE_INFINITY;
  let bestLarge = Number.POSITIVE_INFINITY;
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    bestLarge = Math.min(bestLarge, await sample(() => run(large)));
    bestSmall = Math.min(bestSmall, await sample(() => run(small)));
    if (round >= MIN_ROUNDS && bestLarge / bestSmall < MAX_RATIO) return;
  }
  expect(bestLarge / bestSmall, "time grows faster than the input").toBeLessThan(MAX_RATIO);
}
