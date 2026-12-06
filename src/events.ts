/**
 * The event log is the source of truth for a run. Everything about a run's state,
 * including the full message history sent to the model, is a pure function of its
 * events. That function is `reduce`, and it is the only place run state is computed.
 */

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export type StopReason = "end" | "tool_use" | "max_tokens" | "refusal";
export type TerminalStatus = "succeeded" | "failed" | "budget_exceeded" | "cancelled";
export type RunStatus = "queued" | "running" | "waiting_tool" | TerminalStatus;

export const TERMINAL: ReadonlySet<RunStatus> = new Set(["succeeded", "failed", "budget_exceeded", "cancelled"]);

export type RunEvent =
  | { type: "run_created"; payload: { goal: string; maxSteps: number; budgetMicroUsd: number } }
  | { type: "lease_acquired"; payload: { worker: string; attempt: number } }
  | {
      type: "model_called";
      payload: {
        step: number;
        provider: string;
        model: string;
        /** Provider-native assistant content, stored verbatim so replay sends back exactly what the model produced. */
        raw: unknown;
        text: string;
        toolCalls: ToolCall[];
        stop: StopReason;
        usage: Usage;
        costMicroUsd: number;
      };
    }
  | {
      type: "tool_result";
      payload: { step: number; callId: string; name: string; idemKey: string | null; output: unknown; isError: boolean };
    }
  | { type: "run_finished"; payload: { status: TerminalStatus; output: string | null; error: string | null } };

export interface ToolResultTurnItem {
  callId: string;
  name: string;
  output: unknown;
  isError: boolean;
}

export type Turn =
  | { kind: "goal"; text: string }
  | { kind: "assistant"; provider: string; raw: unknown; text: string; toolCalls: ToolCall[] }
  | { kind: "tool_results"; step: number; results: ToolResultTurnItem[] };

export interface RunState {
  goal: string;
  maxSteps: number;
  budgetMicroUsd: number;
  status: RunStatus;
  stepCount: number;
  attempts: number;
  tokensIn: number;
  tokensOut: number;
  costMicroUsd: number;
  history: Turn[];
  /** Tool calls from the latest model step that do not have a committed result yet. */
  pending: ToolCall[];
  lastStop: StopReason | null;
  output: string | null;
  error: string | null;
}

export class InvalidEventSequence extends Error {}

function fail(msg: string): never {
  throw new InvalidEventSequence(msg);
}

export function apply(state: RunState | null, event: RunEvent): RunState {
  if (event.type === "run_created") {
    if (state !== null) fail("run_created must be the first event");
    return {
      goal: event.payload.goal,
      maxSteps: event.payload.maxSteps,
      budgetMicroUsd: event.payload.budgetMicroUsd,
      status: "queued",
      stepCount: 0,
      attempts: 0,
      tokensIn: 0,
      tokensOut: 0,
      costMicroUsd: 0,
      history: [{ kind: "goal", text: event.payload.goal }],
      pending: [],
      lastStop: null,
      output: null,
      error: null,
    };
  }
  if (state === null) fail(`${event.type} before run_created`);
  if (TERMINAL.has(state.status)) fail(`${event.type} after the run finished (${state.status})`);

  switch (event.type) {
    case "lease_acquired":
      return {
        ...state,
        attempts: event.payload.attempt,
        status: state.pending.length > 0 ? "waiting_tool" : "running",
      };

    case "model_called": {
      const p = event.payload;
      if (p.step !== state.stepCount + 1) fail(`model_called step ${p.step} after step ${state.stepCount}`);
      if (state.pending.length > 0) fail("model_called while tool calls are still pending");
      const pending = p.stop === "tool_use" ? p.toolCalls : [];
      return {
        ...state,
        stepCount: p.step,
        tokensIn: state.tokensIn + p.usage.inputTokens + p.usage.cacheReadTokens + p.usage.cacheWriteTokens,
        tokensOut: state.tokensOut + p.usage.outputTokens,
        costMicroUsd: state.costMicroUsd + p.costMicroUsd,
        history: [
          ...state.history,
          { kind: "assistant", provider: p.provider, raw: p.raw, text: p.text, toolCalls: p.toolCalls },
        ],
        pending,
        lastStop: p.stop,
        status: pending.length > 0 ? "waiting_tool" : "running",
      };
    }

    case "tool_result": {
      const p = event.payload;
      if (p.step !== state.stepCount) fail(`tool_result for step ${p.step} during step ${state.stepCount}`);
      if (!state.pending.some((c) => c.id === p.callId)) fail(`tool_result for unknown or settled call ${p.callId}`);
      const item: ToolResultTurnItem = { callId: p.callId, name: p.name, output: p.output, isError: p.isError };
      const last = state.history[state.history.length - 1];
      const history: Turn[] =
        last?.kind === "tool_results" && last.step === p.step
          ? [...state.history.slice(0, -1), { ...last, results: [...last.results, item] }]
          : [...state.history, { kind: "tool_results", step: p.step, results: [item] }];
      const pending = state.pending.filter((c) => c.id !== p.callId);
      return { ...state, history, pending, status: pending.length > 0 ? "waiting_tool" : "running" };
    }

    case "run_finished":
      return {
        ...state,
        status: event.payload.status,
        output: event.payload.output,
        error: event.payload.error,
        pending: [],
      };
  }
}

export function reduce(events: readonly RunEvent[]): RunState {
  let state: RunState | null = null;
  for (const e of events) state = apply(state, e);
  if (state === null) fail("empty event log");
  return state;
}

/** JSON with object keys sorted at every level, so equal values always serialize to equal bytes. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}
