import { PRODUCT_PARTNER, type PaidEvent } from "@talket-settlement/domain";
import type { Pool } from "mysql2/promise";
import { createContract, createPartner } from "../../src/partners/partner-store";
import { createRuleBundle } from "../../src/rules/rule-store";

// 시나리오 1 대학 축제 티켓의 파트너와 규칙. 세무 값은 픽스처다 (세무사 확인 전).
export const ruleStart = new Date("2026-01-01T00:00:00Z");
export const paidAt = "2026-09-01T10:00:00.000Z";

export async function seedFestival(pool: Pool): Promise<{ festivalBundleId: number }> {
  await createPartner(pool, {
    id: "student-council",
    name: "총학생회",
    sellerLegalCategory: "UNINCORPORATED_ORG",
    sellerEntityType: "UNINCORPORATED_ORG",
    businessRegistrationType: "NOT_REGISTERED",
    vatTaxType: "NO_REGISTRATION",
  });
  await createPartner(pool, {
    id: "artist-a",
    name: "아티스트 A",
    sellerLegalCategory: "BUSINESS_SELLER",
    sellerEntityType: "INDIVIDUAL",
    businessRegistrationType: "SOLE_PROPRIETOR",
    vatTaxType: "TAXABLE_GENERAL",
  });
  await createPartner(pool, {
    id: "broadcaster-b",
    name: "송출사 B",
    sellerLegalCategory: "BUSINESS_SELLER",
    sellerEntityType: "CORPORATION",
    businessRegistrationType: "CORPORATION",
    vatTaxType: "TAXABLE_GENERAL",
    registrationMiddleDigits: "81",
  });
  await createPartner(pool, {
    id: "goods-shop",
    name: "굿즈샵",
    sellerLegalCategory: "BUSINESS_SELLER",
    sellerEntityType: "INDIVIDUAL",
    businessRegistrationType: "SOLE_PROPRIETOR",
    vatTaxType: "TAXABLE_SIMPLIFIED_ISSUER",
  });
  for (const partnerId of ["student-council", "artist-a", "broadcaster-b", "goods-shop"]) {
    await createContract(pool, {
      partnerId,
      version: 1,
      tradeModel: "BROKERAGE",
      settlementMethod: "REGULAR",
      settlementCycle: "MONTHLY",
      effectiveFrom: ruleStart,
    });
  }

  const festival = await createRuleBundle(pool, {
    name: "축제 티켓",
    position: 10,
    conditions: { productIds: ["festival-ticket"] },
    effectiveFrom: ruleStart,
    recipients: [
      { recipientRef: PRODUCT_PARTNER, role: "organizer", kind: "REMAINDER", position: 1 },
      { recipientRef: "artist-a", role: "artist", kind: "RATE", rateBps: 3_000, position: 2 },
      { recipientRef: "broadcaster-b", role: "broadcaster", kind: "FIXED", fixedAmount: 1_500, position: 3 },
      { recipientRef: "platform", role: "platform", kind: "RATE", rateBps: 750, minAmount: 1_000, position: 4 },
    ],
  });
  if (!festival.ok) throw new Error(festival.reason);

  const fallback = await createRuleBundle(pool, {
    name: "플랫폼 기본",
    position: 1_000,
    conditions: {},
    effectiveFrom: ruleStart,
    recipients: [
      { recipientRef: PRODUCT_PARTNER, role: "seller", kind: "REMAINDER", position: 1 },
      { recipientRef: "platform", role: "platform", kind: "RATE", rateBps: 1_000, position: 2 },
    ],
  });
  if (!fallback.ok) throw new Error(fallback.reason);

  const deliveryFee = await createRuleBundle(pool, {
    name: "배송비 기본",
    position: 1_001,
    conditions: { targetType: "DELIVERY_FEE" },
    effectiveFrom: ruleStart,
    recipients: [{ recipientRef: PRODUCT_PARTNER, role: "seller", kind: "REMAINDER", position: 1 }],
  });
  if (!deliveryFee.ok) throw new Error(deliveryFee.reason);

  return { festivalBundleId: festival.value };
}

export function festivalTicketPaid(overrides: Partial<PaidEvent> = {}): PaidEvent {
  return {
    id: "evt-paid-1",
    type: "PAID",
    orderId: "order-1",
    paymentId: "pay-1",
    occurredAt: paidAt,
    currency: "KRW",
    lines: [
      {
        lineId: "line-1",
        productId: "festival-ticket",
        partnerId: "student-council",
        productKind: "TICKET",
        quantity: 1,
        amount: 33_333,
        sessionId: "festival-day1",
        claimDeadlineAt: "2026-09-20T15:00:00.000Z",
      },
    ],
    ...overrides,
  };
}
