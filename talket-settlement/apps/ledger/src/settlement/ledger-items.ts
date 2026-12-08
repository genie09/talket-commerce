import type { SettlementItemRoute, SettlementItemType, SettlementPhase } from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { Pool, PoolConnection } from "mysql2/promise";

// 정산 건에 들어갈 수 있는 원장 행. 네 원장 테이블을 수신자 기준 부호로 한 줄씩 펼친다.
// - target_ref: 거래 건(share_targets.id). 보류·수동정산 선택이 이 단위다.
// - partner_id: 그 거래 건의 카탈로그 주인. 정산 건은 이 파트너 단위로 만든다 (노션: 파트너 단위 정산).
// - origin_accrual_id: 역분개·원천징수가 딸린 발생. 발생이 든 정산 건을 따라간다.
const join = "JOIN share_targets t ON t.payment_id = s.payment_id AND t.target_type = s.target_type AND t.target_id = s.target_id";

export const LEDGER_ITEMS = `
  SELECT 'ACCRUAL' AS item_type, a.id AS item_id, t.id AS target_ref, t.partner_id, a.recipient_id, a.amount, a.currency,
         a.accrued_at AS occurred_at, a.id AS origin_accrual_id
    FROM accruals a JOIN shares s ON s.id = a.share_id ${join}
  UNION ALL
  SELECT 'REVERSAL', v.id, t.id, t.partner_id, v.recipient_id, -v.amount, v.currency, v.reversed_at, v.accrual_id
    FROM reversals v JOIN accruals a ON a.id = v.accrual_id JOIN shares s ON s.id = a.share_id ${join}
  UNION ALL
  SELECT 'WITHHOLDING', w.id, t.id, t.partner_id, w.recipient_id, -(w.income_tax + w.local_tax), w.currency, w.withheld_at, w.accrual_id
    FROM withholdings w JOIN accruals a ON a.id = w.accrual_id JOIN shares s ON s.id = a.share_id ${join}
  UNION ALL
  SELECT 'ADJUSTMENT', j.id, t.id, t.partner_id, j.recipient_id, j.amount, j.currency, j.adjusted_at, NULL
    FROM adjustments j
    JOIN share_targets t ON t.payment_id = j.payment_id AND t.target_type = j.target_type AND t.target_id = j.target_id`;

export type LedgerItem = {
  itemType: SettlementItemType;
  itemId: number;
  targetRef: number;
  partnerId: string;
  recipientId: string;
  amount: number;
  currency: string;
  occurredAt: Date;
  originAccrualId: number | null;
  // 딸린 발생이 들어 있는 활성 정산 건.
  originSettlementId: number | null;
  originPhase: SettlementPhase | null;
};

/** 아직 어느 활성 정산 건에도 들어가지 않은 원장 행. */
export async function unsettledItems(
  db: Pool | PoolConnection,
  filter: { partnerId?: string; targetRefs?: readonly number[] } = {},
): Promise<LedgerItem[]> {
  const where: string[] = ["si.id IS NULL"];
  const args: unknown[] = [];
  if (filter.partnerId) {
    where.push("li.partner_id = ?");
    args.push(filter.partnerId);
  }
  if (filter.targetRefs) {
    if (filter.targetRefs.length === 0) return [];
    where.push("li.target_ref IN (?)");
    args.push([...filter.targetRefs]);
  }
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT li.*, os.settlement_id AS origin_settlement_id, st.phase AS origin_phase
       FROM (${LEDGER_ITEMS}) li
       LEFT JOIN settlement_items si ON si.item_type = li.item_type AND si.item_id = li.item_id AND si.active = 1
       LEFT JOIN settlement_items os ON os.item_type = 'ACCRUAL' AND os.item_id = li.origin_accrual_id AND os.active = 1
       LEFT JOIN settlements st ON st.id = os.settlement_id
      WHERE ${where.join(" AND ")}
      ORDER BY li.occurred_at, li.item_type, li.item_id`,
    args,
  );
  return rows.map((row) => ({
    itemType: row.item_type,
    itemId: Number(row.item_id),
    targetRef: Number(row.target_ref),
    partnerId: row.partner_id,
    recipientId: row.recipient_id,
    amount: Number(row.amount),
    currency: row.currency,
    occurredAt: row.occurred_at,
    originAccrualId: row.origin_accrual_id === null ? null : Number(row.origin_accrual_id),
    originSettlementId: row.origin_settlement_id === null ? null : Number(row.origin_settlement_id),
    originPhase: row.origin_phase ?? null,
  }));
}

export async function includeItems(
  connection: PoolConnection,
  settlementId: number,
  items: readonly LedgerItem[],
  route: SettlementItemRoute,
  at: Date,
  recoveryId: number | null = null,
): Promise<void> {
  for (const item of items) {
    await connection.query(
      `INSERT INTO settlement_items
        (settlement_id, item_type, item_id, target_ref, origin_accrual_id, recipient_id, amount, currency, occurred_at,
         route, recovery_id, included_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        settlementId,
        item.itemType,
        item.itemId,
        item.targetRef,
        item.originAccrualId,
        item.recipientId,
        item.amount,
        item.currency,
        item.occurredAt,
        route,
        recoveryId,
        at,
      ],
    );
  }
}

export type IncludedItem = {
  id: number;
  itemType: SettlementItemType;
  itemId: number;
  targetRef: number;
  recipientId: string;
  amount: number;
  route: SettlementItemRoute;
  recoveryId: number | null;
};

export async function activeItems(db: Pool | PoolConnection, settlementId: number): Promise<IncludedItem[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT * FROM settlement_items WHERE settlement_id = ? AND active = 1 ORDER BY id",
    [settlementId],
  );
  return rows.map((row) => ({
    id: Number(row.id),
    itemType: row.item_type,
    itemId: Number(row.item_id),
    targetRef: Number(row.target_ref),
    recipientId: row.recipient_id,
    amount: Number(row.amount),
    route: row.route,
    recoveryId: row.recovery_id === null ? null : Number(row.recovery_id),
  }));
}

/** 행을 정산 건에서 뺀다. 지우지 않고 active를 NULL로 바꿔 이력을 남긴다. 다른 정산 건이 다시 가져갈 수 있다. */
export async function releaseItems(
  connection: PoolConnection,
  itemRowIds: readonly number[],
  reason: string,
  at: Date,
): Promise<void> {
  if (itemRowIds.length === 0) return;
  await connection.query(
    "UPDATE settlement_items SET active = NULL, released_at = ?, release_reason = ? WHERE id IN (?) AND active = 1",
    [at, reason.slice(0, 200), [...itemRowIds]],
  );
}

export async function heldTargets(db: Pool | PoolConnection): Promise<Set<number>> {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT target_id FROM holds WHERE scope = 'TARGET' AND released_at IS NULL",
  );
  return new Set(rows.map((row) => Number(row.target_id)));
}
