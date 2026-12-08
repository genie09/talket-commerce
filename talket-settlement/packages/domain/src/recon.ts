import type { ReconClass } from "./vocabulary";

// PG 대사 (PLAN 6단계). 돈이 실제로 움직인 기록(PG)과 정산이 받은 이벤트를 맞춘다.
// - 키: 승인은 결제 id(paymentId), 취소는 환불 id(refundId). PG 거래 id가 이 값이다.
// - 한 환불 id에 이벤트가 여럿일 수 있다 (줄 환불 + 배송비 환불을 한 번에 취소). 합으로 비교한다.
// - 분류: BOTH(양쪽, 금액 같음) / AMOUNT_MISMATCH / OURS_ONLY(우리만) / PG_ONLY(PG만).
// - PG만 있는 기록이 누락 이벤트다. 받았지만 처리하지 못한 이벤트(last_error)는 우리 쪽에 없다고 보고 note로 알린다.

export const pgKinds = ["PAYMENT", "CANCEL"] as const;
export type PgKind = (typeof pgKinds)[number];

export type MoneyRecord = {
  kind: PgKind;
  // 승인: paymentId, 취소: refundId.
  key: string;
  amount: number;
  currency: string;
  occurredAt: Date;
};

export type PgRecord = MoneyRecord & { orderId: string | null };

export type OurRecord = MoneyRecord & { eventIds: string[] };

export type ReconRow = {
  classification: ReconClass;
  kind: PgKind;
  key: string;
  ourAmount: number | null;
  pgAmount: number | null;
  currency: string;
  eventIds: string[];
};

const PG_COLUMNS = ["pg_tx_id", "kind", "order_id", "amount", "currency", "occurred_at"] as const;

export type ParsedCsv = { records: PgRecord[]; errors: string[] };

/**
 * PG 거래 CSV (픽스처 형식). 머리줄: pg_tx_id,kind,order_id,amount,currency,occurred_at
 * kind는 APPROVED(승인) / CANCELED(취소). 금액은 원 단위 양수. 잘못된 줄은 건너뛰고 errors에 줄 번호와 이유를 남긴다.
 * 따옴표·쉼표가 든 값은 쓰지 않는 형식으로 정했다.
 */
export function parsePgCsv(text: string): ParsedCsv {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const header = (lines[0] ?? "").split(",").map((cell) => cell.trim());
  if (header.join(",") !== PG_COLUMNS.join(",")) return { records: [], errors: [`line 1: unexpected header ${header.join(",")}`] };

  const records: PgRecord[] = [];
  const errors: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (index === 0 || line.trim() === "") continue;
    const cells = line.split(",").map((cell) => cell.trim());
    const fail = (reason: string) => errors.push(`line ${index + 1}: ${reason}`);
    if (cells.length !== PG_COLUMNS.length) {
      fail(`expected ${PG_COLUMNS.length} columns, got ${cells.length}`);
      continue;
    }
    const [txId, kind, orderId, amount, currency, occurredAt] = cells as [string, string, string, string, string, string];
    const mappedKind = kind === "APPROVED" ? "PAYMENT" : kind === "CANCELED" ? "CANCEL" : null;
    if (!txId) fail("missing pg_tx_id");
    else if (!mappedKind) fail(`unknown kind ${kind}`);
    else if (!/^\d+$/.test(amount) || !Number.isSafeInteger(Number(amount)) || Number(amount) <= 0) fail(`bad amount ${amount}`);
    else if (!/^[A-Z]{3}$/.test(currency)) fail(`bad currency ${currency}`);
    else if (Number.isNaN(Date.parse(occurredAt))) fail(`bad occurred_at ${occurredAt}`);
    else {
      records.push({
        kind: mappedKind,
        key: txId,
        orderId: orderId || null,
        amount: Number(amount),
        currency,
        occurredAt: new Date(occurredAt),
      });
    }
  }
  return { records, errors };
}

/** 같은 (종류, 키)는 한 줄로 합친다. 통화가 섞이면 합치지 않고 오류로 본다. */
function totals<T extends MoneyRecord>(records: readonly T[], merge: (into: T, next: T) => void): Map<string, T> {
  const byKey = new Map<string, T>();
  for (const record of records) {
    const id = `${record.kind}|${record.key}`;
    const existing = byKey.get(id);
    if (!existing) {
      byKey.set(id, { ...record });
      continue;
    }
    if (existing.currency !== record.currency) throw new Error(`mixed currency for ${id}`);
    existing.amount += record.amount;
    merge(existing, record);
  }
  return byKey;
}

/** 두 쪽을 키로 맞춰 분류한다. 결과는 종류·키 순서. */
export function reconcile(ours: readonly OurRecord[], pg: readonly PgRecord[]): ReconRow[] {
  const ourTotals = totals(ours, (into, next) => into.eventIds.push(...next.eventIds));
  const pgTotals = totals(pg, () => undefined);
  const ids = [...new Set([...ourTotals.keys(), ...pgTotals.keys()])].sort();
  return ids.map((id) => {
    const our = ourTotals.get(id);
    const theirs = pgTotals.get(id);
    const base = our ?? (theirs as MoneyRecord);
    const classification: ReconClass = !our
      ? "PG_ONLY"
      : !theirs
        ? "OURS_ONLY"
        : our.amount === theirs.amount && our.currency === theirs.currency
          ? "BOTH"
          : "AMOUNT_MISMATCH";
    return {
      classification,
      kind: base.kind,
      key: base.key,
      ourAmount: our ? our.amount : null,
      pgAmount: theirs ? theirs.amount : null,
      currency: base.currency,
      eventIds: our ? [...our.eventIds].sort() : [],
    };
  });
}
