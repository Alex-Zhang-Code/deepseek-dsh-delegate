# Minimal background controller

The optional controller adds a persistent planning loop to the existing durable
Ticket executor. It uses the configured DSH `headless` model for both planner
and workers; it does not wake an inactive Codex conversation or require another
API account. The desktop DSH window can remain closed.

This first version accepts explicitly authorized, bounded, routine read-only
workflows. Architecture, hardware, credentials, file changes and final semantic
acceptance stay with the primary agent or user. Direct delegation is unchanged.
Old tickets are not automatically migrated into workflows.

## Lifecycle

```text
Submit goal -> durable planner ticket -> validate JSON decision
  -> dispatch 1..3 fixed-scope worker tickets
  -> wait for worker completion AND independent acceptance
  -> automatically submit another planner ticket
  -> proposed final summary -> independent final acceptance -> completed
```

Planner decisions are `dispatch`, `finish` or `needs_input`. The exported
`decisionSchema` in `tools/dsh-mcp/controller-store.mjs` defines the contract.
Task proposals contain objective, context, acceptance criteria and output
requirements. They cannot set workspace, paths, mode, timeout, commands or
verification. The controller supplies the original scope and new sessions.
Planner receives the goal and accepted worker-result previews (up to 6,000
characters each); full output remains in linked Tickets. Workers receive
accepted-result previews and their task, not the primary agent's whole chat.

## Submit and inspect

Adapt `examples/workflow.example.json` into ignored `local/*.local.json`.
Set an existing absolute `working_directory`; empty `allowed_paths` means
supplied-context-only work. File paths must be within that workspace.
Never include credentials. From the repository root:

```powershell
node .\tools\dsh-mcp\controller-cli.mjs submit --file .\local\summary.local.json
node .\tools\dsh-mcp\controller-cli.mjs list
node .\tools\dsh-mcp\controller-cli.mjs get --id read-only-summary-001
node .\tools\dsh-mcp\controller-cli.mjs cancel --id read-only-summary-001
```

Submission starts a detached hidden controller, reusing the durable executor.
They inherit the current environment: `DEEPSEEK_RELAY_API_KEY`, `DSH_HOME`,
and `DSH_MAX_WORKERS`. An existing executor keeps its concurrency. Same-root
tasks are serialized by existing workspace admission, including read-only tasks.

MCP tools after restarting the MCP client:

- `submit_deepseek_workflow`: fields in the example, no extra wrapper.
- `list_deepseek_workflows` / `get_deepseek_workflow`.
- `cancel_deepseek_workflow`.
- `verify_deepseek_workflow`: workflow ID, latest revision, verdict, reviewer,
  and nonempty evidence.

The dashboard shows workflows, round links, limits and controller health.
The workflow detail includes a task tree with planning and acceptance dependency
links. The pending-actions panel shows blockers and service recovery controls.
See [agent integration](agent-integration.md) for the MCP recovery query and
configurable worker and planner adapters.
Select a workflow, then a Worker to inspect evidence and record normal Ticket
acceptance. Once current workers pass, the controller automatically plans again.
The proposed final summary has a separate acceptance form. Planner acceptance
is explicitly structural schema validation, not semantic approval.
CLI final acceptance uses `verify --id ... --file ...`; the JSON file contains
`revision`, `verdict`, `reviewer`, and `evidence`. Stale revisions and changed
or unaccepted children are rejected.

## Limits and recovery

Defaults: three planner rounds, six worker tasks, 100,000 reported tokens,
one hour of wall time (including acceptance waits), 120 seconds per call.
Rounds include final-summary planning calls. At least one independently
accepted Worker is required before a final summary can be proposed.

The controller checks durable state every 500 ms, validates decision shape
and task counts, and persists each round and child submission in one SQLite
transaction. Only one controller can own a trace directory. Stable child IDs
recover existing tickets after a crash without duplicate submissions.

Failed, canceled, interrupted or rejected children stop the workflow; malformed
planner JSON stops it too. Controller-owned children cannot be retried. After
reviewing evidence, use a new workflow ID for a revised goal. Interrupted child
resolution remains available to release a reviewed workspace. Cancellation or
limits request cancellation of queued/running children; effects are not undone.

Reported-token limits stop future admissions after observed usage reaches the
limit. They are not hard billing caps: in-flight calls/batches can overshoot,
and provider billing may count differently. Missing usage stops the workflow.
Duration checks run while the controller is alive; task timeouts remain active
when it is down. The independent executor also checks the persisted deadline,
observed-token budget and child failures before claiming queued workflow work,
even during a controller outage. No price-per-token is assumed. Usage reported
after cancellation remains counted. Revoking a child acceptance invalidates an
already accepted workflow and preserves its earlier acceptance event.

Fixed paths, read-only mode and forbidden actions remain DSH prompt constraints,
not an OS sandbox. The planner cannot change the task envelope's scope, but
the controller does not prove the meaning of natural-language objectives.

Workflows, events and heartbeat share `tickets.sqlite` under ignored
`local/observability/`; diagnostics use `controller.log`. `DSH_TRACE_DIR`
selects another store. No Windows login service/task is installed. After a
computer restart, recover explicitly:

```powershell
node .\tools\dsh-mcp\controller-cli.mjs start
```

Closing a terminal/MCP client leaves the controller running. Closing the
controller leaves children durable; restart recovers the same tickets. A live
process with stale heartbeat is reported for inspection, never replaced.
Dashboard and controller are separate processes. The normal dashboard URL
remains `http://127.0.0.1:8766`.

## Offline validation

```powershell
node --test tests/test-controller.mjs
```

The fake-DSH tests cover transactional rollback, scope-field rejection,
restart/deduplication, acceptance gates, failure/interrupt/cancel handling,
limits and MCP disconnect recovery. No API credential is needed for tests.
