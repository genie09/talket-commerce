import { PLATFORM_RECIPIENT_ID, payoutBlocks } from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { Pool, PoolConnection } from "mysql2/promise";

// 수취인 지급 건의 계산값. 저장하지 않고 정산 행·지급기록·보류에서 읽는다.

export type TransferFigures = {
  id: number;
  settlementId: number;
  recipientId: string;
  // 마감 때 고정한 금액.
  amount: number;
  // 지급할 금액 = REGULAR + LATE 행 합. 마감 뒤 조정액(LATE)이 있으면 amount와 다르다.
  payable: number;
  paid: number;
  remaining: number;
  holds: string[];
};

export async function transferFigures(
  db: Pool | PoolConnection,
  where: { settlementId: number; recipientId?: string } | { transferId: number },
): Promise<TransferFigures[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT t.id, t.settlement_id, t.recipient_id, t.amount,
            (SELECT COALESCE(SUM(i.amount), 0) FROM settlement_items i
              WHERE i.settlement_id = t.settlement_id AND i.recipient_id = t.recipient_id AND i.active = 1
                AND i.route IN ('REGULAR', 'LATE')) AS payable,
            (SELECT COALESCE(SUM(p.amount), 0) FROM payouts p WHERE p.transfer_id = t.id AND p.result = 'SUCCEEDED') AS paid
       FROM settlement_transfers t
      WHERE ${"transferId" in where ? "t.id = ?" : `t.settlement_id = ?${where.recipientId ? " AND t.recipient_id = ?" : ""}`}
      ORDER BY t.id`,
    "transferId" in where ? [where.transferId] : [where.settlementId, ...(where.recipientId ? [where.recipientId] : [])],
  );
  const figures: TransferFigures[] = [];
  for (const row of rows) {
    const payable = Number(row.payable);
    const paid = Number(row.paid);
    figures.push({
      id: Number(row.id),
      settlementId: Number(row.settlement_id),
      recipientId: row.recipient_id,
      amount: Number(row.amount),
      payable,
      paid,
      remaining: payable - paid,
      holds: await transferHolds(db, Number(row.id), Number(row.settlement_id), row.recipient_id),
    });
  }
  return figures;
}

/** 지급 건에 걸린 보류 사유: 지급 건·정산 건·수신자 보류 + 파트너 지급 차단 (seller-type.md). */
async function transferHolds(
  db: Pool | PoolConnection,
  transferId: number,
  settlementId: number,
  recipientId: string,
): Promise<string[]> {
  const [holds] = await db.query<RowDataPacket[]>(
    `SELECT reason FROM holds
      WHERE released_at IS NULL
        AND ((scope = 'TRANSFER' AND target_id = ?) OR (scope = 'SETTLEMENT' AND target_id = ?) OR (scope = 'PARTNER' AND target_id = ?))
      ORDER BY id`,
    [String(transferId), String(settlementId), recipientId],
  );
  const reasons = holds.map((row) => String(row.reason));
  if (recipientId === PLATFORM_RECIPIENT_ID) return reasons;
  const [partners] = await db.query<RowDataPacket[]>(
    "SELECT account_holder_matches, business_status, documents_status, business_registration_type FROM partners WHERE id = ?",
    [recipientId],
  );
  const partner = partners[0];
  if (!partner) return [...reasons, "unknown-partner"];
  return [
    ...reasons,
    ...payoutBlocks({
      accountHolderMatches: Boolean(partner.account_holder_matches),
      businessStatus: partner.business_status,
      documentsStatus: partner.documents_status,
      businessRegistrationType: partner.business_registration_type,
    }),
  ];
}
