import type { Pool } from "../db/pool.js";
import { TERMINAL, type RunEvent, type RunState, type TerminalStatus } from "../events.js";
import { commitEvents, type Lease } from "../lease.js";
import type { Logger } from "../log.js";
import type { ModelProvider } from "../model/provider.js";
import { inSpan, runTraceContext } from "../telemetry.js";
import { dispatchToolCall } from "../tools/dispatch.js";
import type { ToolRegistry } from "../tools/registry.js";

export const DEFAULT_SYSTEM_PROMPT =
  "You are an agent running inside Tether, a durable runtime. Work toward the user's goal using the " +
  "tools provided. Each tool call is recorded and may be retried after a crash, so prefer calls that " +
  "are safe to repeat. When the goal is complete, reply with a final answer and no tool calls.";

export interface AgentDeps {
  pool: Pool;
  provider: ModelProvider;
  registry: ToolRegistry;
  log: Logger;
  systemPrompt?: string;
  maxTokensPerCall?: number;
  /** A run claimed more often than this is failed rather than retried forever. */
  maxAttempts?: number;
  /** Aborted when the lease is lost; cancels an in-flight model or tool call. */
  signal: AbortSignal;
  /** Checked between steps for graceful shutdown: finish the current step, then stop. */
  shouldStop?: () => boolean;
}

function lastAssistantText(s: RunState): string | null {
  for (let i = s.history.length - 1; i >= 0; i--) {
    const t = s.history[i]!;
    if (t.kind === "assistant") return t.text;
  }
  return null;
}

function finished(status: TerminalStatus, output: string | null, error: string | null): RunEvent {
  return { type: "run_finished", payload: { status, output, error } };
}

/**
 * Drives one claimed run until it is terminal, the worker is asked to stop, or the lease
 * is lost. Every iteration starts from the state the log says, so it does not matter
 * whether this worker started the run or picked it up halfway after a crash: the next
 * action is a function of the committed events only.
 */
export function driveRun(deps: AgentDeps, lease: Lease, initial: RunState): Promise<RunState> {
  return inSpan(
    "tether.run_attempt",
    { "tether.run_id": lease.runId, "tether.attempt": lease.attempt, "tether.worker_id": lease.workerId },
    async (span) => {
      const final = await drive(deps, lease, initial);
      span.setAttributes({ "tether.status": final.status, "tether.steps": final.stepCount, "tether.cost_micro_usd": final.costMicroUsd });
      return final;
    },
    runTraceContext(lease.runId),
  );
}

async function drive(deps: AgentDeps, lease: Lease, initial: RunState): Promise<RunState> {
  const log = deps.log.child({ run_id: lease.runId, attempt: lease.attempt });
  const commit = (s: RunState, events: RunEvent[]) => commitEvents(deps.pool, lease, s, events);
  let s = initial;

  if (s.attempts > (deps.maxAttempts ?? 10) && !TERMINAL.has(s.status)) {
    log.warn({ attempts: s.attempts }, "too many attempts, failing run");
    return commit(s, [finished("failed", lastAssistantText(s), `gave up after ${s.attempts - 1} attempts`)]);
  }

  while (!TERMINAL.has(s.status)) {
    deps.signal.throwIfAborted();
    if (deps.shouldStop?.()) return s;

    // I5: over budget, stop before doing anything else, including pending tool calls.
    if (s.costMicroUsd > s.budgetMicroUsd) {
      log.warn({ cost: s.costMicroUsd, budget: s.budgetMicroUsd }, "budget exceeded");
      s = await commit(s, [finished("budget_exceeded", lastAssistantText(s), "budget exceeded")]);
      continue;
    }

    const next = s.pending[0];
    if (next) {
      const effect = deps.registry.get(next.name)?.effect ?? "unknown";
      s = await inSpan("tether.tool_call", { "tether.step": s.stepCount, "tether.tool": next.name, "tether.effect": effect }, async (span) => {
        const after = await dispatchToolCall(deps.pool, deps.registry, lease, s, next, deps.signal);
        const settled = after.history.at(-1);
        const item = settled?.kind === "tool_results" ? settled.results.find((r) => r.callId === next.id) : undefined;
        span.setAttribute("tether.is_error", item?.isError ?? false);
        return after;
      });
      log.info({ step: s.stepCount, tool: next.name }, "tool settled");
      continue;
    }

    if (s.lastStop === "end") {
      s = await commit(s, [finished("succeeded", lastAssistantText(s), null)]);
      continue;
    }
    if (s.lastStop === "max_tokens" || s.lastStop === "refusal") {
      s = await commit(s, [finished("failed", lastAssistantText(s), `model stopped: ${s.lastStop}`)]);
      continue;
    }
    if (s.costMicroUsd >= s.budgetMicroUsd) {
      s = await commit(s, [finished("budget_exceeded", lastAssistantText(s), "budget exhausted")]);
      continue;
    }
    if (s.stepCount >= s.maxSteps) {
      s = await commit(s, [finished("failed", lastAssistantText(s), `step limit ${s.maxSteps} reached`)]);
      continue;
    }

    // I2: the model is called only for a step whose response is not in the log.
    const step = s.stepCount + 1;
    const before = s;
    const result = await inSpan("tether.model_call", { "tether.step": step, "gen_ai.system": deps.provider.name }, async (span) => {
      const r = await deps.provider.complete({
        system: deps.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
        history: before.history,
        tools: deps.registry.specs(),
        maxTokens: deps.maxTokensPerCall ?? 16_000,
        signal: deps.signal,
      });
      span.setAttributes({
        "gen_ai.response.model": r.model,
        "gen_ai.usage.input_tokens": r.usage.inputTokens + r.usage.cacheReadTokens + r.usage.cacheWriteTokens,
        "gen_ai.usage.output_tokens": r.usage.outputTokens,
        "tether.cost_micro_usd": r.costMicroUsd,
        "tether.stop": r.stop,
        "tether.tool_calls": r.toolCalls.length,
      });
      return r;
    });
    // Token and cost accounting commit in the same transaction as the step itself.
    s = await commit(s, [{ type: "model_called", payload: { step, ...result } }]);
    log.info(
      { step: s.stepCount, stop: result.stop, tool_calls: result.toolCalls.length, cost_micro_usd: result.costMicroUsd },
      "model step committed",
    );
  }
  return s;
}
