import { notFound } from "next/navigation";
import { apply, type RunState } from "@core/events";
import { getEvents, getRun, usd } from "../../../lib/queries";
import { cancelRun } from "../../actions";
import { Refresher } from "../../refresher";
import { Replay, type Frame } from "./replay";

export const dynamic = "force-dynamic";

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const [run, events] = await Promise.all([getRun(id), getEvents(id)]);
  if (!run) notFound();

  // Replay: fold the log with the same reducer the workers use, keeping every intermediate state.
  const frames: Frame[] = [];
  let state: RunState | null = null;
  for (const e of events) {
    state = apply(state, e.event);
    frames.push({
      seq: e.seq,
      at: e.created_at.toISOString(),
      type: e.event.type,
      summary: summarize(e.event),
      detail: JSON.stringify(e.event.payload, null, 2),
      status: state.status,
      step: state.stepCount,
      cost: usd(state.costMicroUsd),
      tokens: `${state.tokensIn} / ${state.tokensOut}`,
      pending: state.pending.map((c) => c.name),
    });
  }
  const live = ["queued", "running", "waiting_tool"].includes(run.status);

  return (
    <>
      {live && <Refresher ms={1500} />}
      <h1>
        Run <span className="mono">{run.id}</span> <span className={`badge s-${run.status}`}>{run.status}</span>
      </h1>
      <p>{run.goal}</p>
      <div className="tiles">
        <div className="tile"><div className="k">Steps</div><div className="v">{run.step_count}/{run.max_steps}</div></div>
        <div className="tile"><div className="k">Attempts</div><div className="v">{run.attempt}</div></div>
        <div className="tile"><div className="k">Cost / budget</div><div className="v">{usd(run.cost_micro_usd)}</div><div className="k">of {usd(run.budget_micro_usd)}</div></div>
        <div className="tile"><div className="k">Held by</div><div className="v mono" style={{ fontSize: 12 }}>{run.lease_owner ?? "nobody"}</div></div>
      </div>
      {run.output && (<><h2>Output</h2><pre>{run.output}</pre></>)}
      {run.error && (<><h2>Error</h2><pre>{run.error}</pre></>)}
      {live && (
        <form action={cancelRun} style={{ marginTop: 16 }}>
          <input type="hidden" name="id" value={run.id} />
          <button className="danger" type="submit">Cancel run</button>
        </form>
      )}
      <h2>Replay ({events.length} events)</h2>
      <Replay frames={frames} />
    </>
  );
}

function summarize(e: import("@core/events").RunEvent): string {
  switch (e.type) {
    case "run_created":
      return `budget ${usd(e.payload.budgetMicroUsd)}, max ${e.payload.maxSteps} steps`;
    case "lease_acquired":
      return `attempt ${e.payload.attempt} by ${e.payload.worker}`;
    case "model_called":
      return `step ${e.payload.step} · ${e.payload.model} · ${e.payload.stop} · ${e.payload.toolCalls.map((c) => c.name).join(", ") || "no tools"} · ${usd(e.payload.costMicroUsd)}`;
    case "tool_result":
      return `${e.payload.name}${e.payload.isError ? " (error)" : ""}${e.payload.idemKey ? ` · key ${e.payload.idemKey.slice(0, 10)}` : ""}`;
    case "run_finished":
      return `${e.payload.status}${e.payload.error ? `: ${e.payload.error}` : ""}`;
  }
}
