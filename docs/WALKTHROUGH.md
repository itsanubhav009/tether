# Tether walkthrough

Read this top to bottom in about 30 minutes. Each phase covers four things: the problem,
the code that solves it, why this approach beat the two obvious alternatives, and what
breaks if you remove it.

One idea underlies everything: **the event log is the truth, and everything else is
derived from it in the same transaction.** Once that is in place, crash recovery is
not a special case. A resumed run is just a run whose state was read from the log.

---

## P0: Scaffold

**Problem.** The guarantees are about concurrency and crashes, so tests against an
in-memory fake database would prove nothing.

**Code.** `vitest.config.ts` runs test files one at a time against one real database
(`fileParallelism: false`), because each file truncates the tables. CI
(`.github/workflows/ci.yml`) starts a real Postgres 16 and an ElasticMQ (SQS protocol)
service container. `src/db/migrate.ts:15` takes `pg_advisory_xact_lock` before applying
migrations.

**Why the advisory lock.** Several workers boot at once and each runs migrations.
- Alternative 1: run migrations from a separate deploy step. That is correct, but it adds
  a moving part, and the worker still has to cope with being started first.
- Alternative 2: `CREATE TABLE IF NOT EXISTS` everywhere. That handles tables but not
  `ALTER` or `CREATE FUNCTION`, and two concurrent runs can still collide.

A transaction-scoped advisory lock makes the first worker apply migrations while the
rest wait, then find nothing left to do. Because it is released automatically at commit,
a crash can't leave it held.

**If removed.** Two workers booting together can both try `CREATE TABLE runs` and one crashes.

---

## P1: The event log

**Problem.** We need a per-run sequence of events that is gapless and duplicate-free
under concurrency, and that can never be edited.

**Code.** `migrations/001_core.sql`
- `run_events` has `PRIMARY KEY (run_id, seq)`.
- `seq` is assigned by a `BEFORE INSERT` trigger (`:55`):
  `UPDATE runs SET next_seq = next_seq + 1 ... RETURNING next_seq - 1`.
- A second trigger (`:78`) rejects every `UPDATE` and `DELETE` on the log.

`src/events.ts:86` `apply()` and `:163` `reduce()` are the **only** definition of run
state. They throw on impossible sequences: a step out of order, a result for a call that
doesn't exist, or an event after the run finished.

**Why a trigger on the parent row.**
- Alternative 1: a Postgres `SEQUENCE`. Sequences are never rolled back, so a failed
  append leaves a permanent gap, and one sequence can't number each run separately.
- Alternative 2: `SELECT max(seq) + 1` in application code. Two concurrent appenders read
  the same max, and one of them fails on the primary key (or, without the key, silently
  duplicates).

The `UPDATE` takes a row lock on the run, so appends to one run queue behind each other
while appends to different runs proceed in parallel. Rolling back the transaction rolls
back the counter too, which is why there are no gaps. Because the database assigns
`seq`, no caller can get it wrong, not even someone typing SQL by hand (tested:
`test/event-log.test.ts`, "the database assigns seq even when a caller supplies one").

**If removed.** The 500-concurrent-append test produces duplicates or gaps. Replay order
becomes undefined, and replay order is the meaning of the log.

---

## P2: Leases and fencing

**Problem.** Many workers, many runs. Each run must have at most one owner, a dead
owner's run must be picked up, and a worker that was only *paused* (a GC pause, a network
partition) must not keep writing after someone else has taken over.

**Code.** `src/lease.ts`
- `claimRun` (`:31`): `UPDATE runs ... WHERE id = (SELECT id ... FOR UPDATE SKIP LOCKED LIMIT 1)`.
  It sets `lease_owner`, `lease_expires_at = now() + lease`, and `attempt = attempt + 1` (`:41`).
- `heartbeat` (`:64`) extends the lease only `WHERE lease_owner = me AND attempt = my attempt`.
- `withFence` (`:77`) is the heart of it. Every write a worker makes runs inside a
  transaction that starts with
  `SELECT 1 FROM runs WHERE id = $1 AND lease_owner = $2 AND attempt = $3 AND lease_expires_at > now() FOR UPDATE`.
  If no row comes back, the transaction throws `LeaseLost` before writing anything.

**Why leases plus a fencing token.**
- Alternative 1: hold a row lock (or advisory lock) for the whole run. That needs one
  open connection per running agent for minutes at a time, and a stuck connection holds
  the run forever.
- Alternative 2: a lease without a fencing token. Worker A pauses, its lease expires,
  worker B claims the run, A wakes up and commits. Two owners have now written.

`attempt` is the fencing token: it goes up on every claim, and every write checks it under
`FOR UPDATE`, so A's commit fails. All time comparisons use the database's `now()`, so
clock skew between worker machines can't matter. `SKIP LOCKED` lets 20 workers claim at
the same moment without queueing behind each other's row locks. `src/config.ts:31` refuses
a heartbeat interval longer than half the lease, so one slow heartbeat doesn't lose the lease.

**One active lease per run.** The prompt suggested a partial unique index for this.
Here the lease is three columns on the `runs` row itself, so "one lease per run" holds by
construction: a row can't have two values in one column. A separate `leases` table
would need that index; this design doesn't need the table.

**If removed.** Take out `attempt = $3` from the fence and `test/lease.test.ts`
("reclaims an expired lease and fences out the previous owner") fails: the zombie's
commit succeeds.

---

## P3: The agent loop

**Problem.** Run the think → tool → observe loop so that every step is durable,
accounted for, and bounded.

**Code.** `src/agent/loop.ts:71` is a loop whose next action is a function of committed
state only:
1. Over budget? Finish `budget_exceeded` (`:76`), before even running pending tools.
2. Pending tool calls? Settle one (`:82`).
3. The model ended its turn? Finish `succeeded` (`:96`).
4. Out of budget for another call, or at the step limit? Finish.
5. Otherwise call the model and commit `model_called` with tokens and cost **in the same
   fenced transaction** (`commitEvents`, `src/lease.ts:95`).

Providers are stateless (`src/model/provider.ts`): the full history comes in on every
call, rebuilt from the log. The Anthropic provider stores `response.content` verbatim
(`src/model/anthropic.ts:106`) and sends it back unchanged. Thinking-block signatures
must round-trip exactly, and storing the provider's own bytes is the only way to
guarantee that.

**Why a hand-written loop.**
- Alternative 1: the SDK's tool runner. It owns the loop, so there is no place to commit
  between "model answered" and "tool ran", and that commit point is the whole project.
- Alternative 2: an agent framework (LangGraph and similar). These have their own
  checkpointing, and the project rules out frameworks precisely so the durability is
  ours to build and defend.

**Tools and their safety.** `src/tools/builtin.ts`
- `http_get` and `send_webhook` resolve the host and refuse private addresses
  (`src/tools/net.ts:15`, including `169.254.169.254`, the AWS metadata service, and
  IPv4-mapped IPv6 at `:35`). They don't follow redirects (`:27`), because a redirect
  could point back to a private address after the check.
- `sql_query` runs as `tether_agent_readonly`, a role that can read one view, inside
  `BEGIN READ ONLY` with a 2-second timeout. It sends the query over the extended
  protocol (`:68`), which accepts exactly one statement, so `SELECT 1; COMMIT; DROP ...`
  is rejected instead of escaping the read-only transaction.
- `write_file` keys the object by run and path (`:127`), so a retried write rewrites the
  same object with the same bytes.

**If removed.** Commit the cost after the tool runs rather than with the step, and a crash
between the two loses the record of money already spent.

---

## P4: Resume

**Problem.** Prove that a worker killed mid-run costs nothing but the one call it had
in flight.

**Code.** There is no special resume code path. That is deliberate. `claimRun` returns
`reduce(events)`, and `driveRun` starts from it. `test/resume.test.ts` runs real worker
processes. It sends SIGKILL right after step 4 is committed, starts a second worker,
and checks the fake provider's call log, which is written by process id
(`src/model/fake.ts:36`). The new process made exactly `7 - 4` calls (`:72`). The killed
process made 4 or 5 (`:75`): its step-5 call may have been in flight.

Graceful shutdown (`src/worker/main.ts`): on SIGTERM, the worker finishes the step it is
in, commits it, releases the lease (`src/worker/worker.ts:115`) and exits 0. If that
takes longer than the deadline, it exits 1 (`main.ts:41`), and the lease simply
expires, so nothing is lost. `replayRun` (`src/replay.ts`) rebuilds a run purely from
its log. `test/replay.test.ts` checks the sha256 of the canonical final state against
the live run and against the projection (I6).

**Why the call log counts by pid.** Counting `model_called` events would be circular:
it would count what we committed, not what we paid for. The call log is written when a
call *starts*, so an in-flight call that dies with the process is still counted.

**If removed.** Without the call-count assertion, a bug that re-calls the model for
committed steps would still pass. The run would complete and simply cost twice as much.

---

## P5: Exactly-once effects, and where that ends

**Problem.** A webhook must not fire twice because a worker crashed.

**Code.** `src/tools/dispatch.ts`
- `idempotencyKey` (`:12`) = sha256(run id, step, tool name, canonical JSON of the arguments).
- `executeExternal` (`:42`) first records the intent: `INSERT ... ON CONFLICT (run_id, idem_key) DO UPDATE`
  (`:55`) in a fenced transaction. A `completed` row returns the stored result without
  executing (`:62`).
- The `tool_result` event and `status = 'completed'` commit together (`:98`).
- The key goes to the receiver as the `Idempotency-Key` header (`builtin.ts:164`).

**The honest boundary.** If the process dies after the webhook was sent but before the
result was committed, the row still says `started`. The next worker sends again **with
the same key**. Tether alone gives at-least-once delivery, and exactly-once *effects*
need the receiver to dedupe on that key. `test/idempotency.test.ts` shows this
explicitly: two deliveries, one applied effect, `attempts = 2` (`:118`).
- Alternative 1: two-phase commit with the receiver. Webhook receivers don't speak XA.
- Alternative 2: don't retry after a crash. That loses effects that never happened, which
  is worse. Unknown outcomes have to be resolved by retrying with a key.

**If removed.** Drop the unique key and every redispatch inserts a new row and fires a
new, unkeyed request. The chaos test then counts more effects than expected.

---

## P6: Chaos

**Problem.** The unit tests prove each mechanism in isolation. Chaos proves they compose.

**Code.** `scripts/chaos-lib.ts` starts N worker processes and enqueues M runs, each of
which sends a signed webhook every step. Then, on a seeded random schedule, it SIGKILLs
a random worker and starts a replacement. After the chaos phase it waits for every run
to finish and checks:
- all runs succeeded
- the receiver applied exactly the expected set of idempotency keys, none missing, none extra
- no run still holds a lease
- every log reduces and has contiguous steps
- wasted model calls and redeliveries are each at most one per kill

`make chaos` prints the table, and a 15-second version runs in CI on every push.

**Why "at most one per kill" is the right bound.** A worker drives one run at a time, so
a SIGKILL can interrupt at most one model call and at most one external effect. Anything
above one per kill would mean committed work was being redone.

---

## P7: Observability, API, dashboard, AWS

**Tracing.** `src/telemetry.ts:20`: a UUID is 128 bits, the same size as a trace id, so
the trace id **is** the run id. Each attempt's span is parented to a synthetic span
derived from the run id, so a crashed worker's spans and the resuming worker's spans land
in one trace. The span types are `tether.run_attempt`, `tether.model_call` (with `gen_ai.*`
token attributes and cost) and `tether.tool_call`. Logs are JSON with a severity field
and `run_id` on every line (`src/log.ts`).

**Enqueue and cancel as SQL functions.** `migrations/004_api.sql`
- `tether_enqueue` takes an optional `external_id`, so an at-least-once producer can't
  create a run twice (`ON CONFLICT (external_id)`, `:16`).
- `tether_cancel` appends `run_finished` and clears the lease in one transaction. A
  worker still driving that run then fails its next fence check. Cancellation needed no
  new mechanism.

The SQS ingester (`src/ingest/queue.ts:61`) creates the run *before* deleting the
message (`:77`): a crash in between redelivers the message, and the message id maps that
redelivery to the same run.

**Dashboard.** `dashboard/` (Next.js 15). The replay slider folds the log with the same
`apply()` the workers use. It imports it from `src/events.ts` rather than copying it,
so the dashboard can't drift from the workers.

**AWS.** `infra/` (Terraform). The choices that matter, each one deliberate:
- No NAT gateway. Tasks run in public subnets with public IPs and security groups that
  allow no inbound traffic (`ecs.tf:30`). The database is in private subnets.
- RDS manages its own master password in Secrets Manager.
- TLS to RDS is verified against the RDS CA bundle (`PGSSLMODE=verify-full`, `ecs.tf:15`).
- The load balancer only admits one CIDR (`variables.tf:26`), because the dashboard has no login.
