import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { driveRun } from "../src/agent/loop.js";
import type { Pool } from "../src/db/pool.js";
import { claimRun } from "../src/lease.js";
import { FakeProvider, stepsPlan } from "../src/model/fake.js";
import { createRun } from "../src/store.js";
import { FsArtifactStore, writeFileTool } from "../src/tools/builtin.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { resetDb, testPool } from "./helpers.js";

const exporter = new InMemorySpanExporter();
let provider: NodeTracerProvider;
let pool: Pool;
let dir: string;

beforeAll(async () => {
  provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  provider.register();
  pool = await testPool();
  dir = await mkdtemp(path.join(tmpdir(), "tether-otel-"));
});
afterAll(async () => {
  await provider.shutdown();
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  exporter.reset();
  await resetDb(pool);
});

describe("tracing (P7)", () => {
  it("emits one trace per run, one span per model step and tool call, with tokens and cost as attributes", async () => {
    const runId = await createRun(pool, { goal: "trace me", budgetMicroUsd: 10_000_000 });
    const { lease, state } = (await claimRun(pool, "w", 30_000))!;
    await driveRun(
      {
        pool,
        provider: new FakeProvider({ plan: stepsPlan(3, "write_file", (s) => ({ path: `t${s}`, content: "x" })) }),
        registry: new ToolRegistry([writeFileTool(new FsArtifactStore(dir))]),
        log: pino({ level: "silent" }),
        signal: new AbortController().signal,
      },
      lease,
      state,
    );
    const spans = exporter.getFinishedSpans();
    expect(new Set(spans.map((s) => s.spanContext().traceId))).toEqual(new Set([runId.replace(/-/g, "")]));

    const modelSpans = spans.filter((s) => s.name === "tether.model_call");
    expect(modelSpans.map((s) => s.attributes["tether.step"])).toEqual([1, 2, 3]);
    for (const s of modelSpans) {
      expect(s.attributes["gen_ai.usage.input_tokens"]).toBeGreaterThan(0);
      expect(s.attributes["tether.cost_micro_usd"]).toBeGreaterThan(0);
    }
    expect(spans.filter((s) => s.name === "tether.tool_call")).toHaveLength(2);
    const attempt = spans.find((s) => s.name === "tether.run_attempt")!;
    expect(attempt.attributes).toMatchObject({ "tether.status": "succeeded", "tether.steps": 3 });
  });
});
