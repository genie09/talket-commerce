import { deliveryFeeDueAt, lineDueAt, type ProductKind } from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { Pool, PoolConnection } from "mysql2/promise";
import { withTransaction } from "../database/tx";
import { remainingShares } from "../intake/receive-refund";
import { syncWithholding } from "../tax/withholding";

// tick(now): 발생 시점이 now 이전인 대상에 발생을 만든다.
// - 대상 행을 잠그고 다시 본다. 같은 대상에 대한 환불·다른 tick과 겹쳐도 발생은 한 번이다.
// - 발생 금액 = 몫 − 발생 전 환불. 남은 금액이 0인 수신자는 행을 쓰지 않는다.
// - 전액 환불된 대상은 보지 않는다 (발생 0).
// - accrued_at은 tick을 돌린 시각이 아니라 정책이 정한 시각이다.
// - 몫 행의 문서가 WITHHOLDING이면 발생과 같은 시각으로 원천징수 행을 쓴다.
// - 줄을 먼저 보고 배송비를 나중에 본다. 같은 tick에서 줄이 발생하면 배송비도 따라 발생할 수 있다.

export type Accrued = {
  paymentId: string;
  targetType: string;
  targetId: string;
  accruedAt: Date;
  amount: number;
};

type TargetRow = RowDataPacket & {
  id: number;
  payment_id: string;
  target_type: "LINE" | "DELIVERY_FEE";
  target_id: string;
  product_kind: ProductKind | null;
  claim_deadline_at: Date | null;
  departure_at: Date | null;
  bound_line_ids: string[] | null;
  currency: string;
  paid_at: Date;
  confirmed_at: Date | null;
  session_ended_at: Date | null;
  fully_refunded_at: Date | null;
  accrued_at: Date | null;
};

export async function tick(pool: Pool, now: Date): Promise<Accrued[]> {
  const [candidates] = await pool.query<RowDataPacket[]>(
    `SELECT id FROM share_targets
      WHERE accrued_at IS NULL AND fully_refunded_at IS NULL
      ORDER BY target_type = 'DELIVERY_FEE', id`,
  );
  const accrued: Accrued[] = [];
  for (const { id } of candidates) {
    const result = await withTransaction(pool, (connection) => accrueTarget(connection, Number(id), now));
    if (result) accrued.push(result);
  }
  return accrued;
}

async function accrueTarget(connection: PoolConnection, id: number, now: Date): Promise<Accrued | null> {
  const [rows] = await connection.query<TargetRow[]>("SELECT * FROM share_targets WHERE id = ? FOR UPDATE", [id]);
  const target = rows[0];
  if (!target || target.accrued_at || target.fully_refunded_at) return null;

  const due = await dueAt(connection, target);
  if (!due || due.getTime() > now.getTime()) return null;

  const shares = await remainingShares(connection, target.payment_id, target.target_type, target.target_id);
  let total = 0;
  for (const share of shares) {
    if (share.remaining <= 0) continue;
    const [inserted] = await connection.query(
      "INSERT INTO accruals (share_id, recipient_id, amount, currency, accrued_at) VALUES (?, ?, ?, ?, ?)",
      [share.id, share.recipientId, share.remaining, target.currency, due],
    );
    // 미등록 수신자면 원천징수 행을 같이 쓴다.
    await syncWithholding(connection, Number((inserted as { insertId: number }).insertId), null, due);
    total += share.remaining;
  }
  await connection.query("UPDATE share_targets SET accrued_at = ? WHERE id = ?", [due, id]);
  return {
    paymentId: target.payment_id,
    targetType: target.target_type,
    targetId: target.target_id,
    accruedAt: due,
    amount: total,
  };
}

async function dueAt(connection: PoolConnection, target: TargetRow): Promise<Date | null> {
  if (target.target_type === "LINE") {
    if (!target.product_kind) return null;
    return lineDueAt({
      productKind: target.product_kind,
      paidAt: target.paid_at,
      confirmedAt: target.confirmed_at,
      sessionEndedAt: target.session_ended_at,
      claimDeadlineAt: target.claim_deadline_at,
      departureAt: target.departure_at,
    });
  }
  const lineIds = target.bound_line_ids ?? [];
  if (lineIds.length === 0) return null;
  const [lines] = await connection.query<RowDataPacket[]>(
    `SELECT accrued_at, fully_refunded_at FROM share_targets
      WHERE payment_id = ? AND target_type = 'LINE' AND target_id IN (?) FOR SHARE`,
    [target.payment_id, lineIds],
  );
  if (lines.length !== lineIds.length) return null;
  return deliveryFeeDueAt(lines.map((line) => ({ accruedAt: line.accrued_at, fullyRefundedAt: line.fully_refunded_at })));
}
