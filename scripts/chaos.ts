import { chaosViolations, formatChaos, runChaos } from "./chaos-lib.js";

const num = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

const result = await runChaos({
  databaseUrl,
  workers: num("CHAOS_WORKERS", 6),
  runs: num("CHAOS_RUNS", 60),
  stepsPerRun: num("CHAOS_STEPS", 5),
  durationMs: num("CHAOS_SECONDS", 60) * 1000,
  minKillMs: num("CHAOS_MIN_KILL_MS", 300),
  maxKillMs: num("CHAOS_MAX_KILL_MS", 1500),
  seed: num("CHAOS_SEED", 42),
  modelLatencyMs: num("CHAOS_MODEL_LATENCY_MS", 150),
  log: (m) => console.error(m),
});
console.log(formatChaos(result));
if (process.env.CHAOS_JSON) console.log(JSON.stringify(result, null, 2));
const violations = chaosViolations(result);
if (violations.length > 0) {
  console.error(`\nFAILED:\n- ${violations.join("\n- ")}`);
  process.exit(1);
}
console.log("\nAll invariants held.");
