# Tether

A durable execution runtime for LLM agents, built from first principles on PostgreSQL.

An agent run is a loop: the model thinks, calls a tool, reads the result, thinks again.
If the process running that loop dies on step 4 of 7, the run is normally lost, and
every token already paid for is spent again on retry. Tether makes each run a
crash-resumable workflow. Every step is committed to an append-only event log in
Postgres. When a worker dies, another worker claims the run, rebuilds its exact state
from the log **without calling the model again for committed steps**, and continues
from step 5.

No Temporal, no queue library, no agent framework, no Redis. Postgres is the only
coordination primitive, and every guarantee below is proven by a test.

```
                 ┌──────────────┐  tether_enqueue()   ┌──────────────────────────────┐
 SQS ──ingester──►              ├────────────────────►│ PostgreSQL                    │
 CLI / dashboard─►  enqueue API │                     │  runs        (projection)     │
                 └──────────────┘                     │  run_events  (write-ahead log)│
                                                      │  tool_calls  (idempotency)    │
   worker 1 ─┐  claim: FOR UPDATE SKIP LOCKED         │  workers     (liveness)       │
   worker 2 ─┼─ heartbeat lease every 5s  ───────────►│                               │
   worker N ─┘  commit step + state in one fenced tx  └──────────────────────────────┘
        │
        ├── ModelProvider: Anthropic (official SDK) · Gemini (free tier) · Fake (tests)
        └── Tools: http_get · sql_query (pure) · write_file → S3 · send_webhook (external)
```

## Invariants, and the test that proves each

| | Invariant | Proven by |
|---|---|---|
| I1 | **Exactly-once tool effects.** Delivery is at-least-once; a duplicate dispatch of a completed call returns the stored result. | `test/idempotency.test.ts` |
| I2 | **No double spend.** Resuming never re-calls the model for a committed step. | `test/resume.test.ts`: SIGKILL after step 4 of 7, the new worker makes exactly 3 model calls |
| I3 | **Single owner.** Two workers never hold one run; a stale owner is fenced out. | `test/lease.test.ts`: 20 workers × 200 runs, one claim each |
| I4 | **Crash safety.** A step and its state transition commit in one transaction. | `test/resume.test.ts`, `test/chaos.test.ts` |
| I5 | **Bounded cost.** Over budget halts in `budget_exceeded`. | `test/agent.test.ts` |
| I6 | **Deterministic replay.** A finished run's log reproduces the identical final state. | `test/replay.test.ts` (sha256 of canonical state) |

## Measured

From `docs/benchmarks/`, on an Apple M4 laptop against local Postgres 14
(CI runs the same suite against Postgres 16). Full method in [docs/BENCHMARK.md](docs/BENCHMARK.md).

| | |
|---|---|
| 60 s of random SIGKILLs: 6 workers, 60 runs, 68 kills | 60/60 runs succeeded, 240/240 webhook effects applied once, 0 orphaned leases, 14 wasted model calls (bound: one per kill) |
| Claim + finish throughput | 1,137 runs/s with 1 worker; 5,578 runs/s with 32 |
| Runtime overhead per agent step (model and tool time excluded) | 0.59 ms |

## Run it

```bash
pnpm install
export DATABASE_URL=postgres://localhost:5432/tether   # or: make up (Docker)
pnpm migrate
pnpm worker                                  # PROVIDER=fake by default: no API key, no cost
pnpm enqueue "Count runs by status with sql_query and write report.md" 0.50
pnpm --filter tether-dashboard dev           # http://localhost:3100
```

Live models: `PROVIDER=anthropic` (uses `ANTHROPIC_API_KEY`, default model `claude-opus-5-5`)
or `PROVIDER=gemini` with a free key from Google AI Studio. Every test uses the
deterministic fake provider and runs offline at zero cost.

```bash
make check          # typecheck, lint, full suite (needs DATABASE_URL)
make chaos          # 60 s chaos run with a results table; CHAOS_SECONDS, CHAOS_SEED to vary
```

## Read next

- [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md): each phase, the code that solves it, and why
- [docs/INTERVIEW.md](docs/INTERVIEW.md): the 15 hardest questions, including what the design does not do
- [docs/BENCHMARK.md](docs/BENCHMARK.md): every number, with the command that reproduces it
- [docs/DEPLOY.md](docs/DEPLOY.md): AWS with Terraform, and what a day of it costs

## Layout

```
migrations/      schema, seq trigger, append-only trigger, enqueue/cancel functions
src/events.ts    event types and reduce(): the only definition of run state
src/lease.ts     claim, heartbeat, fence, commit
src/agent/       the step loop
src/tools/       registry, SSRF guard, built-in tools, idempotent dispatch
src/model/       provider interface, Anthropic, Gemini, fake, pricing
src/worker/      worker process with graceful shutdown
src/ingest/      SQS → runs
dashboard/       Next.js 15 run list, liveness panel, replay
infra/           Terraform for AWS
test/            one file per invariant, plus the chaos harness
```
