import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "../src/db/pool.js";
import { chaosViolations, formatChaos, runChaos } from "../scripts/chaos-lib.js";
import { DATABASE_URL, resetDb, testPool } from "./helpers.js";

let pool: Pool;
beforeAll(async () => {
  pool = await testPool();
  await resetDb(pool);
});
afterAll(async () => {
  await pool.end();
});

describe("chaos (P6)", () => {
  it(
    "random SIGKILLs leave every run terminal, every effect applied once, no orphaned lease, and bounded waste",
    async () => {
      const result = await runChaos({
        databaseUrl: DATABASE_URL,
        workers: 5,
        runs: 30,
        stepsPerRun: 4,
        durationMs: Number(process.env.CHAOS_TEST_SECONDS ?? 15) * 1000,
        minKillMs: 300,
        maxKillMs: 1200,
        seed: 7,
        modelLatencyMs: 150,
      });
      console.log(formatChaos(result));
      expect(result.kills).toBeGreaterThan(5);
      expect(chaosViolations(result)).toEqual([]);
    },
    180_000,
  );
});
