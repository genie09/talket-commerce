// 끝전 규칙 (PLAN 3절 결정 4): 원 단위 내림 후 최대 잔여 배분. 합은 항상 total과 같다.
// 금액 × 가중치는 2^53을 넘을 수 있어 분자는 bigint로 다룬다. 결과 원 금액은 number.

/**
 * 정확한 몫을 `scale`배 한 정수(분자)로 받아 원 단위 정수로 나눈다.
 * 분자 합은 total * scale과 같아야 한다. 남는 원은 소수부가 큰 순서로 1원씩 준다.
 * 소수부가 같으면 앞에 있는 항목이 먼저 받는다.
 */
export function largestRemainder(total: number, numerators: readonly bigint[], scale: bigint): number[] {
  assertWon(total, "total");
  if (scale <= 0n) throw new Error(`scale must be positive: ${scale}`);
  const sum = numerators.reduce((acc, value) => acc + value, 0n);
  if (sum !== BigInt(total) * scale) {
    throw new Error(`numerators sum ${sum} does not equal total ${total} x scale ${scale}`);
  }
  for (const value of numerators) {
    if (value < 0n) throw new Error(`numerator must be non-negative: ${value}`);
  }

  const floors = numerators.map((value) => Number(value / scale));
  let left = total - floors.reduce((acc, value) => acc + value, 0);
  const order = numerators
    .map((value, index) => ({ index, fraction: value % scale }))
    .sort((a, b) => (a.fraction === b.fraction ? a.index - b.index : a.fraction > b.fraction ? -1 : 1));
  for (const { index } of order) {
    if (left === 0) break;
    floors[index] += 1;
    left -= 1;
  }
  return floors;
}

/**
 * total을 가중치 비례로 나눈다. 가중치가 전부 0이면 건수 균등.
 * 정산 건 정액 수수료를 거래별로 나눌 때 쓴다 (노션: 결제액 비례, 전부 0원이면 건수 균등).
 */
export function apportion(total: number, weights: readonly number[]): number[] {
  assertWon(total, "total");
  if (weights.length === 0) {
    if (total !== 0) throw new Error("cannot apportion a non-zero total over nothing");
    return [];
  }
  for (const weight of weights) assertWon(weight, "weight");
  const allZero = weights.every((weight) => weight === 0);
  const effective = (allZero ? weights.map(() => 1) : weights).map(BigInt);
  const scale = effective.reduce((acc, value) => acc + value, 0n);
  return largestRemainder(
    total,
    effective.map((weight) => BigInt(total) * weight),
    scale,
  );
}

export function assertWon(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer won: ${value}`);
}
