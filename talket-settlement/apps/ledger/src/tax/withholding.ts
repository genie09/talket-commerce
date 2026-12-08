import { withholdingOf } from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { PoolConnection } from "mysql2/promise";

// 원천징수 행 (seller-type.md). 몫 비율 안에서 빼지 않고 발생에 붙는 별도 행이다.
// - 판매 때 몫 행에 얼린 문서가 WITHHOLDING일 때만 쓴다. 파트너의 지금 유형은 보지 않는다.
// - 발생 때 한 행, 역분개 때 차액 한 행. 차액은 "남은 발생액의 원천징수액 − 지금까지 쓴 합"이라
//   부분 환불을 여러 번 받아도 발생별 합이 언제나 남은 발생액 기준 세액과 같다.
// - 호출하는 쪽이 발생 행(또는 대상 행)을 잠근 트랜잭션 안에서 부른다.

export async function syncWithholding(
  connection: PoolConnection,
  accrualId: number,
  reversalId: number | null,
  at: Date,
): Promise<void> {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT a.recipient_id, a.amount, a.currency, s.tax_document,
            (SELECT COALESCE(SUM(v.amount), 0) FROM reversals v WHERE v.accrual_id = a.id) AS reversed
       FROM accruals a JOIN shares s ON s.id = a.share_id
      WHERE a.id = ?`,
    [accrualId],
  );
  const accrual = rows[0];
  if (!accrual || accrual.tax_document !== "WITHHOLDING") return;

  const due = withholdingOf(Number(accrual.amount) - Number(accrual.reversed));
  const [sums] = await connection.query<RowDataPacket[]>(
    `SELECT COALESCE(SUM(base_amount), 0) AS base, COALESCE(SUM(income_tax), 0) AS income, COALESCE(SUM(local_tax), 0) AS local
       FROM withholdings WHERE accrual_id = ?`,
    [accrualId],
  );
  const base = due.baseAmount - Number(sums[0]?.base);
  const income = due.incomeTax - Number(sums[0]?.income);
  const local = due.localTax - Number(sums[0]?.local);
  if (reversalId !== null && base === 0 && income === 0 && local === 0) return;

  await connection.query(
    `INSERT INTO withholdings
      (source_key, accrual_id, reversal_id, recipient_id, base_amount, income_tax, local_tax, rate_bps, currency, withheld_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      reversalId === null ? `accrual:${accrualId}` : `reversal:${reversalId}`,
      accrualId,
      reversalId,
      accrual.recipient_id,
      base,
      income,
      local,
      due.rateBps,
      accrual.currency,
      at,
    ],
  );
}
