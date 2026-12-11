# DeepSeek delegation in this workspace

Use `scripts/invoke-dsh.ps1` for shell delegation, or the registered MCP tool
`delegate_to_deepseek`. Both use `tools/dsh-mcp/task-runner.mjs`.

For explicitly requested bounded read-only workflows, read
`docs/background-controller.md` and use `submit_deepseek_workflow` or
`controller-cli.mjs submit --file ...`. Recover existing workflows first.
The background DSH planner does not wake Codex. Inspect and independently
accept worker tickets before continuation; record final workflow acceptance
against the latest revision. Never retry controller-owned child tickets.

For durable work use `build_deepseek_task` / `submit_deepseek_task`, then poll
`get_deepseek_task` and record `verify_deepseek_task` with the latest assignment
ID and evidence. Read `docs/durable-tasks.md`. On resume list existing Tickets
before submitting replacements. An interrupted Ticket requires side-effect and
process review before explicit retry/resolution; never auto-retry it. Separate
workspace roots are required for parallel tasks. Synchronous and durable calls
share workspace admission when using the same `DSH_TRACE_DIR`.

For substantial work or context recovery, read `docs/delegation-policy.md`.
Actually delegate separable routine work, preserve checkpoints for long tasks,
and recover existing runs before starting replacements. This routing policy
does not require a worker for simple questions or inseparable tasks.

- Read `docs/dsh-task-contract.md` before forming a task. Synchronous delegation
  accepts simplified builder fields or a full task matching `schemas/dsh-task.schema.json`.
- Delegate bounded routine work such as explanations, log summaries, document
  drafts or mechanical transformations. The primary agent owns architecture,
  complex debugging and final review.
- Default to `read_only`, a new session and explicit absolute allowed paths.
  Empty `allowed_paths` means context-only work without project file access.
- These constraints are prompts, not an independent OS sandbox. Do not assume
  they enforce file or tool permissions.
- Never send, print or persist the API key. Credentials come from
  `DEEPSEEK_RELAY_API_KEY`; only its name belongs in configuration.
- Wait for the terminal result. Check status, error, protocol and output format.
  A `completed` result still requires independent verification of every
  acceptance criterion, file changes and relevant tests.
- Do not automatically retry failed or canceled tasks. Determine whether they
  already caused side effects before deciding to rerun.
- Calls share the executor across MCP and CLI clients using the same
  `DSH_TRACE_DIR`. Keep caller timeout longer than task timeout plus queue time.
- Set `metadata.delegated_by` and, for child tasks, `metadata.parent_task_id`.
  After independent verification, submit the returned `observability.run_id`
  and evidence to `record_deepseek_verification`. A completed execution stays
  pending acceptance until the caller records a verdict.

Validation commands (from this directory):

```powershell
node --test tests/test-dsh-mcp.mjs
node --test tests/test-observability.mjs
node --test tests/test-tickets.mjs
node --test tests/test-dsh-live.mjs
```

The first three are offline. The fourth calls the configured relay and consumes
API tokens. Windows cleanup tests require permission to terminate child processes;
a restricted sandbox can deny `taskkill`. DSH also writes its own profile/session
data under the user's `.dsh` directory even for a read-only project task.
