import assert from "node:assert/strict";
import { test } from "node:test";
import type { RowDataPacket } from "mysql2";
import { tables } from "../src/database/schema";
import { useDatabase } from "./harness";

const db = useDatabase();

test("schema creates every planned table", async () => {
  const [rows] = await db
    .pool()
    .query<RowDataPacket[]>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE()",
    );
  const existing = new Set(rows.map((row) => String(row.name)));
  for (const table of tables) {
    assert.ok(existing.has(table), `${table} is missing`);
  }
});

test("reset leaves every table empty", async () => {
  await db.reset();
  for (const table of tables) {
    const [rows] = await db.pool().query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${table}`);
    assert.equal(Number(rows[0]?.n), 0, `${table} is not empty`);
  }
});

test("intake event id is the idempotency key", async () => {
  await db.reset();
  const insert = () =>
    db
      .pool()
      .query(
        "INSERT INTO intake_events (id, type, order_id, payload, occurred_at) VALUES (?, ?, ?, ?, ?)",
        ["evt-1", "PAID", "order-1", JSON.stringify({}), new Date("2026-09-01T00:00:00Z")],
      );
  await insert();
  await assert.rejects(insert, /Duplicate entry/);
});
