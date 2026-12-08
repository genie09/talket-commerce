import {
  PLATFORM_RECIPIENT_ID,
  resolveAdjustment,
  splitRefund,
  type ProductKind,
  type ResolvedAdjustment,
  type DeliveryFeeRefundedEvent,
  type LineRefundedEvent,
  type ShareTargetType,
} from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { Pool, PoolConnection } from "mysql2/promise";
import { fail, succeed, type CommandResult } from "../result";
import { loadAdjustmentPolicies } from "../rules/adjustment-policy-store";
import { syncWithholding } from "../tax/withholding";
import { processEvent } from "./process-event";

// 환불 수신 (줄·배송비 공통).
// - 대상이 아직 발생 전이면 몫을 줄인다 (share_reductions). 발생할 때 남은 금액만 발생한다.
// - 이미 발생했으면 역분개한다 (reversals). 발생 행은 고치지 않는다. 원천징수가 붙은 발생이면 원천징수도 차액 행으로 되돌린다.
// - 어느 쪽이든 환불액을 지금 남은 금액에 비례해 수신자별로 나눈다. 수수료도 같은 비율로 돌아간다.
// - 환불에 딸린 조정(일별공제/환급)은 받는 쪽을 조정 정책이 정한다. TRANSFER면 adjustments에
//   from −, to + 두 행을 정책 id와 함께 쓰고, WAIVE면 쓰지 않는다. 맞는 정책이 없으면 환불째 거절한다.
// - 이미 정산 건에 들어간 발생의 역분개를 어떻게 지급에서 빼고 회수할지는 5단계 정산 운영이 정한다.

export type RefundPart = { shareId: number; recipientId: string; amount: number };
export type AdjustmentRow = { recipientId: string; amount: number; reason: string; policyId: number };

export type RefundResult = {
  stage: "BEFORE_ACCRUAL" | "AFTER_ACCRUAL";
  parts: RefundPart[];
  adjustments: AdjustmentRow[];
  // 이 대상에 남은 금액 (발생 전: 몫 − 감소, 발생 뒤: 발생 − 역분개).
  remaining: number;
};

export async function receiveLineRefunded(pool: Pool, event: LineRefundedEvent): Promise<CommandResult<RefundResult>> {
  return receiveRefund(pool, event, "LINE", event.lineId);
}

export async function receiveDeliveryFeeRefunded(
  pool: Pool,
  event: DeliveryFeeRefundedEvent,
): Promise<CommandResult<RefundResult>> {
  return receiveRefund(pool, event, "DELIVERY_FEE", event.deliveryFeeId);
}

type TargetRow = RowDataPacket & {
  id: number;
  partner_id: string;
  product_kind: ProductKind | null;
  accrued_at: Date | null;
  currency: string;
};

type Left = { id: number; recipientId: string; remaining: number };

async function receiveRefund(
  pool: Pool,
  event: LineRefundedEvent | DeliveryFeeRefundedEvent,
  targetType: ShareTargetType,
  targetId: string,
): Promise<CommandResult<RefundResult>> {
  return processEvent(pool, event, event.orderId, {
    replay: (connection) => readRefund(connection, event.id, event.paymentId, targetType, targetId),
    run: async (connection) => {
      const [targets] = await connection.query<TargetRow[]>(
        `SELECT id, partner_id, product_kind, accrued_at, currency FROM share_targets
          WHERE payment_id = ? AND target_type = ? AND target_id = ? FOR UPDATE`,
        [event.paymentId, targetType, targetId],
      );
      const target = targets[0];
      if (!target) return fail(`unknown-target:${targetType}:${targetId}`);

      const accrued = target.accrued_at !== null;
      const left = accrued
        ? await remainingAccruals(connection, event.paymentId, targetType, targetId)
        : await remainingShares(connection, event.paymentId, targetType, targetId);
      const remaining = left.reduce((sum, row) => sum + row.remaining, 0);
      if (event.amount > remaining) return fail(`refund-exceeds-remaining:${event.amount}>${remaining}`);

      const adjustments = await resolveAdjustments(connection, event, target);
      if (!adjustments.ok) return adjustments;

      const parts = splitRefund(
        event.amount,
        left.map((row) => row.remaining),
      );
      const at = new Date(event.occurredAt);
      for (const [index, row] of left.entries()) {
        if (parts[index] === 0) continue;
        if (accrued) {
          const [inserted] = await connection.query(
            `INSERT INTO reversals (accrual_id, event_id, recipient_id, amount, currency, reason, reversed_at)
             VALUES (?, ?, ?, ?, ?, 'REFUND', ?)`,
            [row.id, event.id, row.recipientId, parts[index], target.currency, at],
          );
          // 원천징수도 줄어든 발생액에 맞춰 차액 행을 쓴다.
          await syncWithholding(connection, row.id, Number((inserted as { insertId: number }).insertId), at);
        } else {
          await connection.query(
            `INSERT INTO share_reductions (share_id, event_id, recipient_id, amount, currency, reduced_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [row.id, event.id, row.recipientId, parts[index], target.currency, at],
          );
        }
      }
      // 발생 전에 전액 환불되면 이 대상은 발생하지 않는다. 배송비는 이 시각을 줄이 끝난 시각으로 본다.
      if (!accrued && event.amount > 0 && event.amount === remaining) {
        await connection.query("UPDATE share_targets SET fully_refunded_at = ? WHERE id = ?", [at, target.id]);
      }

      for (const [index, adjustment] of adjustments.value.entries()) {
        if (adjustment.action === "WAIVE") continue;
        const legs: [string, number][] = [
          [adjustment.from, -adjustment.amount],
          [adjustment.to, adjustment.amount],
        ];
        for (const [offset, [recipientId, amount]] of legs.entries()) {
          await connection.query(
            `INSERT INTO adjustments
              (event_id, payment_id, target_type, target_id, recipient_id, amount, currency, reason, policy_id, position, adjusted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              event.id,
              event.paymentId,
              targetType,
              targetId,
              recipientId,
              amount,
              target.currency,
              adjustment.reason,
              adjustment.policyId,
              index * 2 + offset,
              at,
            ],
          );
        }
      }
      return succeed(await readRefund(connection, event.id, event.paymentId, targetType, targetId));
    },
  });
}

async function resolveAdjustments(
  connection: PoolConnection,
  event: LineRefundedEvent | DeliveryFeeRefundedEvent,
  target: TargetRow,
): Promise<CommandResult<ResolvedAdjustment[]>> {
  if (!event.adjustments?.length) return succeed([]);
  const at = new Date(event.occurredAt);
  const policies = await loadAdjustmentPolicies(connection, at);
  const resolved: ResolvedAdjustment[] = [];
  for (const adjustment of event.adjustments) {
    const result = resolveAdjustment(policies, adjustment, {
      fault: event.fault ?? null,
      partnerId: target.partner_id,
      productKind: target.product_kind,
      at,
    });
    if (!result.ok) return fail(result.reason);
    resolved.push(result.value);
  }
  const ids = [...new Set(resolved.flatMap((a) => (a.action === "TRANSFER" ? [a.from, a.to] : [a.from])))].filter(
    (id) => id !== PLATFORM_RECIPIENT_ID,
  );
  if (ids.length > 0) {
    const [rows] = await connection.query<RowDataPacket[]>("SELECT id FROM partners WHERE id IN (?)", [ids]);
    const known = new Set(rows.map((row) => String(row.id)));
    const unknown = ids.find((id) => !known.has(id));
    if (unknown) return fail(`unknown-recipient:${unknown}`);
  }
  return succeed(resolved);
}

/** 발생 전: 몫별 남은 금액 (몫 − 발생 전 환불). id는 share id. */
export async function remainingShares(
  connection: PoolConnection,
  paymentId: string,
  targetType: string,
  targetId: string,
): Promise<Left[]> {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT s.id, s.recipient_id, s.amount - COALESCE(SUM(r.amount), 0) AS remaining
       FROM shares s LEFT JOIN share_reductions r ON r.share_id = s.id
      WHERE s.payment_id = ? AND s.target_type = ? AND s.target_id = ?
      GROUP BY s.id, s.recipient_id, s.amount
      ORDER BY s.id`,
    [paymentId, targetType, targetId],
  );
  return rows.map((row) => ({ id: Number(row.id), recipientId: row.recipient_id, remaining: Number(row.remaining) }));
}

/** 발생 뒤: 발생별 남은 금액 (발생 − 역분개). id는 accrual id. */
export async function remainingAccruals(
  connection: PoolConnection,
  paymentId: string,
  targetType: string,
  targetId: string,
): Promise<Left[]> {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT a.id, a.recipient_id, a.amount - COALESCE(SUM(v.amount), 0) AS remaining
       FROM accruals a
       JOIN shares s ON s.id = a.share_id
       LEFT JOIN reversals v ON v.accrual_id = a.id
      WHERE s.payment_id = ? AND s.target_type = ? AND s.target_id = ?
      GROUP BY a.id, a.recipient_id, a.amount
      ORDER BY a.id`,
    [paymentId, targetType, targetId],
  );
  return rows.map((row) => ({ id: Number(row.id), recipientId: row.recipient_id, remaining: Number(row.remaining) }));
}

async function readRefund(
  connection: PoolConnection,
  eventId: string,
  paymentId: string,
  targetType: string,
  targetId: string,
): Promise<RefundResult> {
  const [reductions] = await connection.query<RowDataPacket[]>(
    "SELECT share_id AS id, recipient_id, amount FROM share_reductions WHERE event_id = ? ORDER BY share_id",
    [eventId],
  );
  const [reversals] = await connection.query<RowDataPacket[]>(
    `SELECT a.share_id AS id, v.recipient_id, v.amount FROM reversals v JOIN accruals a ON a.id = v.accrual_id
      WHERE v.event_id = ? ORDER BY a.share_id`,
    [eventId],
  );
  const [adjustments] = await connection.query<RowDataPacket[]>(
    "SELECT recipient_id, amount, reason, policy_id FROM adjustments WHERE event_id = ? ORDER BY position",
    [eventId],
  );
  const [targets] = await connection.query<RowDataPacket[]>(
    "SELECT accrued_at FROM share_targets WHERE payment_id = ? AND target_type = ? AND target_id = ?",
    [paymentId, targetType, targetId],
  );
  // 발생 전에 받은 환불은 reductions, 발생 뒤에 받은 환불은 reversals에 있다. 한 이벤트는 둘 중 하나에만 쓴다.
  const afterAccrual = reversals.length > 0 || (reductions.length === 0 && targets[0]?.accrued_at != null);
  const left = targets[0]?.accrued_at
    ? await remainingAccruals(connection, paymentId, targetType, targetId)
    : await remainingShares(connection, paymentId, targetType, targetId);
  return {
    stage: afterAccrual ? "AFTER_ACCRUAL" : "BEFORE_ACCRUAL",
    parts: (afterAccrual ? reversals : reductions).map((row) => ({
      shareId: Number(row.id),
      recipientId: row.recipient_id,
      amount: Number(row.amount),
    })),
    adjustments: adjustments.map((row) => ({
      recipientId: row.recipient_id,
      amount: Number(row.amount),
      reason: row.reason,
      policyId: Number(row.policy_id),
    })),
    remaining: left.reduce((sum, row) => sum + row.remaining, 0),
  };
}
