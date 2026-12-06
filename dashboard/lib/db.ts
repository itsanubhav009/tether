import pg from "pg";

pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

const g = globalThis as unknown as { tetherPool?: pg.Pool };

/** One pool per server process; dev hot reload would otherwise leak a pool per edit. */
export function db(): pg.Pool {
  if (!g.tetherPool) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is required");
    g.tetherPool = new pg.Pool({ connectionString: url, max: 5 });
  }
  return g.tetherPool;
}
