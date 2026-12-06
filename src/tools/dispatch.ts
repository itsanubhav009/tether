import { createHash } from "node:crypto";
import type { Pool } from "../db/pool.js";
import { canonicalJson, type RunEvent, type RunState, type ToolCall } from "../events.js";
import { commitEvents, withFence, type Lease } from "../lease.js";
import type { ToolDef, ToolRegistry } from "./registry.js";

/**
 * Same run, same step, same tool, same arguments => same key. Including the run id makes
 * the key globally unique, so it can be sent to a downstream system as its idempotency key.
 * Two identical calls inside one step share a key on purpose: they are the same request.
 */
export function idempotencyKey(runId: string, step: number, name: string, input: unknown): string {
  return createHash("sha256").update(`${runId}\n${step}\n${name}\n${canonicalJson(input)}`).digest("hex");
}

export interface ToolOutcome {
  output: unknown;
  isError: boolean;
}

async function runTool(def: ToolDef, call: ToolCall, ctx: Parameters<ToolDef["run"]>[1]): Promise<ToolOutcome> {
  try {
    return { output: await def.run(call.input, ctx), isError: false };
  } catch (err) {
    if (ctx.signal.aborted) throw err; // lease lost or shutting down: not a tool failure
    return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
  }
}

/**
 * Executes an external tool at most once per idempotency key, as far as Tether can know.
 *
 * 1. Record the intent (status 'started') in a fenced transaction. The unique key means a
 *    second dispatch finds the first row instead of inserting.
 * 2. If that row is already 'completed', return the stored result without executing.
 * 3. Otherwise execute, passing the key downstream.
 *
 * The gap Tether cannot close alone: a crash after the effect but before the result is
 * committed leaves the row 'started'. The next attempt executes again, with the same key,
 * and the downstream system must dedupe on it. `attempts` counts those re-executions.
 */
export async function executeExternal(
  pool: Pool,
  lease: Lease,
  step: number,
  call: ToolCall,
  def: ToolDef,
  signal: AbortSignal,
): Promise<ToolOutcome & { idemKey: string; cached: boolean }> {
  const idemKey = idempotencyKey(lease.runId, step, call.name, call.input);
  const row = await withFence(pool, lease, async (c) => {
    const { rows } = await c.query<{ status: string; result: unknown; is_error: boolean | null }>(
      `INSERT INTO tool_calls (run_id, idem_key, step_index, tool_name, args, status)
       VALUES ($1, $2, $3, $4, $5, 'started')
       ON CONFLICT (run_id, idem_key) DO UPDATE
         SET attempts = tool_calls.attempts + CASE WHEN tool_calls.status = 'started' THEN 1 ELSE 0 END
       RETURNING status, result, is_error`,
      [lease.runId, idemKey, step, call.name, JSON.stringify(call.input)],
    );
    return rows[0]!;
  });
  if (row.status === "completed") return { output: row.result, isError: row.is_error ?? false, idemKey, cached: true };
  const outcome = await runTool(def, call, { runId: lease.runId, step, idemKey, signal });
  return { ...outcome, idemKey, cached: false };
}

/**
 * Settles one pending tool call: runs it (or reuses its stored result) and commits the
 * tool_result event. For external tools, marking the call completed happens in the same
 * transaction as the event, so the two can never disagree.
 */
export async function dispatchToolCall(
  pool: Pool,
  registry: ToolRegistry,
  lease: Lease,
  state: RunState,
  call: ToolCall,
  signal: AbortSignal,
): Promise<RunState> {
  const step = state.stepCount;
  const event = (idemKey: string | null, o: ToolOutcome): RunEvent => ({
    type: "tool_result",
    payload: { step, callId: call.id, name: call.name, idemKey, output: o.output, isError: o.isError },
  });

  const invalid = registry.validate(call.name, call.input);
  if (invalid) return commitEvents(pool, lease, state, [event(null, { output: { error: invalid }, isError: true })]);
  const def = registry.get(call.name)!;

  if (def.effect === "pure") {
    const outcome = await runTool(def, call, { runId: lease.runId, step, idemKey: null, signal });
    return commitEvents(pool, lease, state, [event(null, outcome)]);
  }

  const result = await executeExternal(pool, lease, step, call, def, signal);
  return commitEvents(pool, lease, state, [event(result.idemKey, result)], async (c) => {
    await c.query(
      `UPDATE tool_calls SET status = 'completed', result = $3, is_error = $4, completed_at = coalesce(completed_at, now())
        WHERE run_id = $1 AND idem_key = $2`,
      [lease.runId, result.idemKey, JSON.stringify(result.output ?? null), result.isError],
    );
  });
}
