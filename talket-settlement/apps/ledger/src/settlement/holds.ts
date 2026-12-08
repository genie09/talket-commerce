import type { HoldScope } from "@talket-settlement/domain";
import type { Pool } from "mysql2/promise";
import { fail, succeed, type CommandResult } from "../result";

// 보류 (노션 3단계 + 정산 건 전체). 금액은 바꾸지 않는다. 사유·시각을 남기고, 해제는 released_at만 채운다.
// - TARGET(거래 건, share_targets.id): DRAFT 집계에서 빠진다. 마감 뒤에는 거래 목록이 고정되므로 지급 건 보류를 쓴다.
// - TRANSFER / SETTLEMENT / PARTNER: 지급만 멈춘다. 다른 수취인은 지급할 수 있다.

export async function placeHold(
  pool: Pool,
  input: { scope: HoldScope; targetId: string | number; reason: string; at: Date },
): Promise<CommandResult<number>> {
  if (!input.reason.trim()) return fail("reason-required");
  const [result] = await pool.query("INSERT INTO holds (scope, target_id, reason, held_at) VALUES (?, ?, ?, ?)", [
    input.scope,
    String(input.targetId),
    input.reason.slice(0, 200),
    input.at,
  ]);
  return succeed(Number((result as { insertId: number }).insertId));
}

export async function releaseHold(pool: Pool, holdId: number, at: Date): Promise<CommandResult<null>> {
  const [result] = await pool.query("UPDATE holds SET released_at = ? WHERE id = ? AND released_at IS NULL", [at, holdId]);
  if ((result as { affectedRows: number }).affectedRows === 0) return fail("hold-not-active");
  return succeed(null);
}
