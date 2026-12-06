import { createHash, createHmac } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { QueryConfig } from "pg";
import type { Pool } from "../db/pool.js";
import { assertPublicHttpUrl, readCapped } from "./net.js";
import type { ToolDef } from "./registry.js";

const MAX_BODY = 64 * 1024;

export function httpGetTool(opts: { allowPrivateNetwork: boolean }): ToolDef {
  return {
    name: "http_get",
    description: "Fetch a public http(s) URL and return its status, content type and up to 64 KB of body text.",
    effect: "pure",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", description: "Absolute http or https URL" } },
      required: ["url"],
      additionalProperties: false,
    },
    async run(input, ctx) {
      const url = await assertPublicHttpUrl(String(input.url), opts.allowPrivateNetwork);
      // Redirects are not followed: a public URL could redirect to a private one after the check.
      const res = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]),
      });
      const { body, truncated } = await readCapped(res, MAX_BODY);
      return {
        status: res.status,
        contentType: res.headers.get("content-type"),
        location: res.headers.get("location"),
        body,
        truncated,
      };
    },
  };
}

const MAX_ROWS = 100;

export function sqlQueryTool(pool: Pool): ToolDef {
  return {
    name: "sql_query",
    description:
      "Run one read-only SQL SELECT against the Tether database. The only readable relation is " +
      "agent_run_stats(status, runs, steps, cost_micro_usd). Returns at most 100 rows.",
    effect: "pure",
    inputSchema: {
      type: "object",
      properties: { sql: { type: "string" } },
      required: ["sql"],
      additionalProperties: false,
    },
    async run(input) {
      const sql = String(input.sql).trim();
      if (!/^(select|with)\b/i.test(sql)) throw new Error("only SELECT or WITH queries are allowed");
      const c = await pool.connect();
      try {
        await c.query("BEGIN READ ONLY");
        await c.query("SET LOCAL ROLE tether_agent_readonly");
        await c.query("SET LOCAL statement_timeout = '2s'");
        // queryMode 'extended' sends a parse/bind/execute message, which accepts exactly one
        // statement. The simple protocol would run "SELECT 1; COMMIT; ..." as three.
        // @types/pg does not declare queryMode yet; pg/lib/query.js reads it (see test/tools.test.ts).
        const r = await c.query({ text: sql, queryMode: "extended" } as QueryConfig);
        return { rows: r.rows.slice(0, MAX_ROWS), rowCount: r.rowCount, truncated: r.rows.length > MAX_ROWS };
      } finally {
        await c.query("ROLLBACK").catch(() => undefined);
        c.release();
      }
    },
  };
}

export interface ArtifactStore {
  put(key: string, body: string, contentType: string): Promise<void>;
}

export class FsArtifactStore implements ArtifactStore {
  constructor(private readonly dir: string) {}
  async put(key: string, body: string): Promise<void> {
    const file = path.join(this.dir, key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
  }
}

export class S3ArtifactStore implements ArtifactStore {
  constructor(
    private readonly bucket: string,
    private readonly client = new S3Client({}),
  ) {}
  async put(key: string, body: string, contentType: string): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
  }
}

function safeRelativePath(p: string): string {
  const normalized = path.posix.normalize(p.replace(/\\/g, "/"));
  if (normalized.startsWith("/") || normalized.startsWith("..") || normalized === ".") {
    throw new Error(`path must be relative and stay inside the run's folder: ${p}`);
  }
  return normalized;
}

export function writeFileTool(store: ArtifactStore): ToolDef {
  return {
    name: "write_file",
    description: "Write a text file into this run's artifact folder. Writing the same path again replaces it.",
    effect: "external",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path, e.g. report.md" },
        content: { type: "string" },
        contentType: { type: "string" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    async run(input, ctx) {
      // The key depends only on the run and the path, so a retried write of the same call
      // lands on the same object with the same bytes: the effect is idempotent by construction.
      const key = `runs/${ctx.runId}/${safeRelativePath(String(input.path))}`;
      const content = String(input.content);
      await store.put(key, content, String(input.contentType ?? "text/plain; charset=utf-8"));
      return { key, bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex") };
    },
  };
}

/** Signature over "<timestamp>.<body>", so a captured request cannot be replayed with a new timestamp. */
export function signWebhook(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

export function sendWebhookTool(opts: { secret: string; allowPrivateNetwork: boolean }): ToolDef {
  if (!opts.secret) throw new Error("send_webhook needs WEBHOOK_SIGNING_SECRET");
  return {
    name: "send_webhook",
    description: "POST a JSON payload to a webhook URL, signed with HMAC-SHA256.",
    effect: "external",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string" }, payload: { type: "object" } },
      required: ["url", "payload"],
      additionalProperties: false,
    },
    async run(input, ctx) {
      const url = await assertPublicHttpUrl(String(input.url), opts.allowPrivateNetwork);
      const body = JSON.stringify(input.payload);
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const res = await fetch(url, {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          "x-tether-timestamp": timestamp,
          "x-tether-signature": signWebhook(opts.secret, timestamp, body),
          // The receiver dedupes on this. It is what turns at-least-once delivery into a once-only effect.
          "idempotency-key": ctx.idemKey ?? "",
        },
        body,
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]),
      });
      if (res.status >= 500) throw new Error(`webhook returned ${res.status}`);
      return { status: res.status };
    },
  };
}
