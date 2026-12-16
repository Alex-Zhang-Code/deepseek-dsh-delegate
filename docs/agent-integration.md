# Agent coordination and adapter integration

Any compatible primary agent can register the local stdio MCP server used by
Codex. Clients that use the same trace directory share the durable queue,
worker limit, workspace reservations and acceptance history.

## Primary agent

Use `list_agent_adapters` to discover adapter IDs. Call `submit_agent_task` with
the [task builder fields](dsh-task-contract.md), an optional `adapter_id`, and
`metadata.delegated_by` identifying the caller. `submit_agent_workflow` accepts
`initiator_id`, `planner_adapter` and `worker_adapter`. Omitted adapter IDs
use `deepseek-harness`. The controller validates the planner's decisions.

Poll `get_agent_task` or `get_agent_workflow`. Inspect the latest assignment
or workflow revision and evidence before calling `verify_agent_task` or
`verify_agent_workflow`. The existing DeepSeek-named tools use the same state.

On resume, call `get_agent_coordination` to inspect pending work. The optional
`initiator_id` matches `metadata.delegated_by` on standalone tasks and
`initiator_id` on workflows. These fields provide attribution. All clients
share the same trust boundary and records.

`resume_agent_coordination` takes `service: "executor"` or `"controller"`.
It starts a stopped service when work remains. A live process with a stale
heartbeat requires inspection. Interrupted assignments retain their
workspace reservation pending reviewed resolution. Recovery uses the saved
tickets and leaves interrupted assignments waiting for review. A primary agent
queries this interface explicitly when it resumes.

## Subagent module API, version 1

An operator sets `DSH_AGENT_ADAPTERS` to a JSON object mapping IDs to absolute
`.mjs` paths, for example `{"local-reviewer":"D:/AgentTools/local-reviewer.mjs"}`.
The MCP server, controller, dashboard and executor must see the same registry.
Restart existing processes after registry changes. Use trusted modules from an
operator-controlled directory. Requests can only select a registered ID.
Modules run as local code with the assignment supervisor's privileges. External
adapters accept read-only tasks and must enforce the task scope with their own
tooling. They must avoid persisting credentials.

Each module exports `adapterVersion = 1` and
`async execute(task, { signal, trace })`. Return a normalized terminal result
matching [the result schema](../schemas/dsh-result.schema.json), including the
original `task_id`. The supervisor persists the result and assigns trace IDs.
The optional `trace.write(event)` records adapter milestones. For workflows,
report observed `usage.total_tokens`; the controller halts if usage is absent.

Observe the abort signal, stop owned processes or remote work, and return a
valid `canceled` result with `error.code = "CANCELED"` after confirming cleanup.
On a deadline the supervisor converts this confirmation to `TIMEOUT`.
Unconfirmed cleanup leaves the ticket interrupted with its workspace reserved.
Honor cancellation during launch and avoid launching work at module import.

## Dashboard

Open a background workflow to see each planner, its workers, their statuses
and the previous round's verification dependencies. Click a task or dependency
to inspect its result and logs. Expand the pending-actions panel to find
unaccepted work, blocked flows, interrupted supervisors and recent timeouts.
The panel refreshes every two seconds and shows up to 50 recent issues.
Confirmed timeouts appear there for 24 hours and remain in task history.
