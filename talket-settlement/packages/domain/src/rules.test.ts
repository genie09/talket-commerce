import assert from "node:assert/strict";
import { test } from "node:test";
import { PRODUCT_PARTNER, allocate, checkBundle, matchBundle, type RuleBundle, type ShareTarget } from "./rules";

const paidAt = new Date("2026-09-01T10:00:00Z");

function target(overrides: Partial<ShareTarget> = {}): ShareTarget {
  return {
    targetType: "LINE",
    targetId: "line-1",
    productId: "festival-ticket",
    partnerId: "student-council",
    productKind: "TICKET",
    optionValueIds: [],
    quantity: 1,
    amount: 33_333,
    taxCategory: "TAXABLE",
    paidAt,
    ...overrides,
  };
}

const festival: RuleBundle = {
  id: 1,
  position: 10,
  conditions: { productIds: ["festival-ticket"] },
  effectiveFrom: new Date("2026-01-01T00:00:00Z"),
  effectiveTo: null,
  recipients: [
    { recipientRef: PRODUCT_PARTNER, role: "organizer", kind: "REMAINDER", position: 1 },
    { recipientRef: "artist-a", role: "artist", kind: "RATE", rateBps: 3_000, position: 2 },
    { recipientRef: "broadcaster-b", role: "broadcaster", kind: "FIXED", fixedAmount: 1_500, position: 3 },
    { recipientRef: "platform", role: "platform", kind: "RATE", rateBps: 750, minAmount: 1_000, position: 4 },
  ],
};

const platformDefault: RuleBundle = {
  id: 2,
  position: 1_000,
  conditions: {},
  effectiveFrom: new Date("2026-01-01T00:00:00Z"),
  effectiveTo: null,
  recipients: [
    { recipientRef: PRODUCT_PARTNER, role: "seller", kind: "REMAINDER", position: 1 },
    { recipientRef: "platform", role: "platform", kind: "RATE", rateBps: 1_000, position: 2 },
  ],
};

test("festival ticket splits into four rows whose sum equals the line amount", () => {
  const result = allocate(festival, target());
  assert.ok(result.ok);
  assert.deepEqual(
    result.value.map((a) => [a.recipientId, a.role, a.amount]),
    [
      ["student-council", "organizer", 19_333],
      ["artist-a", "artist", 10_000],
      ["broadcaster-b", "broadcaster", 1_500],
      ["platform", "platform", 2_500],
    ],
  );
  assert.equal(
    result.value.reduce((sum, a) => sum + a.amount, 0),
    33_333,
  );
});

test("first matching bundle wins, unconditioned bundle catches the rest", () => {
  assert.equal(matchBundle([platformDefault, festival], target())?.id, 1);
  assert.equal(matchBundle([platformDefault, festival], target({ productId: "other" }))?.id, 2);
  // 배송비는 targetType을 적은 묶음에만 맞는다.
  assert.equal(matchBundle([platformDefault, festival], target({ targetType: "DELIVERY_FEE", productId: null })), null);
});

test("bundles outside their effective window are skipped", () => {
  const closed = { ...festival, effectiveTo: new Date("2026-08-31T00:00:00Z") };
  assert.equal(matchBundle([closed, platformDefault], target())?.id, 2);
  const future = { ...festival, effectiveFrom: new Date("2026-09-02T00:00:00Z") };
  assert.equal(matchBundle([future, platformDefault], target())?.id, 2);
});

test("rate floor and cap apply per unit", () => {
  const capped: RuleBundle = {
    ...platformDefault,
    recipients: [
      { recipientRef: PRODUCT_PARTNER, role: "seller", kind: "REMAINDER", position: 1 },
      { recipientRef: "platform", role: "platform", kind: "RATE", rateBps: 1_000, minAmount: 500, maxAmount: 2_000, position: 2 },
    ],
  };
  const low = allocate(capped, target({ amount: 6_000, quantity: 2 }));
  assert.ok(low.ok);
  assert.equal(low.value[1].amount, 1_000); // 10% = 600 < 하한 500×2
  const high = allocate(capped, target({ amount: 100_000, quantity: 2 }));
  assert.ok(high.ok);
  assert.equal(high.value[1].amount, 4_000); // 10% = 10,000 > 상한 2,000×2
});

test("bundle without remainder must cover the amount exactly", () => {
  const rates: RuleBundle = {
    ...platformDefault,
    recipients: [
      { recipientRef: "a", role: "x", kind: "RATE", rateBps: 3_333, position: 1 },
      { recipientRef: "b", role: "x", kind: "RATE", rateBps: 3_333, position: 2 },
      { recipientRef: "c", role: "x", kind: "RATE", rateBps: 3_334, position: 3 },
    ],
  };
  const ok = allocate(rates, target({ amount: 10_001 }));
  assert.ok(ok.ok);
  assert.equal(
    ok.value.reduce((sum, a) => sum + a.amount, 0),
    10_001,
  );
  const short = allocate({ ...rates, recipients: rates.recipients.slice(0, 2) }, target());
  assert.deepEqual(short, { ok: false, reason: "bundle-does-not-cover-amount" });
});

test("fixed amounts larger than the line are refused", () => {
  const result = allocate(festival, target({ amount: 1_000 }));
  assert.deepEqual(result, { ok: false, reason: "bundle-exceeds-amount" });
});

test("bundle shape rules", () => {
  assert.equal(checkBundle([]).ok, false);
  const rateWithFixed = checkBundle([{ recipientRef: "a", role: "x", kind: "RATE", rateBps: 100, fixedAmount: 1, position: 1 }]);
  assert.deepEqual(rateWithFixed, { ok: false, reason: "rate-with-fixed:a/x" });
  const fixedWithBounds = checkBundle([{ recipientRef: "a", role: "x", kind: "FIXED", fixedAmount: 1, minAmount: 1, position: 1 }]);
  assert.deepEqual(fixedWithBounds, { ok: false, reason: "fixed-with-rate-or-bounds:a/x" });
  const twoRemainders = checkBundle([
    { recipientRef: "a", role: "x", kind: "REMAINDER", position: 1 },
    { recipientRef: "b", role: "x", kind: "REMAINDER", position: 2 },
  ]);
  assert.deepEqual(twoRemainders, { ok: false, reason: "bundle-has-many-remainders" });
});

test("product partner placeholder cannot collide with a literal recipient of the same role", () => {
  const clash: RuleBundle = {
    ...platformDefault,
    recipients: [
      { recipientRef: PRODUCT_PARTNER, role: "seller", kind: "REMAINDER", position: 1 },
      { recipientRef: "student-council", role: "seller", kind: "RATE", rateBps: 100, position: 2 },
    ],
  };
  assert.deepEqual(allocate(clash, target()), { ok: false, reason: "duplicate-recipient-role:student-council/seller" });
});
