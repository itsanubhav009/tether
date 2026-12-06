import type { ChildProcess } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPool } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { reduce } from "../src/events.js";
import { createRun, loadEvents } from "../src/store.js";
import { WebhookSink } from "../test/sink.js";
import { exited, spawnWorker, waitFor } from "../test/spawn.js";

export interface ChaosOptions {
  databaseUrl: string;
  workers: number;
  runs: number;
  /** Model calls per run; every call but the last sends one webhook. */
  stepsPerRun: number;
  durationMs: number;
  /** A random worker is SIGKILLed every [minKillMs, maxKillMs] and replaced. */
  minKillMs: number;
  maxKillMs: number;
  seed: number;
  modelLatencyMs: number;
  log?: (msg: string) => void;
}

export interface ChaosResult {
  options: Omit<ChaosOptions, "databaseUrl" | "log">;
  kills: number;
  wallClockMs: number;
  runsByStatus: Record<string, number>;
  expectedEffects: number;
  appliedEffects: number;
  deliveries: number;
  redeliveries: number;
  effectsMissing: number;
  unexpectedEffects: number;
  toolReExecutions: number;
  orphanedLeases: number;
  modelCalls: number;
  minimumModelCalls: number;
  wastedModelCalls: number;
  invalidLogs: number;
}

/** Small seeded PRNG so a chaos run's kill schedule can be reproduced from its seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function runChaos(o: ChaosOptions): Promise<ChaosResult> {
  const say = o.log ?? (() => undefined);
  const rand = mulberry32(o.seed);
  const pool = createPool(o.databaseUrl, 5);
  await migrate(pool);
  const dir = await mkdtemp(path.join(tmpdir(), "tether-chaos-"));
  const callLog = path.join(dir, "model-calls.log");
  await writeFile(callLog, "");
  const secret = "chaos-secret";
  const sink = new WebhookSink(secret);
  await sink.start();

  const runIds: string[] = [];
  for (let i = 0; i < o.runs; i++) {
    runIds.push(await createRun(pool, { goal: `chaos run ${i}`, maxSteps: o.stepsPerRun + 2, budgetMicroUsd: 1e9 }));
  }

  const env = {
    DATABASE_URL: o.databaseUrl,
    PROVIDER: "fake",
    FAKE_STEPS: String(o.stepsPerRun),
    FAKE_TOOL: "send_webhook",
    FAKE_TOOL_ARGS: JSON.stringify({ url: sink.url, payload: { step: "{step}" } }),
    FAKE_CALL_LOG: callLog,
    FAKE_LATENCY_MS: String(o.modelLatencyMs),
    WEBHOOK_SIGNING_SECRET: secret,
    ALLOW_PRIVATE_NETWORK: "true",
    LEASE_MS: "2000",
    HEARTBEAT_MS: "400",
    POLL_MS: "100",
    LOG_LEVEL: "error",
  };
  const live = new Set<ChildProcess>();
  const spawnOne = () => {
    const child = spawnWorker(env);
    live.add(child);
    child.once("exit", () => live.delete(child));
  };
  for (let i = 0; i < o.workers; i++) spawnOne();

  const started = Date.now();
  let kills = 0;
  while (Date.now() - started < o.durationMs) {
    await new Promise((r) => setTimeout(r, o.minKillMs + rand() * (o.maxKillMs - o.minKillMs)));
    const victims = [...live];
    const victim = victims[Math.floor(rand() * victims.length)];
    if (!victim) continue;
    victim.kill("SIGKILL");
    await exited(victim);
    kills++;
    spawnOne();
  }
  say(`chaos phase over after ${kills} kills; waiting for every run to finish`);

  const terminal = async () =>
    (
      await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM runs WHERE id = ANY($1) AND status IN ('succeeded','failed','budget_exceeded','cancelled')",
        [runIds],
      )
    ).rows[0]!.n === o.runs;
  await waitFor(terminal, 120_000, 200);
  const wallClockMs = Date.now() - started;

  const all = [...live];
  for (const c of all) c.kill("SIGTERM");
  await Promise.all(all.map(exited));
  await sink.stop();

  const byStatus = await pool.query<{ status: string; n: number }>(
    "SELECT status, count(*)::int AS n FROM runs WHERE id = ANY($1) GROUP BY status",
    [runIds],
  );
  const orphaned = await pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM runs WHERE id = ANY($1) AND lease_owner IS NOT NULL",
    [runIds],
  );
  const toolRows = await pool.query<{ idem_key: string; attempts: number }>(
    "SELECT idem_key, attempts FROM tool_calls WHERE run_id = ANY($1)",
    [runIds],
  );
  const knownKeys = new Set(toolRows.rows.map((r) => r.idem_key));

  let invalidLogs = 0;
  for (const id of runIds) {
    try {
      const events = await loadEvents(pool, id);
      reduce(events);
      const steps = events.flatMap((e) => (e.type === "model_called" ? [e.payload.step] : []));
      if (steps.some((s, i) => s !== i + 1)) invalidLogs++;
    } catch {
      invalidLogs++;
    }
  }
  await pool.end();

  const modelCalls = (await readFile(callLog, "utf8")).split("\n").filter(Boolean).length;
  const expectedEffects = o.runs * (o.stepsPerRun - 1);
  const minimumModelCalls = o.runs * o.stepsPerRun;
  const appliedKeys = [...sink.applied.keys()];
  return {
    options: {
      workers: o.workers,
      runs: o.runs,
      stepsPerRun: o.stepsPerRun,
      durationMs: o.durationMs,
      minKillMs: o.minKillMs,
      maxKillMs: o.maxKillMs,
      seed: o.seed,
      modelLatencyMs: o.modelLatencyMs,
    },
    kills,
    wallClockMs,
    runsByStatus: Object.fromEntries(byStatus.rows.map((r) => [r.status, r.n])),
    expectedEffects,
    appliedEffects: sink.applied.size,
    deliveries: sink.deliveries.length,
    redeliveries: sink.deliveries.length - sink.applied.size,
    effectsMissing: [...knownKeys].filter((k) => !sink.applied.has(k)).length,
    unexpectedEffects: appliedKeys.filter((k) => !knownKeys.has(k)).length,
    toolReExecutions: toolRows.rows.reduce((sum, r) => sum + (r.attempts - 1), 0),
    orphanedLeases: orphaned.rows[0]!.n,
    modelCalls,
    minimumModelCalls,
    wastedModelCalls: modelCalls - minimumModelCalls,
    invalidLogs,
  };
}

export function formatChaos(r: ChaosResult): string {
  const rows: [string, string | number, string][] = [
    ["workers / runs / steps per run", `${r.options.workers} / ${r.options.runs} / ${r.options.stepsPerRun}`, ""],
    ["chaos duration (s)", r.options.durationMs / 1000, `seed ${r.options.seed}`],
    ["SIGKILLs", r.kills, ""],
    ["runs succeeded", r.runsByStatus.succeeded ?? 0, `of ${r.options.runs}`],
    ["runs in another terminal state", r.options.runs - (r.runsByStatus.succeeded ?? 0), "must be 0"],
    ["external effects applied", r.appliedEffects, `expected ${r.expectedEffects}`],
    ["webhook deliveries (incl. redeliveries)", r.deliveries, ""],
    ["redeliveries deduped by receiver", r.redeliveries, `<= kills (${r.kills})`],
    ["tool re-executions after crash", r.toolReExecutions, "same key each time"],
    ["effects missing / unexpected", `${r.effectsMissing} / ${r.unexpectedEffects}`, "must be 0 / 0"],
    ["orphaned leases", r.orphanedLeases, "must be 0"],
    ["invalid event logs", r.invalidLogs, "must be 0"],
    ["model calls", r.modelCalls, `minimum ${r.minimumModelCalls}`],
    ["wasted model calls", r.wastedModelCalls, `<= kills (${r.kills})`],
    ["wall clock until all terminal (s)", (r.wallClockMs / 1000).toFixed(1), ""],
  ];
  const w = Math.max(...rows.map((x) => x[0].length));
  return rows.map(([k, v, note]) => `${k.padEnd(w)}  ${String(v).padStart(8)}  ${note}`).join("\n");
}

export function chaosViolations(r: ChaosResult): string[] {
  const v: string[] = [];
  if ((r.runsByStatus.succeeded ?? 0) !== r.options.runs) v.push(`not all runs succeeded: ${JSON.stringify(r.runsByStatus)}`);
  if (r.appliedEffects !== r.expectedEffects) v.push(`applied ${r.appliedEffects} effects, expected ${r.expectedEffects}`);
  if (r.effectsMissing || r.unexpectedEffects) v.push("effects missing or unexpected");
  if (r.orphanedLeases) v.push(`${r.orphanedLeases} orphaned leases`);
  if (r.invalidLogs) v.push(`${r.invalidLogs} invalid event logs`);
  if (r.wastedModelCalls > r.kills) v.push(`${r.wastedModelCalls} wasted model calls for ${r.kills} kills`);
  if (r.redeliveries > r.kills) v.push(`${r.redeliveries} redeliveries for ${r.kills} kills`);
  return v;
}
