import assert from "node:assert/strict";
import { test } from "node:test";
import { PRODUCT_PARTNER, type IntakeEvent, type PaidEvent, type PaidLine } from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import { tick } from "../src/accrual/tick";
import { receive } from "../src/intake/receive";
import { receivePaid } from "../src/intake/receive-paid";
import { readSharesOfPayment } from "../src/intake/shares";
import { checkInvariants } from "../src/invariants";
import { recipientBalance } from "../src/ledger/balance";
import { createContract, createPartner } from "../src/partners/partner-store";
import type { CommandResult } from "../src/result";
import { createRuleBundle } from "../src/rules/rule-store";
import { recordPayout, recordRecoveryCollected } from "../src/settlement/payouts";
import { readSettlement } from "../src/settlement/read-settlement";
import { closeDueDrafts, createRegularDrafts, routeLateItems } from "../src/settlement/settlements";
import { ruleStart, seedFestival } from "./fixtures/festival";
import { useDatabase } from "./harness";

// 7단계 시나리오. 각 시나리오는 결제부터 지급(또는 회수)까지 흐르고, 끝에 불변 조건과 돈 보존을 본다.
// 돈 보존: 받은 돈 − 환불 = 수신자 잔액 합 + 아직 발생 안 한 몫. 수신자 몫 = 지급 + 원천징수 + 남은 지급액.

const db = useDatabase();
const kst = (iso: string) => new Date(`${iso}+09:00`);
const at = (iso: string) => kst(iso).toISOString();

function unwrap<T>(result: CommandResult<T>): T {
  if (!result.ok) assert.fail(result.reason);
  return result.value;
}

async function send(event: IntakeEvent) {
  return unwrap(await receive(db.pool(), event));
}

const paid = (n: string, occurredAt: string, lines: PaidLine[], overrides: Partial<PaidEvent> = {}): PaidEvent => ({
  id: `evt-paid-${n}`,
  type: "PAID",
  orderId: `order-${n}`,
  paymentId: `pay-${n}`,
  occurredAt: at(occurredAt),
  currency: "KRW",
  lines,
  ...overrides,
});

async function sum(sql: string, args: unknown[] = []): Promise<number> {
  const [rows] = await db.pool().query<RowDataPacket[]>(sql, args);
  return Number(rows[0]?.n ?? 0);
}

/** 원장 전체의 돈 보존. 받은 돈 − 환불 = 발생 잔액 합 + 아직 발생 안 한 남은 몫. */
async function assertMoneyConserved(): Promise<void> {
  const collected = await sum("SELECT COALESCE(SUM(base_amount), 0) AS n FROM share_targets");
  const reduced = await sum("SELECT COALESCE(SUM(amount), 0) AS n FROM share_reductions");
  const reversed = await sum("SELECT COALESCE(SUM(amount), 0) AS n FROM reversals");
  const accrued = await sum("SELECT COALESCE(SUM(amount), 0) AS n FROM accruals");
  const adjusted = await sum("SELECT COALESCE(SUM(amount), 0) AS n FROM adjustments");
  const unaccrued = await sum(
    `SELECT COALESCE(SUM(s.amount), 0) - COALESCE((SELECT SUM(r.amount) FROM share_reductions r JOIN shares x ON x.id = r.share_id
        WHERE NOT EXISTS (SELECT 1 FROM accruals a WHERE a.share_id = x.id)), 0) AS n
       FROM shares s WHERE NOT EXISTS (SELECT 1 FROM accruals a WHERE a.share_id = s.id)`,
  );
  assert.equal(adjusted, 0, "adjustments move money between recipients and add up to zero");
  // 받은 돈 − 발생 전 환불 = 발생 + 아직 발생 안 한 몫. 발생 뒤 환불(역분개)은 양쪽에서 같이 빠진다.
  assert.equal(collected - reduced - reversed, accrued - reversed + unaccrued, "money in = balances + not yet accrued");
  assert.deepEqual(await checkInvariants(db.pool()), []);
}

const transferOf = (view: Awaited<ReturnType<typeof readSettlement>>, recipientId: string) => {
  const transfer = view.transfers.find((t) => t.recipientId === recipientId);
  assert.ok(transfer, `no transfer for ${recipientId}`);
  return transfer;
};

async function payAll(settlementId: number, paidAt: Date, prefix: string): Promise<void> {
  const view = await readSettlement(db.pool(), settlementId);
  for (const transfer of view.transfers) {
    unwrap(await recordPayout(db.pool(), { transferId: transfer.id, amount: transfer.payable, externalRef: `${prefix}-${transfer.recipientId}`, paidAt }));
  }
}

async function targetRow(paymentId: string, targetId: string): Promise<RowDataPacket> {
  const [rows] = await db
    .pool()
    .query<RowDataPacket[]>("SELECT * FROM share_targets WHERE payment_id = ? AND target_id = ?", [paymentId, targetId]);
  assert.ok(rows[0], `no target ${paymentId}/${targetId}`);
  return rows[0];
}

const month = (y: number, m: number, payoutOn: string) => ({
  periodStart: kst(`${y}-${String(m).padStart(2, "0")}-01T00:00:00`),
  periodEnd: m === 12 ? kst(`${y + 1}-01-01T00:00:00`) : kst(`${y}-${String(m + 1).padStart(2, "0")}-01T00:00:00`),
  payoutOn,
  name: `${y}년 ${m}월 정기정산`,
  at: m === 12 ? kst(`${y + 1}-01-01T09:00:00`) : kst(`${y}-${String(m + 1).padStart(2, "0")}-01T09:00:00`),
});

const ticketLine = (n: number | string, sessionId: string, claimDeadline: string): PaidLine => ({
  lineId: `line-${n}`,
  productId: "festival-ticket",
  partnerId: "student-council",
  productKind: "TICKET",
  quantity: 1,
  amount: 33_333,
  sessionId,
  claimDeadlineAt: at(claimDeadline),
});

// ─── 1. 대학 축제 티켓 ────────────────────────────────────────────────────────────

test("scenario 1 festival ticket: sell, refund one, session ends, accrue + withhold, monthly settlement, pay in full", async () => {
  await db.reset();
  await seedFestival(db.pool());
  for (let n = 1; n <= 10; n += 1) {
    unwrap(await receivePaid(db.pool(), paid(`f${n}`, "2026-09-05T12:00:00", [ticketLine(n, "festival-0920", "2026-09-30T00:00:00")])));
  }
  // 공연 전 1장 전액 환불: 발생 전이라 몫이 줄 뿐 원천징수·역분개가 없다.
  await send({
    id: "evt-refund-f3",
    type: "LINE_REFUNDED",
    orderId: "order-f3",
    paymentId: "pay-f3",
    lineId: "line-3",
    refundId: "refund-f3",
    amount: 33_333,
    fault: "BUYER",
    occurredAt: at("2026-09-10T10:00:00"),
  });
  await send({ id: "evt-session-0920", type: "SESSION_ENDED", sessionId: "festival-0920", occurredAt: at("2026-09-20T22:00:00") });
  await tick(db.pool(), kst("2026-09-21T00:00:00"));

  const [id] = await createRegularDrafts(db.pool(), month(2026, 9, "2026-10-12"));
  assert.ok(id);
  await closeDueDrafts(db.pool(), kst("2026-10-11T10:00:00"));
  let view = await readSettlement(db.pool(), id);
  // 장당 학생회 19,333 (원천징수 570 + 50), 아티스트 10,000, 송출사 1,500, 플랫폼 2,500.
  assert.equal(view.targets, 9);
  assert.equal(view.summary.sales, 9 * 33_333);
  assert.equal(view.summary.fee, 9 * 2_500);
  assert.equal(view.summary.withholding, 9 * 620);
  assert.deepEqual(
    view.transfers.map((t) => [t.recipientId, t.payable]).sort(),
    [
      ["artist-a", 9 * 10_000],
      ["broadcaster-b", 9 * 1_500],
      ["student-council", 9 * (19_333 - 620)],
    ],
  );
  await payAll(id, kst("2026-10-12T14:00:00"), "f-bank");
  view = await readSettlement(db.pool(), id);
  assert.equal(view.status, "SUCCEEDED");

  // 학생회 몫 = 지급 + 원천징수. 돈은 플랫폼 수수료까지 합쳐 받은 돈 − 환불과 같다.
  const council = await recipientBalance(db.pool(), "student-council");
  assert.equal(council.balance, council.paid + council.withheld);
  assert.equal(council.outstanding, 0);
  const platform = await recipientBalance(db.pool(), "platform");
  assert.equal(view.paid + council.withheld + platform.balance, 9 * 33_333);
  await assertMoneyConserved();
});

// ─── 2. 굿즈 직판매 ──────────────────────────────────────────────────────────────

async function seedDirectPurchase(): Promise<void> {
  await db.reset();
  await createPartner(db.pool(), {
    id: "maker-c",
    name: "굿즈 제조사 C",
    sellerLegalCategory: "BUSINESS_SELLER",
    sellerEntityType: "CORPORATION",
    businessRegistrationType: "CORPORATION",
    vatTaxType: "TAXABLE_GENERAL",
    registrationMiddleDigits: "81",
  });
  await createContract(db.pool(), {
    partnerId: "maker-c",
    version: 1,
    tradeModel: "DIRECT_PURCHASE",
    settlementMethod: "REGULAR",
    settlementCycle: "MONTHLY",
    effectiveFrom: ruleStart,
  });
  // 직매입: 공급자는 개당 매입가 6,600원(부가세 포함)을 받고, 나머지가 플랫폼 매출이다.
  unwrap(
    await createRuleBundle(db.pool(), {
      name: "직매입 매입가",
      position: 10,
      conditions: { partnerIds: ["maker-c"] },
      effectiveFrom: ruleStart,
      recipients: [
        { recipientRef: PRODUCT_PARTNER, role: "supplier", kind: "FIXED", fixedAmount: 6_600, position: 1 },
        { recipientRef: "platform", role: "platform", kind: "REMAINDER", position: 2 },
      ],
    }),
  );
}

test("scenario 2 direct-purchase goods: the platform is the buyer's supplier, the maker gets its purchase price", async () => {
  await seedDirectPurchase();
  const line: PaidLine = { lineId: "line-g", productId: "towel", partnerId: "maker-c", productKind: "SHIPPED_GOODS", quantity: 3, amount: 36_000 };
  const shares = unwrap(await receivePaid(db.pool(), paid("dp1", "2026-09-02T10:00:00", [line])));
  const byRecipient = new Map(shares.map((s) => [s.recipientId, s]));

  // 구매자에게는 플랫폼이 판다. 플랫폼 행이 구매자 공급이고, 제조사 행은 플랫폼이 받을 매입 세금계산서다.
  assert.deepEqual(
    [byRecipient.get("platform")?.amount, byRecipient.get("platform")?.supplyRole, byRecipient.get("platform")?.taxDocument],
    [36_000 - 3 * 6_600, "BUYER_SUPPLIER", "BUYER_SUPPLY"],
  );
  assert.deepEqual(
    [byRecipient.get("maker-c")?.amount, byRecipient.get("maker-c")?.supplyRole, byRecipient.get("maker-c")?.taxDocument],
    [19_800, "RECIPIENT_PAYMENT", "TAX_INVOICE"],
  );
  assert.deepEqual([byRecipient.get("maker-c")?.supplyAmount, byRecipient.get("maker-c")?.vatAmount], [18_000, 1_800]);
  const target = await targetRow("pay-dp1", "line-g");
  assert.deepEqual(
    [target.trade_model, target.buyer_supplier_id, Number(target.buyer_supply_amount), Number(target.buyer_vat_amount), target.buyer_document],
    ["DIRECT_PURCHASE", "platform", 32_727, 3_273, "PG_RECEIPT"],
  );

  await send({ id: "evt-confirm-dp1", type: "PURCHASE_CONFIRMED", orderId: "order-dp1", lineIds: ["line-g"], occurredAt: at("2026-09-09T10:00:00") });
  await tick(db.pool(), kst("2026-09-10T00:00:00"));
  const [id] = await createRegularDrafts(db.pool(), month(2026, 9, "2026-10-12"));
  assert.ok(id);
  await closeDueDrafts(db.pool(), kst("2026-10-11T10:00:00"));
  const view = await readSettlement(db.pool(), id);
  assert.deepEqual(
    view.transfers.map((t) => [t.recipientId, t.payable]),
    [["maker-c", 19_800]],
  );
  await payAll(id, kst("2026-10-12T14:00:00"), "dp-bank");
  assert.equal((await readSettlement(db.pool(), id)).status, "SUCCEEDED");
  await assertMoneyConserved();
});

// ─── 3. 여행 패키지 ──────────────────────────────────────────────────────────────

async function seedTravel(): Promise<void> {
  await db.reset();
  await seedFestival(db.pool());
  await createPartner(db.pool(), {
    id: "travel-agency",
    name: "여행사 T",
    sellerLegalCategory: "BUSINESS_SELLER",
    sellerEntityType: "CORPORATION",
    businessRegistrationType: "CORPORATION",
    vatTaxType: "TAXABLE_GENERAL",
    registrationMiddleDigits: "81",
  });
  await createContract(db.pool(), {
    partnerId: "travel-agency",
    version: 1,
    tradeModel: "BROKERAGE",
    settlementMethod: "REGULAR",
    settlementCycle: "MONTHLY",
    effectiveFrom: ruleStart,
  });
}

const travelLine = (amount: number): PaidLine => ({
  lineId: "line-trip",
  productId: "jeju-3d",
  partnerId: "travel-agency",
  productKind: "TRAVEL",
  quantity: 1,
  amount,
  taxCategory: "TAX_FREE",
  departureAt: at("2026-10-15T08:00:00"),
});
const goodsLine: PaidLine = { lineId: "line-cap", productId: "cap", partnerId: "goods-shop", productKind: "SHIPPED_GOODS", quantity: 1, amount: 20_000 };

test("scenario 3 travel: a deposit then the balance as a second payment of the same line, both accrue at departure", async () => {
  await seedTravel();
  unwrap(await receivePaid(db.pool(), paid("trip1", "2026-09-01T10:00:00", [travelLine(100_000), goodsLine])));
  // 잔금은 같은 줄의 다음 결제다. 첫 결제 없는 주문의 잔금은 받지 않는다.
  const orphan = await receivePaid(db.pool(), { ...paid("trip-x", "2026-09-20T10:00:00", [travelLine(400_000)]), type: "PAYMENT_CAPTURED" });
  assert.deepEqual(orphan, { ok: false, reason: "order-not-paid" });
  unwrap(
    await receivePaid(db.pool(), {
      ...paid("trip1", "2026-09-30T10:00:00", [travelLine(400_000)]),
      id: "evt-captured-trip1",
      type: "PAYMENT_CAPTURED",
      paymentId: "pay-trip1-balance",
    }),
  );
  // 면세 여행: 구매자 공급은 면세라 부가세가 없다. 플랫폼 수수료는 과세.
  const balanceShares = await readSharesOfPayment(db.pool(), "pay-trip1-balance");
  const agency = balanceShares.find((s) => s.recipientId === "travel-agency");
  assert.deepEqual([agency?.amount, agency?.vatAmount, agency?.taxDocument], [360_000, 0, "BUYER_SUPPLY"]);
  assert.ok((balanceShares.find((s) => s.recipientId === "platform")?.vatAmount ?? 0) > 0);

  await send({ id: "evt-confirm-cap", type: "PURCHASE_CONFIRMED", orderId: "order-trip1", lineIds: ["line-cap"], occurredAt: at("2026-09-08T10:00:00") });
  await tick(db.pool(), kst("2026-10-14T00:00:00"));
  assert.equal((await recipientBalance(db.pool(), "travel-agency")).accrued, 0, "nothing accrues before departure");
  await tick(db.pool(), kst("2026-10-15T09:00:00"));
  assert.equal((await recipientBalance(db.pool(), "travel-agency")).accrued, 90_000 + 360_000);

  await createRegularDrafts(db.pool(), month(2026, 9, "2026-10-12"));
  const ids = await createRegularDrafts(db.pool(), month(2026, 10, "2026-11-10"));
  const views = await Promise.all(ids.map((id) => readSettlement(db.pool(), id)));
  const travel = views.find((v) => v.partnerId === "travel-agency");
  assert.equal(travel?.summary.sales, 500_000, "deposit and balance land in the departure month");
  await assertMoneyConserved();
});

test("scenario 3 travel below the minimum headcount: the deposit is refunded in full, the balance never comes, goods are untouched", async () => {
  await seedTravel();
  unwrap(await receivePaid(db.pool(), paid("trip2", "2026-09-01T10:00:00", [travelLine(100_000), goodsLine])));
  await send({
    id: "evt-refund-trip2",
    type: "LINE_REFUNDED",
    orderId: "order-trip2",
    paymentId: "pay-trip2",
    lineId: "line-trip",
    refundId: "refund-trip2",
    amount: 100_000,
    fault: "SELLER",
    occurredAt: at("2026-10-01T10:00:00"),
  });
  await send({ id: "evt-confirm-cap2", type: "PURCHASE_CONFIRMED", orderId: "order-trip2", lineIds: ["line-cap"], occurredAt: at("2026-09-08T10:00:00") });
  await tick(db.pool(), kst("2026-10-16T00:00:00"));
  const agency = await recipientBalance(db.pool(), "travel-agency");
  assert.deepEqual([agency.accrued, agency.reversed, agency.outstanding], [0, 0, 0]);
  assert.equal((await recipientBalance(db.pool(), "goods-shop")).accrued, 18_000, "the goods line of the same order still accrues");
  await assertMoneyConserved();
});

// ─── 4. 멤버십 구독 갱신 ─────────────────────────────────────────────────────────

test("scenario 4 membership: each renewal is a new payment frozen with the rules of its own time", async () => {
  await db.reset();
  await seedFestival(db.pool());
  const line = (period: string, end: string): PaidLine => ({
    lineId: "line-member",
    productId: "fan-membership",
    partnerId: "artist-a",
    productKind: "MEMBERSHIP",
    quantity: 1,
    amount: 9_900,
    sessionId: `member-${period}`,
    claimDeadlineAt: at(end),
  });
  unwrap(await receivePaid(db.pool(), paid("m1", "2026-09-01T00:10:00", [line("2026-09", "2026-10-01T00:00:00")])));
  // 10월부터 멤버십 수수료를 20%로 올린다. 이미 얼린 9월 결제는 바뀌지 않는다.
  unwrap(
    await createRuleBundle(db.pool(), {
      name: "멤버십 20%",
      position: 5,
      conditions: { productKinds: ["MEMBERSHIP"] },
      effectiveFrom: kst("2026-10-01T00:00:00"),
      recipients: [
        { recipientRef: PRODUCT_PARTNER, role: "seller", kind: "REMAINDER", position: 1 },
        { recipientRef: "platform", role: "platform", kind: "RATE", rateBps: 2_000, position: 2 },
      ],
    }),
  );
  for (const [n, period, end, paidAt] of [
    ["2", "2026-10", "2026-11-01T00:00:00", "2026-10-01T00:10:00"],
    ["3", "2026-11", "2026-12-01T00:00:00", "2026-11-01T00:10:00"],
  ] as const) {
    unwrap(
      await receivePaid(db.pool(), {
        ...paid("m1", paidAt, [line(period, end)]),
        id: `evt-renew-m${n}`,
        type: "PAYMENT_CAPTURED",
        paymentId: `pay-m${n}`,
      }),
    );
  }
  const platformOf = async (paymentId: string) =>
    (await readSharesOfPayment(db.pool(), paymentId)).find((s) => s.recipientId === "platform")?.amount;
  assert.equal(await platformOf("pay-m1"), 990);
  assert.equal(await platformOf("pay-m2"), 1_980);
  assert.equal(await platformOf("pay-m3"), 1_980);

  // 회차(구독 기간)마다 따로 발생한다. 11/15에는 9·10월분만.
  await tick(db.pool(), kst("2026-11-15T00:00:00"));
  assert.equal((await recipientBalance(db.pool(), "artist-a")).accrued, 8_910 + 7_920);
  const [sep] = await createRegularDrafts(db.pool(), month(2026, 9, "2026-10-12"));
  const [oct] = await createRegularDrafts(db.pool(), month(2026, 10, "2026-11-10"));
  // 기간 끝(클레임 마감)에 발생하므로 9월분은 10/1, 10월분은 11/1. 9월 정산은 비고, 10월 정산은 9월분 한 건.
  assert.equal(sep, undefined, "the september period accrues on 10/1, nothing in september");
  assert.ok(oct);
  const october = await readSettlement(db.pool(), oct);
  assert.equal(october.summary.sales, 9_900);
  assert.equal(october.summary.fee, 990, "the september payment keeps its 10% fee in the october settlement");
  const [nov] = await createRegularDrafts(db.pool(), month(2026, 11, "2026-12-10"));
  assert.ok(nov);
  assert.equal((await readSettlement(db.pool(), nov)).summary.fee, 1_980);
  await assertMoneyConserved();
});

// ─── 5. 축제 부스 ────────────────────────────────────────────────────────────────

async function seedBooth(): Promise<void> {
  await db.reset();
  await seedFestival(db.pool());
  await createPartner(db.pool(), {
    id: "festival-agency",
    name: "축제 대행사",
    sellerLegalCategory: "BUSINESS_SELLER",
    sellerEntityType: "CORPORATION",
    businessRegistrationType: "CORPORATION",
    vatTaxType: "TAXABLE_GENERAL",
    registrationMiddleDigits: "81",
  });
  await createContract(db.pool(), {
    partnerId: "festival-agency",
    version: 1,
    tradeModel: "BROKERAGE",
    settlementMethod: "REGULAR",
    settlementCycle: "MONTHLY",
    effectiveFrom: ruleStart,
  });
}

// 부스 자리는 상품군이 따로 없어 축제 회차에 묶인 티켓으로 둔다 (회차 종료에 발생).
const boothLine = (partnerId: string): PaidLine => ({
  lineId: "line-booth",
  productId: `booth-${partnerId}`,
  partnerId,
  productKind: "TICKET",
  quantity: 1,
  amount: 330_000,
  sessionId: "festival-0920",
  claimDeadlineAt: at("2026-09-30T00:00:00"),
});
const vendor = { businessNumber: "123-45-67890", name: "푸드트럭 D" };

test("scenario 5 festival booth: a business buyer gets a tax invoice from a registered organizer, and a warning from an unregistered one", async () => {
  await seedBooth();
  unwrap(await receivePaid(db.pool(), paid("b1", "2026-09-01T10:00:00", [boothLine("festival-agency")], { buyerBusiness: vendor })));
  const registered = await targetRow("pay-b1", "line-booth");
  assert.deepEqual(
    [registered.buyer_supplier_id, Number(registered.buyer_supply_amount), Number(registered.buyer_vat_amount), registered.buyer_document],
    ["festival-agency", 300_000, 30_000, "TAX_INVOICE"],
  );
  assert.deepEqual([registered.buyer_business_number, registered.buyer_warning], ["123-45-67890", null]);

  // 학생회(미등록)가 주최면 부가세가 없고 세금계산서를 끊을 수 없다. 결제는 받되 경고로 남긴다.
  unwrap(await receivePaid(db.pool(), paid("b2", "2026-09-01T11:00:00", [boothLine("student-council")], { buyerBusiness: vendor })));
  const unregistered = await targetRow("pay-b2", "line-booth");
  assert.deepEqual(
    [Number(unregistered.buyer_vat_amount), unregistered.buyer_document, unregistered.buyer_warning],
    [0, "NONE", "supplier-cannot-issue-tax-invoice"],
  );
  // 개인 구매자는 PG 영수증.
  unwrap(await receivePaid(db.pool(), paid("b3", "2026-09-01T12:00:00", [boothLine("festival-agency")])));
  assert.equal((await targetRow("pay-b3", "line-booth")).buyer_document, "PG_RECEIPT");

  await send({ id: "evt-session-0920", type: "SESSION_ENDED", sessionId: "festival-0920", occurredAt: at("2026-09-20T22:00:00") });
  await tick(db.pool(), kst("2026-09-21T00:00:00"));
  const ids = await createRegularDrafts(db.pool(), month(2026, 9, "2026-10-12"));
  assert.equal(ids.length, 2);
  await assertMoneyConserved();
});

// ─── 6. 후원·슈퍼챗 ──────────────────────────────────────────────────────────────

test("scenario 6 donation: no fulfilment, accrues at the claim deadline if there is one, else at payment", async () => {
  await db.reset();
  await seedFestival(db.pool());
  const donation = (lineId: string, amount: number, claimDeadlineAt?: string): PaidLine => ({
    lineId,
    productId: "superchat",
    partnerId: "artist-a",
    productKind: "DONATION",
    quantity: 1,
    amount,
    ...(claimDeadlineAt ? { claimDeadlineAt: at(claimDeadlineAt) } : {}),
  });
  unwrap(await receivePaid(db.pool(), paid("d1", "2026-09-05T20:00:00", [donation("line-sc", 50_000)])));
  // 라이브 중 후원: 방송 뒤 7일 클레임 기간이 지나야 발생.
  unwrap(await receivePaid(db.pool(), paid("d2", "2026-09-05T20:05:00", [donation("line-live", 10_000, "2026-09-12T20:00:00")])));
  await tick(db.pool(), kst("2026-09-05T20:01:00"));
  assert.equal((await recipientBalance(db.pool(), "artist-a")).accrued, 45_000);
  // 클레임 기간 안 환불은 발생 전이라 몫만 준다.
  await send({
    id: "evt-refund-d2",
    type: "LINE_REFUNDED",
    orderId: "order-d2",
    paymentId: "pay-d2",
    lineId: "line-live",
    refundId: "refund-d2",
    amount: 10_000,
    fault: "SELLER",
    occurredAt: at("2026-09-06T10:00:00"),
  });
  await tick(db.pool(), kst("2026-09-13T00:00:00"));
  const artist = await recipientBalance(db.pool(), "artist-a");
  assert.deepEqual([artist.accrued, artist.reversed], [45_000, 0]);
  const [id] = await createRegularDrafts(db.pool(), month(2026, 9, "2026-10-12"));
  assert.ok(id);
  assert.equal((await readSettlement(db.pool(), id)).summary.sales, 50_000);
  await assertMoneyConserved();
});

// ─── 7. 지급 후 행사 취소 ────────────────────────────────────────────────────────

test("scenario 7 festival canceled after payout: 300 refunds become one recovery per paid recipient", async () => {
  await db.reset();
  await seedFestival(db.pool());
  const count = 300;
  for (let n = 1; n <= count; n += 1) {
    unwrap(await receivePaid(db.pool(), paid(`c${n}`, "2026-08-10T12:00:00", [ticketLine(n, "festival-aug", "2026-08-25T00:00:00")])));
  }
  await send({ id: "evt-session-aug", type: "SESSION_ENDED", sessionId: "festival-aug", occurredAt: at("2026-08-20T21:00:00") });
  await tick(db.pool(), kst("2026-08-21T00:00:00"));
  const [id] = await createRegularDrafts(db.pool(), month(2026, 8, "2026-09-10"));
  assert.ok(id);
  await closeDueDrafts(db.pool(), kst("2026-09-09T10:00:00"));
  await payAll(id, kst("2026-09-10T14:00:00"), "c-bank");
  assert.equal((await readSettlement(db.pool(), id)).status, "SUCCEEDED");

  // 9/15 행사 취소 결정 → 300장 전액 환불 (지급 뒤).
  for (let n = 1; n <= count; n += 1) {
    await send({
      id: `evt-refund-c${n}`,
      type: "LINE_REFUNDED",
      orderId: `order-c${n}`,
      paymentId: `pay-c${n}`,
      lineId: `line-${n}`,
      refundId: `refund-c${n}`,
      amount: 33_333,
      fault: "SELLER",
      occurredAt: at("2026-09-15T10:00:00"),
    });
  }
  await routeLateItems(db.pool(), kst("2026-09-15T12:00:00"));
  const view = await readSettlement(db.pool(), id);
  const councilNet = 19_333 - 620;
  assert.deepEqual(
    view.recoveries.map((r) => [r.recipientId, r.amount, r.reason]).sort(),
    [
      ["artist-a", count * 10_000, "AFTER_PAYOUT"],
      ["broadcaster-b", count * 1_500, "AFTER_PAYOUT"],
      ["student-council", count * councilNet, "AFTER_PAYOUT"],
    ],
  );
  assert.equal(view.summary.fee, 0, "the platform fee goes back with the refunds");
  // 원천징수도 차액 행으로 되돌아간다. 회수 전 학생회는 지급받은 만큼 돌려줄 돈이 있다.
  const council = await recipientBalance(db.pool(), "student-council");
  assert.deepEqual([council.balance, council.withheld, council.outstanding], [0, 0, -count * councilNet]);

  for (const recovery of view.recoveries) unwrap(await recordRecoveryCollected(db.pool(), recovery.id, kst("2026-09-30T10:00:00")));
  for (const recipient of ["student-council", "artist-a", "broadcaster-b", "platform"]) {
    assert.equal((await recipientBalance(db.pool(), recipient)).outstanding, 0, recipient);
  }
  await assertMoneyConserved();
});
