# CapacityScope

CapacityScope estimates service capacity by dependency, sends bounded requests through local fixture processes, applies a fault-domain reduction, and proves recovery from fixture readbacks and new traffic. It runs on Linux with Node.js 22.18 or later.

```sh
npm ci
npm run build
npm test
npm run demo
npm run bench
npm start -- serve --config capacityscope.config.json
```

The demo starts two Linux processes for the `core` and `risk` fixture domains, compares healthy and faulted estimates, and sends actual HTTP checkout requests. Pausing `risk` makes the fixture invoke a declared alternate quote service. The demo checks the restored worker rate, new requests and a pre-recovery journal view. The benchmark times multi-scenario estimates, compressed history writes, verified long-history scans and selected block reads. Its default scales are 4,096 services, 120 failure combinations and just over two million synthetic result rows. `BENCH_WIDTH`, `BENCH_SCENARIOS`, `BENCH_STAGES` and `BENCH_POINTS` control those scales.

## Control and observe

Configuration binds the command API to loopback. Its relative paths are resolved beside the configuration file. Use a private local instance. Workers use separate loopback listeners plus private Unix control sockets. Graph revisions, entry IDs and worker routing come from the local controller and fixture registry. Users submit registered fixture entry IDs. HTTP redirection and arbitrary target URLs are unavailable. Pressing Ctrl-C closes the controller; use the admin endpoint to stop the fixture fleet after the run. Keep the fixture parent directory path short enough for Unix socket names.

Graph registration, estimates and runs use `application/json`. The v1 sample journals also contain a real input graph. The helper in `scripts/scenario.mjs` shows the exact form for a programmatic caller.

| Method and path | Result |
| --- | --- |
| POST `/v1/graphs` | Publish a contiguous graph revision. Services and instances have explicit IDs and domain membership. |
| GET `/v1/graphs/{id}?revision=1` | Read a graph and its fingerprint. |
| POST `/v1/estimates` | Estimate a graph/revision with `shares`, `offered`, optional `failedDomains`, and per-instance `overrides`. An optional sealed single-attempt calibration is scoped to that graph. |
| POST `/v1/estimate-compare` | Submit `before` and `after` estimates for one graph to compare the affected dependency rows. |
| POST `/v1/estimate-sweep` | Submit `base`, `minimumRate` and up to 120 labeled failure scenarios. |
| POST `/v1/admin/fixture-up` | Start registered workers for the supplied `graph` and `revision`. Use a new fixture directory for a new fleet lifecycle. |
| GET `/v1/fixtures/{graph}` | Check current manager bindings, generations, and active effects. |
| POST `/v1/admin/fixture-rotate` | Replace one idle domain process and refresh the routing registry. Body adds `domain` to the graph identity. |
| POST `/v1/admin/fixture-down` | Stop the idle registered workers for a graph revision. |
| POST `/v1/load-runs` | Start a load run from an `id`, graph/revision and a `recipe` of entry shares, rate rungs, concurrency, attempt timeout and retry cap. |
| POST `/v1/probes` | Start a feedback capacity probe from an `id`, graph/revision, fixed entry `shares`, a rate ladder and one shared budget (per-stage duration, concurrency, timeout, retry cap, pass threshold and minimum coverage). |
| GET `/v1/probes/{id}/boundary` | Read the sealed pass/fail rate boundary, each value tracing to the sealed stage that proved it. |
| POST `/v1/drills` | Prepare and start a drill. Include the load recipe, selected `domains`, `reductionPpm`, `minRate`, `minSuccessPpm` and `ttlMs`. |
| POST `/v1/drills/{id}/abort` | Submit `{}` to stop making effects and reconcile the run. |
| POST `/v1/admin/reconcile` | Submit a pending run `id` or `{}` to resume the oldest pending run. |
| GET `/v1/{drills\|load-runs}/{id}` | Poll the run. Optional `through` selects a committed sequence number. |
| GET `/v1/{drills\|load-runs}/{id}/evidence` | Read stage summaries and comparable traffic deltas. |
| GET `/v1/{drills\|load-runs}/{id}/stages/{stage}/samples` | Read sealed rows by ordinal, with `after`, `limit`, `outcome` and `service` filters. |
| GET `/v1/{drills\|load-runs}/{id}/stages/{stage}/workers` | Read independent live counters for the matching fixture generation and reconcile them with the stage summary. The live counters are bounded and can age out. |
| GET `/v1/drills/{id}/actions`, `/proof`, `/checkpoint` | Read actual apply/revert receipts, the sealed new-traffic proof, or the current resumption checkpoint. |
| GET `/v1/timeline/{id}` | List committed run events, including evidence digests. Supports `through`, `after` and `limit`. |
| GET `/v1/archive-coverage` | Read referenced, unattached and missing blocks relative to the committed prefix. |

## Capacity arithmetic and execution

The graph includes both primary and alternate paths when checking for cycles. Traceable coefficient strings represent exact decimal fractions. For a mixed entrance, the estimator propagates each request class along the DAG and sums paths into their destination. The effective per-dependency call capacity is the sum of each available worker's work-unit rate divided by its work cost. A dependency's input limit is its effective capacity divided by its expected visits per offered request. Ties are reported without rounding. The capacity plan assumes the alternate route is used when all primary supply is unavailable. Saturation and failed calls can also lead to actual retries or alternate visits under load, and those are explicitly counted in the measured trace.

The stage runner accounts separately for scheduled requests, launched requests, attempts, actual worker visits, drops and terminal outcomes. Unsent work is recorded when concurrency is exhausted or the monotonic pacing deadline passes. The drain barrier finishes in-flight attempts before the next phase. Live worker counters can observe traffic whose response never reached the controller. A drill results in one of a verified degradation, restored-after-abort, or an inconclusive degradation with confirmed restoration. An unresolved effect or incomplete recovery remains blocked.

## Feedback capacity probes

A probe finds the proven pass/fail rate boundary with staged real traffic rather than a static estimate. The request declares the whole experiment up front: the entry mix, the ascending rate ladder, one per-stage duration, the in-flight concurrency ceiling, the attempt timeout, the retry cap, a success threshold (`passPpm`) and the minimum scheduled requests a stage must cover (`minRequests`). Every stage and every retry draws from this single declaration, and the entry mix plus the graph revision stay fixed for the whole probe; only the offered rate changes between stages.

The controller tests one rung per stage, seals the stage sample block and evidence, then chooses the next rung from the verdicts already earned. It walks upward from the lowest rung and bisects the gap once a passing and a failing rate bracket the boundary. A rung is settled as soon as it has a sealed stage, so a rung is never re-run.

A stage may update a boundary only when it is complete, covers at least `minRequests` scheduled requests with no drops or aborts, and reuses the exact shared contract (entry shares, duration, concurrency, timeout and retries). Stages that fail any of those conditions are flagged `insufficient` with the reason and never move a number. The sealed boundary records the highest proven passing rate and the lowest proven failing rate, each with the sealed stage id and evidence fingerprint it came from, plus whether the two rates are adjacent on the ladder. The separately listed insufficient rungs stay visible in the report. Because the boundary is itself a hash-chained journal event and every value references a sealed stage block, each boundary number can be traced back to the exact archived traffic that proved it. A controller restart reconciles an unfinished probe from its journal and continues the ladder from the first rung without a sealed stage.

Fixture controls compare exact instance generation, action owner and pre-image. A local controller restart reads the worker's durable receipt before deciding whether to undo an action. A worker rotation starts a new generation and cannot authenticate old live counters. During an active drill, the effect time budget uses a monotonic clock. Recovery always resolves pending effects before sealing the new proof, including after restart. The latest pre-effect estimate and minimum protected throughput gate the local fault action.

## V1 persistence

`samples/healthy`, `samples/pending` and `samples/recovered` contain controller-generated v1 fixtures. Each has a manifest, append-only hash-chained NDJSON journal and content-addressed gzip NDJSON sample blocks. The pending example is the prefix immediately after the fixture apply receipt. The recovered example adds the revert/readback, fresh traffic and sealed proof.

```sh
node dist/cli.js verify-v1 --input samples/pending
node dist/cli.js history --id loss --config samples/recovered.config.json
node dist/cli.js evidence --id loss --config samples/recovered.config.json
node dist/cli.js actions --id loss --config samples/pending.config.json
node dist/cli.js export-v1 --output /tmp/scope-archive --config capacityscope.config.json
```

Export uses committed frame boundaries and validates the destination copy. Use a new destination for import or export. An import reconstructs and verifies the same event prefix, samples and proof. Imported archives are evidence. Resuming an effect requires the matching live local fixture and its action receipts.

A partial final frame can be truncated by the next exclusive writer. Complete bad records and missing/corrupt sealed blocks are rejected. After a controller crash, run `recover-writer` offline in the original host and PID namespace, then start the controller or invoke reconcile. Fixture receipts should survive a controller-only crash. If the fixture generation also changed, the old effect stays blocked until its original restoration evidence is available.

`Clock` and `Boundary` are injectable for testing. Native tests use real loopback HTTP, worker rotation, and isolated controller process exits after an intent, after a real effect and before proof publication. The source is organized into `topology/`, `capacity/`, `fixture/`, `load/`, `drill/`, `probe/`, `evidence/` and `store/`. Entry points are `src/cli.ts` and `src/api.ts`.
