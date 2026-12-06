import pg from "pg";

pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

const g = globalThis as unknown as { tetherPool?: pg.Pool };

/** One pool per server process; dev hot reload would otherwise leak a pool per edit. */
export function db(): pg.Pool {
  if (!g.tetherPool) {
    // No DATABASE_URL: pg falls back to the PG* variables set by the ECS task definition.
    g.tetherPool = new pg.Pool({ connectionString: process.env.DATABASE_URL || undefined, max: 5 });
  }
  return g.tetherPool;
}
