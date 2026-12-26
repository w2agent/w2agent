import { expect } from "vitest";

// The large input is GROWTH times the small one. Linear code takes about GROWTH times
// longer and quadratic code about GROWTH squared, so MAX_RATIO sits between the two.
const GROWTH = 8;
const MAX_RATIO = 24;
const ROUNDS = 3;
const MIN_SAMPLE_MS = 20;

/** Best mean milliseconds per run. */
async function best(run: () => unknown): Promise<number> {
  let result = Number.POSITIVE_INFINITY;
  for (let round = 0; round < ROUNDS; round++) {
    const start = performance.now();
    let runs = 0;
    do {
      await run();
      runs++;
    } while (performance.now() - start < MIN_SAMPLE_MS);
    result = Math.min(result, (performance.now() - start) / runs);
  }
  return result;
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
  const ratio = (await best(() => run(large))) / (await best(() => run(small)));
  expect(ratio, "time grows faster than the input").toBeLessThan(MAX_RATIO);
}
