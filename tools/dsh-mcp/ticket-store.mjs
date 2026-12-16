import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { assertTask } from './task-builder.mjs';
import { canonicalPath, redact } from './task-runner.mjs';
import { sanitize, traceDirectory } from './trace-store.mjs';
import { assertAdapter, registeredAdapters } from './agent-adapters.mjs';

const now = () => new Date().toISOString();
const decode = value => value ? JSON.parse(value) : null;
const stable = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}
export function serviceHealth(row) {
  const running = processAlive(row?.pid);
  const alive = running && Date.now() - Date.parse(row.heartbeat) < 10000;
  return { ...row, alive, state: alive ? 'online' : running ? 'stale' : 'offline' };
}
function overlaps(left, right) {
  if (process.platform === 'win32') { left = left.toLowerCase(); right = right.toLowerCase(); }
  const relative = path.relative(left, right);
  return !relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
export function conflicting(a, b) {
  // Canonicalize again at admission, since a queued workspace may have been moved.
  const left = canonicalPath(a.working_directory), right = canonicalPath(b.working_directory);
  return overlaps(left, right) || overlaps(right, left) || Boolean(a.session_id && a.session_id === b.session_id);
}

export class TicketStore {
  constructor(directory = traceDirectory()) {
    this.directory = path.resolve(directory);
    fs.mkdirSync(this.directory, { recursive: true });
    this.db = new DatabaseSync(path.join(this.directory, 'tickets.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
        task TEXT NOT NULL, status TEXT NOT NULL, current_assignment TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS assignments (
        id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, number INTEGER NOT NULL,
        status TEXT NOT NULL, pid INTEGER, heartbeat TEXT, started_at TEXT NOT NULL,
        finished_at TEXT, cancel_requested INTEGER NOT NULL DEFAULT 0,
        run_id TEXT, result TEXT, acceptance TEXT);
      CREATE TABLE IF NOT EXISTS ticket_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL, at TEXT NOT NULL,
        kind TEXT NOT NULL, detail TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS assignment_ticket ON assignments(ticket_id);
      CREATE INDEX IF NOT EXISTS events_ticket ON ticket_events(ticket_id);
      CREATE TABLE IF NOT EXISTS synchronous_options (ticket_id TEXT PRIMARY KEY, options TEXT NOT NULL, source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runtime (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER, heartbeat TEXT, workers INTEGER);`);
  }
  close() { this.db.close(); }
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  event(id, kind, detail = {}) {
    this.db.prepare('INSERT INTO ticket_events(ticket_id,at,kind,detail) VALUES (?,?,?,?)')
      .run(id, now(), kind, JSON.stringify(sanitize(detail)));
  }
  get(id) {
    const row = this.db.prepare('SELECT * FROM tickets WHERE id=? OR task_id=?').get(id, id);
    if (!row) throw new Error('Ticket not found.');
    const assignments = this.db.prepare('SELECT * FROM assignments WHERE ticket_id=? ORDER BY number').all(row.id)
      .map(item => ({ ...item, cancel_requested: Boolean(item.cancel_requested), result: decode(item.result),
        acceptance: decode(item.acceptance) || { verdict: 'pending', reviewer: null, evidence: [] } }));
    return { ...row, task: decode(row.task), assignments,
      events: this.db.prepare('SELECT * FROM ticket_events WHERE ticket_id=? ORDER BY seq').all(row.id)
        .map(item => ({ ...item, detail: decode(item.detail) })) };
  }
  list(limit = 200) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('limit must be 1..1000.');
    return this.db.prepare('SELECT id FROM tickets ORDER BY updated_at DESC LIMIT ?').all(limit)
      .map(({ id }) => { const { task, assignments, events, ...row } = this.get(id);
        const last = assignments.at(-1);
        return { ...row, objective: task.objective, working_directory: task.working_directory,
          mode: task.mode, attempts: assignments.length, run_id: last?.run_id || null,
          run_ids: assignments.map(item => item.run_id).filter(Boolean),
          acceptance: last?.acceptance || { verdict: 'pending' }, error: last?.result?.error || null }; });
  }
  submit(task, options = null, source = 'mcp') {
    assertTask(task);
    const normalized = { allowed_paths: [], forbidden_actions: [], context: '', timeout_seconds: 120, metadata: {}, ...task };
    const body = stable(normalized);
    if (process.env.DEEPSEEK_RELAY_API_KEY && (body.includes(process.env.DEEPSEEK_RELAY_API_KEY) ||
        stable(options).includes(process.env.DEEPSEEK_RELAY_API_KEY))) {
      throw new Error('Do not place credentials in task contents.');
    }
    const fingerprint = createHash('sha256').update(body).digest('hex');
    return this.tx(() => {
      const existing = this.db.prepare('SELECT id,fingerprint FROM tickets WHERE task_id=?').get(task.task_id);
      if (existing) {
        const saved = this.executionOptions(existing.id);
        if (existing.fingerprint !== fingerprint || (options && stable(options) !== stable(saved ?? {}))) {
          throw new Error('TASK_CONFLICT: task_id already exists with different task content or execution options.');
        }
        return { ...this.get(existing.id), deduplicated: true };
      }
      if (task.adapter_id) assertAdapter(task.adapter_id, task.mode);
      const id = randomUUID(), at = now();
      this.db.prepare('INSERT INTO tickets VALUES (?,?,?,?,?,?,?,?)')
        .run(id, task.task_id, fingerprint, body, 'submitted', null, at, at);
      if (options) this.db.prepare('INSERT INTO synchronous_options VALUES (?,?,?)').run(id, stable(options), source);
      this.event(id, 'submitted', { delegated_by: task.metadata?.delegated_by || 'caller' });
      return { ...this.get(id), deduplicated: false };
    });
  }
  executionOptions(id) {
    return decode(this.db.prepare('SELECT options FROM synchronous_options WHERE ticket_id=?').get(id)?.options);
  }
  history() {
    const rows = this.db.prepare(`SELECT t.id,t.status,t.created_at,
      json_extract(t.task, '$.task_id') AS task_id, json_extract(t.task, '$.objective') AS objective,
      json_extract(t.task, '$.metadata.role') AS role, json_extract(t.task, '$.metadata.delegated_by') AS delegated_by,
      s.source,a.acceptance,json_extract(a.result, '$.duration_ms') AS duration_ms
      FROM tickets t LEFT JOIN assignments a ON a.id=t.current_assignment
      LEFT JOIN synchronous_options s ON s.ticket_id=t.id`).all();
    return rows.map(({ id, created_at, delegated_by, source, role, acceptance, ...row }) => ({
      ...row, at: created_at, run_id: `ticket:${id}`,
      category: delegated_by === 'dsh-controller' ? 'workflow' : source ? 'sync' : 'durable', source, role,
      acceptance: { verdict: decode(acceptance)?.verdict || 'pending' },
    }));
  }
  historicalRunIds() {
    return new Set(this.db.prepare('SELECT run_id FROM assignments WHERE run_id IS NOT NULL').all().map(row => row.run_id));
  }
  cancelWait(id, attempt) {
    return this.tx(() => {
      const ticket = this.get(id);
      if (ticket.status === 'submitted' && ticket.assignments.length + 1 === attempt) {
        this.db.prepare("UPDATE tickets SET status='canceled',updated_at=? WHERE id=?").run(now(), id);
      } else if (ticket.status === 'working' && ticket.assignments.length === attempt) {
        if (ticket.assignments.at(-1).cancel_requested) return;
        this.db.prepare('UPDATE assignments SET cancel_requested=1 WHERE id=?').run(ticket.current_assignment);
      } else return;
      this.event(id, 'cancel_requested', { assignment_id: ticket.current_assignment, reason: 'Synchronous caller disconnected or canceled.' });
    });
  }
  heartbeat(workers) {
    this.db.prepare('INSERT OR REPLACE INTO runtime VALUES (1,?,?,?)').run(process.pid, now(), workers);
  }
  acquireRuntime(workers) {
    return this.tx(() => {
      const previous = this.db.prepare('SELECT pid FROM runtime WHERE id=1').get();
      if (previous?.pid !== process.pid && processAlive(previous?.pid)) return false;
      this.heartbeat(workers);
      return true;
    });
  }
  health() {
    return serviceHealth(this.db.prepare('SELECT * FROM runtime WHERE id=1').get());
  }
  recover({ launchGraceMs = 30000 } = {}) {
    return this.tx(() => {
      for (const row of this.db.prepare("SELECT * FROM assignments WHERE status='working'").all()) {
        if (row.pid ? processAlive(row.pid) : Date.now() - Date.parse(row.started_at) < launchGraceMs) continue;
        this.db.prepare("UPDATE assignments SET status='interrupted',finished_at=? WHERE id=?").run(now(), row.id);
        this.db.prepare("UPDATE tickets SET status='interrupted',updated_at=? WHERE current_assignment=?").run(now(), row.id);
        this.event(row.ticket_id, 'interrupted', { assignment_id: row.id, message: 'Supervisor disappeared; inspect side effects and processes before explicit retry or resolution.' });
      }
    });
  }
  hasLiveTickets() {
    return Boolean(this.db.prepare("SELECT 1 FROM tickets WHERE status IN ('submitted','working') LIMIT 1").get());
  }
  releaseRuntimeIfIdle() {
    return this.tx(() => {
      if (this.hasLiveTickets()) return false;
      return this.db.prepare('DELETE FROM runtime WHERE id=1 AND pid=?').run(process.pid).changes > 0;
    });
  }
  claim(maxWorkers = 1, registry) {
    if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 4) throw new Error('workers must be 1..4.');
    return this.tx(() => {
      const active = this.reservations();
      if (active.filter(row => row.status === 'working').length >= maxWorkers) return null;
      const queued = this.db.prepare("SELECT * FROM tickets WHERE status='submitted' ORDER BY created_at,id").all();
      for (const row of queued) {
        const task = decode(row.task);
        if (this.admissionBlock(task, active, registry)) continue;
        const id = randomUUID(), at = now();
        const count = this.db.prepare('SELECT COUNT(*) AS n FROM assignments WHERE ticket_id=?').get(row.id).n;
        this.db.prepare('INSERT INTO assignments(id,ticket_id,number,status,started_at) VALUES (?,?,?,?,?)')
          .run(id, row.id, count + 1, 'working', at);
        this.db.prepare("UPDATE tickets SET status='working',current_assignment=?,updated_at=? WHERE id=?").run(id, at, row.id);
        this.event(row.id, 'assigned', { assignment_id: id, number: count + 1 });
        return { ticket_id: row.id, assignment_id: id };
      }
      return null;
    });
  }
  reservations() {
    return this.db.prepare("SELECT id,task,status FROM tickets WHERE status IN ('working','interrupted')")
      .all().map(row => ({ ...row, task: decode(row.task) }));
  }
  admissionBlock(task, active, registry) {
    try { assertTask(task); }
    catch (error) { return { code: 'invalid_scope', detail: sanitize(error.message) }; }
    if (task.adapter_id) {
      try { assertAdapter(task.adapter_id, task.mode, registry ?? registeredAdapters()); }
      catch (error) { return { code: 'adapter_unavailable', detail: sanitize(error.message) }; }
    }
    if (!this.workflowAdmits(task)) return { code: 'workflow_gate' };
    for (const item of active) {
      try {
        if (conflicting(task, item.task)) return {
          code: item.status === 'interrupted' ? 'workspace_review' : 'workspace_busy', blocker_id: item.id,
        };
      } catch { return { code: 'workspace_review', blocker_id: item.id }; }
    }
    return null;
  }
  attach(assignmentId, pid) {
    return this.tx(() => {
      const row = this.assignment(assignmentId);
      if (row.status !== 'working' || row.pid) throw new Error('Assignment already owned or terminal.');
      this.db.prepare('UPDATE assignments SET pid=?,heartbeat=? WHERE id=?').run(pid, now(), assignmentId);
      return this.get(row.ticket_id);
    });
  }
  assignment(id) {
    const row = this.db.prepare('SELECT * FROM assignments WHERE id=?').get(id);
    if (!row) throw new Error('Assignment not found.');
    return row;
  }
  pulse(id) { this.db.prepare('UPDATE assignments SET heartbeat=? WHERE id=?').run(now(), id); return this.assignment(id); }
  setRun(id, runId) { this.db.prepare('UPDATE assignments SET run_id=? WHERE id=?').run(runId, id); }
  finish(id, result) {
    return this.tx(() => {
      const row = this.assignment(id);
      if (row.pid && row.pid !== process.pid) throw new Error('Only the owning supervisor may finish this assignment.');
      if (row.status !== 'working') return false;
      const status = result.error?.code === 'PROCESS_CLEANUP_FAILED' ? 'interrupted' : result.status;
      if (!['completed', 'failed', 'canceled', 'interrupted'].includes(status)) throw new Error('Invalid final status.');
      this.db.prepare('UPDATE assignments SET status=?,result=?,finished_at=? WHERE id=?')
        .run(status, JSON.stringify(redact(result)), now(), id);
      this.db.prepare('UPDATE tickets SET status=?,updated_at=? WHERE current_assignment=?').run(status, now(), id);
      this.event(row.ticket_id, 'finished', { assignment_id: id, status, error: result.error });
      this.refreshWorkflowUsage(this.get(row.ticket_id).task);
      return true;
    });
  }
  cancel(id, expectedAssignment, expectedStatus) {
    return this.tx(() => {
      const ticket = this.get(id);
      if (expectedAssignment !== undefined &&
          (ticket.current_assignment !== expectedAssignment || (expectedStatus !== undefined && ticket.status !== expectedStatus))) {
        throw new Error('The displayed assignment changed. Refresh before canceling.');
      }
      if (ticket.status === 'submitted') this.db.prepare("UPDATE tickets SET status='canceled',updated_at=? WHERE id=?").run(now(), ticket.id);
      else if (ticket.status === 'working') this.db.prepare('UPDATE assignments SET cancel_requested=1 WHERE id=?').run(ticket.current_assignment);
      else return ticket;
      this.event(ticket.id, 'cancel_requested', { assignment_id: ticket.current_assignment });
      return this.get(ticket.id);
    });
  }
  retry(id, assignmentId, reviewed, reason, resolve = false) {
    if (reviewed !== true || typeof reason !== 'string' || !reason.trim()) throw new Error('Explicit side_effects_reviewed=true and review evidence are required.');
    return this.tx(() => {
      const ticket = this.get(id);
      if (!['failed', 'canceled', 'interrupted', 'completed'].includes(ticket.status) || ticket.current_assignment !== assignmentId) {
        throw new Error('Wait for a terminal ticket and name its latest assignment (null if never started).');
      }
      if (!resolve && ticket.task.metadata?.delegated_by === 'dsh-controller') {
        throw new Error('Workflow children cannot be retried. Review the workflow and submit a new workflow_id.');
      }
      const last = ticket.assignments.at(-1);
      if (resolve && ticket.status !== 'interrupted') throw new Error('Only interrupted tickets need reviewed resolution.');
      if (last?.acceptance.verdict === 'passed' && !resolve) throw new Error('Accepted tickets require a new task_id.');
      if (ticket.status === 'interrupted' && last?.pid && processAlive(last.pid)) throw new Error('Previous supervisor is still alive.');
      this.db.prepare('UPDATE tickets SET status=?,updated_at=? WHERE id=?').run(resolve ? 'canceled' : 'submitted', now(), ticket.id);
      this.event(ticket.id, resolve ? 'resolved' : 'retry_requested', { assignment_id: assignmentId, reason });
      return this.get(ticket.id);
    });
  }
  verify(id, assignmentId, verification) {
    return this.tx(() => {
      const ticket = this.get(id), last = ticket.assignments.at(-1);
      if (!last || last.id !== assignmentId || !['completed', 'failed', 'canceled'].includes(ticket.status)) throw new Error('Only the latest terminal assignment can be verified.');
      if (!['passed', 'failed'].includes(verification?.verdict) || !verification.reviewer?.trim() ||
          !Array.isArray(verification.evidence) || !verification.evidence.length ||
          !verification.evidence.every(value => typeof value === 'string' && value.trim())) throw new Error('Reviewer and nonempty evidence are required.');
      if (verification.verdict === 'passed' && ticket.status !== 'completed') throw new Error('Only completed execution can pass acceptance.');
      const accepted = sanitize({ ...verification, at: now() });
      this.db.prepare('UPDATE assignments SET acceptance=? WHERE id=?').run(JSON.stringify(accepted), assignmentId);
      this.db.prepare('UPDATE tickets SET updated_at=? WHERE id=?').run(now(), ticket.id);
      this.event(ticket.id, 'verification', { assignment_id: assignmentId, ...accepted });
      if (verification.verdict === 'failed') this.revokeWorkflowAcceptance(ticket.task, ticket.id);
      return accepted;
    });
  }
  findRun(runId) { return this.db.prepare('SELECT ticket_id,id FROM assignments WHERE run_id=?').get(runId); }
  workflowFor(task) {
    if (task?.metadata?.delegated_by !== 'dsh-controller') return null;
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflows'").get()) return null;
    const row = this.db.prepare('SELECT * FROM workflows WHERE id=?').get(task.metadata.parent_task_id);
    return row ? { ...row, config: decode(row.config), state: decode(row.state) } : null;
  }
  workflowUsage(id) {
    const rows = this.db.prepare(`SELECT a.result FROM assignments a JOIN tickets t ON t.id=a.ticket_id
      WHERE json_extract(t.task, '$.metadata.delegated_by')='dsh-controller'
      AND json_extract(t.task, '$.metadata.parent_task_id')=? AND a.result IS NOT NULL`).all(id);
    const values = rows.map(row => decode(row.result)?.usage?.total_tokens);
    return { total: values.filter(value => Number.isSafeInteger(value) && value >= 0).reduce((sum, value) => sum + value, 0),
      complete: values.every(value => Number.isSafeInteger(value) && value >= 0) };
  }
  workflowAdmits(task) {
    if (task.metadata?.delegated_by !== 'dsh-controller') return true;
    const workflow = this.workflowFor(task);
    if (!workflow || !['planning', 'working'].includes(workflow.state.status)) return false;
    if (Date.now() - Date.parse(workflow.created_at) >= workflow.config.max_duration_seconds * 1000) return false;
    const usage = this.workflowUsage(workflow.id);
    const blocked = this.db.prepare(`SELECT 1 FROM tickets t LEFT JOIN assignments a ON a.id=t.current_assignment
      WHERE json_extract(t.task, '$.metadata.delegated_by')='dsh-controller'
      AND json_extract(t.task, '$.metadata.parent_task_id')=?
      AND (t.status IN ('failed','canceled','interrupted') OR json_extract(a.acceptance, '$.verdict')='failed') LIMIT 1`).get(workflow.id);
    return !blocked && usage.complete && usage.total < workflow.config.max_total_tokens;
  }
  refreshWorkflowUsage(task) {
    const workflow = this.workflowFor(task);
    if (!workflow) return;
    workflow.state.total_tokens = this.workflowUsage(workflow.id).total;
    this.db.prepare('UPDATE workflows SET state=?,revision=revision+1,updated_at=? WHERE id=?')
      .run(JSON.stringify(workflow.state), now(), workflow.id);
  }
  revokeWorkflowAcceptance(task, childId) {
    const workflow = this.workflowFor(task);
    if (!workflow || workflow.state.status !== 'completed') return;
    const evidence = [`Child ${childId} acceptance was revoked after final acceptance.`];
    workflow.state.status = 'blocked'; workflow.state.reason = evidence[0];
    workflow.state.acceptance = { verdict: 'failed', reviewer: 'controller:child-revocation', evidence, at: now() };
    this.db.prepare('UPDATE workflows SET state=?,revision=revision+1,updated_at=? WHERE id=?')
      .run(JSON.stringify(workflow.state), now(), workflow.id);
    this.db.prepare('INSERT INTO workflow_events(workflow_id,at,kind,detail) VALUES (?,?,?,?)')
      .run(workflow.id, now(), 'child_acceptance_revoked', JSON.stringify({ child_id: childId, evidence }));
  }
}
