"use client";

import { useState } from "react";

export interface Frame {
  seq: number;
  at: string;
  type: string;
  summary: string;
  detail: string;
  status: string;
  step: number;
  cost: string;
  tokens: string;
  pending: string[];
}

/** Steps through the event log; the state shown is the reducer's output after the chosen event. */
export function Replay({ frames }: { frames: Frame[] }) {
  const [i, setI] = useState(frames.length - 1);
  const f = frames[i];
  if (!f) return <p className="muted">No events.</p>;
  return (
    <>
      <div className="tile" style={{ marginBottom: 12 }}>
        <input
          type="range"
          min={0}
          max={frames.length - 1}
          value={i}
          onChange={(e) => setI(Number(e.target.value))}
          style={{ width: "100%" }}
          aria-label="Event to replay up to"
        />
        <div>
          After event <b>#{f.seq}</b> ({f.type}): status <b>{f.status}</b>, step <b>{f.step}</b>, cost <b>{f.cost}</b>,
          tokens <b>{f.tokens}</b>
          {f.pending.length > 0 && <>, pending tools: <b>{f.pending.join(", ")}</b></>}
        </div>
      </div>
      <div className="timeline" style={{ background: "var(--card)", border: "1px solid var(--line)", borderRadius: 8 }}>
        {frames.map((fr, idx) => (
          <details key={fr.seq} className={`ev${idx === i ? " current" : ""}`} onClick={() => setI(idx)}>
            <summary style={{ display: "contents", cursor: "pointer" }}>
              <span className="mono">#{fr.seq}</span>
              <span className="mono">{fr.type}</span>
              <span>{fr.summary}</span>
            </summary>
            <pre style={{ gridColumn: "1 / -1" }}>{fr.detail}</pre>
          </details>
        ))}
      </div>
    </>
  );
}
