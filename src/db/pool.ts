import pg from "pg";

// bigint columns (counts, micro-dollars) come back as strings by default. Every value we
// store fits in Number.MAX_SAFE_INTEGER (9e15 micro-dollars = $9 billion), so parse them.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

/** With no URL, pg reads PGHOST, PGUSER, PGPASSWORD, PGSSLMODE and friends from the environment. */
export function createPool(databaseUrl: string | undefined, max = 10): pg.Pool {
  return new pg.Pool({ connectionString: databaseUrl, max });
}

/** Run fn inside one transaction; commit if it returns, roll back if it throws. */
export async function inTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
