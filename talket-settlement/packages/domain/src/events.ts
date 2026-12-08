import { assertWon } from "./rounding";

// 정산이 받는 이벤트 본문. 상품·주문 코드와 섞지 않고 이 모양만 받는다.

// 발생 시점 정책과 규칙 매칭이 쓰는 상품군.
export const productKinds = [
  "SHIPPED_GOODS",
  "TICKET",
  "VIEWING",
  "MEMBERSHIP",
  "PICKUP",
  "TRAVEL",
  "DONATION",
] as const;
export type ProductKind = (typeof productKinds)[number];

export const taxCategories = ["TAXABLE", "TAX_FREE"] as const;
export type TaxCategory = (typeof taxCategories)[number];

// 회차 종료와 클레임 마감 중 이른 쪽에 발생하는 상품군.
export const sessionKinds: readonly ProductKind[] = ["TICKET", "VIEWING", "MEMBERSHIP"];

export type PaidLine = {
  lineId: string;
  productId: string;
  // 카탈로그 주인. 규칙의 `@product_partner`가 이 값으로 바뀐다.
  partnerId: string;
  productKind: ProductKind;
  optionValueIds?: string[];
  quantity: number;
  // 이 줄의 이번 결제액 (포인트 포함). 몫 합은 이 값과 같다.
  amount: number;
  // 상품의 과세 구분. 공연·여행 일부는 면세. 없으면 과세.
  taxCategory?: TaxCategory;
  // 발생 시점 재료. 결제 때 줄에 복사된 값이다.
  sessionId?: string;
  claimDeadlineAt?: string;
  departureAt?: string;
};

export type PaidDeliveryFee = {
  deliveryFeeId: string;
  partnerId: string;
  amount: number;
  // 이 배송비에 묶인 줄. 발생은 이 줄이 전부 끝난(발생 또는 전액 환불) 뒤.
  lineIds: string[];
};

/**
 * 결제 이벤트. PAID는 주문의 첫 결제, PAYMENT_CAPTURED는 같은 주문의 다음 결제다 (잔금, 구독 갱신).
 * 본문은 같다. 결제마다 paymentId가 다르고, 같은 줄이 여러 결제에 나올 수 있다. 몫은 결제마다 그 시점의 규칙·세무 유형으로 얼린다.
 */
export type PaidEvent = {
  id: string;
  type: "PAID" | "PAYMENT_CAPTURED";
  orderId: string;
  paymentId: string;
  occurredAt: string;
  currency: string;
  lines: PaidLine[];
  deliveryFees?: PaidDeliveryFee[];
  // PG가 승인한 금액 (포인트 등 PG를 거치지 않은 금액을 뺀 것). 대사가 쓴다. 없으면 줄 + 배송비 합.
  pgAmount?: number;
  // 구매자가 사업자로 세금계산서를 요청한 경우 (축제 부스 업체 등). 구매자 공급 문서가 달라진다.
  buyerBusiness?: { businessNumber: string; name: string };
};

// 구매자 귀책 / 판매자 귀책. 환불액과 공제액 계산은 주문 쪽(할인 메모)이 하고, 정산은 받은 금액을 쓴다.
export const refundFaults = ["BUYER", "SELLER"] as const;
export type RefundFault = (typeof refundFaults)[number];

/**
 * 환불에 딸린 수신자 간 조정 (노션 "일별공제/환급"). from이 amount를 낸다.
 * 예: 판매자 귀책 부분취소로 깨진 복수구매할인 500원을 판매자 대금에서 공제한다.
 * 받는 쪽은 이벤트가 정하지 않는다. 정산의 조정 정책(adjustment-policy.ts)이 사유·귀책으로 고른다.
 * 수신자 자리에 `@product_partner`를 쓸 수 있다.
 */
export type RefundAdjustment = {
  from: string;
  amount: number;
  reason: string;
};

export type LineRefundedEvent = {
  id: string;
  type: "LINE_REFUNDED";
  orderId: string;
  paymentId: string;
  lineId: string;
  refundId: string;
  // 구매자에게 돌려준 금액. 줄의 이번 결제액 가운데 이만큼이 빠진다.
  amount: number;
  fault?: RefundFault;
  adjustments?: RefundAdjustment[];
  // PG가 취소한 금액. 없으면 amount. 같은 refundId의 이벤트 합이 PG 취소 한 건과 맞아야 한다.
  pgAmount?: number;
  occurredAt: string;
};

export type DeliveryFeeRefundedEvent = {
  id: string;
  type: "DELIVERY_FEE_REFUNDED";
  orderId: string;
  paymentId: string;
  deliveryFeeId: string;
  refundId: string;
  amount: number;
  fault?: RefundFault;
  adjustments?: RefundAdjustment[];
  // PG가 취소한 금액. 없으면 amount. 같은 refundId의 이벤트 합이 PG 취소 한 건과 맞아야 한다.
  pgAmount?: number;
  occurredAt: string;
};

export type PurchaseConfirmedEvent = {
  id: string;
  type: "PURCHASE_CONFIRMED";
  orderId: string;
  lineIds: string[];
  // confirmedAt
  occurredAt: string;
};

export type SessionEndedEvent = {
  id: string;
  type: "SESSION_ENDED";
  sessionId: string;
  occurredAt: string;
};

export type IntakeEvent = PaidEvent | LineRefundedEvent | DeliveryFeeRefundedEvent | PurchaseConfirmedEvent | SessionEndedEvent;

export type Checked<T> = { ok: true; value: T } | { ok: false; reason: string };

export function checkPaidEvent(event: PaidEvent): Checked<PaidEvent> {
  if (event.type !== "PAID" && event.type !== "PAYMENT_CAPTURED") return { ok: false, reason: "not-paid-event" };
  if (event.buyerBusiness && !/^\d{3}-?\d{2}-?\d{5}$/.test(event.buyerBusiness.businessNumber)) {
    return { ok: false, reason: "bad-buyer-business-number" };
  }
  if (!event.id || !event.orderId || !event.paymentId) return { ok: false, reason: "missing-id" };
  if (!isTime(event.occurredAt)) return { ok: false, reason: "bad-occurred-at" };
  if (!/^[A-Z]{3}$/.test(event.currency)) return { ok: false, reason: "bad-currency" };
  if (event.lines.length === 0) return { ok: false, reason: "no-lines" };

  const lineIds = new Set<string>();
  for (const line of event.lines) {
    if (lineIds.has(line.lineId)) return { ok: false, reason: `duplicate-line:${line.lineId}` };
    lineIds.add(line.lineId);
    if (!productKinds.includes(line.productKind)) return { ok: false, reason: `bad-product-kind:${line.lineId}` };
    if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) return { ok: false, reason: `bad-quantity:${line.lineId}` };
    if (line.taxCategory !== undefined && !taxCategories.includes(line.taxCategory)) {
      return { ok: false, reason: `bad-tax-category:${line.lineId}` };
    }
    if (!isWon(line.amount)) return { ok: false, reason: `bad-amount:${line.lineId}` };
    for (const time of [line.claimDeadlineAt, line.departureAt]) {
      if (time !== undefined && !isTime(time)) return { ok: false, reason: `bad-time:${line.lineId}` };
    }
    if (sessionKinds.includes(line.productKind) && !line.sessionId && !line.claimDeadlineAt) {
      return { ok: false, reason: `session-line-without-end:${line.lineId}` };
    }
    if (line.productKind === "TRAVEL" && !line.departureAt) return { ok: false, reason: `travel-without-departure:${line.lineId}` };
  }
  if (event.pgAmount !== undefined) {
    const total = event.lines.reduce((sum, line) => sum + line.amount, 0) + (event.deliveryFees ?? []).reduce((sum, fee) => sum + fee.amount, 0);
    if (!isWon(event.pgAmount) || event.pgAmount > total) return { ok: false, reason: "bad-pg-amount" };
  }
  const feeIds = new Set<string>();
  for (const fee of event.deliveryFees ?? []) {
    if (feeIds.has(fee.deliveryFeeId)) return { ok: false, reason: `duplicate-delivery-fee:${fee.deliveryFeeId}` };
    feeIds.add(fee.deliveryFeeId);
    if (!isWon(fee.amount)) return { ok: false, reason: `bad-amount:${fee.deliveryFeeId}` };
    if (fee.lineIds.length === 0 || fee.lineIds.some((id) => !lineIds.has(id))) {
      return { ok: false, reason: `bad-delivery-fee-lines:${fee.deliveryFeeId}` };
    }
  }
  return { ok: true, value: event };
}

export function checkIntakeEvent(event: IntakeEvent): Checked<IntakeEvent> {
  if (!event.id) return { ok: false, reason: "missing-id" };
  if (!isTime(event.occurredAt)) return { ok: false, reason: "bad-occurred-at" };
  switch (event.type) {
    case "PAID":
    case "PAYMENT_CAPTURED":
      return checkPaidEvent(event);
    case "LINE_REFUNDED":
    case "DELIVERY_FEE_REFUNDED":
      if (!event.orderId || !event.paymentId || !event.refundId) return { ok: false, reason: "missing-id" };
      // 환불액 0은 조정만 있는 경우에 허용한다.
      if (!isWon(event.amount) || (event.amount === 0 && !event.adjustments?.length)) return { ok: false, reason: "bad-amount" };
      if (event.pgAmount !== undefined && (!isWon(event.pgAmount) || event.pgAmount > event.amount)) {
        return { ok: false, reason: "bad-pg-amount" };
      }
      for (const adjustment of event.adjustments ?? []) {
        if (!isWon(adjustment.amount) || adjustment.amount === 0) return { ok: false, reason: "bad-adjustment-amount" };
        if (!adjustment.from) return { ok: false, reason: "bad-adjustment-parties" };
        if (!adjustment.reason) return { ok: false, reason: "adjustment-without-reason" };
      }
      return { ok: true, value: event };
    case "PURCHASE_CONFIRMED":
      if (!event.orderId || event.lineIds.length === 0) return { ok: false, reason: "missing-id" };
      return { ok: true, value: event };
    case "SESSION_ENDED":
      if (!event.sessionId) return { ok: false, reason: "missing-id" };
      return { ok: true, value: event };
    default:
      return { ok: false, reason: "unknown-event-type" };
  }
}

function isTime(value: string): boolean {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function isWon(value: number): boolean {
  try {
    assertWon(value, "amount");
    return true;
  } catch {
    return false;
  }
}
