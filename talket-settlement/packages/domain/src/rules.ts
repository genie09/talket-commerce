import type { Checked, PaidEvent, ProductKind, TaxCategory } from "./events";
import { largestRemainder } from "./rounding";
import type { ShareTargetType } from "./vocabulary";

// 규칙 묶음과 몫 계산. 정산 README 4절 "규칙"·"몫".
// - 묶음을 position 순서로 보고 조건이 맞는 첫 묶음에서 멈춘다. 좁은 범위 점수는 없다.
// - 수신자 행은 비율(RATE), 정액(FIXED), 나머지(REMAINDER) 중 하나. 한 행에 비율과 정액을 더하지 않는다.
// - 하한·상한은 비율 행만 가진다. 정액·하한·상한은 개당 금액이라 수량을 곱한다.
// - 나머지 행은 기준 금액에서 다른 행을 뺀 금액을 받는다. 묶음에 최대 하나.
// - 끝전은 모든 행의 정확한 몫을 원 단위 내림한 뒤 최대 잔여로 나눈다.

// 규칙 수신자 자리에 쓰면 그 줄의 카탈로그 주인(partnerId)으로 바뀐다.
export const PRODUCT_PARTNER = "@product_partner";

export function resolveRecipientRef(ref: string, productPartnerId: string): string {
  return ref === PRODUCT_PARTNER ? productPartnerId : ref;
}

export const recipientKinds = ["RATE", "FIXED", "REMAINDER"] as const;
export type RecipientKind = (typeof recipientKinds)[number];

export type MatchConditions = {
  targetType?: ShareTargetType;
  productIds?: string[];
  partnerIds?: string[];
  productKinds?: ProductKind[];
  // 하나라도 줄의 옵션 값에 있으면 맞다.
  optionValueIds?: string[];
};

export type RuleRecipient = {
  recipientRef: string;
  role: string;
  kind: RecipientKind;
  rateBps?: number | null;
  fixedAmount?: number | null;
  minAmount?: number | null;
  maxAmount?: number | null;
  position: number;
};

export type RuleBundle = {
  id: number;
  position: number;
  conditions: MatchConditions;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  recipients: RuleRecipient[];
};

// 몫을 나눌 대상 하나. 주문 줄 또는 배송비.
export type ShareTarget = {
  targetType: ShareTargetType;
  targetId: string;
  productId: string | null;
  partnerId: string;
  productKind: ProductKind | null;
  optionValueIds: string[];
  quantity: number;
  amount: number;
  // 상품 과세 구분. 배송비는 과세.
  taxCategory: TaxCategory;
  paidAt: Date;
};

export type Allocation = {
  recipientId: string;
  role: string;
  kind: RecipientKind;
  rateBps: number | null;
  amount: number;
};

const BPS = 10_000n;

/** PAID 이벤트를 몫 대상 목록으로 편다. 줄 다음에 배송비. */
export function targetsOf(event: PaidEvent): ShareTarget[] {
  const paidAt = new Date(event.occurredAt);
  const lines: ShareTarget[] = event.lines.map((line) => ({
    targetType: "LINE",
    targetId: line.lineId,
    productId: line.productId,
    partnerId: line.partnerId,
    productKind: line.productKind,
    optionValueIds: line.optionValueIds ?? [],
    quantity: line.quantity,
    amount: line.amount,
    taxCategory: line.taxCategory ?? "TAXABLE",
    paidAt,
  }));
  const fees: ShareTarget[] = (event.deliveryFees ?? []).map((fee) => ({
    targetType: "DELIVERY_FEE",
    targetId: fee.deliveryFeeId,
    productId: null,
    partnerId: fee.partnerId,
    productKind: null,
    optionValueIds: [],
    quantity: 1,
    amount: fee.amount,
    taxCategory: "TAXABLE",
    paidAt,
  }));
  return [...lines, ...fees];
}

export function matchBundle(bundles: readonly RuleBundle[], target: ShareTarget): RuleBundle | null {
  const ordered = [...bundles].sort((a, b) => a.position - b.position || a.id - b.id);
  for (const bundle of ordered) {
    if (!isEffective(bundle, target.paidAt)) continue;
    if (matches(bundle.conditions, target)) return bundle;
  }
  return null;
}

function isEffective(bundle: RuleBundle, at: Date): boolean {
  if (bundle.effectiveFrom.getTime() > at.getTime()) return false;
  return bundle.effectiveTo === null || at.getTime() < bundle.effectiveTo.getTime();
}

function matches(conditions: MatchConditions, target: ShareTarget): boolean {
  // 조건을 적지 않은 묶음은 줄에만 맞는다. 배송비 묶음은 targetType을 명시한다.
  if ((conditions.targetType ?? "LINE") !== target.targetType) return false;
  if (conditions.productIds && !(target.productId !== null && conditions.productIds.includes(target.productId))) return false;
  if (conditions.partnerIds && !conditions.partnerIds.includes(target.partnerId)) return false;
  if (conditions.productKinds && !(target.productKind !== null && conditions.productKinds.includes(target.productKind))) {
    return false;
  }
  if (conditions.optionValueIds && !conditions.optionValueIds.some((id) => target.optionValueIds.includes(id))) {
    return false;
  }
  return true;
}

/** 묶음 모양 검사. 상품을 판매 중으로 바꿀 때도 같은 검사를 쓴다. */
export function checkBundle(recipients: readonly RuleRecipient[]): Checked<true> {
  if (recipients.length === 0) return { ok: false, reason: "bundle-has-no-recipients" };
  if (recipients.filter((r) => r.kind === "REMAINDER").length > 1) return { ok: false, reason: "bundle-has-many-remainders" };
  for (const r of recipients) {
    const rate = r.rateBps ?? null;
    const fixed = r.fixedAmount ?? null;
    const min = r.minAmount ?? null;
    const max = r.maxAmount ?? null;
    const label = `${r.recipientRef}/${r.role}`;
    if (r.kind === "RATE") {
      if (rate === null || !Number.isInteger(rate) || rate < 0 || rate > 10_000) return { ok: false, reason: `bad-rate:${label}` };
      if (fixed !== null) return { ok: false, reason: `rate-with-fixed:${label}` };
      if ((min !== null && min < 0) || (max !== null && max < 0) || (min !== null && max !== null && min > max)) {
        return { ok: false, reason: `bad-bounds:${label}` };
      }
    } else if (r.kind === "FIXED") {
      if (fixed === null || !Number.isSafeInteger(fixed) || fixed < 0) return { ok: false, reason: `bad-fixed:${label}` };
      if (rate !== null || min !== null || max !== null) return { ok: false, reason: `fixed-with-rate-or-bounds:${label}` };
    } else {
      if (rate !== null || fixed !== null || min !== null || max !== null) return { ok: false, reason: `remainder-with-terms:${label}` };
    }
  }
  return { ok: true, value: true };
}

/** 묶음 하나로 대상 금액을 수신자별로 나눈다. 합은 항상 target.amount. */
export function allocate(bundle: RuleBundle, target: ShareTarget): Checked<Allocation[]> {
  const shape = checkBundle(bundle.recipients);
  if (!shape.ok) return shape;

  const recipients = [...bundle.recipients].sort((a, b) => a.position - b.position);
  const resolved = recipients.map((r) => ({
    ...r,
    recipientId: resolveRecipientRef(r.recipientRef, target.partnerId),
  }));
  const keys = new Set<string>();
  for (const r of resolved) {
    const key = `${r.recipientId}\u0000${r.role}`;
    if (keys.has(key)) return { ok: false, reason: `duplicate-recipient-role:${r.recipientId}/${r.role}` };
    keys.add(key);
  }

  const amount = BigInt(target.amount);
  const quantity = BigInt(target.quantity);
  // 정확한 몫 × 10,000 (bps 분모). 나머지 행은 다른 행이 정해진 뒤 채운다.
  const numerators: (bigint | null)[] = resolved.map((r) => {
    if (r.kind === "FIXED") return BigInt(r.fixedAmount ?? 0) * quantity * BPS;
    if (r.kind === "RATE") {
      let value = amount * BigInt(r.rateBps ?? 0);
      if (r.minAmount != null) value = max(value, BigInt(r.minAmount) * quantity * BPS);
      if (r.maxAmount != null) value = min(value, BigInt(r.maxAmount) * quantity * BPS);
      return value;
    }
    return null;
  });
  const fixedSum = numerators.reduce<bigint>((acc, value) => acc + (value ?? 0n), 0n);
  const whole = amount * BPS;
  const remainderIndex = numerators.indexOf(null);
  if (remainderIndex === -1) {
    if (fixedSum !== whole) return { ok: false, reason: "bundle-does-not-cover-amount" };
  } else {
    if (fixedSum > whole) return { ok: false, reason: "bundle-exceeds-amount" };
    numerators[remainderIndex] = whole - fixedSum;
  }

  const amounts = largestRemainder(target.amount, numerators as bigint[], BPS);
  return {
    ok: true,
    value: resolved.map((r, index) => ({
      recipientId: r.recipientId,
      role: r.role,
      kind: r.kind,
      rateBps: r.kind === "RATE" ? (r.rateBps ?? null) : null,
      amount: amounts[index],
    })),
  };
}

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
