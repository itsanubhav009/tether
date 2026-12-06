import { createHash } from "node:crypto";
import type { Pool } from "./db/pool.js";
import { canonicalJson, reduce, type RunEvent, type RunState } from "./events.js";
import { loadEvents } from "./store.js";

export interface Replay {
  events: RunEvent[];
  /** State after each event, for stepping through a run in the dashboard. */
  states: RunState[];
  final: RunState;
  /** sha256 of the canonical JSON of the final state: equal logs give equal digests. */
  digest: string;
}

/** Rebuilds a run purely from its log. Reads only; never calls a model or a tool. */
export async function replayRun(pool: Pool, runId: string): Promise<Replay> {
  const events = await loadEvents(pool, runId);
  const states: RunState[] = [];
  for (let i = 1; i <= events.length; i++) states.push(reduce(events.slice(0, i)));
  const final = states[states.length - 1]!;
  return { events, states, final, digest: createHash("sha256").update(canonicalJson(final)).digest("hex") };
}
