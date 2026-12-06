import { createHash } from "node:crypto";
import { context, SpanStatusCode, trace, TraceFlags, type Attributes, type Context, type Span } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, ConsoleSpanExporter, NodeTracerProvider, type SpanProcessor } from "@opentelemetry/sdk-trace-node";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";

/**
 * Looked up on each use rather than cached at import: a tracer obtained before the SDK
 * registers stayed a no-op with the installed sdk-trace 2.x shim (see test/telemetry.test.ts).
 */
const tracer = () => trace.getTracer("tether");

/**
 * One trace per run, across every worker and attempt that touches it. A run id is a
 * UUID, which is 128 bits, exactly the size of a trace id, so the trace id IS the run id.
 * Each attempt's span is parented to a synthetic remote span derived from the run id, so
 * spans from a crashed worker and from the worker that resumed land in the same trace.
 */
export function runTraceContext(runId: string, parent: Context = context.active()): Context {
  const traceId = runId.replace(/-/g, "").toLowerCase();
  const spanId = createHash("sha256").update(runId).digest("hex").slice(0, 16);
  return trace.setSpanContext(parent, { traceId, spanId, traceFlags: TraceFlags.SAMPLED, isRemote: true });
}

export async function inSpan<T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
  ctx: Context = context.active(),
): Promise<T> {
  return tracer().startActiveSpan(name, { attributes }, ctx, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      span.end();
    }
  });
}

/**
 * Exports spans over OTLP/HTTP when OTEL_EXPORTER_OTLP_ENDPOINT is set (Jaeger, Honeycomb,
 * Grafana Tempo, an ADOT collector on AWS), or prints them with OTEL_TRACES_EXPORTER=console.
 * Without either, the API's no-op tracer is used and tracing costs nothing.
 */
export function initTracing(serviceName = "tether-worker"): { shutdown(): Promise<void> } | null {
  const processors: SpanProcessor[] = [];
  if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) processors.push(new BatchSpanProcessor(new OTLPTraceExporter()));
  if (process.env.OTEL_TRACES_EXPORTER === "console") processors.push(new BatchSpanProcessor(new ConsoleSpanExporter()));
  if (processors.length === 0) return null;
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: serviceName }),
    spanProcessors: processors,
  });
  provider.register();
  return { shutdown: () => provider.shutdown() };
}
