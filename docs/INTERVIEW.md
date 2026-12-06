# The 15 hardest questions about Tether

Each answer cites the code. Questions 11 to 15 have honest answers that are
**limitations**. They are stated plainly, along with what I would do with more time.

---

**1. Walk me through what happens when a worker is killed on step 4 of 7.**

Step 4's `model_called` event was committed together with its tokens and cost, in one
fenced transaction (`src/lease.ts:95`). The process dies, so heartbeats stop. After
`LEASE_MS`, `lease_expires_at < now()` makes the run claimable again (`src/lease.ts:31`).
A new worker claims it, `attempt` becomes 2, and it reduces the log into the exact state:
history, pending tool calls, cost so far (`src/events.ts:163`). If step 4 asked for a
tool whose result isn't committed, that tool is settled first. Then the loop calls the
model for step 5 and onward. `test/resume.test.ts:72` asserts the new process made
exactly 3 model calls.

**2. How do you guarantee two workers never run the same agent at once?**

Strictly, I guarantee something slightly different and more useful: two workers can
never both *write* for the same run. Claiming uses `FOR UPDATE SKIP LOCKED`, so
concurrent claimers skip each other's rows. But a paused worker can still believe it
owns a run after its lease expired. So every claim increments `attempt`
(`src/lease.ts:41`), and every write runs through `withFence` (`src/lease.ts:77`), which
re-checks owner, attempt and expiry under `FOR UPDATE` before writing. The stale worker
gets `LeaseLost` and stops. Tested at `test/lease.test.ts:47` (one claim per run across
20 workers) and in "reclaims an expired lease and fences out the previous owner".

**3. Why not just use `SELECT ... FOR UPDATE` and keep the row locked for the run?**

A run lasts as long as the model takes, which can be minutes. Holding a row lock means
holding a connection and an open transaction that long, per run. The pool runs out, and
long transactions hold back vacuum. Worse, if the worker hangs but its TCP connection
stays up, the lock is held forever. A lease expires by itself, while a lock doesn't.

**4. Why is `seq` assigned by a trigger instead of a sequence?**

`migrations/001_core.sql:55`. A sequence never rolls back, so a failed append would leave
a gap, and one sequence can't number each run separately. `max(seq)+1` in application
code races. The trigger increments a counter on the parent run row: that row lock
serializes appends to one run, and a rollback returns the number. It's also enforced
for every writer, including someone typing SQL by hand.

**5. "Exactly-once" is impossible in a distributed system. What do you actually guarantee?**

At-least-once *delivery* and exactly-once *effects*, given a receiver that dedupes.
Each external call gets a deterministic key (`src/tools/dispatch.ts:12`), recorded with
a unique index before execution (`:55`). A completed call is never executed again
(`:62`). The one window Tether can't close alone is a crash after the effect but before
the commit. Then the call is re-executed with the same key, and the receiver must honour
it. The test shows this case directly: two deliveries, one effect, `attempts = 2`
(`test/idempotency.test.ts:118`).

**6. Why include the step index in the idempotency key, and not just tool + args?**

Because a model may legitimately send the same webhook in two different steps, for
example a "status: still working" ping. Those are two effects. Within one step, two
identical calls share a key on purpose, because they are the same request, and
`test/idempotency.test.ts` ("two identical calls in one step share a key") pins that
behaviour. The run id is in the key too, which makes it globally unique, so it can be
sent to a receiver that serves many runs.

**7. How do you know resuming doesn't re-spend tokens? Couldn't the test be circular?**

It would be circular to count `model_called` events, because that counts what was
committed, not what was paid for. The fake provider appends its process id to a file
when a call *starts* (`src/model/fake.ts:36`), before it returns. So the test counts real
calls per process, including the one that died in flight, and asserts the second process
made exactly `7 - committed` calls.

**8. What happens if the model call succeeds but the commit fails?**

The fence check failed (lease lost or run cancelled), or the database went away. The
response is discarded and its cost is not recorded. The next owner calls the model again
for that step. That's the "one wasted call per crash" in the chaos bound. It costs money,
but it can't corrupt state, because nothing was written.

**9. How does cancellation interact with a worker that's mid-step?**

`tether_cancel` (`migrations/004_api.sql`) appends `run_finished` and clears the lease in
one transaction, locking the run row with `FOR UPDATE` (`:40`). The worker's next write
fails the fence (`lease_owner` is now null) and it stops. Its heartbeat fails too, which
aborts an in-flight model call through the `AbortSignal`. Cancellation reused the
fencing mechanism instead of adding a new one. Tested in `test/api.test.ts`.

**10. Why Postgres and not Redis or Kafka for coordination?**

The state transition and the coordination have to be atomic. "Step 4 happened" and "the
run's cost is now $0.31" must commit together, along with "I still own this run".
With Redis as the lock service and Postgres as the store, those are two systems, and
every crash between them is a bug to reason about. Here it is one transaction. The cost
is that Postgres becomes the throughput ceiling, which is question 13.

---

**11. Limitation: the budget can be exceeded.**

The loop refuses to start a call once spend has reached the budget
(`src/agent/loop.ts:104`), and halts if spend is over it (`:76`). But it can't know a
call's cost before making it, so the call that crosses the line still completes, and
overshoot is bounded by one call's cost. Also, a call wasted by a crash is paid but never
recorded, so recorded cost slightly under-reports true spend.
*With more time:* reserve the worst case before each call
(input tokens via `count_tokens` + `max_tokens` × output price), and refuse if the
reservation doesn't fit. Record a `model_call_started` intent so wasted calls are at
least visible in accounting.

**12. Limitation: exactly-once stops at the receiver.**

Covered in question 5. `write_file` is idempotent by construction (same key, same bytes),
and the webhook receiver in the tests dedupes. An arbitrary third-party API that ignores
`Idempotency-Key` can receive a duplicate after a badly timed crash. The effect itself
is also not fenced: the fence is checked before the request starts, so a worker that
loses its lease *during* a request still completes that request.
*With more time:* per-tool policies, so a tool with no idempotent receiver is marked
`at-most-once` and a crash leaves it as "unknown, ask a human" rather than retrying.

**13. Limitation: one Postgres is a single point of failure and the throughput ceiling.**

Every step is a fenced transaction against one primary. On my laptop that is about
0.6 ms of runtime overhead per step and roughly 5,600 claims per second
(`docs/BENCHMARK.md`). That is far more than LLM-bound agents need, but it is a ceiling.
`run_events` also grows forever: there is no archival.
*With more time:* partition `run_events` by time and move finished runs to cold storage,
use RDS Multi-AZ for failover, and if one database really weren't enough, shard runs by
id across databases. Nothing in the protocol needs cross-run transactions, so sharding
is clean.

**14. Limitation: the network and SQL sandboxes have known gaps.**

The SSRF guard resolves DNS, checks the addresses, then lets `fetch` resolve again. A
hostile DNS server could answer differently the second time (DNS rebinding). `sql_query`
uses `SET LOCAL ROLE`, and a role switched that way can be reset. The single-statement
rule (extended protocol, `src/tools/builtin.ts:68`) and permission checks at executor
start make that unexploitable as far as I can see, but it's a weaker boundary than a
dedicated login role.
*With more time:* connect to the resolved IP directly, with SNI set to the hostname, and
give the SQL tool its own `LOGIN` role and connection pool, so there is no more-privileged
role to return to.

**15. Limitation: what has only been tested offline.**

The Anthropic and Gemini providers are tested on their request and response mapping with
recorded shapes (`test/providers.test.ts`), not against the live APIs in CI, because CI
has no budget for model calls. The Terraform is validated in CI but has never been
applied: I haven't run this stack in AWS. The dashboard has no authentication and is
served over plain HTTP. The trace root span is synthetic and never exported, so trace
viewers show a "missing root" parent.
*With more time:* a nightly job with a tiny budget against a real model, one real
`make deploy` → smoke test → `make destroy` cycle recorded in `docs/DEPLOY.md`, and the
dashboard behind an OIDC proxy with an ACM certificate.
