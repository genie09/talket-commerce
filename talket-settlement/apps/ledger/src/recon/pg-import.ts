import { parsePgCsv } from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { Pool } from "mysql2/promise";

// PG 거래 파일 적재. (pg_tx_id, kind)가 멱등 키다. 같은 파일을 다시 올려도 행이 늘지 않는다.
// 같은 키인데 금액·통화가 다르면 덮어쓰지 않고 conflicts로 알린다 (PG 파일 정정은 사람이 본다).

export type PgImport = { inserted: number; duplicates: number; conflicts: string[]; errors: string[] };

export async function importPgCsv(pool: Pool, text: string, sourceFile: string): Promise<PgImport> {
  const parsed = parsePgCsv(text);
  const result: PgImport = { inserted: 0, duplicates: 0, conflicts: [], errors: parsed.errors };
  for (const record of parsed.records) {
    try {
      await pool.query(
        `INSERT INTO pg_records (pg_tx_id, kind, order_id, amount, currency, occurred_at, source_file)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [record.key, record.kind, record.orderId, record.amount, record.currency, record.occurredAt, sourceFile],
      );
      result.inserted += 1;
    } catch (error) {
      if ((error as { code?: string }).code !== "ER_DUP_ENTRY") throw error;
      const [rows] = await pool.query<RowDataPacket[]>("SELECT amount, currency FROM pg_records WHERE pg_tx_id = ? AND kind = ?", [
        record.key,
        record.kind,
      ]);
      if (Number(rows[0]?.amount) === record.amount && rows[0]?.currency === record.currency) result.duplicates += 1;
      else result.conflicts.push(`${record.kind}:${record.key} ${rows[0]?.amount}->${record.amount}`);
    }
  }
  return result;
}
