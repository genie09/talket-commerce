import type { RowDataPacket } from "mysql2";
import type { Pool } from "mysql2/promise";

// 수신자 잔액 = 발생 − 역분개 + 조정.
// 원천징수는 잔액을 줄이지 않는다. 수신자 몫은 그대로이고, 지급할 금액(payable)에서만 뺀다.
// 아직 줄 돈(outstanding) = payable − 지급 + 회수한 금액. 음수면 수신자가 돌려줄 돈이다 (열린 사후 회수와 같아야 한다).
// 지급·회수는 주문 단위가 아니라서 orderId 범위를 걸어도 수신자 전체로 센다.
// 잔액 컬럼은 두지 않는다. 언제나 추가만 한 행의 합이다.

export type Balance = {
  accrued: number;
  reversed: number;
  adjusted: number;
  balance: number;
  // 소득세 + 지방소득세
  withheld: number;
  payable: number;
  paid: number;
  recovered: number;
  outstanding: number;
};

export async function recipientBalance(
  pool: Pool,
  recipientId: string,
  scope: { orderId?: string; until?: Date } = {},
): Promise<Balance> {
  const until = scope.until ?? new Date("9999-12-31T00:00:00Z");
  const orderFilter = scope.orderId ? "AND s.order_id = ?" : "";
  const orderArgs = scope.orderId ? [scope.orderId] : [];
  const [accrued] = await pool.query<RowDataPacket[]>(
    `SELECT COALESCE(SUM(a.amount), 0) AS n FROM accruals a JOIN shares s ON s.id = a.share_id
      WHERE a.recipient_id = ? AND a.accrued_at <= ? ${orderFilter}`,
    [recipientId, until, ...orderArgs],
  );
  const [reversed] = await pool.query<RowDataPacket[]>(
    `SELECT COALESCE(SUM(v.amount), 0) AS n FROM reversals v JOIN accruals a ON a.id = v.accrual_id JOIN shares s ON s.id = a.share_id
      WHERE v.recipient_id = ? AND v.reversed_at <= ? ${orderFilter}`,
    [recipientId, until, ...orderArgs],
  );
  const [adjusted] = await pool.query<RowDataPacket[]>(
    `SELECT COALESCE(SUM(j.amount), 0) AS n FROM adjustments j
      WHERE j.recipient_id = ? AND j.adjusted_at <= ?
        ${scope.orderId ? "AND j.payment_id IN (SELECT payment_id FROM share_targets WHERE order_id = ?)" : ""}`,
    [recipientId, until, ...orderArgs],
  );
  const [withheld] = await pool.query<RowDataPacket[]>(
    `SELECT COALESCE(SUM(w.income_tax + w.local_tax), 0) AS n FROM withholdings w
       JOIN accruals a ON a.id = w.accrual_id JOIN shares s ON s.id = a.share_id
      WHERE w.recipient_id = ? AND w.withheld_at <= ? ${orderFilter}`,
    [recipientId, until, ...orderArgs],
  );
  const a = Number(accrued[0]?.n);
  const r = Number(reversed[0]?.n);
  const j = Number(adjusted[0]?.n);
  const [paid] = await pool.query<RowDataPacket[]>(
    "SELECT COALESCE(SUM(amount), 0) AS n FROM payouts WHERE recipient_id = ? AND result = 'SUCCEEDED' AND paid_at <= ?",
    [recipientId, until],
  );
  const [recovered] = await pool.query<RowDataPacket[]>(
    "SELECT COALESCE(SUM(amount), 0) AS n FROM recoveries WHERE recipient_id = ? AND collected_at <= ?",
    [recipientId, until],
  );
  const w = Number(withheld[0]?.n);
  const balance = a - r + j;
  const p = Number(paid[0]?.n);
  const c = Number(recovered[0]?.n);
  const payable = balance - w;
  return { accrued: a, reversed: r, adjusted: j, balance, withheld: w, payable, paid: p, recovered: c, outstanding: payable - p + c };
}
