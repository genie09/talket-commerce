import type { LineRefundedEvent, PaidEvent } from "@talket-settlement/domain";
import type { Pool } from "mysql2/promise";
import { createAdjustmentPolicy } from "../../src/rules/adjustment-policy-store";
import { createRuleBundle } from "../../src/rules/rule-store";
import { ruleStart, seedFestival } from "./festival";

// 굿즈샵 상품은 플랫폼 5% (노션 부분취소 예시의 수수료).
export async function seedGoods(pool: Pool): Promise<void> {
  await seedFestival(pool);
  const bundle = await createRuleBundle(pool, {
    name: "굿즈샵 5%",
    position: 20,
    conditions: { partnerIds: ["goods-shop"] },
    effectiveFrom: ruleStart,
    recipients: [
      { recipientRef: "@product_partner", role: "seller", kind: "REMAINDER", position: 1 },
      { recipientRef: "platform", role: "platform", kind: "RATE", rateBps: 500, position: 2 },
    ],
  });
  if (!bundle.ok) throw new Error(bundle.reason);

  // 기본 조정 정책: 판매자 귀책으로 깨진 복수구매할인 공제는 플랫폼이 받는다 (정책 픽스처, 확인 전).
  const policy = await createAdjustmentPolicy(pool, {
    name: "판매자 귀책 할인 깨짐 → 플랫폼",
    position: 100,
    conditions: { reasons: [MULTI_BUY_DISCOUNT_BROKEN], faults: ["SELLER"] },
    action: "TRANSFER",
    toRef: "platform",
    effectiveFrom: ruleStart,
  });
  if (!policy.ok) throw new Error(policy.reason);
}

export const MULTI_BUY_DISCOUNT_BROKEN = "MULTI_BUY_DISCOUNT_BROKEN";

// 판매자 귀책: 깨진 복수구매할인 500원을 판매자 대금에서 공제한다. 받는 쪽은 정책이 정한다.
export const sellerFaultAdjustment = [{ from: "@product_partner", amount: 500, reason: MULTI_BUY_DISCOUNT_BROKEN }];

// 노션 부분취소 예시: 상품 A·B 각 5,000원, 2개 이상이면 개당 500원 할인 → 결제 9,000원 (줄마다 4,500).
export function goodsPaid(overrides: Partial<PaidEvent> = {}): PaidEvent {
  return {
    id: "evt-paid-goods",
    type: "PAID",
    orderId: "order-goods",
    paymentId: "pay-goods",
    occurredAt: "2026-09-01T01:00:00.000Z",
    currency: "KRW",
    lines: [
      { lineId: "line-a", productId: "goods-a", partnerId: "goods-shop", productKind: "SHIPPED_GOODS", quantity: 1, amount: 4_500 },
      { lineId: "line-b", productId: "goods-b", partnerId: "goods-shop", productKind: "SHIPPED_GOODS", quantity: 1, amount: 4_500 },
    ],
    deliveryFees: [{ deliveryFeeId: "fee-goods", partnerId: "goods-shop", amount: 3_000, lineIds: ["line-a", "line-b"] }],
    ...overrides,
  };
}

export function refund(lineId: string, amount: number, overrides: Partial<LineRefundedEvent> = {}): LineRefundedEvent {
  return {
    id: `evt-refund-${lineId}-${amount}`,
    type: "LINE_REFUNDED",
    orderId: "order-goods",
    paymentId: "pay-goods",
    lineId,
    refundId: `refund-${lineId}`,
    amount,
    fault: "BUYER",
    occurredAt: "2026-09-03T00:00:00.000Z",
    ...overrides,
  };
}
