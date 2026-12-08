import assert from "node:assert/strict";
import { test } from "node:test";
import {
  editDeadline,
  payoutBlocks,
  routeLateGroup,
  settlementStatus,
  summarize,
  transferStatus,
  type SettlementItem,
} from "./settlement";

test("edit deadline is the day before payout at 10:00 KST by default", () => {
  assert.equal(editDeadline("2026-09-10").toISOString(), "2026-09-09T01:00:00.000Z");
  // 월 경계도 Date.UTC가 넘긴다.
  assert.equal(editDeadline("2026-10-01").toISOString(), "2026-09-30T01:00:00.000Z");
  assert.equal(editDeadline("2026-09-10", { daysBefore: 2, hourKst: 18 }).toISOString(), "2026-09-08T09:00:00.000Z");
  assert.throws(() => editDeadline("2026/09/10"));
});

test("payout blocks come from the partner's payout profile", () => {
  const ok = { accountHolderMatches: true, businessStatus: "ACTIVE", documentsStatus: "APPROVED", businessRegistrationType: "SOLE_PROPRIETOR" };
  assert.deepEqual(payoutBlocks(ok), []);
  assert.deepEqual(
    payoutBlocks({ ...ok, accountHolderMatches: false, businessStatus: "CLOSED", businessRegistrationType: "UNKNOWN", documentsStatus: "PENDING" }),
    ["account-holder-mismatch", "business-closed", "registration-unknown", "documents-not-approved"],
  );
});

test("settlement status is derived from its transfers, hold wins over partial payment", () => {
  const t = (payable: number, paid: number, holds: string[] = []) => {
    const status = transferStatus({ phase: "REQUESTED", payable, paid, holds });
    return { status, paid };
  };
  assert.equal(settlementStatus("DRAFT", []), "DRAFT");
  assert.equal(settlementStatus("CANCELED", [t(100, 0)]), "CANCELED");
  assert.equal(settlementStatus("REQUESTED", [t(100, 0), t(50, 0)]), "REQUESTED");
  assert.equal(settlementStatus("REQUESTED", [t(100, 40), t(50, 0)]), "PARTIALLY_PAID");
  assert.equal(settlementStatus("REQUESTED", [t(100, 100), t(50, 0, ["계좌 확인 필요"])]), "ON_HOLD");
  assert.equal(settlementStatus("REQUESTED", [t(100, 100), t(50, 50)]), "SUCCEEDED");
  // 다 지급한 건에 걸린 보류는 상태를 바꾸지 않는다.
  assert.equal(transferStatus({ phase: "REQUESTED", payable: 50, paid: 50, holds: ["x"] }), "COMPLETED");
});

test("summary: total = sales - fee + adjustments - withholding, platform gets no transfer", () => {
  const items: SettlementItem[] = [
    { itemType: "ACCRUAL", recipientId: "student-council", amount: 19_333, route: "REGULAR" },
    { itemType: "ACCRUAL", recipientId: "artist-a", amount: 10_000, route: "REGULAR" },
    { itemType: "ACCRUAL", recipientId: "platform", amount: 2_500, route: "REGULAR" },
    { itemType: "WITHHOLDING", recipientId: "student-council", amount: -620, route: "REGULAR" },
    { itemType: "ADJUSTMENT", recipientId: "artist-a", amount: -500, route: "REGULAR" },
    { itemType: "ADJUSTMENT", recipientId: "platform", amount: 500, route: "REGULAR" },
    { itemType: "REVERSAL", recipientId: "artist-a", amount: -1_000, route: "RECOVERY" },
  ];
  const summary = summarize(items);
  assert.equal(summary.sales, 31_833);
  assert.equal(summary.fee, 2_500);
  assert.equal(summary.adjustments, -500);
  assert.equal(summary.withholding, 620);
  assert.equal(summary.total, 18_713 + 9_500);
  assert.deepEqual([...summary.byRecipient], [
    ["student-council", 18_713],
    ["artist-a", 9_500],
  ]);
});

test("late rows: unpaid transfers absorb them, otherwise the policy decides", () => {
  assert.equal(routeLateGroup({ recipientId: "artist-a", net: -10_000, remaining: 30_000 }, "RECOVER_AFTER"), "LATE");
  assert.equal(routeLateGroup({ recipientId: "artist-a", net: -10_000, remaining: 0 }, "RECOVER_AFTER"), "RECOVERY");
  assert.equal(routeLateGroup({ recipientId: "artist-a", net: -10_000, remaining: 0 }, "OFFSET_NEXT_PERIOD"), "CARRY");
  assert.equal(routeLateGroup({ recipientId: "artist-a", net: -10_000, remaining: null }, "RECOVER_AFTER"), "RECOVERY");
  assert.equal(routeLateGroup({ recipientId: "artist-a", net: 300, remaining: null }, "RECOVER_AFTER"), "CARRY");
  assert.equal(routeLateGroup({ recipientId: "platform", net: -2_500, remaining: null }, "RECOVER_AFTER"), "LATE");
});
