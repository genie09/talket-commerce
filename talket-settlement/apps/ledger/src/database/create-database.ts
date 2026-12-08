import mysql from "mysql2/promise";
import { loadEnv } from "../load-env";
import { connectionOptions } from "./pool";

async function main(): Promise<void> {
  loadEnv();
  const name = process.env.DATABASE_NAME;
  if (!name) throw new Error("DATABASE_NAME is not set");
  const connection = await mysql.createConnection(connectionOptions(null));
  try {
    await connection.query(
      `CREATE DATABASE IF NOT EXISTS \`${name.replace(/`/g, "")}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`,
    );
    console.log(`database ready: ${name}`);
  } finally {
    await connection.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
