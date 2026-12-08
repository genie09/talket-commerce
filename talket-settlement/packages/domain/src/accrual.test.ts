import assert from "node:assert/strict";
import { test } from "node:test";
import { deliveryFeeDueAt, lineDueAt, splitRefund, type LineFacts } from "./accrual";

const t = (iso: string) => new Date(iso);

function facts(overrides: Partial<LineFacts>): LineFacts {
  return {
    productKind: "SHIPPED_GOODS",
    paidAt: t("2026-09-01T00:00:00Z"),
    confirmedAt: null,
    sessionEndedAt: null,
    claimDeadlineAt: null,
    departureAt: null,
    ...overrides,
  };
}

test("shipped goods accrue only at purchase confirmation", () => {
  assert.equal(lineDueAt(facts({})), null);
  assert.deepEqual(lineDueAt(facts({ confirmedAt: t("2026-09-08T00:00:00Z") })), t("2026-09-08T00:00:00Z"));
});

test("tickets accrue at the earlier of session end and claim deadline", () => {
  const deadline = t("2026-09-10T15:00:00Z");
  assert.deepEqual(lineDueAt(facts({ productKind: "TICKET", claimDeadlineAt: deadline })), deadline);
  const ended = t("2026-09-05T13:00:00Z");
  assert.deepEqual(lineDueAt(facts({ productKind: "TICKET", claimDeadlineAt: deadline, sessionEndedAt: ended })), ended);
  assert.deepEqual(lineDueAt(facts({ productKind: "VIEWING", sessionEndedAt: ended })), ended);
  assert.equal(lineDueAt(facts({ productKind: "MEMBERSHIP" })), null);
});

test("travel follows departure, donation follows the claim deadline or payment", () => {
  const departure = t("2026-10-01T00:00:00Z");
  assert.deepEqual(lineDueAt(facts({ productKind: "TRAVEL", departureAt: departure })), departure);
  assert.deepEqual(lineDueAt(facts({ productKind: "DONATION" })), t("2026-09-01T00:00:00Z"));
});

test("delivery fee waits until every bound line is accrued or fully refunded", () => {
  const a = t("2026-09-08T00:00:00Z");
  const b = t("2026-09-09T00:00:00Z");
  assert.equal(deliveryFeeDueAt([{ accruedAt: a, fullyRefundedAt: null }, { accruedAt: null, fullyRefundedAt: null }]), null);
  assert.deepEqual(deliveryFeeDueAt([{ accruedAt: a, fullyRefundedAt: null }, { accruedAt: null, fullyRefundedAt: b }]), b);
});

test("refund before accrual follows the frozen share ratio (notion partial cancel: 4,000 of 4,500)", () => {
  // 줄 4,500 = 파트너 4,275 + 플랫폼 225 (5%). 4,000 환불 → 3,800 / 200, 남는 몫 475 / 25.
  assert.deepEqual(splitRefund(4_000, [4_275, 225]), [3_800, 200]);
});

test("refund split never exceeds what a recipient has left", () => {
  const remaining = [1, 2, 3, 19_333, 0];
  for (let amount = 0; amount <= 19_339; amount += 37) {
    const parts = splitRefund(amount, remaining);
    assert.equal(
      parts.reduce((a, b) => a + b, 0),
      amount,
    );
    parts.forEach((part, i) => assert.ok(part >= 0 && part <= remaining[i]));
  }
  assert.throws(() => splitRefund(10, [3, 4]), /exceeds/);
});
