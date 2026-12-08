import assert from "node:assert/strict";
import { test } from "node:test";
import { apportion, largestRemainder } from "./rounding";

test("largest remainder floors then hands leftover won to the biggest fractions", () => {
  // 100원을 3등분: 33.33.. 씩. 남는 1원은 소수부가 같으니 앞 항목.
  assert.deepEqual(largestRemainder(100, [100n, 100n, 100n], 3n), [34, 33, 33]);
  // 0.9 / 0.975 / 0.125 / 0 → 남는 2원은 0.975, 0.9 순서.
  assert.deepEqual(largestRemainder(33_333, [99_999_000n, 24_999_750n, 15_000_000n, 193_331_250n], 10_000n), [10_000, 2_500, 1_500, 19_333]);
});

test("largest remainder refuses numerators that do not add up", () => {
  assert.throws(() => largestRemainder(100, [1n, 2n], 1n), /does not equal/);
});

test("apportion splits by weight and falls back to equal count when all weights are zero", () => {
  assert.deepEqual(apportion(1_000, [10_000, 20_000, 0]), [333, 667, 0]);
  assert.deepEqual(apportion(1_000, [0, 0, 0]), [334, 333, 333]);
  assert.deepEqual(apportion(0, [5, 5]), [0, 0]);
});

test("apportion sum always equals the total, even for large values", () => {
  for (const total of [1, 7, 999, 1_000_001, 9_007_199_254]) {
    const weights = [3, 1_000_000_007, 0, 42, 9_000_000_000];
    const parts = apportion(total, weights);
    assert.equal(
      parts.reduce((a, b) => a + b, 0),
      total,
    );
  }
});
