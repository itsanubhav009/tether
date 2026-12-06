import { createPool, type Pool } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";

export const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://localhost:5432/tether_test";

let migrated = false;

export async function testPool(max = 25): Promise<Pool> {
  const pool = createPool(DATABASE_URL, max);
  if (!migrated) {
    await migrate(pool);
    migrated = true;
  }
  return pool;
}

export async function resetDb(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'",
  );
  if (rows.length > 0) {
    await pool.query(`TRUNCATE ${rows.map((r) => `"${r.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`);
  }
}
