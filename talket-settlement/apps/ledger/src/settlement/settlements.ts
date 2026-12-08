import {
  DEFAULT_CURRENCY,
  DEFAULT_NEGATIVE_BALANCE_POLICY,
  PLATFORM_RECIPIENT_ID,
  editDeadline,
  negativeAtRequest,
  routeLateGroup,
  summarize,
  type NegativeBalancePolicy,
  type SettlementMethod,
  type SettlementPhase,
  type SettlementSummary,
} from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { Pool, PoolConnection } from "mysql2/promise";
import { withTransaction } from "../database/tx";
import { fail, succeed, type CommandResult } from "../result";
import {
  activeItems,
  heldTargets,
  includeItems,
  releaseItems,
  unsettledItems,
  type IncludedItem,
  type LedgerItem,
} from "./ledger-items";
import { transferFigures } from "./transfers";

// 정산 건 운영 (노션 정산 요구사항).
// - 정기정산: 기간 끝까지 생긴 원장 행을 파트너별 DRAFT로 모은다. 수정 마감 전까지 다시 모으고, 거래를 수동정산으로 옮길 수 있다.
// - 수정 마감(정기) / 발행(수동) 때 수취인별 지급 건 금액을 고정하고 REQUESTED가 된다. 그 뒤 거래 목록은 바뀌지 않는다.
// - 마감 뒤에 생긴 행(취소·환불)은 routeLateItems가 보낸다: 덜 지급한 수취인 건의 조정액(LATE), 아니면 정책대로 사후 회수 또는 다음 정산.
// - 음수 수취인은 지급 건이 되지 않는다. 기본 정책(RECOVER_AFTER)은 사후 회수, 대안(OFFSET_NEXT_PERIOD)은 다음 정산 건으로 넘긴다.

export type SettlementOptions = { negativeBalancePolicy?: NegativeBalancePolicy };

type SettlementRow = RowDataPacket & {
  id: number;
  partner_id: string;
  name: string;
  method: SettlementMethod;
  phase: SettlementPhase;
  period_start: Date | null;
  period_end: Date | null;
  scheduled_payout_on: string;
  edit_deadline_at: Date;
  currency: string;
};

async function lockSettlement(connection: PoolConnection, id: number): Promise<SettlementRow | null> {
  const [rows] = await connection.query<SettlementRow[]>("SELECT * FROM settlements WHERE id = ? FOR UPDATE", [id]);
  return rows[0] ?? null;
}

const policyOf = (options: SettlementOptions) => options.negativeBalancePolicy ?? DEFAULT_NEGATIVE_BALANCE_POLICY;

// ---------------------------------------------------------------- 정기정산

export type RegularRun = {
  periodStart: Date;
  periodEnd: Date;
  payoutOn: string;
  name: string;
  at: Date;
};

/**
 * 정기정산 DRAFT 생성 (노션: 9/1 nn시, 8월 구매확정 거래를 집계). 정기정산 계약 파트너마다 하나.
 * 모을 행이 없는 파트너는 만들지 않는다. 같은 기간을 다시 돌리면 이미 만든 건을 다시 모으기만 한다.
 */
export async function createRegularDrafts(pool: Pool, run: RegularRun, options: SettlementOptions = {}): Promise<number[]> {
  const [partners] = await pool.query<RowDataPacket[]>(
    `SELECT p.id FROM partners p
      WHERE (SELECT c.settlement_method FROM partner_contracts c
              WHERE c.partner_id = p.id AND c.effective_from <= ? ORDER BY c.version DESC LIMIT 1) = 'REGULAR'
      ORDER BY p.id`,
    [run.at],
  );
  const created: number[] = [];
  for (const { id: partnerId } of partners) {
    const settlementId = await withTransaction(pool, async (connection) => {
      await connection.query(
        `INSERT INTO settlements
          (partner_id, name, method, phase, period_start, period_end, scheduled_payout_on, edit_deadline_at, currency, created_at)
         VALUES (?, ?, 'REGULAR', 'DRAFT', ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
        [partnerId, run.name, run.periodStart, run.periodEnd, run.payoutOn, editDeadline(run.payoutOn), DEFAULT_CURRENCY, run.at],
      );
      const [[row]] = await connection.query<RowDataPacket[]>("SELECT LAST_INSERT_ID() AS id");
      const id = Number(row?.id);
      const settlement = await lockSettlement(connection, id);
      if (!settlement || settlement.phase !== "DRAFT") return null;
      await collect(connection, settlement, run.at, policyOf(options));
      if ((await activeItems(connection, id)).length === 0) {
        await connection.query("DELETE FROM settlements WHERE id = ?", [id]);
        return null;
      }
      return id;
    });
    if (settlementId !== null) created.push(settlementId);
  }
  return created;
}

/**
 * 정산 건에 행을 다시 모은다 (DRAFT 동안).
 * - 이 건에 든 발생에 딸린 새 행(마감 전 환불 등)은 기간과 관계없이 따라 들어온다.
 * - 이 건에 든 거래 건의 새 조정 행도 따라 들어온다.
 * - 정기정산은 기간 끝 전에 생긴 나머지 행을 가져간다 (지난 기간에 넘어온 행 포함).
 * - 보류된 거래 건은 빼고, 이미 들어 있던 행도 뺀다 (노션: 정산보류 → 집계 제외).
 */
async function collect(connection: PoolConnection, settlement: SettlementRow, at: Date, policy: NegativeBalancePolicy) {
  await routeLate(connection, at, policy, settlement.partner_id);
  const held = await heldTargets(connection);
  const current = await activeItems(connection, settlement.id);
  await releaseItems(
    connection,
    current.filter((item) => held.has(item.targetRef)).map((item) => item.id),
    "target-held",
    at,
  );
  const targets = new Set(current.filter((item) => !held.has(item.targetRef)).map((item) => item.targetRef));
  // 다른 DRAFT(예: 수동정산 초안)가 잡고 있는 거래 건의 새 행은 그 초안이 가져간다.
  const [elsewhere] = await connection.query<RowDataPacket[]>(
    `SELECT DISTINCT i.target_ref FROM settlement_items i JOIN settlements s ON s.id = i.settlement_id
      WHERE i.active = 1 AND s.phase = 'DRAFT' AND s.id <> ? AND s.partner_id = ?`,
    [settlement.id, settlement.partner_id],
  );
  const draftedElsewhere = new Set(elsewhere.map((row) => Number(row.target_ref)));
  const candidates = await unsettledItems(connection, { partnerId: settlement.partner_id });
  const take = candidates.filter((item) => {
    if (held.has(item.targetRef) || draftedElsewhere.has(item.targetRef)) return false;
    if (item.originSettlementId === settlement.id) return true;
    // 다른 DRAFT에 든 발생의 행은 그 건이 가져간다. 마감된 건의 행은 routeLate가 남긴 것(다음 정산으로 넘김)이다.
    if (item.originSettlementId !== null && item.originPhase === "DRAFT") return false;
    if (item.originSettlementId === null && targets.has(item.targetRef)) return true;
    return settlement.method === "REGULAR" && settlement.period_end !== null && item.occurredAt < settlement.period_end;
  });
  await includeItems(connection, settlement.id, take, "REGULAR", at);
}

// ---------------------------------------------------------------- 마감·발행

/** 수정 마감 시각이 지난 정기정산 DRAFT를 REQUESTED로. 노션: 9/9 10시 지급 준비 알림 = 수정 마감. */
export async function closeDueDrafts(pool: Pool, now: Date, options: SettlementOptions = {}): Promise<number[]> {
  const [due] = await pool.query<RowDataPacket[]>(
    "SELECT id FROM settlements WHERE method = 'REGULAR' AND phase = 'DRAFT' AND edit_deadline_at <= ? ORDER BY id",
    [now],
  );
  const closed: number[] = [];
  for (const { id } of due) {
    const result = await withTransaction(pool, (connection) => request(connection, Number(id), "REGULAR", now, policyOf(options)));
    if (result.ok) closed.push(Number(id));
  }
  return closed;
}

/** 수동정산 명세서 발행. 발행과 REQUESTED와 파트너 공개가 한 번에 일어난다. */
export async function issueManual(
  pool: Pool,
  settlementId: number,
  at: Date,
  options: SettlementOptions = {},
): Promise<CommandResult<{ transfers: number }>> {
  return withTransaction(pool, (connection) => request(connection, settlementId, "MANUAL", at, policyOf(options)));
}

async function request(
  connection: PoolConnection,
  settlementId: number,
  method: SettlementMethod,
  at: Date,
  policy: NegativeBalancePolicy,
): Promise<CommandResult<{ transfers: number }>> {
  const settlement = await lockSettlement(connection, settlementId);
  if (!settlement) return fail("unknown-settlement");
  if (settlement.method !== method) return fail(`not-${method.toLowerCase()}`);
  if (settlement.phase !== "DRAFT") return fail(`not-draft:${settlement.phase}`);
  await collect(connection, settlement, at, policy);

  const items = await activeItems(connection, settlementId);
  const byRecipient = groupBy(items.filter((item) => item.recipientId !== PLATFORM_RECIPIENT_ID), (item) => item.recipientId);
  let transfers = 0;
  for (const [recipientId, rows] of byRecipient) {
    const total = rows.reduce((sum, item) => sum + item.amount, 0);
    if (total > 0) {
      await connection.query(
        "INSERT INTO settlement_transfers (settlement_id, recipient_id, amount, currency, created_at) VALUES (?, ?, ?, ?, ?)",
        [settlementId, recipientId, total, settlement.currency, at],
      );
      transfers += 1;
    } else if (total < 0) {
      // 음수 수취인: 지급 건을 만들지 않는다.
      if (negativeAtRequest(policy) === "RECOVERY") {
        const recoveryId = await openRecovery(connection, settlementId, recipientId, -total, settlement.currency, "NEGATIVE_AT_REQUEST", at);
        await connection.query("UPDATE settlement_items SET route = 'RECOVERY', recovery_id = ? WHERE id IN (?)", [
          recoveryId,
          rows.map((item) => item.id),
        ]);
      } else {
        await releaseItems(connection, rows.map((item) => item.id), "carried-negative", at);
      }
    }
  }
  await connection.query("UPDATE settlements SET phase = 'REQUESTED', requested_at = ? WHERE id = ?", [at, settlementId]);
  return succeed({ transfers });
}

async function openRecovery(
  connection: PoolConnection,
  settlementId: number,
  recipientId: string,
  amount: number,
  currency: string,
  reason: string,
  at: Date,
): Promise<number> {
  const [result] = await connection.query(
    "INSERT INTO recoveries (settlement_id, recipient_id, amount, currency, reason, opened_at) VALUES (?, ?, ?, ?, ?, ?)",
    [settlementId, recipientId, amount, currency, reason, at],
  );
  return Number((result as { insertId: number }).insertId);
}

// ---------------------------------------------------------------- 마감 뒤에 생긴 행

/**
 * 마감된 정산 건에 든 발생에 딸린 새 행(마감 뒤 환불의 역분개·원천징수 차액)을 보낸다.
 * 수신자·정산 건 묶음의 합으로 정한다. 역분개와 원천징수 차액이 따로 가면 회수액이 어긋나기 때문이다.
 * 노션: REQUESTED 이후 취소는 거래 목록을 바꾸지 않고, 미지급 수취인은 조정액, 이미 지급한 금액은 사후 회수.
 */
export async function routeLateItems(pool: Pool, at: Date, options: SettlementOptions = {}): Promise<void> {
  await withTransaction(pool, (connection) => routeLate(connection, at, policyOf(options), null));
}

async function routeLate(connection: PoolConnection, at: Date, policy: NegativeBalancePolicy, partnerId: string | null) {
  const candidates = (await unsettledItems(connection, partnerId ? { partnerId } : {})).filter(
    (item) => item.originSettlementId !== null && item.originPhase === "REQUESTED",
  );
  const groups = groupBy(candidates, (item) => `${item.originSettlementId}|${item.recipientId}`);
  for (const rows of groups.values()) {
    const first = rows[0] as LedgerItem;
    const settlementId = first.originSettlementId as number;
    await connection.query("SELECT id FROM settlements WHERE id = ? FOR UPDATE", [settlementId]);
    await connection.query("SELECT id FROM settlement_transfers WHERE settlement_id = ? AND recipient_id = ? FOR UPDATE", [
      settlementId,
      first.recipientId,
    ]);
    const [transfer] = await transferFigures(connection, { settlementId, recipientId: first.recipientId });
    const net = rows.reduce((sum, item) => sum + item.amount, 0);
    const route = routeLateGroup({ recipientId: first.recipientId, net, remaining: transfer ? transfer.remaining : null }, policy);
    if (route === "LATE") {
      await includeItems(connection, settlementId, rows, "LATE", at);
    } else if (route === "RECOVERY") {
      const recoveryId = await openRecovery(connection, settlementId, first.recipientId, -net, first.currency, "AFTER_PAYOUT", at);
      await includeItems(connection, settlementId, rows, "RECOVERY", at, recoveryId);
    }
    // CARRY: 그대로 둔다. 다음 정기정산이 가져간다.
  }
}

// ---------------------------------------------------------------- 수동정산

export async function createManualDraft(
  pool: Pool,
  input: { partnerId: string; name: string; payoutOn: string; at: Date },
): Promise<number> {
  const [result] = await pool.query(
    `INSERT INTO settlements (partner_id, name, method, phase, scheduled_payout_on, edit_deadline_at, currency, created_at)
     VALUES (?, ?, 'MANUAL', 'DRAFT', ?, ?, ?, ?)`,
    [input.partnerId, input.name, input.payoutOn, editDeadline(input.payoutOn), DEFAULT_CURRENCY, input.at],
  );
  return Number((result as { insertId: number }).insertId);
}

/** 수동정산 초안에 아직 어느 정산 건에도 없는 거래 건을 넣는다. 다른 정산 건에 든 거래는 고를 수 없다. */
export async function addToManual(
  pool: Pool,
  input: { settlementId: number; targetRefs: number[]; at: Date },
): Promise<CommandResult<{ items: number }>> {
  return withTransaction(pool, async (connection) => {
    const settlement = await lockSettlement(connection, input.settlementId);
    if (!settlement || settlement.method !== "MANUAL") return fail("not-manual");
    if (settlement.phase !== "DRAFT") return fail(`not-draft:${settlement.phase}`);
    const taken = await activeElsewhere(connection, input.targetRefs, input.settlementId);
    if (taken.length > 0) return fail(`target-in-other-settlement:${taken.join(",")}`);
    const held = await heldTargets(connection);
    const heldRef = input.targetRefs.find((ref) => held.has(ref));
    if (heldRef !== undefined) return fail(`target-held:${heldRef}`);
    const items = (await unsettledItems(connection, { targetRefs: input.targetRefs })).filter(
      (item) => item.partnerId === settlement.partner_id,
    );
    if (items.length === 0) return fail("nothing-to-add");
    await includeItems(connection, input.settlementId, items, "REGULAR", input.at);
    return succeed({ items: items.length });
  });
}

async function activeElsewhere(connection: PoolConnection, targetRefs: readonly number[], settlementId: number): Promise<number[]> {
  if (targetRefs.length === 0) return [];
  const [rows] = await connection.query<RowDataPacket[]>(
    "SELECT DISTINCT target_ref FROM settlement_items WHERE active = 1 AND target_ref IN (?) AND settlement_id <> ? ORDER BY target_ref",
    [[...targetRefs], settlementId],
  );
  return rows.map((row) => Number(row.target_ref));
}

export type MovePreview = {
  // 옮길 거래 건 수.
  targets: number;
  // 옮길 거래대금 (플랫폼 몫 포함)·수수료.
  sales: number;
  fee: number;
  // 정기정산 정산총액, 옮기기 전과 뒤.
  totalBefore: number;
  totalAfter: number;
};

/**
 * 정기정산 DRAFT에서 거래를 수동정산으로 옮긴다 (노션 정책 2, 9/1~9/9 마감 전).
 * 사유는 이동 이력(release_reason)에 남는다. dryRun이면 미리보기만 돌려준다 (분리할 거래 / 차감 거래대금 / 변경 수수료 / 변경 후 정기정산액).
 */
export async function moveToManual(
  pool: Pool,
  input: { fromId: number; toId: number; targetRefs: number[]; reason: string; at: Date; dryRun?: boolean },
): Promise<CommandResult<MovePreview>> {
  return withTransaction(pool, async (connection) => {
    if (!input.reason.trim()) return fail("reason-required");
    const from = await lockSettlement(connection, input.fromId);
    const to = await lockSettlement(connection, input.toId);
    if (!from || from.method !== "REGULAR") return fail("from-not-regular");
    if (!to || to.method !== "MANUAL") return fail("to-not-manual");
    if (from.partner_id !== to.partner_id) return fail("different-partner");
    if (from.phase !== "DRAFT" || to.phase !== "DRAFT") return fail("not-draft");
    if (input.at >= from.edit_deadline_at) return fail("edit-deadline-passed");

    const items = await activeItems(connection, input.fromId);
    const refs = new Set(input.targetRefs);
    const moving = items.filter((item) => refs.has(item.targetRef));
    const missing = input.targetRefs.filter((ref) => !moving.some((item) => item.targetRef === ref));
    if (missing.length > 0) return fail(`target-not-in-settlement:${missing.join(",")}`);

    const before = summarize(items);
    const moved = summarize(moving);
    const after = summarize(items.filter((item) => !refs.has(item.targetRef)));
    const preview: MovePreview = {
      targets: refs.size,
      sales: moved.sales,
      fee: moved.fee,
      totalBefore: before.total,
      totalAfter: after.total,
    };
    if (input.dryRun) return succeed(preview);

    await releaseItems(connection, moving.map((item) => item.id), `moved-to:${input.toId}:${input.reason}`, input.at);
    const [ledgerRows] = await connection.query<RowDataPacket[]>(
      "SELECT * FROM settlement_items WHERE id IN (?)",
      [moving.map((item) => item.id)],
    );
    await includeItems(
      connection,
      input.toId,
      ledgerRows.map((row) => ({
        itemType: row.item_type,
        itemId: Number(row.item_id),
        targetRef: Number(row.target_ref),
        partnerId: from.partner_id,
        recipientId: row.recipient_id,
        amount: Number(row.amount),
        currency: row.currency,
        occurredAt: row.occurred_at,
        originAccrualId: row.origin_accrual_id === null ? null : Number(row.origin_accrual_id),
        originSettlementId: null,
        originPhase: null,
      })),
      "REGULAR",
      input.at,
    );
    return succeed(preview);
  });
}

// ---------------------------------------------------------------- 취소

/**
 * 정산 건 취소. 아무 수취인에게도 지급하지 않았을 때만 (노션). 든 행은 풀려서 다음 정산 건이 다시 모은다.
 * 사후 회수를 연 건은 취소하지 않는다 (회수는 지우지 않는 원장 행이다).
 */
export async function cancelSettlement(
  pool: Pool,
  input: { settlementId: number; reason: string; at: Date },
): Promise<CommandResult<{ released: number }>> {
  return withTransaction(pool, async (connection) => {
    if (!input.reason.trim()) return fail("reason-required");
    const settlement = await lockSettlement(connection, input.settlementId);
    if (!settlement) return fail("unknown-settlement");
    if (settlement.phase === "CANCELED") return fail("already-canceled");
    const [paid] = await connection.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM payouts p JOIN settlement_transfers t ON t.id = p.transfer_id
        WHERE t.settlement_id = ? AND p.result = 'SUCCEEDED'`,
      [input.settlementId],
    );
    if (Number(paid[0]?.n) > 0) return fail("already-paid");
    const [recoveries] = await connection.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM recoveries WHERE settlement_id = ?", [
      input.settlementId,
    ]);
    if (Number(recoveries[0]?.n) > 0) return fail("has-recoveries");

    const items = await activeItems(connection, input.settlementId);
    await releaseItems(connection, items.map((item) => item.id), `canceled:${input.reason}`, input.at);
    await connection.query("UPDATE settlements SET phase = 'CANCELED', canceled_at = ?, cancel_reason = ? WHERE id = ?", [
      input.at,
      input.reason.slice(0, 200),
      input.settlementId,
    ]);
    return succeed({ released: items.length });
  });
}

// ---------------------------------------------------------------- 공용

export function summaryOf(items: readonly IncludedItem[]): SettlementSummary {
  return summarize(items);
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = groups.get(k);
    if (list) list.push(row);
    else groups.set(k, [row]);
  }
  return groups;
}
