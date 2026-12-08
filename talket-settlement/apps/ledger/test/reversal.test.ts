import assert from "node:assert/strict";
import { test } from "node:test";
import type { IntakeEvent, PaidEvent } from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import { tick } from "../src/accrual/tick";
import { receive } from "../src/intake/receive";
import { receiveLineRefunded, type RefundResult } from "../src/intake/receive-refund";
import { checkInvariants } from "../src/invariants";
import { recipientBalance } from "../src/ledger/balance";
import type { CommandResult } from "../src/result";
import { createAdjustmentPolicy } from "../src/rules/adjustment-policy-store";
import { goodsPaid, refund, seedGoods, sellerFaultAdjustment } from "./fixtures/goods";
import { useDatabase } from "./harness";

const db = useDatabase();

function unwrap<T>(result: CommandResult<T>): T {
  if (!result.ok) assert.fail(result.reason);
  return result.value;
}

async function send(event: IntakeEvent) {
  return unwrap(await receive(db.pool(), event));
}

async function sendRefund(...args: Parameters<typeof refund>): Promise<RefundResult> {
  return unwrap(await receiveLineRefunded(db.pool(), refund(...args)));
}

const at = (iso: string) => new Date(iso);
const confirmedAt = "2026-09-08T00:00:00.000Z";

async function confirmAndTick(orderId = "order-goods", lineIds = ["line-a", "line-b"]): Promise<void> {
  await send({ id: `evt-confirm-${orderId}`, type: "PURCHASE_CONFIRMED", orderId, lineIds, occurredAt: confirmedAt });
  await tick(db.pool(), at(confirmedAt));
}

// 상품 줄만 본 판매자·플랫폼 잔액 (배송비 3,000은 판매자 몫이라 따로 뺀다).
async function lineBalances(orderId = "order-goods"): Promise<{ seller: number; platform: number }> {
  const [fee] = await db
    .pool()
    .query<RowDataPacket[]>(
      `SELECT COALESCE(SUM(a.amount), 0) AS n FROM accruals a JOIN shares s ON s.id = a.share_id
        WHERE s.order_id = ? AND s.target_type = 'DELIVERY_FEE'`,
      [orderId],
    );
  const seller = await recipientBalance(db.pool(), "goods-shop", { orderId });
  const platform = await recipientBalance(db.pool(), "platform", { orderId });
  return { seller: seller.balance - Number(fee[0]?.n), platform: platform.balance };
}

async function assertInvariants(): Promise<void> {
  assert.deepEqual(await checkInvariants(db.pool()), []);
}

// 판매자 귀책: 구매자에게 4,500원 전액 환불, 깨진 복수구매할인 500원은 판매자 대금에서 공제.
// 노션 식은 판매자 쪽만 적어서 500원의 받는 쪽이 없다. 받는 쪽은 조정 정책이 정한다 (픽스처: 플랫폼).

test("buyer-fault partial cancel after accrual reverses at the frozen ratio: seller 4,750", async () => {
  await db.reset();
  await seedGoods(db.pool());
  await send(goodsPaid());
  await confirmAndTick();
  assert.deepEqual(await lineBalances(), { seller: 8_550, platform: 450 });

  const result = await sendRefund("line-b", 4_000, { occurredAt: "2026-09-12T00:00:00.000Z" });
  assert.equal(result.stage, "AFTER_ACCRUAL");
  assert.deepEqual(
    result.parts.map((p) => [p.recipientId, p.amount]),
    [
      ["goods-shop", 3_800],
      ["platform", 200],
    ],
  );
  assert.equal(result.remaining, 500);
  // 노션: ① A 4,275 + ② 환급 500 − 25 = 4,750. 수수료는 225 + 25 = 250.
  assert.deepEqual(await lineBalances(), { seller: 4_750, platform: 250 });
  await assertInvariants();
});

test("seller-fault partial cancel after accrual: full refund plus a 500 deduction leaves the seller 3,775", async () => {
  await db.reset();
  await seedGoods(db.pool());
  await send(goodsPaid());
  await confirmAndTick();

  const result = await sendRefund("line-b", 4_500, {
    fault: "SELLER",
    adjustments: sellerFaultAdjustment,
    occurredAt: "2026-09-12T00:00:00.000Z",
  });
  assert.equal(result.stage, "AFTER_ACCRUAL");
  assert.equal(result.remaining, 0);
  assert.deepEqual(
    result.adjustments.map((a) => [a.recipientId, a.amount, a.reason]),
    [
      ["goods-shop", -500, "MULTI_BUY_DISCOUNT_BROKEN"],
      ["platform", 500, "MULTI_BUY_DISCOUNT_BROKEN"],
    ],
  );
  // 노션: ① A 4,275 − ② 공제 500 = 3,775. 남은 현금 4,500 = 3,775 + 플랫폼 725.
  assert.deepEqual(await lineBalances(), { seller: 3_775, platform: 725 });
  await assertInvariants();
});

test("the same two cases before accrual give the same balances; the deduction lands at cancel time", async () => {
  // 구매자 귀책
  await db.reset();
  await seedGoods(db.pool());
  await send(goodsPaid());
  const buyer = await sendRefund("line-b", 4_000);
  assert.equal(buyer.stage, "BEFORE_ACCRUAL");
  await confirmAndTick();
  assert.deepEqual(await lineBalances(), { seller: 4_750, platform: 250 });
  await assertInvariants();

  // 판매자 귀책
  await db.reset();
  await seedGoods(db.pool());
  await send(goodsPaid());
  await sendRefund("line-b", 4_500, { fault: "SELLER", adjustments: sellerFaultAdjustment });
  // 공제 시점 = 취소 완료 시점. A가 확정되기 전에는 판매자 잔액이 −500이다 (노션 "선공제").
  const beforeConfirm = await recipientBalance(db.pool(), "goods-shop", { orderId: "order-goods" });
  assert.deepEqual(beforeConfirm, { accrued: 0, reversed: 0, adjusted: -500, balance: -500, withheld: 0, payable: -500, paid: 0, recovered: 0, outstanding: -500 });
  await confirmAndTick();
  assert.deepEqual(await lineBalances(), { seller: 3_775, platform: 725 });
  await assertInvariants();
});

// 요구사항.md 8절: 유니폼 50,000 + 키링 10,000, 세트할인 5,000 → 55,000.
// 줄 금액은 주문 쪽 할인 메모가 비례로 나눈 값. 환불액도 주문 쪽이 메모로 계산해 보낸다.
function setPaid(): PaidEvent {
  return goodsPaid({
    id: "evt-paid-set",
    orderId: "order-set",
    paymentId: "pay-set",
    lines: [
      { lineId: "line-uniform", productId: "uniform", partnerId: "goods-shop", productKind: "SHIPPED_GOODS", quantity: 1, amount: 45_833 },
      { lineId: "line-keyring", productId: "keyring", partnerId: "goods-shop", productKind: "SHIPPED_GOODS", quantity: 1, amount: 9_167 },
    ],
    deliveryFees: [],
  });
}

const setRefund = { orderId: "order-set", paymentId: "pay-set" };

test("set discount: refunding the keyring returns 5,000 and leaves the uniform at 50,000", async () => {
  await db.reset();
  await seedGoods(db.pool());
  await send(setPaid());
  // 확정 전 환불 → 몫 감소.
  const result = await sendRefund("line-keyring", 5_000, setRefund);
  assert.equal(result.stage, "BEFORE_ACCRUAL");
  await confirmAndTick("order-set", ["line-uniform", "line-keyring"]);
  assert.deepEqual(await lineBalances("order-set"), { seller: 47_500, platform: 2_500 });
  await assertInvariants();
});

test("set discount: refunding the uniform returns 45,000 and leaves the keyring at 10,000", async () => {
  await db.reset();
  await seedGoods(db.pool());
  await send(setPaid());
  await confirmAndTick("order-set", ["line-uniform", "line-keyring"]);
  // 확정 뒤 환불 → 역분개.
  const result = await sendRefund("line-uniform", 45_000, setRefund);
  assert.equal(result.stage, "AFTER_ACCRUAL");
  assert.deepEqual(await lineBalances("order-set"), { seller: 9_500, platform: 500 });
  await assertInvariants();
});

test("reversals add up across several partial refunds and stop at what was accrued", async () => {
  await db.reset();
  await seedGoods(db.pool());
  await send(goodsPaid());
  await confirmAndTick();

  for (const [index, amount] of [1_001, 1_999, 1_500].entries()) {
    await sendRefund("line-a", amount, { id: `evt-refund-a-${index}`, occurredAt: "2026-09-12T00:00:00.000Z" });
  }
  const [rows] = await db
    .pool()
    .query<RowDataPacket[]>(
      `SELECT v.recipient_id, SUM(v.amount) AS n FROM reversals v JOIN accruals a ON a.id = v.accrual_id
        JOIN shares s ON s.id = a.share_id WHERE s.target_id = 'line-a' GROUP BY v.recipient_id ORDER BY v.recipient_id`,
    );
  assert.deepEqual(
    rows.map((row) => [row.recipient_id, Number(row.n)]),
    [
      ["goods-shop", 4_275],
      ["platform", 225],
    ],
  );
  const over = await receive(db.pool(), refund("line-a", 1, { id: "evt-refund-a-over" }));
  assert.deepEqual(over, { ok: false, reason: "refund-exceeds-remaining:1>0" });

  // 같은 이벤트 재전달은 replay.
  const again = await receive(db.pool(), refund("line-a", 1_001, { id: "evt-refund-a-0" }));
  assert.ok(again.ok && again.replay);
  await assertInvariants();
});

test("delivery fee refund after accrual is reversed on the fee target", async () => {
  await db.reset();
  await seedGoods(db.pool());
  await send(goodsPaid());
  await confirmAndTick();
  const result = unwrap(
    await receive(db.pool(), {
      id: "evt-fee-refund",
      type: "DELIVERY_FEE_REFUNDED",
      orderId: "order-goods",
      paymentId: "pay-goods",
      deliveryFeeId: "fee-goods",
      refundId: "refund-fee",
      amount: 2_500,
      occurredAt: "2026-09-12T00:00:00.000Z",
    }),
  ) as RefundResult;
  assert.equal(result.stage, "AFTER_ACCRUAL");
  assert.equal(result.remaining, 500);
  const seller = await recipientBalance(db.pool(), "goods-shop", { orderId: "order-goods" });
  assert.equal(seller.balance, 8_550 + 500);
  await assertInvariants();
});

test("an adjustment-only event is allowed when a policy covers it", async () => {
  await db.reset();
  await seedGoods(db.pool());
  await createAdjustmentPolicy(db.pool(), {
    name: "반품배송비 → 플랫폼",
    position: 50,
    conditions: { reasons: ["RETURN_SHIPPING"] },
    action: "TRANSFER",
    toRef: "platform",
    effectiveFrom: new Date("2026-01-01T00:00:00Z"),
  });
  await send(goodsPaid());

  const onlyAdjustment = await sendRefund("line-b", 0, {
    id: "evt-adj-only",
    adjustments: [{ from: "@product_partner", amount: 300, reason: "RETURN_SHIPPING" }],
  });
  assert.deepEqual(onlyAdjustment.parts, []);
  assert.equal(onlyAdjustment.remaining, 4_500);
  assert.deepEqual(
    onlyAdjustment.adjustments.map((a) => [a.recipientId, a.amount]),
    [
      ["goods-shop", -300],
      ["platform", 300],
    ],
  );
  await assertInvariants();
});
