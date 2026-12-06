import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { buildProvider, buildRegistry } from "../build.js";
import { loadConfig } from "../config.js";
import { migrate } from "../db/migrate.js";
import { createPool } from "../db/pool.js";
import { rootLogger } from "../log.js";
import { initTracing } from "../telemetry.js";
import { Worker } from "./worker.js";

const SHUTDOWN_DEADLINE_MS = Number(process.env.SHUTDOWN_DEADLINE_MS ?? 25_000);

async function main(): Promise<void> {
  const tracing = initTracing();
  const config = loadConfig();
  const pool = createPool(config.databaseUrl, 5);
  await migrate(pool);
  const id = process.env.WORKER_ID ?? `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  const log = rootLogger.child({ worker_id: id });
  const worker = new Worker({
    id,
    pool,
    provider: buildProvider(config),
    registry: buildRegistry(config, pool),
    log,
    leaseMs: config.leaseMs,
    heartbeatMs: config.heartbeatMs,
    pollMs: config.pollMs,
  });
  await worker.start();
  log.info({ provider: config.provider }, "worker started");

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, "shutting down: finishing the current step");
    const force = setTimeout(() => {
      // Whatever was in flight is not lost: its lease expires and another worker resumes it.
      log.error({ deadline_ms: SHUTDOWN_DEADLINE_MS }, "shutdown deadline passed; exiting with work in flight");
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS);
    force.unref();
    worker
      .stop()
      .then(() => pool.end())
      .then(() => tracing?.shutdown())
      .then(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  rootLogger.fatal({ err }, "worker crashed on startup");
  process.exit(1);
});
