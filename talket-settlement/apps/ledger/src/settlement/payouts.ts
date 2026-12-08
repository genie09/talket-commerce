import type { RowDataPacket } from "mysql2";
import type { Pool } from "mysql2/promise";
import { withTransaction } from "../database/tx";
import { fail, succeed, type CommandResult } from "../result";
import { transferFigures } from "./transfers";

// 지급기록 (노션 2안: 실제 지급을 기록하고 시스템이 집계). 한 지급 건을 여러 번 나눠 지급할 수 있다.
// - external_ref(이체 증빙)가 멱등 키다. 같은 증빙을 다시 보내면 처음 기록을 돌려준다.
// - 성공 지급은 REQUESTED 건에서, 보류·지급 차단이 없을 때, 남은 지급액까지만.
// - 실패 지급도 행으로 남기고, 그 수신자를 정산중지(PARTNER 보류)한다 (노션: 송금실패 시 정산중지).

export type PayoutInput = {
  transferId: number;
  amount: number;
  externalRef: string;
  paidAt: Date;
  result?: "SUCCEEDED" | "FAILED";
};

export async function recordPayout(pool: Pool, input: PayoutInput): Promise<CommandResult<{ payoutId: number; remaining: number }>> {
  const result = input.result ?? "SUCCEEDED";
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0) return fail("bad-amount");
  if (!input.externalRef) return fail("external-ref-required");
  return withTransaction(pool, async (connection) => {
    const [transfers] = await connection.query<RowDataPacket[]>(
      `SELECT t.id, t.recipient_id, t.currency, s.phase FROM settlement_transfers t JOIN settlements s ON s.id = t.settlement_id
        WHERE t.id = ? FOR UPDATE`,
      [input.transferId],
    );
    const transfer = transfers[0];
    if (!transfer) return fail("unknown-transfer");

    const [existing] = await connection.query<RowDataPacket[]>(
      "SELECT id, amount, result FROM payouts WHERE transfer_id = ? AND external_ref = ?",
      [input.transferId, input.externalRef],
    );
    if (existing[0]) {
      if (Number(existing[0].amount) !== input.amount || existing[0].result !== result) return fail("external-ref-reused");
      const [figures] = await transferFigures(connection, { transferId: input.transferId });
      return succeed({ payoutId: Number(existing[0].id), remaining: figures?.remaining ?? 0 }, true);
    }
    if (transfer.phase !== "REQUESTED") return fail(`settlement-not-requested:${transfer.phase}`);

    const [figures] = await transferFigures(connection, { transferId: input.transferId });
    if (!figures) return fail("unknown-transfer");
    if (result === "SUCCEEDED") {
      if (figures.holds.length > 0) return fail(`on-hold:${figures.holds.join(",")}`);
      if (input.amount > figures.remaining) return fail(`exceeds-remaining:${input.amount}>${figures.remaining}`);
    }
    const [inserted] = await connection.query(
      `INSERT INTO payouts (transfer_id, recipient_id, amount, currency, result, external_ref, paid_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [input.transferId, transfer.recipient_id, input.amount, transfer.currency, result, input.externalRef, input.paidAt],
    );
    if (result === "FAILED") {
      await connection.query("INSERT INTO holds (scope, target_id, reason, held_at) VALUES ('PARTNER', ?, ?, ?)", [
        transfer.recipient_id,
        `payout-failed:${input.externalRef}`.slice(0, 200),
        input.paidAt,
      ]);
    }
    return succeed({
      payoutId: Number((inserted as { insertId: number }).insertId),
      remaining: figures.remaining - (result === "SUCCEEDED" ? input.amount : 0),
    });
  });
}

/** 사후 회수 완료. 금액은 연 금액 그대로 한 번에 회수한다 (분할 회수는 아직 없다). */
export async function recordRecoveryCollected(pool: Pool, recoveryId: number, at: Date): Promise<CommandResult<null>> {
  const [result] = await pool.query("UPDATE recoveries SET collected_at = ? WHERE id = ? AND collected_at IS NULL", [at, recoveryId]);
  if ((result as { affectedRows: number }).affectedRows === 0) return fail("recovery-not-open");
  return succeed(null);
}
