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
import { festivalTicketPaid, seedFestival } from "./fixtures/festival";
import { goodsPaid, refund, seedGoods } from "./fixtures/goods";
import { useDatabase } from "./harness";

const db = useDatabase();

function unwrap<T>(result: CommandResult<T>): T {
  if (!result.ok) assert.fail(result.reason);
  return result.value;
}

async function send(event: IntakeEvent) {
  return unwrap(await receive(db.pool(), event));
}

const at = (iso: string) => new Date(iso);

async function accrualsBy(targetId: string): Promise<[string, number][]> {
  const [rows] = await db.pool().query<RowDataPacket[]>(
    `SELECT s.recipient_id, a.amount FROM accruals a JOIN shares s ON s.id = a.share_id
      WHERE s.target_id = ? ORDER BY s.id`,
    [targetId],
  );
  return rows.map((row) => [row.recipient_id, Number(row.amount)]);
}

async function accrualCount(): Promise<number> {
  const [rows] = await db.pool().query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM accruals");
  return Number(rows[0]?.n);
}

async function assertInvariants(): Promise<void> {
  assert.deepEqual(await checkInvariants(db.pool()), []);
}

test("full refund before purchase confirmation leaves no accrual", async () => {
  await db.reset();
  await seedGoods(db.pool());
  await send(goodsPaid());
  await send(refund("line-b", 4_500));
  await send({ id: "evt-confirm", type: "PURCHASE_CONFIRMED", orderId: "order-goods", lineIds: ["line-a", "line-b"], occurredAt: "2026-09-08T00:00:00.000Z" });

  await tick(db.pool(), at("2026-09-09T00:00:00Z"));
  assert.deepEqual(await accrualsBy("line-b"), []);
  assert.deepEqual(await accrualsBy("line-a"), [
    ["goods-shop", 4_275],
    ["platform", 225],
  ]);
  await assertInvariants();
});

test("partial refund before confirmation accrues only what is left (notion buyer-fault example: 4,750)", async () => {
  await db.reset();
  await seedGoods(db.pool());
  await send(goodsPaid());
  // B 취소. A의 복수구매할인이 깨져 500원을 덜 돌려준다 → B 줄에서 4,000원만 환불.
  const reduced = await send(refund("line-b", 4_000));
  assert.deepEqual(reduced, {
    stage: "BEFORE_ACCRUAL",
    parts: [
      { shareId: 3, recipientId: "goods-shop", amount: 3_800 },
      { shareId: 4, recipientId: "platform", amount: 200 },
    ],
    adjustments: [],
    remaining: 500,
  });

  // 확정 전에는 아무것도 발생하지 않는다.
  assert.deepEqual(await tick(db.pool(), at("2026-09-30T00:00:00Z")), []);

  await send({ id: "evt-confirm", type: "PURCHASE_CONFIRMED", orderId: "order-goods", lineIds: ["line-a", "line-b"], occurredAt: "2026-09-08T00:00:00.000Z" });
  const accrued = await tick(db.pool(), at("2026-09-08T00:00:00Z"));
  assert.deepEqual(
    accrued.map((a) => [a.targetId, a.amount, a.accruedAt.toISOString()]),
    [
      ["line-a", 4_500, "2026-09-08T00:00:00.000Z"],
      ["line-b", 500, "2026-09-08T00:00:00.000Z"],
      ["fee-goods", 3_000, "2026-09-08T00:00:00.000Z"],
    ],
  );
  assert.deepEqual(await accrualsBy("line-b"), [
    ["goods-shop", 475],
    ["platform", 25],
  ]);
  const [partner] = await db
    .pool()
    .query<RowDataPacket[]>(
      "SELECT SUM(a.amount) AS total FROM accruals a JOIN shares s ON s.id = a.share_id WHERE s.recipient_id = 'goods-shop' AND s.target_type = 'LINE'",
    );
  assert.equal(Number(partner[0]?.total), 4_750);
  await assertInvariants();
});

test("tickets accrue at the earlier of session end and claim deadline, once", async () => {
  await db.reset();
  await seedFestival(db.pool());
  const ticket = festivalTicketPaid().lines[0];
  await send(
    festivalTicketPaid({
      lines: [
        { ...ticket, lineId: "line-day1", sessionId: "day1", claimDeadlineAt: "2026-09-20T15:00:00.000Z" },
        { ...ticket, lineId: "line-day2", sessionId: "day2", claimDeadlineAt: "2026-09-12T15:00:00.000Z" },
      ],
    }),
  );

  // 티켓 발행·결제 시각은 발생이 아니다.
  assert.deepEqual(await tick(db.pool(), at("2026-09-05T00:00:00Z")), []);

  await send({ id: "evt-day1-ended", type: "SESSION_ENDED", sessionId: "day1", occurredAt: "2026-09-10T14:00:00.000Z" });
  const first = await tick(db.pool(), at("2026-09-11T00:00:00Z"));
  assert.deepEqual(
    first.map((a) => [a.targetId, a.accruedAt.toISOString()]),
    [["line-day1", "2026-09-10T14:00:00.000Z"]],
  );

  // day2는 회차 종료 이벤트 없이 클레임 마감으로 발생한다.
  const second = await tick(db.pool(), at("2026-09-13T00:00:00Z"));
  assert.deepEqual(
    second.map((a) => [a.targetId, a.accruedAt.toISOString()]),
    [["line-day2", "2026-09-12T15:00:00.000Z"]],
  );
  assert.deepEqual(await tick(db.pool(), at("2026-12-31T00:00:00Z")), []);
  assert.equal(await accrualCount(), 8);
  await assertInvariants();
});

test("delivery fee waits for every bound line; a fully refunded line counts as finished", async () => {
  await db.reset();
  await seedGoods(db.pool());
  await send(goodsPaid());
  await send({ id: "evt-confirm-a", type: "PURCHASE_CONFIRMED", orderId: "order-goods", lineIds: ["line-a"], occurredAt: "2026-09-08T00:00:00.000Z" });

  const partial = await tick(db.pool(), at("2026-09-09T00:00:00Z"));
  assert.deepEqual(
    partial.map((a) => a.targetId),
    ["line-a"],
  );

  await send(refund("line-b", 4_500, { occurredAt: "2026-09-10T00:00:00.000Z" }));
  const rest = await tick(db.pool(), at("2026-09-10T00:00:00Z"));
  assert.deepEqual(
    rest.map((a) => [a.targetId, a.amount, a.accruedAt.toISOString()]),
    [["fee-goods", 3_000, "2026-09-10T00:00:00.000Z"]],
  );
  await assertInvariants();
});

test("refunds are idempotent and cannot exceed what is left", async () => {
  await db.reset();
  await seedGoods(db.pool());
  await send(goodsPaid());

  await send(refund("line-b", 1_000));
  const again = await receive(db.pool(), refund("line-b", 1_000));
  assert.ok(again.ok && again.replay);
  const [reductions] = await db.pool().query<RowDataPacket[]>("SELECT SUM(amount) AS n FROM share_reductions");
  assert.equal(Number(reductions[0]?.n), 1_000);

  const tooMuch = await receive(db.pool(), refund("line-b", 3_501, { id: "evt-refund-too-much" }));
  assert.deepEqual(tooMuch, { ok: false, reason: "refund-exceeds-remaining:3501>3500" });
  const [events] = await db.pool().query<RowDataPacket[]>("SELECT last_error FROM intake_events WHERE id = 'evt-refund-too-much'");
  assert.equal(events[0]?.last_error, "refund-exceeds-remaining:3501>3500");

  const unknown = await receive(db.pool(), {
    id: "evt-confirm-unknown",
    type: "PURCHASE_CONFIRMED",
    orderId: "order-goods",
    lineIds: ["line-zzz"],
    occurredAt: "2026-09-08T00:00:00.000Z",
  });
  assert.deepEqual(unknown, { ok: false, reason: "unknown-line:line-zzz" });
  await assertInvariants();
});

test("refund racing with ticks: the target accrues once and money adds up", async () => {
  const outcomes = { refundFirst: 0, tickFirst: 0 };
  for (let round = 0; round < 12; round += 1) {
    await db.reset();
    await seedGoods(db.pool());
    await send(goodsPaid());
    await send({ id: "evt-confirm", type: "PURCHASE_CONFIRMED", orderId: "order-goods", lineIds: ["line-a", "line-b"], occurredAt: "2026-09-08T00:00:00.000Z" });

    const now = at("2026-09-08T00:00:00Z");
    const [refunded] = await Promise.all([
      // 회차마다 환불 시작을 0~5ms 늦춰 두 순서가 모두 나오게 한다.
      delay(round % 6).then(() => receiveLineRefunded(db.pool(), refund("line-b", 4_000))),
      tick(db.pool(), now),
      tick(db.pool(), now),
      tick(db.pool(), now),
    ]);
    // 환불이 먼저 잠그면 발생이 500, tick이 먼저면 4,500이 발생하고 환불은 역분개가 된다.
    // 어느 쪽이든 판매자 잔액은 같다.
    assert.ok(refunded.ok);
    const lineB = (await accrualsBy("line-b")).reduce((sum, [, amount]) => sum + amount, 0);
    outcomes[refunded.value.stage === "BEFORE_ACCRUAL" ? "refundFirst" : "tickFirst"] += 1;
    assert.equal(lineB, refunded.value.stage === "BEFORE_ACCRUAL" ? 500 : 4_500);
    assert.equal((await recipientBalance(db.pool(), "goods-shop", { orderId: "order-goods" })).balance, 4_750 + 3_000);
    assert.deepEqual(await checkInvariants(db.pool()), []);
    const [targets] = await db.pool().query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM share_targets WHERE accrued_at IS NOT NULL");
    assert.equal(Number(targets[0]?.n), 3);
  }
  // 두 순서가 실제로 일어났는지. 한쪽만 나오면 이 테스트는 경합을 검증하지 못한 것이다.
  assert.ok(outcomes.refundFirst > 0 && outcomes.tickFirst > 0, JSON.stringify(outcomes));
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
