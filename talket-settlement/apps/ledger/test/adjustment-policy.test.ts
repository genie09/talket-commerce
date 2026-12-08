import assert from "node:assert/strict";
import { test } from "node:test";
import type { IntakeEvent } from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import { tick } from "../src/accrual/tick";
import { receive } from "../src/intake/receive";
import { receiveLineRefunded } from "../src/intake/receive-refund";
import { checkInvariants } from "../src/invariants";
import { recipientBalance } from "../src/ledger/balance";
import type { CommandResult } from "../src/result";
import { closeAdjustmentPolicy, createAdjustmentPolicy } from "../src/rules/adjustment-policy-store";
import { ruleStart } from "./fixtures/festival";
import { MULTI_BUY_DISCOUNT_BROKEN, goodsPaid, refund, seedGoods, sellerFaultAdjustment } from "./fixtures/goods";
import { useDatabase } from "./harness";

// 조정 정책이 공제를 누가 받는지 정한다. 이벤트는 사유·귀책·금액만 보낸다.

const db = useDatabase();

function unwrap<T>(result: CommandResult<T>): T {
  if (!result.ok) assert.fail(result.reason);
  return result.value;
}

async function send(event: IntakeEvent) {
  return unwrap(await receive(db.pool(), event));
}

async function adjustmentRows(): Promise<[string, string, number, number][]> {
  const [rows] = await db
    .pool()
    .query<RowDataPacket[]>("SELECT event_id, recipient_id, amount, policy_id FROM adjustments ORDER BY event_id, position");
  return rows.map((row) => [row.event_id, row.recipient_id, Number(row.amount), Number(row.policy_id)]);
}

async function writeCount(): Promise<number> {
  const [rows] = await db
    .pool()
    .query<RowDataPacket[]>(
      "SELECT (SELECT COUNT(*) FROM share_reductions) + (SELECT COUNT(*) FROM reversals) + (SELECT COUNT(*) FROM adjustments) AS n",
    );
  return Number(rows[0]?.n);
}

// 같은 주문을 두 번 쓰려고 주문·결제 id를 바꾼 판매자 귀책 B 취소.
async function sellerFaultCancel(suffix: string, occurredAt: string) {
  const orderId = `order-${suffix}`;
  const paymentId = `pay-${suffix}`;
  await send(goodsPaid({ id: `evt-paid-${suffix}`, orderId, paymentId }));
  return receiveLineRefunded(
    db.pool(),
    refund("line-b", 4_500, {
      id: `evt-refund-${suffix}`,
      orderId,
      paymentId,
      fault: "SELLER",
      adjustments: sellerFaultAdjustment,
      occurredAt,
    }),
  );
}

test("changing the policy moves later deductions to the new recipient and leaves earlier rows alone", async () => {
  await db.reset();
  await seedGoods(db.pool());
  const [policies] = await db.pool().query<RowDataPacket[]>("SELECT id FROM adjustment_policies");
  const platformPolicy = Number(policies[0]?.id);

  unwrap(await sellerFaultCancel("before", "2026-09-05T00:00:00.000Z"));

  // 9/10부터 공제는 주최(학생회)가 받는다.
  const switchAt = new Date("2026-09-10T00:00:00Z");
  await closeAdjustmentPolicy(db.pool(), platformPolicy, switchAt);
  const organizerPolicy = unwrap(
    await createAdjustmentPolicy(db.pool(), {
      name: "판매자 귀책 할인 깨짐 → 주최",
      position: 100,
      conditions: { reasons: [MULTI_BUY_DISCOUNT_BROKEN], faults: ["SELLER"] },
      action: "TRANSFER",
      toRef: "student-council",
      effectiveFrom: switchAt,
    }),
  );

  unwrap(await sellerFaultCancel("after", "2026-09-12T00:00:00.000Z"));
  assert.deepEqual(await adjustmentRows(), [
    ["evt-refund-after", "goods-shop", -500, organizerPolicy],
    ["evt-refund-after", "student-council", 500, organizerPolicy],
    ["evt-refund-before", "goods-shop", -500, platformPolicy],
    ["evt-refund-before", "platform", 500, platformPolicy],
  ]);
  assert.equal((await recipientBalance(db.pool(), "student-council")).adjusted, 500);
  assert.equal((await recipientBalance(db.pool(), "platform")).adjusted, 500);
  assert.deepEqual(await checkInvariants(db.pool()), []);
});

test("a partner-specific WAIVE above the general policy skips the deduction: seller keeps 4,275", async () => {
  await db.reset();
  await seedGoods(db.pool());
  unwrap(
    await createAdjustmentPolicy(db.pool(), {
      name: "굿즈샵은 공제 면제",
      position: 10,
      conditions: { reasons: [MULTI_BUY_DISCOUNT_BROKEN], partnerIds: ["goods-shop"] },
      action: "WAIVE",
      effectiveFrom: ruleStart,
    }),
  );
  const result = unwrap(await sellerFaultCancel("waive", "2026-09-05T00:00:00.000Z"));
  assert.deepEqual(result.adjustments, []);
  await send({ id: "evt-confirm-waive", type: "PURCHASE_CONFIRMED", orderId: "order-waive", lineIds: ["line-a"], occurredAt: "2026-09-08T00:00:00.000Z" });
  await tick(db.pool(), new Date("2026-09-08T00:00:00Z"));
  // A 4,275 + 배송비 3,000 (B가 전액 환불돼 배송비도 함께 발생). 공제는 없다.
  const seller = await recipientBalance(db.pool(), "goods-shop", { orderId: "order-waive" });
  assert.deepEqual(seller, { accrued: 4_275 + 3_000, reversed: 0, adjusted: 0, balance: 4_275 + 3_000, withheld: 0, payable: 4_275 + 3_000, paid: 0, recovered: 0, outstanding: 4_275 + 3_000 });
  assert.deepEqual(await checkInvariants(db.pool()), []);
});

test("no matching policy refuses the whole refund; the fault is part of the match", async () => {
  await db.reset();
  await seedGoods(db.pool());
  await send(goodsPaid());

  // 기본 정책은 판매자 귀책에만 맞는다. 구매자 귀책으로 같은 공제를 보내면 받을 사람이 정해지지 않는다.
  const buyerFault = await receive(
    db.pool(),
    refund("line-b", 4_500, { fault: "BUYER", adjustments: sellerFaultAdjustment }),
  );
  assert.deepEqual(buyerFault, { ok: false, reason: `no-adjustment-policy:${MULTI_BUY_DISCOUNT_BROKEN}` });
  assert.equal(await writeCount(), 0);

  // 정책이 존재하지 않는 파트너를 가리키면 역시 아무것도 쓰지 않는다.
  unwrap(
    await createAdjustmentPolicy(db.pool(), {
      name: "오타",
      position: 1,
      conditions: { reasons: [MULTI_BUY_DISCOUNT_BROKEN] },
      action: "TRANSFER",
      toRef: "nobody",
      effectiveFrom: ruleStart,
    }),
  );
  const typo = await receive(
    db.pool(),
    refund("line-b", 4_500, { id: "evt-typo", fault: "SELLER", adjustments: sellerFaultAdjustment }),
  );
  assert.deepEqual(typo, { ok: false, reason: "unknown-recipient:nobody" });
  assert.equal(await writeCount(), 0);
});

test("a policy cannot send the deduction back to the payer", async () => {
  await db.reset();
  await seedGoods(db.pool());
  unwrap(
    await createAdjustmentPolicy(db.pool(), {
      name: "자기 자신",
      position: 1,
      conditions: {},
      action: "TRANSFER",
      toRef: "@product_partner",
      effectiveFrom: ruleStart,
    }),
  );
  const result = await sellerFaultCancel("self", "2026-09-05T00:00:00.000Z");
  assert.deepEqual(result, { ok: false, reason: `adjustment-to-self:${MULTI_BUY_DISCOUNT_BROKEN}` });
  assert.equal(await writeCount(), 0);
});
