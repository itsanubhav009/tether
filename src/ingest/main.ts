import { createPool } from "../db/pool.js";
import { migrate } from "../db/migrate.js";
import { rootLogger } from "../log.js";
import { ingestBatch, SqsQueue } from "./queue.js";

const queueUrl = process.env.SQS_QUEUE_URL;
if (!queueUrl) throw new Error("SQS_QUEUE_URL is required");

const pool = createPool(process.env.DATABASE_URL || undefined, 2);
await migrate(pool);
const queue = new SqsQueue(queueUrl);
const stop = new AbortController();
process.on("SIGTERM", () => stop.abort());
process.on("SIGINT", () => stop.abort());
const log = rootLogger.child({ component: "ingest" });
log.info("ingester started");
while (!stop.signal.aborted) {
  try {
    await ingestBatch(pool, queue, log, stop.signal);
  } catch (err) {
    if (stop.signal.aborted) break;
    log.error({ err }, "ingest batch failed; retrying in 5s");
    await new Promise((r) => setTimeout(r, 5000));
  }
}
await pool.end();
