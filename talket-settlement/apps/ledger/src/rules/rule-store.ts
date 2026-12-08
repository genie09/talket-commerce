import { checkBundle, type MatchConditions, type RuleBundle, type RuleRecipient } from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { Pool, PoolConnection } from "mysql2/promise";
import { withTransaction } from "../database/tx";
import { fail, succeed, type CommandResult } from "../result";

export type BundleInput = {
  name: string;
  position: number;
  conditions: MatchConditions;
  effectiveFrom: Date;
  effectiveTo?: Date | null;
  recipients: RuleRecipient[];
};

/** 묶음 모양을 검사하고 저장한다. 금액이 맞는지는 판매 때 줄 금액으로 다시 검사한다. */
export async function createRuleBundle(pool: Pool, input: BundleInput): Promise<CommandResult<number>> {
  const shape = checkBundle(input.recipients);
  if (!shape.ok) return fail(shape.reason);
  return withTransaction(pool, async (connection) => {
    const [result] = await connection.query(
      "INSERT INTO rule_bundles (name, position, match_conditions, effective_from, effective_to) VALUES (?, ?, ?, ?, ?)",
      [input.name, input.position, JSON.stringify(input.conditions), input.effectiveFrom, input.effectiveTo ?? null],
    );
    const bundleId = Number((result as { insertId: number }).insertId);
    for (const r of input.recipients) {
      await connection.query(
        `INSERT INTO rule_recipients
          (bundle_id, recipient_ref, role, kind, rate_bps, fixed_amount, min_amount, max_amount, position)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          bundleId,
          r.recipientRef,
          r.role,
          r.kind,
          r.rateBps ?? null,
          r.fixedAmount ?? null,
          r.minAmount ?? null,
          r.maxAmount ?? null,
          r.position,
        ],
      );
    }
    return succeed(bundleId);
  });
}

type BundleRow = RowDataPacket & {
  id: number;
  position: number;
  match_conditions: MatchConditions;
  effective_from: Date;
  effective_to: Date | null;
};

type RecipientRow = RowDataPacket & {
  bundle_id: number;
  recipient_ref: string;
  role: string;
  kind: RuleRecipient["kind"];
  rate_bps: number | null;
  fixed_amount: number | null;
  min_amount: number | null;
  max_amount: number | null;
  position: number;
};

/** at 시점에 유효한 묶음 전부. 매칭 순서는 domain matchBundle이 정한다. */
export async function loadBundles(connection: PoolConnection, at: Date): Promise<RuleBundle[]> {
  const [bundles] = await connection.query<BundleRow[]>(
    `SELECT id, position, match_conditions, effective_from, effective_to
       FROM rule_bundles
      WHERE effective_from <= ? AND (effective_to IS NULL OR effective_to > ?)`,
    [at, at],
  );
  if (bundles.length === 0) return [];
  const [recipients] = await connection.query<RecipientRow[]>(
    `SELECT bundle_id, recipient_ref, role, kind, rate_bps, fixed_amount, min_amount, max_amount, position
       FROM rule_recipients WHERE bundle_id IN (?)`,
    [bundles.map((b) => b.id)],
  );
  return bundles.map((b) => ({
    id: Number(b.id),
    position: b.position,
    conditions: b.match_conditions,
    effectiveFrom: b.effective_from,
    effectiveTo: b.effective_to,
    recipients: recipients
      .filter((r) => Number(r.bundle_id) === Number(b.id))
      .map((r) => ({
        recipientRef: r.recipient_ref,
        role: r.role,
        kind: r.kind,
        rateBps: r.rate_bps,
        fixedAmount: nullableNumber(r.fixed_amount),
        minAmount: nullableNumber(r.min_amount),
        maxAmount: nullableNumber(r.max_amount),
        position: r.position,
      })),
  }));
}

function nullableNumber(value: number | string | null): number | null {
  return value === null ? null : Number(value);
}
