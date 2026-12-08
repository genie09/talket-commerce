import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import type { IntakeEvent, PaidEvent } from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import { tick } from "../src/accrual/tick";
import { receive } from "../src/intake/receive";
import { createContract, createPartner } from "../src/partners/partner-store";
import { importPgCsv } from "../src/recon/pg-import";
import { runRecon } from "../src/recon/run-recon";
import { festivalTicketPaid } from "./fixtures/festival";
import { goodsPaid, refund, seedGoods } from "./fixtures/goods";
import { useDatabase } from "./harness";

// 6단계 대사. PG CSV 픽스처와 이벤트를 맞추고, 일부러 빠뜨린 이벤트를 잡는다.

const db = useDatabase();
const kst = (iso: string) => new Date(`${iso}+09:00`).toISOString();
const csv = (name: string) => readFileSync(resolve(__dirname, "fixtures", name), "utf8");

const ticket = (n: number, overrides: Partial<PaidEvent> = {}): PaidEvent =>
  festivalTicketPaid({
    id: `evt-paid-${n}`,
    orderId: `order-${n}`,
    paymentId: `pay-${n}`,
    occurredAt: kst("2026-09-01T11:00:00"),
    ...overrides,
  });

const refund2: IntakeEvent = {
  id: "evt-refund-2",
  type: "LINE_REFUNDED",
  orderId: "order-2",
  paymentId: "pay-2",
  lineId: "line-1",
  refundId: "refund-2",
  amount: 33_333,
  fault: "BUYER",
  occurredAt: kst("2026-09-01T21:00:00"),
};

// 결제는 받았지만 카탈로그 주인이 아직 파트너로 등록되지 않아 처리하지 못하는 주문.
const ghostPaid: PaidEvent = {
  id: "evt-paid-6",
  type: "PAID",
  orderId: "order-6",
  paymentId: "pay-6",
  occurredAt: kst("2026-09-01T13:00:00"),
  currency: "KRW",
  lines: [{ lineId: "line-6", productId: "ghost-goods", partnerId: "ghost-shop", productKind: "SHIPPED_GOODS", quantity: 1, amount: 15_000 }],
};

async function seedDay(): Promise<void> {
  await db.reset();
  await seedGoods(db.pool());
  const send = (event: IntakeEvent) => receive(db.pool(), event);
  // 9/1 이벤트. refund-2는 일부러 보내지 않는다 (유실).
  await send(ticket(1, { occurredAt: kst("2026-09-01T19:00:00") }));
  await send(goodsPaid({ occurredAt: kst("2026-09-01T10:00:00") }));
  await send(refund("line-b", 4_500, { refundId: "refund-line-b", occurredAt: kst("2026-09-01T14:00:00") }));
  await send(ticket(2));
  await send(ticket(3));
  await send(ticket(4));
  await send(ticket(5, { pgAmount: 30_000 })); // 3,333원은 포인트
  assert.equal((await send(ghostPaid)).ok, false);
  // 자정 직전 부분 환불. PG 취소는 자정 넘어 9/2 파일에 있다.
  await send({
    id: "evt-refund-1",
    type: "LINE_REFUNDED",
    orderId: "order-1",
    paymentId: "pay-1",
    lineId: "line-1",
    refundId: "refund-1",
    amount: 3_333,
    fault: "BUYER",
    occurredAt: kst("2026-09-01T23:50:00"),
  });
}

const day = {
  runId: "recon-2026-09-01",
  from: new Date(kst("2026-09-01T00:00:00")),
  to: new Date(kst("2026-09-02T00:00:00")),
  staleBefore: new Date(kst("2026-09-08T00:00:00")),
  at: new Date(kst("2026-09-09T06:00:00")),
};

test("PG import is idempotent and keeps conflicting corrections out", async () => {
  await db.reset();
  const first = await importPgCsv(db.pool(), csv("pg-2026-09-01.csv"), "pg-2026-09-01.csv");
  assert.deepEqual(first, { inserted: 8, duplicates: 0, conflicts: [], errors: [] });
  const again = await importPgCsv(db.pool(), csv("pg-2026-09-01.csv"), "pg-2026-09-01.csv");
  assert.deepEqual(again, { inserted: 0, duplicates: 8, conflicts: [], errors: [] });
  const corrected = await importPgCsv(
    db.pool(),
    "pg_tx_id,kind,order_id,amount,currency,occurred_at\npay-1,APPROVED,order-1,33000,KRW,2026-09-01T19:00:00+09:00\n",
    "pg-fix.csv",
  );
  assert.deepEqual(corrected.conflicts, ["PAYMENT:pay-1 33333->33000"]);
  const [rows] = await db.pool().query<RowDataPacket[]>("SELECT amount FROM pg_records WHERE pg_tx_id = 'pay-1'");
  assert.equal(Number(rows[0]?.amount), 33_333);
});

test("daily recon: both / ours only / PG only / mismatch, and the deliberately dropped events are caught", async () => {
  await seedDay();
  await importPgCsv(db.pool(), csv("pg-2026-09-01.csv"), "pg-2026-09-01.csv");
  await importPgCsv(db.pool(), csv("pg-2026-09-02.csv"), "pg-2026-09-02.csv");

  const report = await runRecon(db.pool(), day);
  const rows = report.rows.map((r) => [r.classification, r.kind, r.key, r.ourAmount, r.pgAmount]);
  assert.deepEqual(rows, [
    // 자정 직전 환불은 PG가 다음 날 파일이지만 창 밖까지 찾아 맞춘다.
    ["BOTH", "CANCEL", "refund-1", 3_333, 3_333],
    ["PG_ONLY", "CANCEL", "refund-2", null, 33_333],
    ["BOTH", "CANCEL", "refund-line-b", 4_500, 4_500],
    ["BOTH", "PAYMENT", "pay-1", 33_333, 33_333],
    ["BOTH", "PAYMENT", "pay-2", 33_333, 33_333],
    ["OURS_ONLY", "PAYMENT", "pay-3", 33_333, null],
    ["AMOUNT_MISMATCH", "PAYMENT", "pay-4", 33_333, 30_000],
    ["BOTH", "PAYMENT", "pay-5", 30_000, 30_000],
    ["PG_ONLY", "PAYMENT", "pay-6", null, 15_000],
    ["BOTH", "PAYMENT", "pay-goods", 12_000, 12_000],
  ]);
  assert.deepEqual(report.counts, { BOTH: 6, OURS_ONLY: 1, PG_ONLY: 2, AMOUNT_MISMATCH: 1 });

  // 누락 이벤트: refund-2는 아예 안 왔고, pay-6은 왔지만 처리하지 못했다.
  const note = (key: string) => report.rows.find((r) => r.key === key)?.note;
  assert.equal(note("refund-2"), "event-missing");
  assert.equal(note("pay-6"), "received-unprocessed:evt-paid-6:unknown-recipient:ghost-shop");
  assert.deepEqual(
    report.unprocessed.map((e) => [e.id, e.lastError]),
    [["evt-paid-6", "unknown-recipient:ghost-shop"]],
  );
  // PG에는 안 보이는 누락: 굿즈 A 줄은 일주일이 지나도 구매확정 이벤트가 없다. B 줄은 전액 환불이라 정상.
  assert.deepEqual(
    report.stale.map((s) => [s.paymentId, s.targetId, s.missing]),
    [["pay-goods", "line-a", "PURCHASE_CONFIRMED"]],
  );
  assert.deepEqual(report.invariantViolations, []);

  const [saved] = await db.pool().query<RowDataPacket[]>(
    "SELECT classification, COUNT(*) AS n FROM recon_results WHERE run_id = ? GROUP BY classification ORDER BY classification",
    [day.runId],
  );
  assert.deepEqual(
    saved.map((r) => [r.classification, Number(r.n)]),
    [
      ["AMOUNT_MISMATCH", 1],
      ["BOTH", 6],
      ["OURS_ONLY", 1],
      ["PG_ONLY", 2],
    ],
  );
});

test("after resending the missing events the same run comes back clean, and a corrupted ledger row is caught", async () => {
  await seedDay();
  await importPgCsv(db.pool(), csv("pg-2026-09-01.csv"), "pg-2026-09-01.csv");
  await importPgCsv(db.pool(), csv("pg-2026-09-02.csv"), "pg-2026-09-02.csv");
  await runRecon(db.pool(), day);

  // 보정: 유실된 환불 재전송, 파트너 등록 뒤 막혔던 결제 재처리, 구매확정 재전송.
  assert.equal((await receive(db.pool(), refund2)).ok, true);
  await createPartner(db.pool(), {
    id: "ghost-shop",
    name: "고스트샵",
    sellerLegalCategory: "BUSINESS_SELLER",
    sellerEntityType: "INDIVIDUAL",
    businessRegistrationType: "SOLE_PROPRIETOR",
    vatTaxType: "TAXABLE_GENERAL",
  });
  await createContract(db.pool(), {
    partnerId: "ghost-shop",
    version: 1,
    tradeModel: "BROKERAGE",
    settlementMethod: "REGULAR",
    settlementCycle: "MONTHLY",
    effectiveFrom: new Date("2026-01-01T00:00:00Z"),
  });
  assert.equal((await receive(db.pool(), ghostPaid)).ok, true);
  await receive(db.pool(), {
    id: "evt-confirm-goods",
    type: "PURCHASE_CONFIRMED",
    orderId: "order-goods",
    lineIds: ["line-a"],
    occurredAt: kst("2026-09-08T09:00:00"),
  });
  // 재처리한 pay-6도 확정이 없으면 다음 배치가 잡는다. 같이 보낸다.
  await receive(db.pool(), {
    id: "evt-confirm-6",
    type: "PURCHASE_CONFIRMED",
    orderId: "order-6",
    lineIds: ["line-6"],
    occurredAt: kst("2026-09-08T09:00:00"),
  });
  await tick(db.pool(), new Date(kst("2026-09-09T00:00:00")));

  const report = await runRecon(db.pool(), day);
  assert.deepEqual(report.counts, { BOTH: 8, OURS_ONLY: 1, PG_ONLY: 0, AMOUNT_MISMATCH: 1 });
  assert.deepEqual(report.unprocessed, []);
  assert.deepEqual(report.stale, []);
  const [results] = await db.pool().query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM recon_results WHERE run_id = ?", [day.runId]);
  assert.equal(Number(results[0]?.n), report.rows.length, "a rerun replaces the earlier results");

  // 누가 원장 행을 직접 고치면 같은 배치가 잡는다.
  await db.pool().query("UPDATE accruals SET amount = amount + 1 ORDER BY id LIMIT 1");
  const broken = await runRecon(db.pool(), { ...day, runId: "recon-2026-09-01-check" });
  assert.ok(broken.invariantViolations.some((v) => v.startsWith("accrual-amount")));
  const [runs] = await db.pool().query<RowDataPacket[]>("SELECT summary FROM recon_runs WHERE id = ?", ["recon-2026-09-01-check"]);
  assert.ok(Number(runs[0]?.summary.invariantViolations) > 0);
});
