import assert from "node:assert/strict";
import { test } from "node:test";
import { checkIntakeEvent, type LineRefundedEvent } from "./events";

const base: LineRefundedEvent = {
  id: "evt",
  type: "LINE_REFUNDED",
  orderId: "o",
  paymentId: "p",
  lineId: "l",
  refundId: "r",
  amount: 1_000,
  occurredAt: "2026-09-01T00:00:00Z",
};

test("refund adjustments must name the payer, a reason and a positive amount", () => {
  assert.equal(checkIntakeEvent(base).ok, true);
  assert.deepEqual(checkIntakeEvent({ ...base, amount: 0 }), { ok: false, reason: "bad-amount" });
  const adjustment = { from: "@product_partner", amount: 500, reason: "X" };
  assert.equal(checkIntakeEvent({ ...base, amount: 0, adjustments: [adjustment] }).ok, true);
  assert.deepEqual(checkIntakeEvent({ ...base, adjustments: [{ ...adjustment, from: "" }] }), {
    ok: false,
    reason: "bad-adjustment-parties",
  });
  assert.deepEqual(checkIntakeEvent({ ...base, adjustments: [{ ...adjustment, amount: -1 }] }), {
    ok: false,
    reason: "bad-adjustment-amount",
  });
  assert.deepEqual(checkIntakeEvent({ ...base, adjustments: [{ ...adjustment, reason: "" }] }), {
    ok: false,
    reason: "adjustment-without-reason",
  });
});

test("the PG amount cannot exceed what the event moves", () => {
  assert.equal(checkIntakeEvent({ ...base, pgAmount: 900 }).ok, true);
  assert.deepEqual(checkIntakeEvent({ ...base, pgAmount: 1_001 }), { ok: false, reason: "bad-pg-amount" });
  const paid = {
    id: "evt-p",
    type: "PAID" as const,
    orderId: "o",
    paymentId: "p",
    occurredAt: "2026-09-01T00:00:00Z",
    currency: "KRW",
    lines: [{ lineId: "l", productId: "x", partnerId: "s", productKind: "SHIPPED_GOODS" as const, quantity: 1, amount: 5_000 }],
  };
  assert.equal(checkIntakeEvent({ ...paid, pgAmount: 4_000 }).ok, true);
  assert.deepEqual(checkIntakeEvent({ ...paid, pgAmount: 5_001 }), { ok: false, reason: "bad-pg-amount" });
});
