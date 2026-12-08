import {
  settlementStatus,
  summarize,
  transferStatus,
  type SettlementMethod,
  type SettlementPhase,
  type SettlementStatus,
  type SettlementSummary,
  type TransferStatus,
} from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { Pool } from "mysql2/promise";
import { activeItems } from "./ledger-items";
import { transferFigures, type TransferFigures } from "./transfers";

// 정산 건 화면에 필요한 값 (노션 정산 건별 정산내역): 대표 상태, 금액 계산 요약, 수취인 건, 지급누계·남은 지급액, 사후 회수.

export type SettlementView = {
  id: number;
  partnerId: string;
  name: string;
  method: SettlementMethod;
  phase: SettlementPhase;
  status: SettlementStatus;
  payoutOn: string;
  editDeadlineAt: Date;
  summary: SettlementSummary;
  // 포함 거래 건 수.
  targets: number;
  transfers: (TransferFigures & { status: TransferStatus })[];
  paid: number;
  remaining: number;
  recoveries: { id: number; recipientId: string; amount: number; reason: string; collected: boolean }[];
};

export async function readSettlement(pool: Pool, settlementId: number): Promise<SettlementView> {
  const [rows] = await pool.query<RowDataPacket[]>("SELECT * FROM settlements WHERE id = ?", [settlementId]);
  const row = rows[0];
  if (!row) throw new Error(`unknown settlement ${settlementId}`);
  const phase = row.phase as SettlementPhase;
  const items = await activeItems(pool, settlementId);
  const transfers = (await transferFigures(pool, { settlementId })).map((figures) => ({
    ...figures,
    status: transferStatus({ phase, payable: figures.payable, paid: figures.paid, holds: figures.holds }),
  }));
  const [recoveries] = await pool.query<RowDataPacket[]>("SELECT * FROM recoveries WHERE settlement_id = ? ORDER BY id", [
    settlementId,
  ]);
  return {
    id: settlementId,
    partnerId: row.partner_id,
    name: row.name,
    method: row.method,
    phase,
    status: settlementStatus(phase, transfers),
    payoutOn: row.scheduled_payout_on,
    editDeadlineAt: row.edit_deadline_at,
    summary: summarize(items),
    targets: new Set(items.map((item) => item.targetRef)).size,
    transfers,
    paid: transfers.reduce((sum, transfer) => sum + transfer.paid, 0),
    remaining: transfers.reduce((sum, transfer) => sum + Math.max(transfer.remaining, 0), 0),
    recoveries: recoveries.map((recovery) => ({
      id: Number(recovery.id),
      recipientId: recovery.recipient_id,
      amount: Number(recovery.amount),
      reason: recovery.reason,
      collected: recovery.collected_at !== null,
    })),
  };
}
