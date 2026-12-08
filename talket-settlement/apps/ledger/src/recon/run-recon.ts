import {
  lineDueAt,
  reconcile,
  reconClasses,
  type IntakeEvent,
  type OurRecord,
  type PgRecord,
  type ProductKind,
  type ReconClass,
  type ReconRow,
} from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { Pool } from "mysql2/promise";
import { withTransaction } from "../database/tx";
import { checkInvariants } from "../invariants";

// 매일 도는 대사·검사 배치 (PLAN 6단계, 8절 "매일 보정·대사 배치").
// 1. PG 대사: 창(window) 안의 PG 기록과 처리된 이벤트를 키로 맞춘다. 상대편은 창 밖까지 찾는다 (자정 근처 시차로 거짓 불일치가 나지 않게).
// 2. 받았지만 처리하지 못한 이벤트 (last_error).
// 3. 오래 발생하지 않은 거래 건: 확정·회차 종료 이벤트가 빠졌거나 tick이 돌지 않은 것. PG에는 안 보이는 누락이다.
// 4. 원장 불변 조건 (invariants.ts).
// 결과는 recon_runs / recon_results에 남긴다. 같은 run id로 다시 돌리면 갈아 끼운다.

export type StaleTarget = {
  paymentId: string;
  targetId: string;
  productKind: ProductKind;
  paidAt: Date;
  // 무엇이 없어서 발생하지 않았나: 빠진 이벤트 이름, 또는 TICK(발생 시점은 지났는데 tick이 안 돌았음).
  missing: "PURCHASE_CONFIRMED" | "SESSION_ENDED" | "TICK";
};

export type UnprocessedEvent = { id: string; type: string; lastError: string | null; receivedAt: Date };

export type ReconReport = {
  runId: string;
  counts: Record<ReconClass, number>;
  rows: (ReconRow & { note: string | null })[];
  unprocessed: UnprocessedEvent[];
  stale: StaleTarget[];
  invariantViolations: string[];
};

export type ReconRun = {
  runId: string;
  from: Date;
  to: Date;
  // 이 시각 전에 결제됐는데 아직 발생하지 않은 거래 건을 본다. 정책 값(예: 자동 구매확정 기한)을 호출하는 쪽이 정한다.
  staleBefore: Date;
  at: Date;
};

const REFUND_TYPES = ["LINE_REFUNDED", "DELIVERY_FEE_REFUNDED"] as const;

export async function runRecon(pool: Pool, run: ReconRun): Promise<ReconReport> {
  // 1. PG 대사
  const pgInWindow = await pgRecords(pool, "occurred_at >= ? AND occurred_at < ?", [run.from, run.to]);
  const oursInWindow = await ourRecords(pool, "e.occurred_at >= ? AND e.occurred_at < ?", [run.from, run.to]);
  const pgKeys = (kind: string, records: readonly { kind: string; key: string }[]) =>
    records.filter((r) => r.kind === kind).map((r) => r.key);
  const oursForPg = await ourRecordsByKey(pool, pgKeys("PAYMENT", pgInWindow), pgKeys("CANCEL", pgInWindow));
  const pgForOurs = await pgRecordsByKey(pool, [...new Set(oursInWindow.map((r) => `${r.kind}|${r.key}`))]);
  const ours = uniqueBy([...oursInWindow, ...oursForPg], (r) => r.eventIds.join(","));
  const pg = uniqueBy([...pgInWindow, ...pgForOurs], (r) => `${r.kind}|${r.key}`);
  const reconciled = reconcile(ours, pg);

  // PG만 있는 기록은 받았지만 처리 못 한 이벤트가 있는지 붙여 알린다.
  const unprocessed = await unprocessedEvents(pool);
  const rows = reconciled.map((row) => {
    if (row.classification !== "PG_ONLY") return { ...row, note: null };
    const stuck = unprocessed.find((event) => keyOf(event.payload) === `${row.kind}|${row.key}`);
    return { ...row, note: stuck ? `received-unprocessed:${stuck.id}:${stuck.lastError ?? ""}`.slice(0, 200) : "event-missing" };
  });

  // 3·4
  const stale = await staleTargets(pool, run.staleBefore);
  const invariantViolations = await checkInvariants(pool);

  const counts = Object.fromEntries(reconClasses.map((c) => [c, rows.filter((r) => r.classification === c).length])) as Record<
    ReconClass,
    number
  >;
  const report: ReconReport = {
    runId: run.runId,
    counts,
    rows,
    unprocessed: unprocessed.map(({ payload: _payload, ...event }) => event),
    stale,
    invariantViolations,
  };
  await persist(pool, run, report);
  return report;
}

async function persist(pool: Pool, run: ReconRun, report: ReconReport): Promise<void> {
  await withTransaction(pool, async (connection) => {
    await connection.query("DELETE FROM recon_results WHERE run_id = ?", [run.runId]);
    await connection.query(
      `INSERT INTO recon_runs (id, window_from, window_to, summary, ran_at) VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE window_from = VALUES(window_from), window_to = VALUES(window_to), summary = VALUES(summary), ran_at = VALUES(ran_at)`,
      [
        run.runId,
        run.from,
        run.to,
        JSON.stringify({
          counts: report.counts,
          unprocessed: report.unprocessed.length,
          stale: report.stale.length,
          invariantViolations: report.invariantViolations.length,
        }),
        run.at,
      ],
    );
    for (const row of report.rows) {
      await connection.query(
        `INSERT INTO recon_results (run_id, classification, kind, match_key, our_amount, pg_amount, currency, event_ids, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [run.runId, row.classification, row.kind, row.key, row.ourAmount, row.pgAmount, row.currency, JSON.stringify(row.eventIds), row.note],
      );
    }
  });
}

// ---------------------------------------------------------------- PG 쪽

async function pgRecords(pool: Pool, where: string, args: unknown[]): Promise<PgRecord[]> {
  const [rows] = await pool.query<RowDataPacket[]>(`SELECT * FROM pg_records WHERE ${where} ORDER BY id`, args);
  return rows.map((row) => ({
    kind: row.kind,
    key: row.pg_tx_id,
    orderId: row.order_id,
    amount: Number(row.amount),
    currency: row.currency,
    occurredAt: row.occurred_at,
  }));
}

async function pgRecordsByKey(pool: Pool, kindKeys: string[]): Promise<PgRecord[]> {
  if (kindKeys.length === 0) return [];
  return pgRecords(pool, "CONCAT(kind, '|', pg_tx_id) IN (?)", [kindKeys]);
}

// ---------------------------------------------------------------- 우리 쪽

type EventRow = RowDataPacket & { id: string; type: string; payload: IntakeEvent; occurred_at: Date };

/** 처리된 결제·환불 이벤트를 돈 기록으로. 금액 0(조정만 있는 환불)은 돈이 안 움직였으므로 뺀다. */
async function ourRecords(pool: Pool, where: string, args: unknown[]): Promise<OurRecord[]> {
  const [rows] = await pool.query<EventRow[]>(
    `SELECT e.id, e.type, e.payload, e.occurred_at FROM intake_events e
      WHERE e.processed_at IS NOT NULL AND e.type IN ('PAID', 'PAYMENT_CAPTURED', ?) AND ${where} ORDER BY e.occurred_at, e.id`,
    [[...REFUND_TYPES], ...args],
  );
  const records: OurRecord[] = [];
  for (const row of rows) {
    const record = moneyOf(row.id, row.payload, row.occurred_at);
    if (record && record.amount > 0) records.push(record);
  }
  return records;
}

async function ourRecordsByKey(pool: Pool, paymentIds: string[], refundIds: string[]): Promise<OurRecord[]> {
  const parts: string[] = [];
  const args: unknown[] = [];
  if (paymentIds.length > 0) {
    parts.push("(e.type IN ('PAID', 'PAYMENT_CAPTURED') AND JSON_UNQUOTE(JSON_EXTRACT(e.payload, '$.paymentId')) IN (?))");
    args.push(paymentIds);
  }
  if (refundIds.length > 0) {
    parts.push("(e.type NOT IN ('PAID', 'PAYMENT_CAPTURED') AND JSON_UNQUOTE(JSON_EXTRACT(e.payload, '$.refundId')) IN (?))");
    args.push(refundIds);
  }
  if (parts.length === 0) return [];
  return ourRecords(pool, `(${parts.join(" OR ")})`, args);
}

function moneyOf(eventId: string, payload: IntakeEvent, occurredAt: Date): OurRecord | null {
  if (payload.type === "PAID" || payload.type === "PAYMENT_CAPTURED") {
    const total =
      payload.lines.reduce((sum, line) => sum + line.amount, 0) + (payload.deliveryFees ?? []).reduce((sum, fee) => sum + fee.amount, 0);
    return {
      kind: "PAYMENT",
      key: payload.paymentId,
      amount: payload.pgAmount ?? total,
      currency: payload.currency,
      occurredAt,
      eventIds: [eventId],
    };
  }
  if (payload.type === "LINE_REFUNDED" || payload.type === "DELIVERY_FEE_REFUNDED") {
    return {
      kind: "CANCEL",
      key: payload.refundId,
      amount: payload.pgAmount ?? payload.amount,
      // 환불 이벤트에는 통화가 없다. 결제 통화를 따른다고 보고 KRW로 둔다 (다통화는 범위 밖).
      currency: "KRW",
      occurredAt,
      eventIds: [eventId],
    };
  }
  return null;
}

function keyOf(payload: IntakeEvent): string | null {
  if (payload.type === "PAID" || payload.type === "PAYMENT_CAPTURED") return `PAYMENT|${payload.paymentId}`;
  if (payload.type === "LINE_REFUNDED" || payload.type === "DELIVERY_FEE_REFUNDED") return `CANCEL|${payload.refundId}`;
  return null;
}

async function unprocessedEvents(pool: Pool): Promise<(UnprocessedEvent & { payload: IntakeEvent })[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    "SELECT id, type, payload, last_error, received_at FROM intake_events WHERE processed_at IS NULL ORDER BY received_at, id",
  );
  return rows.map((row) => ({
    id: row.id,
    type: row.type,
    payload: row.payload,
    lastError: row.last_error,
    receivedAt: row.received_at,
  }));
}

// ---------------------------------------------------------------- 오래 발생하지 않은 거래 건

async function staleTargets(pool: Pool, staleBefore: Date): Promise<StaleTarget[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT * FROM share_targets
      WHERE target_type = 'LINE' AND accrued_at IS NULL AND fully_refunded_at IS NULL AND paid_at < ?
      ORDER BY paid_at, id`,
    [staleBefore],
  );
  const stale: StaleTarget[] = [];
  for (const row of rows) {
    const kind = row.product_kind as ProductKind;
    const due = lineDueAt({
      productKind: kind,
      paidAt: row.paid_at,
      confirmedAt: row.confirmed_at,
      sessionEndedAt: row.session_ended_at,
      claimDeadlineAt: row.claim_deadline_at,
      departureAt: row.departure_at,
    });
    // 발생 시점이 아직 오지 않은 것(여행 출발 전 등)은 정상이다.
    if (due && due.getTime() > staleBefore.getTime()) continue;
    const missing: StaleTarget["missing"] = due
      ? "TICK"
      : kind === "SHIPPED_GOODS" || kind === "PICKUP"
        ? "PURCHASE_CONFIRMED"
        : "SESSION_ENDED";
    stale.push({ paymentId: row.payment_id, targetId: row.target_id, productKind: kind, paidAt: row.paid_at, missing });
  }
  return stale;
}

function uniqueBy<T>(rows: readonly T[], key: (row: T) => string): T[] {
  const seen = new Map<string, T>();
  for (const row of rows) if (!seen.has(key(row))) seen.set(key(row), row);
  return [...seen.values()];
}
