# DeepSeek DSH Delegate

A small local adapter for delegating bounded tasks to DeepSeek Harness (DSH).
The PowerShell entry point and the MCP tool `delegate_to_deepseek` share the
same task runner, JSON task contract and normalized result.

```text
Caller -> PowerShell or MCP -> shared runner -> DSH headless -> configured model
```

## Agent Workbench

The local workbench at `http://127.0.0.1:8766/` includes task history,
workflows and a read-only Engram view at `/#memory`. The memory view reads
the local Engram 3.7.2 SQLite schema. Set `ENGRAM_DATA_DIR` in the dashboard
process to select the folder containing `engram.db`. The default is
`../engram/data` relative to this repository. Project, global and summary
records are visible to local dashboard users. Personal observations and
raw prompts are excluded. The task view also works without Engram.

Run `powershell.exe -NoProfile -File .\scripts\start-dashboard.ps1` to open a
local task center (normally `http://127.0.0.1:8766`). It shows handoffs,
execution events, results and independent acceptance checks. Every delegation
is recorded under ignored `local/observability/` by default. See
[observability and optional Langfuse export](docs/observability.md) for setup,
recorded content and `record_deepseek_verification` usage.

### Optional local Git checkpoints

After installing dependencies, run `node tools/dsh-mcp/git-milestone.mjs --install`
from this repository to install a local post-commit hook. It requires the
default hooks directory and leaves any existing post-commit hook untouched.
The hook runs the checked-out Node script, so use it only with trusted branches.
It expects Engram 3.7.2 in the sibling `engram` folder with its database in
`engram/data`. Override these locations with absolute paths in `ENGRAM_BIN`
and `ENGRAM_DATA_DIR` in the environment of the Git client.

When Engram identifies this checkout as `deepseek-dsh-delegate`, the hook
upserts a project observation keyed by commit SHA. It saves the timestamp,
changed path count and fixed categories relative to the first parent.
It excludes filenames, messages, diffs, author identity and prompts.
Cloud autosync is off for the hook process. A failed save warns and leaves
the commit intact. Run `node tools/dsh-mcp/git-milestone.mjs --save` to
record HEAD manually. Set `DSH_GIT_MEMORY=0` to skip the hook or remove the
installed `.git/hooks/post-commit` to uninstall it. For decisions, test
evidence and uncommitted progress, keep a separate project handoff in Engram.

## Requirements

- Node.js 22.13 or newer, including npm (built-in SQLite for durable tasks).
- DeepSeek Harness installed and a working `headless` profile.
- An API credential available as `DEEPSEEK_RELAY_API_KEY`.
- Windows is the currently tested deployment target. Linux/Jetson deployment
  needs a compatible DSH launcher and separate validation.

The DSH desktop window does not need to be open. DSH still writes its own
profile/session data. This repository does not bundle DSH, Node.js or credentials.

Workstation-specific notes, tasks and diagnostics can be kept under `local/`.
That directory is ignored and must not contain API keys, tokens or private keys.

## Install on another device

Clone or extract the repository into any directory. From its root, run:

```powershell
npm.cmd ci --prefix .\tools\dsh-mcp
```

Use the target device's DSH installation to initialize a `headless` profile.
The profile layout can depend on DSH version. The tested configuration used
DSH CLI `0.2.0-rc.2` and `<DSH_HOME>\profiles\headless\cordis.patch.yml`.
Adapt [config/cordis.patch.example.yml](config/cordis.patch.example.yml) to your
provider URL and exact supported model ID. Do not replace an existing profile
without reviewing its settings. The adapter requires the route to read the
credential named `DEEPSEEK_RELAY_API_KEY`.

Set that environment variable locally on the target device. Keep the value out
of Git, task files and MCP arguments. To persist a value already present in
your current terminal without printing it:

```powershell
if ([string]::IsNullOrWhiteSpace($env:DEEPSEEK_RELAY_API_KEY)) {
    throw 'Set DEEPSEEK_RELAY_API_KEY in this terminal first.'
}
[Environment]::SetEnvironmentVariable(
    'DEEPSEEK_RELAY_API_KEY', $env:DEEPSEEK_RELAY_API_KEY, 'User'
)
```

Restart the terminal and MCP client after changing user environment variables.
The adapter defaults to the current user's `.dsh` directory and the standard
Windows DSH desktop install location. Override them only if needed:

```text
DSH_HOME
DEEPSEEK_DSH_PATH
```

The supported desktop `dsh.cmd` is mapped to its Electron executable and CLI
entry point. A future DSH packaging change may require updating that mapping.

## Connectivity check

From the repository root, create a machine-local task using your current path:

```powershell
$task = Get-Content -LiteralPath .\examples\dsh-connectivity.task.json -Raw -Encoding UTF8 |
    ConvertFrom-Json
$task.working_directory = (Get-Location).Path
$json = $task | ConvertTo-Json -Depth 10
$localTask = Join-Path (Get-Location).Path 'connectivity.local.json'
[System.IO.File]::WriteAllText($localTask, $json, [System.Text.UTF8Encoding]::new($false))
powershell.exe -NoProfile -NonInteractive -File .\scripts\invoke-dsh.ps1 -TaskFile $localTask
```

The result should have `status = completed`, `protocol.passed = true`, and the
exact sentence requested by the task. `*.local.json` is excluded from Git.
If execution policy blocks this trusted script, use `-ExecutionPolicy Bypass`
for that invocation only.

## MCP clients

Configure the client to launch `node` with the absolute path to
`tools/dsh-mcp/server.mjs`. Forward environment variable names rather than
embedding credentials. The input to `delegate_to_deepseek` is the task object
itself, with no extra `task` wrapper.

For Codex, [config/codex-mcp.example.toml](config/codex-mcp.example.toml) is a
sample block to merge into the target device's configuration; replace its
example repository path. Do not replace an entire existing user configuration.
Start a new or resumed Codex session after registration.

## Tasks and verification

- [Task schema](schemas/dsh-task.schema.json)
- [Result schema](schemas/dsh-result.schema.json)
- [Contract, lifecycle and exit codes](docs/dsh-task-contract.md)
- [Agent delegation rules](AGENTS.md)

States are `submitted`, `working`, `completed`, `failed` and `canceled`.
The wrapper waits for a terminal result and records intermediate states in
`status_history`. The optional durable service adds local `interrupted` state
and keeps Tickets/Assignments in SQLite; it is not a full A2A network service.

`completed` means the DSH event stream and output format passed validation.
The caller must still verify the answer, acceptance criteria and any file
changes. `mode` and `allowed_paths` are prompt constraints, not an OS sandbox.
Calls share the executor with other clients using the same trace directory. Timeout excludes queue time;
failed or canceled tasks are not automatically retried.

## Durable multi-agent work

Use `build_deepseek_task` to construct a valid task from simple fields, then
`submit_deepseek_task` to submit asynchronously. Inspect `get_deepseek_task`
and `list_deepseek_tasks`, request cancellation when needed, and record final
acceptance with `verify_deepseek_task` naming the latest Assignment. A detached
local executor continues when the MCP client disconnects. Queued tasks survive
restart; uncertain interrupted work requires explicit review before retry.

The existing dashboard now includes Tickets, attempt selection, execution
events, cancellation, reviewed retry/resolution and independent acceptance.
Default concurrency is one; optional 1..4 workers require separate workspaces.
Synchronous MCP and PowerShell calls share concurrency and workspace locks
with durable tasks using the same `DSH_TRACE_DIR`.
The dashboard searches and pages through all task history. The category filters
separate synchronous delegation, background Tickets, workflow children and
legacy direct runs. The status line displays the active log directory. Each
assignment detail shows its JSONL path when a trace exists, and its SQLite path
when it belongs to a Ticket.
No notification wakes an inactive Codex conversation: poll/recover Tickets.
See [durable task usage, recovery and delivery](docs/durable-tasks.md).

## Background planning

The optional [minimal background controller](docs/background-controller.md)
uses the existing DSH model to plan bounded read-only tasks. It automatically
continues after independent worker acceptance, enforces round/task/time and
observed-token limits, and requires separate final acceptance. Workflows and
round links appear in the dashboard. Submit with `submit_deepseek_workflow` or
`node tools/dsh-mcp/controller-cli.mjs submit --file ...`.
It does not wake an inactive Codex conversation or automatically retry failures.
See [agent integration](docs/agent-integration.md) for the workflow task tree,
pending work on resume, and local adapters for other planners and workers.

## Tests

Run from the repository root after installing dependencies:

```powershell
node --test tests/test-dsh-mcp.mjs
node --test tests/test-observability.mjs
node --test tests/test-tickets.mjs
node --test tests/test-controller.mjs
```

This offline suite uses a dummy credential and fake DSH. Windows timeout and
cancellation tests need permission to terminate their descendant processes.

Optional live checks use the configured provider and consume API tokens:

```powershell
node --test tests/test-dsh-live.mjs
```

The live tests use the repository root automatically; they do not read or
modify project files, but DSH updates its local runtime state.

## Minimal delivery

MCP needs all top-level `.mjs` modules, `package.json`, `package-lock.json`
in `tools/dsh-mcp`, plus the two schema files in `schemas`. Include the
`dashboard/` directory when using the local dashboard or its auto-start.
Keep this layout: the runner locates schemas relative to its own file.
Add `scripts/invoke-dsh.ps1` and `tools/dsh-mcp/cli.mjs` for PowerShell use.

For client delivery, also include this README, the contract and configuration
templates. Each device needs its own DSH installation and credential setup.
No customer API keys, local profiles, session histories or generated
dependencies belong in the repository.
