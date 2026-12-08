import type { IntakeEvent } from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { Pool, PoolConnection } from "mysql2/promise";
import { isDuplicateOrDeadlock, withTransaction } from "../database/tx";
import { fail, succeed, type CommandResult } from "../result";

// 이벤트 처리의 공통 틀.
// 1. 이벤트를 수신함에 먼저 커밋한다 (이벤트 id 유니크 = 멱등 키).
// 2. 한 트랜잭션에서 이벤트 행을 잠그고, 이미 처리됐으면 replay를 돌려준다.
// 3. work가 거절하면 트랜잭션을 통째로 되돌리고 last_error에 이유를 남긴다. 이벤트는 다시 보낼 수 있다.

const MAX_ATTEMPTS = 3;

class Refusal extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export type EventWork<T> = {
  // 처리. 이미 같은 결과가 있으면 replay: true로 돌려준다.
  run: (connection: PoolConnection) => Promise<CommandResult<T>>;
  // 이미 처리된 이벤트의 결과를 다시 읽는다.
  replay: (connection: PoolConnection) => Promise<T>;
};

export async function processEvent<T>(
  pool: Pool,
  event: IntakeEvent,
  orderId: string | null,
  work: EventWork<T>,
): Promise<CommandResult<T>> {
  await pool.query(
    `INSERT INTO intake_events (id, type, order_id, payload, occurred_at) VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE id = id`,
    [event.id, event.type, orderId, JSON.stringify(event), new Date(event.occurredAt)],
  );

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await withTransaction(pool, async (connection) => {
        const [locked] = await connection.query<RowDataPacket[]>(
          "SELECT type, processed_at FROM intake_events WHERE id = ? FOR UPDATE",
          [event.id],
        );
        if (locked[0]?.type !== event.type) throw new Refusal("event-id-reused-for-another-type");
        if (locked[0]?.processed_at) return succeed(await work.replay(connection), true);

        const result = await work.run(connection);
        if (!result.ok) throw new Refusal(result.reason);
        await connection.query(
          "UPDATE intake_events SET processed_at = CURRENT_TIMESTAMP(3), last_error = NULL WHERE id = ?",
          [event.id],
        );
        return result;
      });
    } catch (error) {
      if (error instanceof Refusal) {
        await pool.query("UPDATE intake_events SET last_error = ? WHERE id = ? AND processed_at IS NULL", [
          error.reason.slice(0, 200),
          event.id,
        ]);
        return fail(error.reason);
      }
      // 같은 결제·대상을 다른 이벤트가 동시에 쓰는 중이면 유니크 키나 교착에 걸린다. 다시 보면 replay가 된다.
      if (attempt < MAX_ATTEMPTS && isDuplicateOrDeadlock(error)) continue;
      throw error;
    }
  }
}
