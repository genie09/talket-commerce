import assert from "node:assert/strict";
import { test } from "node:test";
import type { IntakeEvent, NegativeBalancePolicy, PaidEvent } from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import { tick } from "../src/accrual/tick";
import { receive } from "../src/intake/receive";
import { receivePaid } from "../src/intake/receive-paid";
import { checkInvariants } from "../src/invariants";
import { recipientBalance } from "../src/ledger/balance";
import { changePayoutProfile } from "../src/partners/partner-store";
import type { CommandResult } from "../src/result";
import { placeHold, releaseHold } from "../src/settlement/holds";
import { recordPayout, recordRecoveryCollected } from "../src/settlement/payouts";
import { readSettlement } from "../src/settlement/read-settlement";
import {
  addToManual,
  cancelSettlement,
  closeDueDrafts,
  createManualDraft,
  createRegularDrafts,
  issueManual,
  moveToManual,
  routeLateItems,
} from "../src/settlement/settlements";
import { festivalTicketPaid, seedFestival } from "./fixtures/festival";
import { goodsPaid, refund, seedGoods, sellerFaultAdjustment } from "./fixtures/goods";
import { useDatabase } from "./harness";

// 5단계 지급 운영. 노션 정산 요구사항의 9/1~9/10 타임라인, 보류 + 일부 지급, 사후 회수.

const db = useDatabase();

function unwrap<T>(result: CommandResult<T>): T {
  if (!result.ok) assert.fail(result.reason);
  return result.value;
}

async function send(event: IntakeEvent) {
  return unwrap(await receive(db.pool(), event));
}

const kst = (iso: string) => new Date(`${iso}+09:00`);

// 8월 정기정산 (KST 기간).
const august = {
  periodStart: kst("2026-08-01T00:00:00"),
  periodEnd: kst("2026-09-01T00:00:00"),
  payoutOn: "2026-09-10",
  name: "2026년 8월 정기정산",
  at: kst("2026-09-01T09:00:00"),
};
const september = {
  periodStart: kst("2026-09-01T00:00:00"),
  periodEnd: kst("2026-10-01T00:00:00"),
  payoutOn: "2026-10-12",
  name: "2026년 9월 정기정산",
  at: kst("2026-10-01T09:00:00"),
};

function augustTicket(n: number): PaidEvent {
  return festivalTicketPaid({
    id: `evt-paid-aug-${n}`,
    orderId: `order-aug-${n}`,
    paymentId: `pay-aug-${n}`,
    occurredAt: kst("2026-08-10T12:00:00").toISOString(),
    lines: [
      {
        lineId: `line-aug-${n}`,
        productId: "festival-ticket",
        partnerId: "student-council",
        productKind: "TICKET",
        quantity: 1,
        amount: 33_333,
        sessionId: "festival-aug",
        claimDeadlineAt: kst("2026-08-25T00:00:00").toISOString(),
      },
    ],
  });
}

const fullRefund = (n: number, at: string): IntakeEvent => ({
  id: `evt-refund-aug-${n}`,
  type: "LINE_REFUNDED",
  orderId: `order-aug-${n}`,
  paymentId: `pay-aug-${n}`,
  lineId: `line-aug-${n}`,
  refundId: `refund-aug-${n}`,
  amount: 33_333,
  fault: "BUYER",
  occurredAt: kst(at).toISOString(),
});

async function targetRef(orderId: string): Promise<number> {
  const [rows] = await db
    .pool()
    .query<RowDataPacket[]>("SELECT id FROM share_targets WHERE order_id = ? AND target_type = 'LINE'", [orderId]);
  return Number(rows[0]?.id);
}

/** 티켓 25장 판매 → 8/20 회차 종료 → 발생. 수신자별 한 장 몫을 돌려준다. */
async function sellAugustTickets(count = 25) {
  await db.reset();
  await seedFestival(db.pool());
  let shares: Map<string, number> = new Map();
  for (let n = 1; n <= count; n += 1) {
    const written = unwrap(await receivePaid(db.pool(), augustTicket(n)));
    shares = new Map(written.map((share) => [share.recipientId, share.amount]));
  }
  await send({ id: "evt-session-aug", type: "SESSION_ENDED", sessionId: "festival-aug", occurredAt: kst("2026-08-20T21:00:00").toISOString() });
  await tick(db.pool(), kst("2026-08-21T00:00:00"));
  const council = shares.get("student-council") ?? 0;
  const withheld = 570 + 50;
  return {
    council,
    councilNet: council - withheld,
    artist: shares.get("artist-a") ?? 0,
    broadcaster: shares.get("broadcaster-b") ?? 0,
    platform: shares.get("platform") ?? 0,
  };
}

const transferOf = (view: Awaited<ReturnType<typeof readSettlement>>, recipientId: string) => {
  const transfer = view.transfers.find((t) => t.recipientId === recipientId);
  assert.ok(transfer, `no transfer for ${recipientId}`);
  return transfer;
};

test("notion timeline 9/1-9/10: draft, move 20 to manual, close at 9/9 10:00, hold + partial payout, recovery after payout", async () => {
  const one = await sellAugustTickets(25);
  assert.equal(one.council, 19_333);
  const perTicketTotal = one.councilNet + one.artist + one.broadcaster;

  // 9/1 09:00 — 8월 거래를 집계한 DRAFT. 지급예정일 9/10, 수정 마감 9/9 10:00.
  const [regularId] = await createRegularDrafts(db.pool(), august);
  assert.ok(regularId);
  let regular = await readSettlement(db.pool(), regularId);
  assert.equal(regular.status, "DRAFT");
  assert.equal(regular.editDeadlineAt.toISOString(), kst("2026-09-09T10:00:00").toISOString());
  assert.equal(regular.targets, 25);
  assert.equal(regular.summary.sales, 25 * 33_333);
  assert.equal(regular.summary.fee, 25 * one.platform);
  assert.equal(regular.summary.withholding, 25 * 620);
  assert.equal(regular.summary.total, 25 * perTicketTotal);
  // 같은 기간을 다시 돌려도 새 건을 만들지 않는다.
  assert.deepEqual(await createRegularDrafts(db.pool(), august), [regularId]);

  // 9/3 — 거래 20건을 9월 말 수동정산으로 분리. 미리보기 → 적용.
  const manualId = await createManualDraft(db.pool(), {
    partnerId: "student-council",
    name: "축제 8월분 별도 정산",
    payoutOn: "2026-09-30",
    at: kst("2026-09-03T11:00:00"),
  });
  const refs = await Promise.all(Array.from({ length: 20 }, (_, i) => targetRef(`order-aug-${i + 1}`)));
  const move = { fromId: regularId, toId: manualId, targetRefs: refs, reason: "학생회 요청: 9월 말 일괄 지급", at: kst("2026-09-03T11:00:00") };
  const preview = unwrap(await moveToManual(db.pool(), { ...move, dryRun: true }));
  assert.deepEqual(preview, {
    targets: 20,
    sales: 20 * 33_333,
    fee: 20 * one.platform,
    totalBefore: 25 * perTicketTotal,
    totalAfter: 5 * perTicketTotal,
  });
  assert.equal((await readSettlement(db.pool(), regularId)).targets, 25, "dry run changes nothing");
  assert.deepEqual(unwrap(await moveToManual(db.pool(), move)), preview);
  assert.equal((await readSettlement(db.pool(), regularId)).targets, 5);
  assert.equal((await readSettlement(db.pool(), manualId)).summary.total, 20 * perTicketTotal);
  // 이미 다른 정산 건에 든 거래는 수동정산에 다시 고를 수 없다.
  const other = await createManualDraft(db.pool(), { partnerId: "student-council", name: "중복", payoutOn: "2026-09-30", at: move.at });
  const taken = await addToManual(db.pool(), { settlementId: other, targetRefs: [refs[0] as number], at: move.at });
  assert.equal(taken.ok, false);

  // 9/5 — 마감 전 환불 (21번). DRAFT에 든 발생이라 마감 때 역분개가 따라 들어온다.
  await send(fullRefund(21, "2026-09-05T15:00:00"));

  // 9/9 09:59 — 아직 마감 전. 10:00 — 마감, REQUESTED. 이후 분리는 안 된다.
  assert.deepEqual(await closeDueDrafts(db.pool(), kst("2026-09-09T09:59:59")), []);
  assert.deepEqual(await closeDueDrafts(db.pool(), kst("2026-09-09T10:00:00")), [regularId]);
  const late = await moveToManual(db.pool(), { ...move, targetRefs: [await targetRef("order-aug-22")], at: kst("2026-09-09T10:30:00") });
  assert.deepEqual(late, { ok: false, reason: "not-draft" });

  regular = await readSettlement(db.pool(), regularId);
  assert.equal(regular.status, "REQUESTED");
  assert.equal(regular.targets, 5);
  assert.deepEqual(
    regular.transfers.map((t) => [t.recipientId, t.amount]).sort(),
    [
      ["artist-a", 4 * one.artist],
      ["broadcaster-b", 4 * one.broadcaster],
      ["student-council", 4 * one.councilNet],
    ],
  );

  // 9/10 — 아티스트 지급 건만 보류 (계좌 확인 필요). 다른 수취인은 지급한다. 학생회는 두 번에 나눠 지급.
  const artist = transferOf(regular, "artist-a");
  const council = transferOf(regular, "student-council");
  const broadcaster = transferOf(regular, "broadcaster-b");
  const holdId = unwrap(await placeHold(db.pool(), { scope: "TRANSFER", targetId: artist.id, reason: "수취 계좌 확인 필요", at: kst("2026-09-10T09:00:00") }));
  const paidAt = kst("2026-09-10T14:00:00");
  unwrap(await recordPayout(db.pool(), { transferId: council.id, amount: 40_000, externalRef: "bank-001", paidAt }));
  regular = await readSettlement(db.pool(), regularId);
  assert.equal(regular.status, "ON_HOLD", "a held recipient wins over partial payment");
  assert.equal(regular.paid, 40_000);

  // 같은 증빙 재전송은 한 번만 기록된다.
  assert.equal((await recordPayout(db.pool(), { transferId: council.id, amount: 40_000, externalRef: "bank-001", paidAt })).ok, true);
  unwrap(await recordPayout(db.pool(), { transferId: council.id, amount: 4 * one.councilNet - 40_000, externalRef: "bank-002", paidAt }));
  unwrap(await recordPayout(db.pool(), { transferId: broadcaster.id, amount: 4 * one.broadcaster, externalRef: "bank-003", paidAt }));
  const blocked = await recordPayout(db.pool(), { transferId: artist.id, amount: 1_000, externalRef: "bank-004", paidAt });
  assert.deepEqual(blocked, { ok: false, reason: "on-hold:수취 계좌 확인 필요" });
  const over = await recordPayout(db.pool(), { transferId: council.id, amount: 1, externalRef: "bank-005", paidAt });
  assert.equal(over.ok, false);

  regular = await readSettlement(db.pool(), regularId);
  assert.equal(regular.status, "ON_HOLD");
  assert.equal(transferOf(regular, "student-council").status, "COMPLETED");
  assert.equal(transferOf(regular, "artist-a").status, "ON_HOLD");
  assert.deepEqual(transferOf(regular, "artist-a").holds, ["수취 계좌 확인 필요"]);
  assert.equal(regular.paid, 4 * one.councilNet + 4 * one.broadcaster);
  assert.equal(regular.remaining, 4 * one.artist);
  // 일부라도 지급한 정산 건은 취소할 수 없다.
  assert.deepEqual(await cancelSettlement(db.pool(), { settlementId: regularId, reason: "x", at: paidAt }), {
    ok: false,
    reason: "already-paid",
  });

  unwrap(await releaseHold(db.pool(), holdId, kst("2026-09-11T10:00:00")));
  assert.equal((await readSettlement(db.pool(), regularId)).status, "PARTIALLY_PAID");

  // 9/15 — 지급 뒤 22번 전액 환불. 학생회·송출사는 이미 다 받았으므로 사후 회수, 아티스트는 아직 안 받았으므로 조정액.
  await send(fullRefund(22, "2026-09-15T10:00:00"));
  await routeLateItems(db.pool(), kst("2026-09-15T10:05:00"));
  regular = await readSettlement(db.pool(), regularId);
  assert.deepEqual(
    regular.recoveries.map((r) => [r.recipientId, r.amount, r.reason]).sort(),
    [
      ["broadcaster-b", one.broadcaster, "AFTER_PAYOUT"],
      ["student-council", one.councilNet, "AFTER_PAYOUT"],
    ],
  );
  assert.equal(transferOf(regular, "artist-a").amount, 4 * one.artist, "fixed amount stays");
  assert.equal(transferOf(regular, "artist-a").payable, 3 * one.artist);
  assert.equal(regular.summary.fee, 3 * one.platform, "the platform fee goes back too");
  assert.equal(regular.targets, 5, "the transaction list does not change after the deadline");

  // 회수 전 학생회는 돌려줄 돈이 있다. 회수하면 0.
  assert.equal((await recipientBalance(db.pool(), "student-council")).outstanding, 20 * one.councilNet - one.councilNet);
  const councilRecovery = regular.recoveries.find((r) => r.recipientId === "student-council");
  unwrap(await recordRecoveryCollected(db.pool(), councilRecovery?.id ?? 0, kst("2026-09-16T10:00:00")));

  unwrap(await recordPayout(db.pool(), { transferId: artist.id, amount: 3 * one.artist, externalRef: "bank-006", paidAt: kst("2026-09-16T14:00:00") }));
  regular = await readSettlement(db.pool(), regularId);
  assert.equal(regular.status, "SUCCEEDED");

  // 수동정산은 명세서 발행으로 REQUESTED. 학생회 잔여(outstanding)는 수동정산 20장분뿐이다.
  unwrap(await issueManual(db.pool(), manualId, kst("2026-09-20T10:00:00")));
  const manual = await readSettlement(db.pool(), manualId);
  assert.equal(manual.status, "REQUESTED");
  assert.equal(transferOf(manual, "student-council").amount, 20 * one.councilNet);
  assert.equal((await recipientBalance(db.pool(), "student-council")).outstanding, 20 * one.councilNet);

  assert.deepEqual(await checkInvariants(db.pool()), []);
});

async function goodsWithEarlyDeduction() {
  await db.reset();
  await seedGoods(db.pool());
  // 8/25 결제, 8/28 판매자 귀책 B 전액 취소 + 공제 500 (확정 전). 9/8 A 확정.
  unwrap(await receivePaid(db.pool(), goodsPaid({ occurredAt: kst("2026-08-25T10:00:00").toISOString() })));
  await send(refund("line-b", 4_500, { fault: "SELLER", adjustments: sellerFaultAdjustment, occurredAt: kst("2026-08-28T10:00:00").toISOString() }));
  await send({
    id: "evt-confirm-a",
    type: "PURCHASE_CONFIRMED",
    orderId: "order-goods",
    lineIds: ["line-a"],
    occurredAt: kst("2026-09-08T10:00:00").toISOString(),
  });
  await tick(db.pool(), kst("2026-09-09T00:00:00"));
}

async function runTwoMonths(policy: NegativeBalancePolicy) {
  await goodsWithEarlyDeduction();
  const options = { negativeBalancePolicy: policy };
  const [aug] = await createRegularDrafts(db.pool(), august, options);
  assert.ok(aug);
  assert.equal((await readSettlement(db.pool(), aug)).summary.total, -500);
  await closeDueDrafts(db.pool(), kst("2026-09-09T10:00:00"), options);
  const [sep] = await createRegularDrafts(db.pool(), september, options);
  assert.ok(sep);
  await closeDueDrafts(db.pool(), kst("2026-10-11T10:00:00"), options);
  return { aug: await readSettlement(db.pool(), aug), sep: await readSettlement(db.pool(), sep) };
}

test("negative at the deadline, RECOVER_AFTER (default): no transfer, a recovery opens, next month is not reduced", async () => {
  const { aug, sep } = await runTwoMonths("RECOVER_AFTER");
  assert.deepEqual(aug.transfers, []);
  assert.deepEqual(
    aug.recoveries.map((r) => [r.recipientId, r.amount, r.reason]),
    [["goods-shop", 500, "NEGATIVE_AT_REQUEST"]],
  );
  assert.deepEqual(
    sep.transfers.map((t) => [t.recipientId, t.amount]),
    [["goods-shop", 4_275 + 3_000]],
  );
  assert.equal((await recipientBalance(db.pool(), "goods-shop")).outstanding, 4_275 + 3_000 - 500);
  assert.deepEqual(await checkInvariants(db.pool()), []);
});

test("negative at the deadline, OFFSET_NEXT_PERIOD: the deduction carries into next month (notion 3,775 + fee 3,000)", async () => {
  const { aug, sep } = await runTwoMonths("OFFSET_NEXT_PERIOD");
  assert.deepEqual(aug.transfers, []);
  assert.deepEqual(aug.recoveries, []);
  assert.deepEqual(
    sep.transfers.map((t) => [t.recipientId, t.amount]),
    [["goods-shop", 3_775 + 3_000]],
  );
  assert.equal(sep.summary.adjustments, -500);
  assert.deepEqual(await checkInvariants(db.pool()), []);
});

test("canceling before any payout releases the transactions so the period can be drafted again", async () => {
  const one = await sellAugustTickets(3);
  const [first] = await createRegularDrafts(db.pool(), august);
  assert.ok(first);
  await closeDueDrafts(db.pool(), kst("2026-09-09T10:00:00"));
  unwrap(await cancelSettlement(db.pool(), { settlementId: first, reason: "수수료 오류, 재생성", at: kst("2026-09-09T11:00:00") }));
  assert.equal((await readSettlement(db.pool(), first)).status, "CANCELED");
  assert.equal((await readSettlement(db.pool(), first)).targets, 0);

  const [second] = await createRegularDrafts(db.pool(), { ...august, at: kst("2026-09-09T11:05:00") });
  assert.ok(second && second !== first);
  assert.equal((await readSettlement(db.pool(), second)).summary.total, 3 * (one.councilNet + one.artist + one.broadcaster));
  assert.deepEqual(await checkInvariants(db.pool()), []);
});

test("a held transaction stays out of the draft; payout blocks and a failed transfer stop only the payout", async () => {
  await sellAugustTickets(3);
  const heldRef = await targetRef("order-aug-3");
  unwrap(await placeHold(db.pool(), { scope: "TARGET", targetId: heldRef, reason: "가품 신고 접수", at: kst("2026-08-31T10:00:00") }));
  const [id] = await createRegularDrafts(db.pool(), august);
  assert.ok(id);
  assert.equal((await readSettlement(db.pool(), id)).targets, 2);
  await closeDueDrafts(db.pool(), kst("2026-09-09T10:00:00"));

  // 예금주 불일치(seller-type 지급 차단): 지급 건은 보류, 금액은 그대로.
  await changePayoutProfile(db.pool(), "artist-a", { accountHolderMatches: false });
  let view = await readSettlement(db.pool(), id);
  assert.equal(transferOf(view, "artist-a").status, "ON_HOLD");
  assert.deepEqual(transferOf(view, "artist-a").holds, ["account-holder-mismatch"]);
  assert.equal(view.status, "ON_HOLD");

  // 송금 실패: 실패 기록을 남기고 수신자를 정산중지.
  const broadcaster = transferOf(view, "broadcaster-b");
  unwrap(
    await recordPayout(db.pool(), {
      transferId: broadcaster.id,
      amount: broadcaster.amount,
      externalRef: "bank-fail-1",
      paidAt: kst("2026-09-10T14:00:00"),
      result: "FAILED",
    }),
  );
  view = await readSettlement(db.pool(), id);
  assert.deepEqual(transferOf(view, "broadcaster-b").holds, ["payout-failed:bank-fail-1"]);
  assert.equal(transferOf(view, "broadcaster-b").paid, 0);

  // 보류된 거래는 풀리면 다음 정산이 가져간다.
  const [hold] = (await db.pool().query<RowDataPacket[]>("SELECT id FROM holds WHERE scope = 'TARGET'"))[0];
  unwrap(await releaseHold(db.pool(), Number(hold?.id), kst("2026-09-20T10:00:00")));
  const [next] = await createRegularDrafts(db.pool(), september);
  assert.ok(next);
  assert.equal((await readSettlement(db.pool(), next)).targets, 1);
  assert.deepEqual(await checkInvariants(db.pool()), []);
});
