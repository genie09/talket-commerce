import { after, before } from "node:test";
import type { Pool } from "mysql2/promise";
import { createDatabasePool } from "../src/database/pool";
import { ensureSchema, truncateAll } from "../src/database/schema";
import { loadEnv } from "../src/load-env";

// 테스트 파일마다 한 번 부른다. 풀을 열고 스키마를 맞추고, 끝나면 닫는다.
export function useDatabase(): { pool: () => Pool; reset: () => Promise<void> } {
  loadEnv();
  let pool: Pool | undefined;

  before(async () => {
    pool = createDatabasePool();
    await ensureSchema(pool);
  });

  after(async () => {
    await pool?.end();
  });

  const current = () => {
    if (!pool) throw new Error("database pool is not open yet");
    return pool;
  };
  return { pool: current, reset: () => truncateAll(current()) };
}
