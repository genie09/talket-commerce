import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePgCsv, reconcile, type OurRecord, type PgRecord } from "./recon";

const at = new Date("2026-09-01T03:00:00Z");

test("parses the PG CSV and reports bad lines without stopping", () => {
  const csv = [
    "﻿pg_tx_id,kind,order_id,amount,currency,occurred_at",
    "pay-1,APPROVED,order-1,33333,KRW,2026-09-01T03:00:00Z",
    "refund-1,CANCELED,order-1,4000,KRW,2026-09-01T05:00:00Z",
    "pay-2,REFUNDED,order-2,100,KRW,2026-09-01T05:00:00Z",
    "pay-3,APPROVED,order-3,-5,KRW,2026-09-01T05:00:00Z",
    "pay-4,APPROVED,order-4,100",
    "",
  ].join("\r\n");
  const parsed = parsePgCsv(csv);
  assert.deepEqual(
    parsed.records.map((r) => [r.kind, r.key, r.amount]),
    [
      ["PAYMENT", "pay-1", 33_333],
      ["CANCEL", "refund-1", 4_000],
    ],
  );
  assert.deepEqual(parsed.errors, ["line 4: unknown kind REFUNDED", "line 5: bad amount -5", "line 6: expected 6 columns, got 4"]);
  assert.deepEqual(parsePgCsv("a,b\n").errors, ["line 1: unexpected header a,b"]);
});

test("classifies both / ours only / PG only / amount mismatch, summing several refund events under one cancel", () => {
  const our = (kind: OurRecord["kind"], key: string, amount: number, eventId: string): OurRecord => ({
    kind,
    key,
    amount,
    currency: "KRW",
    occurredAt: at,
    eventIds: [eventId],
  });
  const pg = (kind: PgRecord["kind"], key: string, amount: number): PgRecord => ({
    kind,
    key,
    amount,
    currency: "KRW",
    occurredAt: at,
    orderId: null,
  });
  const rows = reconcile(
    [
      our("PAYMENT", "pay-1", 12_000, "evt-paid-1"),
      our("CANCEL", "refund-1", 4_000, "evt-line"),
      our("CANCEL", "refund-1", 3_000, "evt-fee"),
      our("PAYMENT", "pay-2", 33_333, "evt-paid-2"),
      our("PAYMENT", "pay-3", 33_333, "evt-paid-3"),
    ],
    [pg("PAYMENT", "pay-1", 12_000), pg("CANCEL", "refund-1", 7_000), pg("PAYMENT", "pay-3", 30_000), pg("CANCEL", "refund-9", 1_000)],
  );
  assert.deepEqual(
    rows.map((r) => [r.classification, r.kind, r.key, r.ourAmount, r.pgAmount, r.eventIds]),
    [
      ["BOTH", "CANCEL", "refund-1", 7_000, 7_000, ["evt-fee", "evt-line"]],
      ["PG_ONLY", "CANCEL", "refund-9", null, 1_000, []],
      ["BOTH", "PAYMENT", "pay-1", 12_000, 12_000, ["evt-paid-1"]],
      ["OURS_ONLY", "PAYMENT", "pay-2", 33_333, null, ["evt-paid-2"]],
      ["AMOUNT_MISMATCH", "PAYMENT", "pay-3", 33_333, 30_000, ["evt-paid-3"]],
    ],
  );
});
