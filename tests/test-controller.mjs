import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { ControllerStore } from '../tools/dsh-mcp/controller-store.mjs';
import { createDashboard } from '../tools/dsh-mcp/dashboard.mjs';
import { ensureController } from '../tools/dsh-mcp/controller.mjs';
import { processAlive } from '../tools/dsh-mcp/ticket-store.mjs';
import { coordinationStatus, resumeCoordination, workflowProgress } from '../tools/dsh-mcp/coordination.mjs';
import { buildTask } from '../tools/dsh-mcp/task-builder.mjs';
import { failureResult } from '../tools/dsh-mcp/task-runner.mjs';
import { executeWithAdapter } from '../tools/dsh-mcp/agent-adapters.mjs';
import { Client } from '../tools/dsh-mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../tools/dsh-mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';

const root = path.dirname(import.meta.dirname);
const accept = { verdict: 'passed', reviewer: 'tester', evidence: ['Checked the supplied fixture.'] };
const dispatch = { action: 'dispatch', reason: 'Collect evidence.', tasks: [
  { objective: 'Summarize the fixture.', acceptance_criteria: ['Match fixture.'] },
] };
function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh controller '));
  const store = new ControllerStore(directory);
  t.after(async () => {
    const pids = [store.controllerHealth().pid, store.health().pid,
      ...store.db.prepare('SELECT pid FROM assignments WHERE pid IS NOT NULL').all().map(row => row.pid)]
      .filter(pid => pid && pid !== process.pid && processAlive(pid));
    for (const pid of pids) if (processAlive(pid)) process.kill(pid);
    await until(() => pids.every(pid => !processAlive(pid)), 'child processes exit');
    store.close();
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const input = { workflow_id: 'fixture', objective: 'Summarize supplied text.', working_directory: directory,
    context: 'Sample data.', acceptance_criteria: ['Summary matches accepted evidence.'] };
  return { directory, store, input };
}
function finish(store, output, { status = 'completed', tokens = 16 } = {}) {
  const claim = store.claim();
  assert.ok(claim);
  store.finish(claim.assignment_id, { status, final_text: JSON.stringify(output), usage: { total_tokens: tokens }, error: null });
  return claim;
}
async function until(read, description) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const result = read();
    if (result) return result;
    await delay(50);
  }
  throw new Error(`Timed out: ${description}`);
}

test('workflow submits once per ID and a planner cannot set worker scope', t => {
  const { store, input } = setup(t);
  store.createWorkflow(input);
  assert.equal(store.createWorkflow(input).deduplicated, true);
  assert.throws(() => store.createWorkflow({ ...input, objective: 'Different.' }), /WORKFLOW_CONFLICT/);
  assert.throws(() => store.createWorkflow({ ...input, allowed_paths: [path.dirname(input.working_directory)] }), /INVALID_TASK/);
  store.advanceWorkflow(input.workflow_id);
  store.advanceWorkflow(input.workflow_id);
  const proposed = { ...dispatch, tasks: [{ ...dispatch.tasks[0], mode: 'workspace_write' }] };
  finish(store, proposed);
  store.advanceWorkflow(input.workflow_id);
  assert.equal(store.workflow(input.workflow_id).state.status, 'blocked');
  assert.equal(store.list().length, 1);
});

test('a failed batch submission rolls back worker tickets and planner acceptance', t => {
  const { store, input } = setup(t);
  store.createWorkflow(input);
  store.advanceWorkflow(input.workflow_id);
  const planner = finish(store, { ...dispatch, tasks: [dispatch.tasks[0], { ...dispatch.tasks[0], output_requirements: ['A', 'B'] }] });
  const submit = store.submit.bind(store);
  store.submit = task => {
    if (task.task_id.endsWith('worker2')) throw new Error('Test submission failure.');
    return submit(task);
  };
  assert.throws(() => store.advanceWorkflow(input.workflow_id), /Test submission failure/);
  assert.equal(store.list().length, 1);
  assert.equal(store.get(planner.ticket_id).assignments[0].acceptance.verdict, 'pending');
  assert.equal(store.workflow(input.workflow_id).state.rounds[0].decision, null);
});

test('worker completion needs acceptance and reopen keeps the same planner and worker tickets', t => {
  const { directory, store, input } = setup(t);
  const id = input.workflow_id;
  store.createWorkflow({ ...input, allowed_paths: [directory] });
  store.advanceWorkflow(id);
  const first = finish(store, dispatch);
  store.advanceWorkflow(id);
  const worker = finish(store, 'fixture evidence');
  store.advanceWorkflow(id);
  assert.equal(store.workflow(id).state.status, 'awaiting_acceptance');
  const pending = workflowProgress(store, store.workflow(id))[0];
  assert.deepEqual(pending.workers[0].depends_on, [first.ticket_id]);
  assert.equal(pending.workers[0].issue.code, 'awaiting_acceptance');
  const reopened = new ControllerStore(directory);
  try {
    reopened.advanceWorkflow(id);
    const waiting = reopened.workflow(id);
    assert.equal(waiting.state.rounds[0].planner, first.ticket_id);
    assert.deepEqual(waiting.state.rounds[0].workers, [worker.ticket_id]);
    assert.equal(reopened.list().length, 2);
    assert.deepEqual(reopened.get(worker.ticket_id).task.allowed_paths, [fs.realpathSync(directory)]);
    reopened.verify(worker.ticket_id, worker.assignment_id, accept);
    reopened.advanceWorkflow(id);
  } finally { reopened.close(); }
  const planner = store.get(store.workflow(id).state.rounds[1].planner);
  assert.deepEqual(workflowProgress(store, store.workflow(id))[1].planner.depends_on, [worker.ticket_id]);
  assert.match(planner.task.context, /fixture evidence/);
  finish(store, { action: 'finish', reason: 'Evidence used.', summary: 'Final fixture.' });
  store.advanceWorkflow(id);
  const final = store.workflow(id);
  assert.equal(final.state.total_tokens, 48);
  assert.equal(final.state.status, 'awaiting_final_acceptance');
  assert.throws(() => store.verifyWorkflow(id, final.revision - 1, accept), /latest revision/);
  assert.equal(store.verifyWorkflow(id, final.revision, accept).state.status, 'completed');
  store.verify(worker.ticket_id, worker.assignment_id, { ...accept, verdict: 'failed' });
  assert.equal(store.workflow(id).state.status, 'blocked');
  assert.equal(store.workflow(id).state.acceptance.verdict, 'failed');
});

test('coordination distinguishes stale processes, confirmed timeouts and workspace blocks without replay', async t => {
  const { store, input, directory } = setup(t);
  const submit = task_id => store.submit(buildTask({ task_id, objective: 'Inspect supplied context.',
    working_directory: directory, acceptance_criteria: input.acceptance_criteria, metadata: { delegated_by: 'another-primary' } }));
  const first = submit('first');
  const claim = store.claim();
  store.attach(claim.assignment_id, process.pid);
  const stale = new Date(Date.now() - 15000).toISOString();
  store.heartbeat(3);
  store.db.prepare('UPDATE runtime SET heartbeat=?').run(stale);
  store.db.prepare('UPDATE assignments SET heartbeat=? WHERE id=?').run(stale, claim.assignment_id);
  assert.equal(store.health().state, 'stale');
  assert.equal(coordinationStatus(store).issues.find(item => item.id === first.id).code, 'supervisor_stale');
  await assert.rejects(resumeCoordination(store, 'executor'), /stale processes/);
  store.finish(claim.assignment_id, { status: 'failed', error: { code: 'TIMEOUT', message: 'Cleaned up.' } });
  assert.equal(coordinationStatus(store).issues.find(item => item.id === first.id).code, 'timeout');
  const second = submit('second'), next = store.claim();
  store.finish(next.assignment_id, { status: 'failed', error: { code: 'PROCESS_CLEANUP_FAILED', message: 'Check process.' } });
  const third = submit('third');
  const owner = coordinationStatus(store, 'another-primary');
  assert.ok(owner.issues.some(item => item.id === second.id && item.code === 'interrupted'));
  assert.ok(owner.issues.some(item => item.id === third.id && item.code === 'workspace_review' && item.blocker_id === second.id));
  assert.equal(coordinationStatus(store, 'different-primary').count, 0);
  assert.equal(store.get(second.id).assignments.length, 1);
  assert.equal(store.claim(), null);
});

test('recovering an offline controller continues its saved ticket without resubmitting', async t => {
  const { store, input, directory } = setup(t);
  store.createWorkflow(input);
  store.advanceWorkflow(input.workflow_id);
  const saved = store.workflow(input.workflow_id).state.rounds[0].planner;
  const env = { ...process.env, DSH_TRACE_DIR: directory, DSH_TRACE_ENABLED: '0', DEEPSEEK_RELAY_API_KEY: 'offline-key',
    DEEPSEEK_DSH_PATH: path.join(root, 'tests/fixtures/fake-dsh.mjs'), DSH_FAKE_WORKFLOW: '1',
    LANGFUSE_BASE_URL: '', LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '' };
  assert.equal(coordinationStatus(store).recovery.controller, true);
  const controller = await resumeCoordination(store, 'controller', env);
  assert.equal((await resumeCoordination(store, 'controller', env)).pid, controller.pid);
  const result = await until(() => store.get(saved).status === 'completed', 'original planner completed');
  assert.equal(result, true);
  assert.equal(store.workflow(input.workflow_id).state.rounds[0].planner, saved);
  assert.equal(store.get(saved).assignments.length, 1);
});

test('MCP primary can discover and select a registered worker adapter and accept its assignment', async t => {
  const { store, directory, input } = setup(t);
  const filename = path.join(directory, 'fixture-adapter.mjs');
  const fixture = failureResult({ task_id: 'fixture' }, 'launch', 'FIXTURE', 'Fixture template.').result;
  fs.writeFileSync(filename, `export const adapterVersion = 1;
export async function execute(task) {
  return { ...${JSON.stringify(fixture)}, task_id: task.task_id, status: 'completed', error: null,
    final_text: 'fixture adapter evidence', protocol: { ...${JSON.stringify(fixture.protocol)}, passed: true },
    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    verification: { protocol: 'passed', output_format: 'passed', semantic: 'required_by_caller', acceptance_criteria: task.acceptance_criteria } };
}`);
  const env = { ...process.env, DSH_AGENT_ADAPTERS: JSON.stringify({ fixture: filename }),
    DSH_TRACE_DIR: directory, DSH_TRACE_ENABLED: '1', DSH_DASHBOARD_AUTO_START: '0',
    DEEPSEEK_RELAY_API_KEY: '', LANGFUSE_BASE_URL: '' };
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'tools/dsh-mcp/server.mjs')], env, stderr: 'pipe' });
  transport.stderr.on('data', () => {});
  const client = new Client({ name: 'alternate-primary', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(transport);
  const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  assert.deepEqual((await call('list_agent_adapters')).adapter_ids, ['deepseek-harness', 'fixture']);
  const task = { task_id: 'alternate-worker-test', objective: 'Summarize supplied context.', working_directory: directory,
    acceptance_criteria: input.acceptance_criteria, adapter_id: 'fixture', metadata: { delegated_by: 'alternate-primary' } };
  await assert.rejects(call('submit_agent_task', { ...task, adapter_id: 'unknown' }), /AGENT_ADAPTER_UNAVAILABLE/);
  await assert.rejects(call('submit_agent_task', { ...task, mode: 'workspace_write', allowed_paths: [directory] }), /require read_only/);
  const ticket = await call('submit_agent_task', task);
  await until(() => store.get(ticket.id).status === 'completed', 'alternate adapter completed');
  const completed = await call('get_agent_task', { ticket_id: ticket.id });
  assert.equal(completed.assignments[0].result.final_text, 'fixture adapter evidence');
  const trace = fs.readFileSync(path.join(directory, `${completed.assignments[0].run_id}.jsonl`), 'utf8');
  assert.equal(JSON.parse(trace.split('\n')[0]).assigned_to, 'fixture');
  assert.equal((await call('get_agent_coordination', { initiator_id: 'alternate-primary' })).issues[0].code, 'awaiting_acceptance');
  assert.equal((await call('verify_agent_task', { ticket_id: ticket.id, assignment_id: completed.current_assignment, ...accept })).verdict, 'passed');
  assert.equal((await call('get_agent_coordination', { initiator_id: 'alternate-primary' })).count, 0);
  await client.close();
});

test('adapter timeout requires confirmed cleanup before releasing its workspace', async t => {
  const { directory, input } = setup(t);
  const filename = path.join(directory, 'timeout-adapter.mjs');
  fs.writeFileSync(filename, `export const adapterVersion = 1;
export async function execute(task, { signal }) {
  const hold = setTimeout(() => {}, 10000);
  await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  clearTimeout(hold);
  return { status: 'completed' };
}`);
  const original = process.env.DSH_AGENT_ADAPTERS;
  t.after(() => {
    if (original === undefined) delete process.env.DSH_AGENT_ADAPTERS;
    else process.env.DSH_AGENT_ADAPTERS = original;
  });
  process.env.DSH_AGENT_ADAPTERS = JSON.stringify({ timeout: filename });
  const task = buildTask({ task_id: 'timeout-adapter', objective: input.objective, working_directory: directory,
    acceptance_criteria: input.acceptance_criteria, adapter_id: 'timeout', timeout_seconds: 1 });
  const { result } = await executeWithAdapter(task, { signal: new AbortController().signal });
  assert.equal(result.error.code, 'PROCESS_CLEANUP_FAILED');
});

for (const outcome of ['failed', 'canceled', 'interrupted', 'rejected']) {
  test(`controller stops after a ${outcome} child without submitting another planner`, t => {
    const { store, input } = setup(t);
    const id = input.workflow_id;
    store.createWorkflow(input); store.advanceWorkflow(id);
    finish(store, dispatch); store.advanceWorkflow(id);
    const child = finish(store, 'fixture fail', { status: outcome === 'rejected' ? 'completed' : outcome });
    if (outcome === 'rejected') store.verify(child.ticket_id, child.assignment_id, { ...accept, verdict: 'failed' });
    store.advanceWorkflow(id); store.advanceWorkflow(id);
    assert.equal(store.workflow(id).state.status, 'blocked');
    assert.equal(store.list().length, 2);
    assert.throws(() => store.retry(child.ticket_id, child.assignment_id, true, 'Reviewed.'), /cannot be retried/);
  });
}

test('round, task, observed token and duration budgets stop further dispatch', t => {
  const { store, input } = setup(t);
  for (const [id, limits, expected] of [
    ['tasks', { max_tasks: 1 }, /Task limit/],
    ['rounds', { max_rounds: 1 }, /round limit/],
    ['tokens', { max_total_tokens: 15 }, /token budget/],
    ['missing-usage', {}, /Token usage missing/],
    ['duration', { max_duration_seconds: 10 }, /duration limit/],
  ]) {
    store.createWorkflow({ ...input, ...limits, workflow_id: id });
    store.advanceWorkflow(id);
    finish(store, id === 'tasks' ? { ...dispatch, tasks: [dispatch.tasks[0], dispatch.tasks[0]] } : dispatch,
      { tokens: id === 'missing-usage' ? null : 16 });
    const workflow = store.workflow(id);
    store.advanceWorkflow(id, id === 'duration' ? Date.parse(workflow.created_at) + 10000 : Date.now());
    if (id === 'rounds') {
      const child = finish(store, 'fixture');
      store.verify(child.ticket_id, child.assignment_id, accept);
      store.advanceWorkflow(id);
    }
    assert.match(store.workflow(id).state.reason, expected);
    assert.equal(store.workflow(id).state.rounds.length, 1);
  }
});

test('MCP submission continues after disconnect, restores a controller and supports final verification', async t => {
  const { directory, store, input } = setup(t);
  const env = { ...process.env, DSH_TRACE_DIR: directory, DSH_TRACE_ENABLED: '1', DSH_DASHBOARD_AUTO_START: '0',
    DEEPSEEK_RELAY_API_KEY: 'offline-key', DEEPSEEK_DSH_PATH: path.join(root, 'tests/fixtures/fake-dsh.mjs'),
    DSH_FAKE_WORKFLOW: '1', LANGFUSE_BASE_URL: '', LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '' };
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'tools/dsh-mcp/server.mjs')], env, stderr: 'pipe' });
  transport.stderr.on('data', () => {});
  const client = new Client({ name: 'controller-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(transport);
  const reply = await client.callTool({ name: 'submit_deepseek_workflow', arguments: input });
  assert.equal(reply.isError, undefined);
  assert.equal(JSON.parse(reply.content[0].text).controller.alive, true);
  await client.close();
  const get = () => store.workflow(input.workflow_id);
  const waiting = await until(() => get().state.status === 'awaiting_acceptance' && get(), 'worker acceptance');
  const controllerPid = store.controllerHealth().pid;
  process.kill(controllerPid);
  await until(() => !processAlive(controllerPid), 'controller stopped');
  const controller = await ensureController(directory, env);
  assert.equal((await ensureController(directory, env)).pid, controller.pid);
  const worker = store.get(waiting.state.rounds[0].workers[0]);
  assert.equal(worker.assignments[0].result.final_text, 'fixture ok');
  store.verify(worker.id, worker.current_assignment, accept);
  const final = await until(() => get().state.status === 'awaiting_final_acceptance' && get(), 'final acceptance');
  assert.equal(final.state.summary, 'Fixture summary.');
  assert.equal(store.verifyWorkflow(input.workflow_id, final.revision, accept).state.status, 'completed');
  assert.equal(store.list().length, 3);
});

test('workflow dashboard rejects foreign/stale mutations and cancellation cancels queued children', async t => {
  const { store, directory, input } = setup(t);
  store.createWorkflow(input); store.advanceWorkflow(input.workflow_id);
  const { server, listen } = createDashboard({ directory, port: 0 });
  const address = await listen(), base = `http://127.0.0.1:${address.port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await fetch(`${base}/api/workflows`), data = await response.json();
  assert.equal(data.workflows[0].id, input.workflow_id);
  const url = `${base}/api/workflows/${input.workflow_id}`;
  assert.equal((await (await fetch(url)).json()).progress[0].planner.id, data.workflows[0].state.rounds[0].planner);
  assert.equal((await (await fetch(`${base}/api/coordination`)).json()).recovery.controller, true);
  assert.equal((await fetch(`${base}/api/coordination/resume/controller`, { method: 'POST', body: '{}' })).status, 403);
  assert.equal((await fetch(`${url}/cancel`, { method: 'POST', body: '{}' })).status, 403);
  const headers = { Origin: base, 'Content-Type': 'application/json', 'X-DSH-Request': 'dashboard' };
  assert.equal((await fetch(`${url}/verification`, { method: 'POST', headers,
    body: JSON.stringify({ revision: 1, ...accept }) })).status, 400);
  assert.equal((await fetch(`${url}/cancel`, { method: 'POST', headers: { ...headers, Origin: 'https://example.com' }, body: '{}' })).status, 403);
  assert.equal((await fetch(`${url}/cancel`, { method: 'POST', headers, body: '{}' })).status, 200);
  assert.equal(store.workflow(input.workflow_id).state.status, 'canceled');
  assert.equal(store.get(data.workflows[0].state.rounds[0].planner).status, 'canceled');
  assert.equal(store.claim(), null);
});

test('final acceptance cannot use evidence revoked after the summary was proposed', t => {
  const { store, input } = setup(t), id = input.workflow_id;
  store.createWorkflow(input); store.advanceWorkflow(id); finish(store, dispatch); store.advanceWorkflow(id);
  const child = finish(store, 'fixture'); store.verify(child.ticket_id, child.assignment_id, accept);
  store.advanceWorkflow(id); finish(store, { action: 'finish', reason: 'Ready.', summary: 'Fixture.' }); store.advanceWorkflow(id);
  const revision = store.workflow(id).revision;
  store.verify(child.ticket_id, child.assignment_id, { ...accept, verdict: 'failed' });
  assert.throws(() => store.verifyWorkflow(id, revision, accept), /All latest/);
  store.advanceWorkflow(id);
  assert.equal(store.workflow(id).state.status, 'blocked');
});

test('executor admission honors workflow budgets and failure even with the controller offline', t => {
  const { store, input } = setup(t);
  for (const id of ['expired', 'tokens', 'failed']) {
    store.createWorkflow({ ...input, workflow_id: id, max_total_tokens: 25, max_duration_seconds: 10 });
    store.advanceWorkflow(id);
    finish(store, { ...dispatch, tasks: [dispatch.tasks[0], dispatch.tasks[0]] }, { tokens: 10 });
    store.advanceWorkflow(id);
    if (id === 'expired') store.db.prepare('UPDATE workflows SET created_at=? WHERE id=?').run(new Date(Date.now() - 11000).toISOString(), id);
    else finish(store, 'first worker', { tokens: 16, status: id === 'failed' ? 'failed' : 'completed' });
    assert.equal(store.claim(3), null, id);
    store.cancelWorkflow(id);
  }
});

test('usage arriving after workflow cancellation remains accounted for', t => {
  const { store, input } = setup(t);
  store.createWorkflow(input); store.advanceWorkflow(input.workflow_id);
  finish(store, dispatch, { tokens: 3 }); store.advanceWorkflow(input.workflow_id);
  const child = store.claim();
  store.cancelWorkflow(input.workflow_id);
  store.finish(child.assignment_id, { status: 'canceled', final_text: '', error: null, usage: { total_tokens: 7 } });
  assert.equal(store.workflow(input.workflow_id).state.total_tokens, 10);
  assert.equal(store.workflow(input.workflow_id).state.status, 'canceled');
});
