import { withholdingOf } from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { Pool } from "mysql2/promise";
import { LEDGER_ITEMS } from "./settlement/ledger-items";

// 원장 불변 조건 (PLAN 3절 결정 1). 위반 목록을 돌려준다. 빈 배열이면 통과.
// 6단계 대사 배치가 같은 검사를 매일 돌린다.

export async function checkInvariants(pool: Pool): Promise<string[]> {
  const violations: string[] = [];
  const collect = async (label: string, sql: string) => {
    const [rows] = await pool.query<RowDataPacket[]>(sql);
    for (const row of rows) violations.push(`${label}: ${JSON.stringify(row)}`);
  };

  // 한 대상의 몫 합 = 그 대상의 이번 결제액.
  await collect(
    "share-sum",
    `SELECT t.payment_id, t.target_type, t.target_id, t.base_amount, COALESCE(SUM(s.amount), 0) AS shares
       FROM share_targets t
       LEFT JOIN shares s ON s.payment_id = t.payment_id AND s.target_type = t.target_type AND s.target_id = t.target_id
      GROUP BY t.id HAVING shares <> t.base_amount`,
  );
  // 발생 전 환불은 몫을 넘지 않는다.
  await collect(
    "reduction-over-share",
    `SELECT s.id, s.amount, SUM(r.amount) AS reduced FROM shares s JOIN share_reductions r ON r.share_id = s.id
      GROUP BY s.id, s.amount HAVING reduced > s.amount`,
  );
  // 발생 = 몫 − 발생 전 환불. 발생한 대상의 수신자마다.
  await collect(
    "accrual-amount",
    `SELECT s.id, s.amount, COALESCE(red.reduced, 0) AS reduced, COALESCE(a.amount, 0) AS accrued
       FROM shares s
       JOIN share_targets t ON t.payment_id = s.payment_id AND t.target_type = s.target_type AND t.target_id = s.target_id
       LEFT JOIN (SELECT share_id, SUM(amount) AS reduced FROM share_reductions GROUP BY share_id) red ON red.share_id = s.id
       LEFT JOIN accruals a ON a.share_id = s.id
      WHERE t.accrued_at IS NOT NULL AND COALESCE(a.amount, 0) <> s.amount - COALESCE(red.reduced, 0)`,
  );
  // 발생하지 않은 대상에는 발생 행이 없다. 전액 환불된 대상도 마찬가지.
  await collect(
    "accrual-without-target",
    `SELECT a.id, t.target_type, t.target_id FROM accruals a
       JOIN shares s ON s.id = a.share_id
       JOIN share_targets t ON t.payment_id = s.payment_id AND t.target_type = s.target_type AND t.target_id = s.target_id
      WHERE t.accrued_at IS NULL OR t.fully_refunded_at IS NOT NULL`,
  );
  // 전액 환불 표시와 실제 환불 합이 맞는다.
  await collect(
    "fully-refunded",
    `SELECT t.id, t.base_amount, COALESCE(SUM(r.amount), 0) AS reduced, t.fully_refunded_at
       FROM share_targets t
       LEFT JOIN shares s ON s.payment_id = t.payment_id AND s.target_type = t.target_type AND s.target_id = t.target_id
       LEFT JOIN share_reductions r ON r.share_id = s.id
      GROUP BY t.id HAVING (t.base_amount > 0 AND reduced = t.base_amount) <> (t.fully_refunded_at IS NOT NULL)`,
  );
  // 역분개는 발생을 넘지 않는다.
  await collect(
    "reversal-over-accrual",
    `SELECT a.id, a.amount, SUM(v.amount) AS reversed FROM accruals a JOIN reversals v ON v.accrual_id = a.id
      GROUP BY a.id, a.amount HAVING reversed > a.amount`,
  );
  // 조정은 한 이벤트 안에서 합이 0이다 (누가 내면 누가 받는다).
  await collect(
    "adjustment-sum",
    "SELECT event_id, SUM(amount) AS total FROM adjustments GROUP BY event_id HAVING total <> 0",
  );
  // 한 이벤트는 발생 전 감소와 발생 뒤 역분개 중 하나만 쓴다.
  await collect(
    "refund-both-ways",
    `SELECT r.event_id FROM share_reductions r JOIN reversals v ON v.event_id = r.event_id GROUP BY r.event_id`,
  );
  // 몫 행의 공급가액 + 세액 = 몫.
  await collect(
    "share-tax-sum",
    "SELECT id, amount, supply_amount, vat_amount FROM shares WHERE supply_amount + vat_amount <> amount",
  );
  // 구매자 공급의 공급가액 + 세액 = 그 대상의 이번 결제액.
  await collect(
    "buyer-supply-sum",
    "SELECT id, base_amount, buyer_supply_amount, buyer_vat_amount FROM share_targets WHERE buyer_supply_amount + buyer_vat_amount <> base_amount",
  );
  // 원천징수는 문서가 WITHHOLDING인 몫의 발생에만 붙는다.
  await collect(
    "withholding-on-other-document",
    `SELECT w.id, s.tax_document FROM withholdings w JOIN accruals a ON a.id = w.accrual_id JOIN shares s ON s.id = a.share_id
      WHERE s.tax_document <> 'WITHHOLDING'`,
  );
  // 지급 건 금액 = 마감 때 든 REGULAR 행 합 (취소된 건 제외).
  await collect(
    "transfer-amount",
    `SELECT t.id, t.amount, COALESCE(SUM(i.amount), 0) AS items
       FROM settlement_transfers t JOIN settlements s ON s.id = t.settlement_id
       LEFT JOIN settlement_items i ON i.settlement_id = t.settlement_id AND i.recipient_id = t.recipient_id
                                   AND i.active = 1 AND i.route = 'REGULAR'
      WHERE s.phase <> 'CANCELED'
      GROUP BY t.id, t.amount HAVING items <> t.amount`,
  );
  // 성공 지급은 지급할 금액(REGULAR + LATE)을 넘지 않는다.
  await collect(
    "payout-over-payable",
    `SELECT t.id, p.paid, COALESCE(SUM(i.amount), 0) AS payable
       FROM settlement_transfers t
       JOIN (SELECT transfer_id, SUM(amount) AS paid FROM payouts WHERE result = 'SUCCEEDED' GROUP BY transfer_id) p ON p.transfer_id = t.id
       LEFT JOIN settlement_items i ON i.settlement_id = t.settlement_id AND i.recipient_id = t.recipient_id
                                   AND i.active = 1 AND i.route IN ('REGULAR', 'LATE')
      GROUP BY t.id, p.paid HAVING p.paid > payable`,
  );
  // 사후 회수 금액 = 그 회수로 넘긴 행 합의 반대 부호.
  await collect(
    "recovery-amount",
    `SELECT r.id, r.amount, COALESCE(SUM(i.amount), 0) AS items
       FROM recoveries r LEFT JOIN settlement_items i ON i.recovery_id = r.id AND i.active = 1
      GROUP BY r.id, r.amount HAVING r.amount <> -items`,
  );
  // 정산 행 금액은 원장 행 금액을 그대로 옮긴 것이다.
  await collect(
    "settlement-item-copy",
    `SELECT i.id FROM settlement_items i JOIN (${LEDGER_ITEMS}) li ON li.item_type = i.item_type AND li.item_id = i.item_id
      WHERE li.amount <> i.amount OR li.recipient_id <> i.recipient_id`,
  );
  // 원천징수 발생별 합 = 남은 발생액(발생 − 역분개)의 원천징수액. 세율 계산은 도메인 함수로 다시 해 본다.
  const [held] = await pool.query<RowDataPacket[]>(
    `SELECT a.id, a.amount - COALESCE((SELECT SUM(v.amount) FROM reversals v WHERE v.accrual_id = a.id), 0) AS remaining,
            COALESCE(SUM(w.base_amount), 0) AS base, COALESCE(SUM(w.income_tax), 0) AS income, COALESCE(SUM(w.local_tax), 0) AS local
       FROM accruals a JOIN shares s ON s.id = a.share_id
       LEFT JOIN withholdings w ON w.accrual_id = a.id
      WHERE s.tax_document = 'WITHHOLDING'
      GROUP BY a.id, a.amount`,
  );
  for (const row of held) {
    const due = withholdingOf(Number(row.remaining));
    if (due.baseAmount !== Number(row.base) || due.incomeTax !== Number(row.income) || due.localTax !== Number(row.local)) {
      violations.push(`withholding-amount: ${JSON.stringify(row)}`);
    }
  }
  return violations;
}
