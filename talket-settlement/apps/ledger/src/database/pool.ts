import mysql, { Pool } from "mysql2/promise";

function tcpHost(host: string | undefined): string {
  if (!host || host === "localhost") return "127.0.0.1";
  return host;
}

export function connectionOptions(database: string | null = process.env.DATABASE_NAME ?? null) {
  return {
    host: tcpHost(process.env.DATABASE_HOST),
    port: Number(process.env.DATABASE_PORT ?? 3306),
    user: process.env.DATABASE_USERNAME,
    password: process.env.DATABASE_PASSWORD,
    database: database ?? undefined,
  };
}

export function createDatabasePool(): Pool {
  return mysql.createPool({
    ...connectionOptions(),
    waitForConnections: true,
    connectionLimit: Number(process.env.DATABASE_POOL_MAX ?? 10),
    idleTimeout: Number(process.env.DATABASE_POOL_IDLE ?? 10000),
    connectTimeout: Number(process.env.DATABASE_POOL_ACQUIRE ?? 30000),
    // BIGINT 금액을 문자열이 아니라 number로 받는다. KRW 원 단위는 2^53 안에 든다.
    supportBigNumbers: true,
    bigNumberStrings: false,
    dateStrings: false,
    timezone: "Z",
  });
}
