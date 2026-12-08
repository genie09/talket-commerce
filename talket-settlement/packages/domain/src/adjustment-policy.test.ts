import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkAdjustmentPolicy,
  matchAdjustmentPolicy,
  resolveAdjustment,
  type AdjustmentContext,
  type AdjustmentPolicy,
} from "./adjustment-policy";

const start = new Date("2026-01-01T00:00:00Z");

function policy(overrides: Partial<AdjustmentPolicy>): AdjustmentPolicy {
  return { id: 1, position: 100, conditions: {}, action: "TRANSFER", toRef: "platform", effectiveFrom: start, effectiveTo: null, ...overrides };
}

const sellerFault: AdjustmentContext = {
  reason: "MULTI_BUY_DISCOUNT_BROKEN",
  fault: "SELLER",
  partnerId: "goods-shop",
  productKind: "SHIPPED_GOODS",
  at: new Date("2026-09-03T00:00:00Z"),
};

test("first matching policy wins; a narrower policy must sit above the general one", () => {
  const general = policy({ id: 1, position: 100, conditions: { reasons: ["MULTI_BUY_DISCOUNT_BROKEN"] } });
  const shop = policy({ id: 2, position: 10, conditions: { reasons: ["MULTI_BUY_DISCOUNT_BROKEN"], partnerIds: ["goods-shop"] }, toRef: "artist-a" });
  assert.equal(matchAdjustmentPolicy([general, shop], sellerFault)?.id, 2);
  assert.equal(matchAdjustmentPolicy([general, shop], { ...sellerFault, partnerId: "other" })?.id, 1);
});

test("fault conditions do not match a refund without a fault", () => {
  const p = policy({ conditions: { faults: ["SELLER"] } });
  assert.equal(matchAdjustmentPolicy([p], sellerFault)?.id, 1);
  assert.equal(matchAdjustmentPolicy([p], { ...sellerFault, fault: "BUYER" }), null);
  assert.equal(matchAdjustmentPolicy([p], { ...sellerFault, fault: null }), null);
});

test("policies are read at the adjustment time", () => {
  const old = policy({ id: 1, effectiveTo: new Date("2026-09-01T00:00:00Z"), toRef: "platform" });
  const current = policy({ id: 2, effectiveFrom: new Date("2026-09-01T00:00:00Z"), toRef: "@product_partner" });
  assert.equal(matchAdjustmentPolicy([old, current], sellerFault)?.id, 2);
  assert.equal(matchAdjustmentPolicy([old, current], { ...sellerFault, at: new Date("2026-08-31T00:00:00Z") })?.id, 1);
});

test("resolve turns placeholders into partners, refuses no policy and self transfers", () => {
  const adjustment = { from: "@product_partner", amount: 500, reason: "MULTI_BUY_DISCOUNT_BROKEN" };
  const { reason: _reason, ...ctx } = sellerFault;
  assert.deepEqual(resolveAdjustment([policy({})], adjustment, ctx), {
    ok: true,
    value: { action: "TRANSFER", policyId: 1, from: "goods-shop", to: "platform", amount: 500, reason: "MULTI_BUY_DISCOUNT_BROKEN" },
  });
  assert.deepEqual(resolveAdjustment([], adjustment, ctx), { ok: false, reason: "no-adjustment-policy:MULTI_BUY_DISCOUNT_BROKEN" });
  assert.deepEqual(resolveAdjustment([policy({ toRef: "@product_partner" })], adjustment, ctx), {
    ok: false,
    reason: "adjustment-to-self:MULTI_BUY_DISCOUNT_BROKEN",
  });
  const waived = resolveAdjustment([policy({ action: "WAIVE", toRef: null })], adjustment, ctx);
  assert.ok(waived.ok && waived.value.action === "WAIVE");
});

test("policy shape", () => {
  assert.equal(checkAdjustmentPolicy({ action: "TRANSFER", toRef: "platform" }).ok, true);
  assert.deepEqual(checkAdjustmentPolicy({ action: "TRANSFER", toRef: null }), { ok: false, reason: "transfer-without-recipient" });
  assert.deepEqual(checkAdjustmentPolicy({ action: "WAIVE", toRef: "platform" }), { ok: false, reason: "waive-with-recipient" });
});
