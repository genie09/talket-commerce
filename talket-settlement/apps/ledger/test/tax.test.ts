import assert from "node:assert/strict";
import { test } from "node:test";
import { withholdingOf, type IntakeEvent, type PaidEvent } from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import { tick } from "../src/accrual/tick";
import { receive } from "../src/intake/receive";
import { receivePaid } from "../src/intake/receive-paid";
import { readSharesOfPayment } from "../src/intake/shares";
import { checkInvariants } from "../src/invariants";
import { recipientBalance } from "../src/ledger/balance";
import { changePartnerTax } from "../src/partners/partner-store";
import type { CommandResult } from "../src/result";
import { festivalTicketPaid, seedFestival } from "./fixtures/festival";
import { useDatabase } from "./harness";

// 4단계 세금. 세율 숫자는 원천징수 3.3% 말고는 픽스처다. 테스트는 행이 공급별로 나뉘는지를 본다.

const db = useDatabase();

function unwrap<T>(result: CommandResult<T>): T {
  if (!result.ok) assert.fail(result.reason);
  return result.value;
}

async function send(event: IntakeEvent) {
  return unwrap(await receive(db.pool(), event));
}

async function pay(event: PaidEvent) {
  return unwrap(await receivePaid(db.pool(), event));
}

const sessionEnded = (id = "evt-session-end"): IntakeEvent => ({
  id,
  type: "SESSION_ENDED",
  sessionId: "festival-day1",
  occurredAt: "2026-09-20T12:00:00.000Z",
});

async function withholdingRows(recipientId?: string) {
  const [rows] = await db.pool().query<RowDataPacket[]>(
    `SELECT w.recipient_id, w.base_amount, w.income_tax, w.local_tax, w.rate_bps, w.reversal_id, s.payment_id
       FROM withholdings w JOIN accruals a ON a.id = w.accrual_id JOIN shares s ON s.id = a.share_id
      ${recipientId ? "WHERE w.recipient_id = ?" : ""} ORDER BY w.id`,
    recipientId ? [recipientId] : [],
  );
  return rows.map((row) => ({
    recipientId: String(row.recipient_id),
    paymentId: String(row.payment_id),
    baseAmount: Number(row.base_amount),
    incomeTax: Number(row.income_tax),
    localTax: Number(row.local_tax),
    rateBps: Number(row.rate_bps),
    reversal: row.reversal_id !== null,
  }));
}

test("each share row freezes its own supply, tax and document", async () => {
  await db.reset();
  await seedFestival(db.pool());
  const shares = await pay(festivalTicketPaid());
  const byRole = new Map(shares.map((share) => [share.role, share]));

  // 학생회(미등록): 부가세 없이 원천징수 대상.
  const council = byRole.get("organizer");
  assert.equal(council?.taxDocument, "WITHHOLDING");
  assert.equal(council?.vatAmount, 0);
  assert.equal(council?.supplyAmount, council?.amount);
  // 아티스트·송출사(일반과세): 세금계산서, 포함가를 공급가액과 세액으로.
  for (const role of ["artist", "broadcaster"]) {
    const share = byRole.get(role);
    assert.equal(share?.taxDocument, "TAX_INVOICE");
    assert.ok((share?.vatAmount ?? 0) > 0);
  }
  // 플랫폼 수수료: 수신자가 미등록이어도 수수료 세액은 플랫폼 행에 남는다.
  const platform = byRole.get("platform");
  assert.equal(platform?.taxDocument, "TAX_INVOICE");
  assert.ok((platform?.vatAmount ?? 0) > 0);

  for (const share of shares) assert.equal(share.supplyAmount + share.vatAmount, share.amount);
  assert.deepEqual(await checkInvariants(db.pool()), []);
});

test("paying the student council adds a separate withholding row and leaves every share whole", async () => {
  await db.reset();
  await seedFestival(db.pool());
  const shares = await pay(festivalTicketPaid());
  await send(sessionEnded());
  await tick(db.pool(), new Date("2026-09-21T00:00:00Z"));

  // 발생은 몫 그대로다. 원천징수를 몫 비율 안에서 빼지 않는다.
  const [accruals] = await db.pool().query<RowDataPacket[]>(
    "SELECT a.recipient_id, a.amount FROM accruals a JOIN shares s ON s.id = a.share_id ORDER BY s.id",
  );
  assert.deepEqual(
    accruals.map((row) => [row.recipient_id, Number(row.amount)]),
    shares.map((share) => [share.recipientId, share.amount]),
  );

  // 원천징수 행은 학생회 발생에만, 한 행. 세율이 행에 복사된다.
  const council = shares.find((share) => share.recipientId === "student-council");
  assert.ok(council);
  const expected = withholdingOf(council.amount);
  assert.deepEqual(await withholdingRows(), [
    {
      recipientId: "student-council",
      paymentId: "pay-1",
      baseAmount: council.amount,
      incomeTax: expected.incomeTax,
      localTax: expected.localTax,
      rateBps: 330,
      reversal: false,
    },
  ]);

  // 잔액은 몫 그대로, 지급할 금액에서만 원천징수를 뺀다.
  const balance = await recipientBalance(db.pool(), "student-council");
  assert.equal(balance.balance, council.amount);
  assert.equal(balance.withheld, expected.incomeTax + expected.localTax);
  assert.equal(balance.payable, council.amount - expected.incomeTax - expected.localTax);
  for (const other of ["artist-a", "broadcaster-b", "platform"]) {
    const otherBalance = await recipientBalance(db.pool(), other);
    assert.equal(otherBalance.withheld, 0);
    assert.equal(otherBalance.payable, otherBalance.balance);
  }
  assert.deepEqual(await checkInvariants(db.pool()), []);
});

test("a refund after accrual reverses the withholding by the difference", async () => {
  await db.reset();
  await seedFestival(db.pool());
  await pay(festivalTicketPaid());
  await send(sessionEnded());
  await tick(db.pool(), new Date("2026-09-21T00:00:00Z"));

  for (const [index, amount] of [10_000, 7_000].entries()) {
    await send({
      id: `evt-refund-${index}`,
      type: "LINE_REFUNDED",
      orderId: "order-1",
      paymentId: "pay-1",
      lineId: "line-1",
      refundId: `refund-${index}`,
      amount,
      fault: "BUYER",
      occurredAt: `2026-09-2${2 + index}T00:00:00.000Z`,
    });
  }

  const rows = await withholdingRows("student-council");
  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows.map((row) => row.reversal),
    [false, true, true],
  );
  assert.ok(rows.slice(1).every((row) => row.baseAmount < 0 && row.incomeTax <= 0 && row.localTax <= 0));

  // 합은 언제나 남은 발생액에 대한 원천징수액이다.
  const balance = await recipientBalance(db.pool(), "student-council");
  const due = withholdingOf(balance.balance);
  assert.equal(
    rows.reduce((sum, row) => sum + row.baseAmount, 0),
    balance.balance,
  );
  assert.equal(balance.withheld, due.incomeTax + due.localTax);
  assert.deepEqual(await checkInvariants(db.pool()), []);
});

test("a later change of the NTS type affects only the next sale", async () => {
  await db.reset();
  await seedFestival(db.pool());
  const firstSale = await pay(festivalTicketPaid());

  // 학생회가 판매 뒤에 사업자 등록을 했다 (일반과세).
  await changePartnerTax(db.pool(), "student-council", {
    sellerLegalCategory: "BUSINESS_SELLER",
    sellerEntityType: "INDIVIDUAL",
    businessRegistrationType: "SOLE_PROPRIETOR",
    vatTaxType: "TAXABLE_GENERAL",
  });
  const secondSale = await pay(
    festivalTicketPaid({
      id: "evt-paid-2",
      orderId: "order-2",
      paymentId: "pay-2",
      occurredAt: "2026-09-02T10:00:00.000Z",
    }),
  );

  // 과거 몫 행은 다시 읽어도 판매 때 값 그대로다.
  assert.deepEqual(await readSharesOfPayment(db.pool(), "pay-1"), firstSale);
  const before = firstSale.find((share) => share.recipientId === "student-council");
  const after = secondSale.find((share) => share.recipientId === "student-council");
  assert.equal(before?.vatTaxType, "NO_REGISTRATION");
  assert.equal(before?.taxDocument, "WITHHOLDING");
  assert.equal(after?.vatTaxType, "TAXABLE_GENERAL");
  // 학생회는 이 줄의 카탈로그 주인(구매자 공급자)이다. 등록 뒤에는 따로 문서를 끊지 않고 구매자 공급이 그 문서다.
  assert.equal(after?.taxDocument, "BUYER_SUPPLY");
  assert.equal(after?.supplyRole, "BUYER_SUPPLIER");
  assert.ok((after?.vatAmount ?? 0) > 0);

  // 발생은 유형 변경 뒤에 일어나도 판매 때 문서를 따른다. 원천징수는 첫 판매에만.
  await send(sessionEnded());
  await tick(db.pool(), new Date("2026-09-21T00:00:00Z"));
  const rows = await withholdingRows();
  assert.deepEqual(
    rows.map((row) => [row.recipientId, row.paymentId]),
    [["student-council", "pay-1"]],
  );
  assert.deepEqual(await readSharesOfPayment(db.pool(), "pay-1"), firstSale);
  assert.deepEqual(await checkInvariants(db.pool()), []);
});
