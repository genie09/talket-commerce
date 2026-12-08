import {
  checkAdjustmentPolicy,
  type AdjustmentAction,
  type AdjustmentConditions,
  type AdjustmentPolicy,
} from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { Pool, PoolConnection } from "mysql2/promise";
import { fail, succeed, type CommandResult } from "../result";

export type AdjustmentPolicyInput = {
  name: string;
  position: number;
  conditions: AdjustmentConditions;
  action: AdjustmentAction;
  toRef?: string | null;
  effectiveFrom: Date;
  effectiveTo?: Date | null;
};

export async function createAdjustmentPolicy(pool: Pool, input: AdjustmentPolicyInput): Promise<CommandResult<number>> {
  const toRef = input.toRef ?? null;
  const shape = checkAdjustmentPolicy({ action: input.action, toRef });
  if (!shape.ok) return fail(shape.reason);
  const [result] = await pool.query(
    `INSERT INTO adjustment_policies (name, position, match_conditions, action, to_ref, effective_from, effective_to)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [input.name, input.position, JSON.stringify(input.conditions), input.action, toRef, input.effectiveFrom, input.effectiveTo ?? null],
  );
  return succeed(Number((result as { insertId: number }).insertId));
}

/** 정책을 닫는다. 새 정책은 새 행으로 만든다. */
export async function closeAdjustmentPolicy(pool: Pool, id: number, at: Date): Promise<void> {
  await pool.query("UPDATE adjustment_policies SET effective_to = ? WHERE id = ? AND effective_to IS NULL", [at, id]);
}

type PolicyRow = RowDataPacket & {
  id: number;
  position: number;
  match_conditions: AdjustmentConditions;
  action: AdjustmentAction;
  to_ref: string | null;
  effective_from: Date;
  effective_to: Date | null;
};

export async function loadAdjustmentPolicies(connection: PoolConnection, at: Date): Promise<AdjustmentPolicy[]> {
  const [rows] = await connection.query<PolicyRow[]>(
    `SELECT id, position, match_conditions, action, to_ref, effective_from, effective_to
       FROM adjustment_policies
      WHERE effective_from <= ? AND (effective_to IS NULL OR effective_to > ?)`,
    [at, at],
  );
  return rows.map((row) => ({
    id: Number(row.id),
    position: row.position,
    conditions: row.match_conditions,
    action: row.action,
    toRef: row.to_ref,
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
  }));
}
