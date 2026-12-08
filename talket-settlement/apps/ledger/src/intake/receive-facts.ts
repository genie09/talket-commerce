import type { PurchaseConfirmedEvent, SessionEndedEvent } from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { Pool, PoolConnection } from "mysql2/promise";
import { fail, succeed, type CommandResult } from "../result";
import { processEvent } from "./process-event";

// 확정·회차 종료 수신. 사실만 적고 발생은 만들지 않는다. 발생은 tick(now)이 만든다.

export async function receivePurchaseConfirmed(
  pool: Pool,
  event: PurchaseConfirmedEvent,
): Promise<CommandResult<{ confirmedLineIds: string[] }>> {
  const lineIds = [...new Set(event.lineIds)];
  return processEvent(pool, event, event.orderId, {
    replay: async () => ({ confirmedLineIds: lineIds }),
    run: async (connection) => {
      const [found] = await connection.query<RowDataPacket[]>(
        `SELECT DISTINCT target_id FROM share_targets
          WHERE order_id = ? AND target_type = 'LINE' AND target_id IN (?) FOR UPDATE`,
        [event.orderId, lineIds],
      );
      const known = new Set(found.map((row) => String(row.target_id)));
      const missing = lineIds.filter((id) => !known.has(id));
      if (missing.length > 0) return fail(`unknown-line:${missing.join(",")}`);
      // 확정 시각은 한 번만 적는다. 구매확정 철회는 아직 다루지 않는다.
      await connection.query(
        `UPDATE share_targets SET confirmed_at = ?
          WHERE order_id = ? AND target_type = 'LINE' AND target_id IN (?) AND confirmed_at IS NULL`,
        [new Date(event.occurredAt), event.orderId, lineIds],
      );
      return succeed({ confirmedLineIds: lineIds });
    },
  });
}

export async function receiveSessionEnded(pool: Pool, event: SessionEndedEvent): Promise<CommandResult<{ lines: number }>> {
  const count = async (connection: PoolConnection) => {
    const [rows] = await connection.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS n FROM share_targets WHERE session_id = ?",
      [event.sessionId],
    );
    return { lines: Number(rows[0]?.n) };
  };
  return processEvent(pool, event, null, {
    replay: count,
    run: async (connection) => {
      await connection.query(
        "UPDATE share_targets SET session_ended_at = ? WHERE session_id = ? AND session_ended_at IS NULL",
        [new Date(event.occurredAt), event.sessionId],
      );
      return succeed(await count(connection));
    },
  });
}
