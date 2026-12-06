# Benchmarks

Only measured numbers are listed here, each with the command that produced it. Raw
output is committed in `docs/benchmarks/`.

**Machine for every number below:** Apple M4 (10 cores) laptop, Node 24.1, **Postgres
14.18** running locally (Homebrew). CI runs the full test suite, including a 15-second
chaos test, against Postgres 16, but these timings were not taken on 16.

## 1. Chaos: random SIGKILLs for 60 seconds

```bash
DATABASE_URL=postgres://localhost:5432/tether_test pnpm chaos   # defaults below
# CHAOS_WORKERS=6 CHAOS_RUNS=60 CHAOS_STEPS=5 CHAOS_SECONDS=60 CHAOS_SEED=42
```

Each run makes 5 model calls (fake provider, 150 ms latency each) and sends 4 signed
webhooks. One random worker is SIGKILLed every 0.3 to 1.5 s and replaced.

| Metric | Run committed to `docs/benchmarks/chaos-60s-seed42.txt` | Earlier run, same settings |
|---|---|---|
| SIGKILLs | 68 | 68 |
| Runs succeeded | 60 / 60 | 60 / 60 |
| Effects applied (expected 240) | 240 | 240 |
| Webhook deliveries | 240 | 241 |
| Redeliveries deduped by receiver | 0 | 1 |
| Tool re-executions after a crash | 0 | 2 |
| Effects missing / unexpected | 0 / 0 | 0 / 0 |
| Orphaned leases | 0 | 0 |
| Model calls (minimum 300) | 314 | 307 |
| Wasted model calls (bound: ≤ kills) | 14 | 7 |
| Wall clock until all runs finished | 60.7 s | 60.6 s |

The kill schedule is seeded, but process start-up and scheduling timing are not, so
counts vary between runs. The invariants held in both. In the earlier run, re-executions (2)
exceeded redeliveries (1): one worker was killed after recording the intent but before
its request left the machine, so the retry was the first delivery.

## 2. Runtime overhead

```bash
psql postgres -c "CREATE DATABASE tether_bench"
DATABASE_URL=postgres://localhost:5432/tether_bench npx tsx scripts/bench.ts
```

The fake model answers instantly and the tool is a no-op, so this measures Postgres
round trips, locking and the reducer: the cost Tether adds per step.

| Measurement | Result |
|---|---|
| Claim + finish, 1 worker, 1,000 runs | 0.88 s → **1,137 runs/s** |
| Claim + finish, 8 workers | 0.19 s → **5,165 runs/s** |
| Claim + finish, 32 workers | 0.18 s → **5,578 runs/s** |
| 200-step agent, one model commit + one tool commit per step | 0.12 s → **0.59 ms per step** |

Throughput flattens between 8 and 32 workers, consistent with the claim query and the
commit fsync becoming the limit, though I have not profiled to confirm which.

## 3. Correctness counts asserted by the test suite

These are assertions, not timings (`pnpm test`):

| Test | Count |
|---|---|
| `test/event-log.test.ts` | 500 concurrent appends → seq 0..500, no gaps, no duplicates |
| `test/lease.test.ts` | 20 workers, 200 runs → 200 claims, exactly 1 per run |
| `test/resume.test.ts` | SIGKILL after step 4 of 7 → resumed process makes exactly 3 model calls |
| `test/api.test.ts` | 10 concurrent enqueues with one external id → 1 run, 1 event |

## Not measured

- Latency or cost with a real model. CI has no model budget. With a key, run
  `PROVIDER=anthropic pnpm worker` and read cost per run from the dashboard.
- Anything on AWS. The Terraform has not been applied (see `docs/DEPLOY.md`).
- Behaviour on Postgres 16 under load. Only the functional suite runs on 16.
