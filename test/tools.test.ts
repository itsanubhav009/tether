import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "../src/db/pool.js";
import { createRun } from "../src/store.js";
import { httpGetTool, sendWebhookTool, sqlQueryTool } from "../src/tools/builtin.js";
import { BlockedUrl } from "../src/tools/net.js";
import { resetDb, testPool } from "./helpers.js";
import { WebhookSink } from "./sink.js";

let pool: Pool;
let server: Server;
let base = "";
const ctx = { runId: "r", step: 1, idemKey: "key-1", signal: new AbortController().signal };

beforeAll(async () => {
  pool = await testPool();
  server = createServer((_req, res) => res.writeHead(200, { "content-type": "text/plain" }).end("x".repeat(100_000)));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await pool.end();
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(async () => {
  await resetDb(pool);
});

describe("sql_query", () => {
  const tool = () => sqlQueryTool(pool);

  it("reads the stats view", async () => {
    await createRun(pool, { goal: "g", budgetMicroUsd: 1 });
    const out = (await tool().run({ sql: "SELECT status, runs FROM agent_run_stats" }, ctx)) as { rows: unknown[] };
    expect(out.rows).toEqual([{ status: "queued", runs: 1 }]);
  });

  it("cannot read the underlying tables", async () => {
    await expect(tool().run({ sql: "SELECT * FROM runs" }, ctx)).rejects.toThrow(/permission denied/);
  });

  it("refuses a second statement smuggled after the first", async () => {
    await expect(tool().run({ sql: "SELECT 1; SELECT 2" }, ctx)).rejects.toThrow(/multiple commands|cannot insert multiple/);
  });

  it("refuses writes", async () => {
    await expect(tool().run({ sql: "DELETE FROM runs" }, ctx)).rejects.toThrow(/only SELECT/);
    await expect(
      tool().run({ sql: "WITH d AS (DELETE FROM runs RETURNING 1) SELECT * FROM d" }, ctx),
    ).rejects.toThrow(/read-only transaction|permission denied/);
  });
});

describe("http_get", () => {
  it("blocks the cloud metadata address and loopback unless private networks are allowed", async () => {
    const strict = httpGetTool({ allowPrivateNetwork: false });
    await expect(strict.run({ url: "http://169.254.169.254/latest/meta-data/" }, ctx)).rejects.toThrow(BlockedUrl);
    await expect(strict.run({ url: base }, ctx)).rejects.toThrow(BlockedUrl);
    await expect(strict.run({ url: "file:///etc/passwd" }, ctx)).rejects.toThrow(/scheme/);
  });

  it("caps the body at 64 KB", async () => {
    const out = (await httpGetTool({ allowPrivateNetwork: true }).run({ url: base }, ctx)) as {
      status: number;
      body: string;
      truncated: boolean;
    };
    expect(out.status).toBe(200);
    expect(out.body).toHaveLength(64 * 1024);
    expect(out.truncated).toBe(true);
  });
});

describe("send_webhook", () => {
  it("signs the body and sends the idempotency key", async () => {
    const sink = new WebhookSink("s3cret");
    await sink.start();
    try {
      await sendWebhookTool({ secret: "s3cret", allowPrivateNetwork: true }).run(
        { url: sink.url, payload: { hello: "world" } },
        ctx,
      );
      expect(sink.deliveries).toEqual([{ idemKey: "key-1", body: { hello: "world" }, signatureValid: true }]);
    } finally {
      await sink.stop();
    }
  });
});
