import { createPool } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createRun } from "../src/store.js";

// Usage: pnpm enqueue "<goal>" [budget_usd] [max_steps]
const [goal, budgetUsd = "0.50", maxSteps = "20"] = process.argv.slice(2);
if (!goal) {
  console.error('usage: pnpm enqueue "<goal>" [budget_usd] [max_steps]');
  process.exit(2);
}
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const pool = createPool(url, 2);
await migrate(pool);
const id = await createRun(pool, {
  goal,
  budgetMicroUsd: Math.round(Number(budgetUsd) * 1_000_000),
  maxSteps: Number(maxSteps),
});
console.log(JSON.stringify({ run_id: id }));
await pool.end();
