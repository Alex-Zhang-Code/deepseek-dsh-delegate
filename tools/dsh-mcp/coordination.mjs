import { ensureRuntime } from './ticket-service.mjs';
import { ensureController } from './controller.mjs';
import { processAlive } from './ticket-store.mjs';

const active = ['submitted', 'working'];
const workflowTerminal = new Set(['completed', 'blocked', 'stopped', 'canceled']);
const seconds = 1000;

function alert(code, options = {}) { return { code, ...options }; }

function ticketAlert(store, row, activeReservations, executor, timestamp) {
  if (row.status === 'submitted') {
    return store.admissionBlock(JSON.parse(row.task), activeReservations) ??
      (!executor.alive ? alert('executor_' + executor.state) :
        activeReservations.filter(item => item.status === 'working').length >= executor.workers ? alert('executor_capacity') :
          timestamp - Date.parse(row.updated_at) >= 30 * seconds ? alert('queue_overdue') : null);
  }
  if (row.status === 'working') {
    if (row.cancel_requested) return alert('cancel_requested');
    if (row.pid && !processAlive(row.pid)) return alert('supervisor_missing');
    const age = timestamp - Date.parse(row.started_at);
    if (!row.pid && age >= 30 * seconds) return alert('supervisor_missing');
    if (row.pid && timestamp - Date.parse(row.heartbeat) >= 10 * seconds) return alert('supervisor_stale');
    if (row.pid && age >= ((row.timeout_seconds ?? 120) + 10) * seconds) return alert('execution_overdue');
  }
  if (row.status === 'interrupted') return alert('interrupted', { detail: row.error_message });
  if (row.status === 'failed' && row.error_code === 'TIMEOUT') return alert('timeout', { detail: row.error_message });
  if (row.status === 'failed' || row.status === 'canceled') return alert(row.status, { detail: row.error_message });
  if (row.acceptance === 'failed') return alert('acceptance_rejected');
  if (row.status === 'completed' && row.acceptance !== 'passed' && row.role !== 'planner') return alert('awaiting_acceptance');
  return null;
}

const ticketProjection = `SELECT t.id,t.task_id,t.task,t.status,t.created_at,t.updated_at,
    json_extract(t.task,'$.objective') AS objective,
    json_extract(t.task,'$.adapter_id') AS adapter_id,
    json_extract(t.task,'$.metadata.delegated_by') AS initiator_id,
    CASE WHEN json_extract(t.task,'$.metadata.delegated_by')='dsh-controller'
      THEN json_extract(t.task,'$.metadata.role') END AS role,
    a.pid,a.heartbeat,a.started_at,a.cancel_requested,
    COALESCE(json_extract(o.options,'$.timeoutSeconds'),json_extract(t.task,'$.timeout_seconds')) AS timeout_seconds,
    json_extract(a.result,'$.error.code') AS error_code,json_extract(a.result,'$.error.message') AS error_message,
    json_extract(a.acceptance,'$.verdict') AS acceptance
  FROM tickets t LEFT JOIN assignments a ON a.id=t.current_assignment
  LEFT JOIN synchronous_options o ON o.ticket_id=t.id`;

function monitoring(store, timestamp = Date.now()) {
  const executor = store.health();
  const reservations = store.reservations();
  return {
    executor,
    ticket(row) {
      const { task, pid, heartbeat, started_at, cancel_requested, timeout_seconds, error_code, error_message, ...summary } = row;
      return { ...summary, acceptance: row.status === 'submitted' ? 'pending' : row.acceptance ?? 'pending',
        issue: ticketAlert(store, row, reservations, executor, timestamp) };
    },
  };
}

export function currentTicketStatus(store, id) {
  return monitoring(store).ticket(store.db.prepare(`${ticketProjection} WHERE t.id=?`).get(id));
}

export function workflowProgress(store, workflow, monitor = monitoring(store)) {
  const query = store.db.prepare(`${ticketProjection} WHERE t.id=?`);
  return workflow.state.rounds.map((round, index) => {
    const required = index ? workflow.state.rounds[index - 1].workers : [];
    const planner = monitor.ticket(query.get(round.planner));
    const workers = round.workers.map(id => monitor.ticket(query.get(id)));
    return {
      number: index + 1,
      planner: { ...planner, depends_on: required },
      workers: workers.map(worker => ({ ...worker, depends_on: [planner.id] })),
      decision: round.decision?.reason ?? null,
    };
  });
}

export function coordinationStatus(store, initiatorId, timestamp = Date.now()) {
  const monitor = monitoring(store, timestamp);
  const controller = store.controllerHealth();
  const saved = store.db.prepare(`SELECT id,config,state,created_at,updated_at FROM workflows
    WHERE json_extract(state,'$.status') NOT IN ('completed','canceled') ORDER BY updated_at DESC`).all()
    .map(({ config, state, ...row }) => ({ ...row, config: JSON.parse(config), state: JSON.parse(state) }));
  const owners = new Map(saved.map(row => [row.id, row.config.initiator_id]));
  const workflows = saved.filter(row => !initiatorId || row.config.initiator_id === initiatorId);
  const recoverController = workflows.some(row => !workflowTerminal.has(row.state.status));
  const issues = workflows.flatMap(({ id, config, state, created_at, updated_at }) => {
    let issue;
    if (['blocked', 'stopped'].includes(state.status)) issue = alert(state.status === 'blocked' ? 'workflow_blocked' : 'workflow_stopped', { detail: state.reason });
    else if (timestamp - Date.parse(created_at) >= config.max_duration_seconds * seconds) issue = alert('workflow_overdue');
    else if (state.status === 'awaiting_final_acceptance') issue = alert('awaiting_final_acceptance');
    else if (!controller.alive) issue = alert('controller_' + controller.state);
    return issue ? [{ ...issue, kind: 'workflow', id, title: config.objective, at: updated_at }] : [];
  });
  const tickets = store.db.prepare(`${ticketProjection} WHERE t.status IN ('submitted','working','interrupted')
    OR (t.status='completed' AND COALESCE(json_extract(a.acceptance,'$.verdict'),'pending')!='passed')
    OR (t.status='failed' AND json_extract(a.result,'$.error.code')='TIMEOUT' AND t.updated_at >= ?)
    ORDER BY t.updated_at DESC`).iterate(new Date(timestamp - 86400 * seconds).toISOString());
  let recoverExecutor = false;
  for (const row of tickets) {
    const owner = row.role ? owners.get(JSON.parse(row.task).metadata.parent_task_id) : row.initiator_id;
    if (initiatorId && owner !== initiatorId) continue;
    if (active.includes(row.status)) {
      if (row.status === 'working' || !store.admissionBlock(JSON.parse(row.task), [])) recoverExecutor = true;
    }
    const { issue } = monitor.ticket(row);
    if (!issue || ['workspace_busy', 'executor_capacity', 'cancel_requested'].includes(issue.code)) continue;
    issues.push({ ...issue, id: row.id, kind: 'ticket', title: row.task_id, at: row.updated_at });
  }
  issues.sort((a, b) => b.at.localeCompare(a.at));
  return { executor: monitor.executor, controller, count: issues.length, issues: issues.slice(0, 50), recovery: {
    executor: recoverExecutor && monitor.executor.state === 'offline',
    controller: recoverController && controller.state === 'offline',
  } };
}

export async function resumeCoordination(store, service, env = process.env) {
  const status = coordinationStatus(store);
  if (!Object.hasOwn(status.recovery, service)) throw new Error('Select executor or controller.');
  if (status[service].alive) return status[service];
  if (!status.recovery[service]) throw new Error('Recovery requires a stopped service with unfinished work. Inspect stale processes first.');
  return service === 'executor' ? ensureRuntime(store.directory, env) : ensureController(store.directory, env);
}
