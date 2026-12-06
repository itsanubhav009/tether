import { liveness, listRuns, usd } from "../lib/queries";
import { enqueueRun } from "./actions";
import { Refresher } from "./refresher";

export const dynamic = "force-dynamic";

export default async function Home() {
  const [runs, live] = await Promise.all([listRuns(), liveness()]);
  const active = (live.byStatus.running ?? 0) + (live.byStatus.waiting_tool ?? 0) + (live.byStatus.queued ?? 0);
  return (
    <>
      <Refresher />
      <div className="tiles">
        <Tile k="Workers alive" v={live.workersAlive} />
        <Tile k="Leases held" v={live.leasesHeld} />
        <Tile k="Runs active or queued" v={active} />
        <Tile k="Succeeded" v={live.byStatus.succeeded ?? 0} />
        <Tile k="Failed / over budget" v={(live.byStatus.failed ?? 0) + (live.byStatus.budget_exceeded ?? 0)} />
        <Tile k="Spent on models" v={usd(live.spentMicroUsd)} />
      </div>

      <h2>Start a run</h2>
      <form className="inline" action={enqueueRun}>
        <label>
          Goal
          <input name="goal" required placeholder="Count runs by status with sql_query and write report.md" />
        </label>
        <label>
          Budget (USD)
          <input name="budgetUsd" type="number" step="0.01" min="0.01" max="100" defaultValue="0.50" />
        </label>
        <label>
          Max steps
          <input name="maxSteps" type="number" min="1" max="200" defaultValue="20" />
        </label>
        <button type="submit">Enqueue</button>
      </form>

      {live.workers.length > 0 && (
        <>
          <h2>Workers</h2>
          <table>
            <thead>
              <tr>
                <th>Worker</th>
                <th className="num">Leases held</th>
                <th>Last heartbeat</th>
              </tr>
            </thead>
            <tbody>
              {live.workers.map((w) => (
                <tr key={w.id}>
                  <td className="mono">{w.id}</td>
                  <td className="num">{w.holding}</td>
                  <td>{w.last_seen_at.toISOString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <h2>Runs</h2>
      <table>
        <thead>
          <tr>
            <th>Run</th>
            <th>Goal</th>
            <th>Status</th>
            <th className="num">Steps</th>
            <th className="num">Attempts</th>
            <th className="num">Tokens in / out</th>
            <th className="num">Cost / budget</th>
            <th>Created</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.id}>
              <td className="mono">
                <a href={`/runs/${r.id}`}>{r.id.slice(0, 8)}</a>
              </td>
              <td>{r.goal.length > 70 ? `${r.goal.slice(0, 70)}…` : r.goal}</td>
              <td>
                <span className={`badge s-${r.status}`}>{r.status}</span>
              </td>
              <td className="num">
                {r.step_count}/{r.max_steps}
              </td>
              <td className="num">{r.attempt}</td>
              <td className="num">
                {r.tokens_in.toLocaleString()} / {r.tokens_out.toLocaleString()}
              </td>
              <td className="num">
                {usd(r.cost_micro_usd)} / {usd(r.budget_micro_usd)}
              </td>
              <td>{r.created_at.toISOString().replace("T", " ").slice(0, 19)}</td>
            </tr>
          ))}
          {runs.length === 0 && (
            <tr>
              <td colSpan={8} className="muted">
                No runs yet. Start one above, or run <span className="mono">pnpm enqueue &quot;goal&quot;</span>.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}

function Tile({ k, v }: { k: string; v: string | number }) {
  return (
    <div className="tile">
      <div className="k">{k}</div>
      <div className="v">{v}</div>
    </div>
  );
}
