import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { indexRuns, listRuns, readRun, runLogPath, sanitize, traceDirectory } from './trace-store.mjs';
import { ensureRuntime, verifyRun } from './ticket-service.mjs';
import { ControllerStore } from './controller-store.mjs';
import { coordinationStatus, currentTicketStatus, resumeCoordination, workflowProgress } from './coordination.mjs';
import { memoryFile, readMemories } from './memory-store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const json = (res, code, value) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
};

export function createDashboard({ directory = traceDirectory(), port = 8766, memory = memoryFile() } = {}) {
  directory = path.resolve(directory);
  const runCache = new Map();
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'");
    let store;
    try {
      const hosts = new Set([`127.0.0.1:${server.address()?.port}`, `localhost:${server.address()?.port}`]);
      if (!hosts.has(req.headers.host)) return json(res, 403, { error: 'Localhost host required.' });
      const origin = req.headers.origin;
      if (origin && ![...hosts].some(host => origin === `http://${host}`)) return json(res, 403, { error: 'Cross-origin requests are denied.' });
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/api/memories') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Read only.' });
        try { return json(res, 200, readMemories(memory, url.searchParams)); }
        catch { return json(res, 503, { error: '无法读取 Engram 记忆库，请检查数据库路径和版本。' }); }
      }
      store = new ControllerStore(directory);
      if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
      if (req.method === 'GET' && url.pathname === '/api/health') return json(res, 200, { service: 'dsh-observatory', version: 6, directory, executor: store.health(), controller: store.controllerHealth() });
      if (req.method === 'GET' && url.pathname === '/api/coordination') return json(res, 200, coordinationStatus(store));
      const sameOrigin = origin && req.headers['x-dsh-request'] === 'dashboard' &&
        req.headers['content-type']?.startsWith('application/json');
      const resumeMatch = /^\/api\/coordination\/resume\/(executor|controller)$/.exec(url.pathname);
      if (req.method === 'POST' && resumeMatch) {
        if (!sameOrigin) return json(res, 403, { error: 'Same-origin JSON request required.' });
        return json(res, 200, await resumeCoordination(store, resumeMatch[1]));
      }
      if (req.method === 'GET' && url.pathname === '/api/history') {
        return json(res, 200, history(store, directory, runCache, url.searchParams));
      }
      if (req.method === 'GET' && url.pathname === '/api/workflows') return json(res, 200, { workflows: store.workflows(), controller: store.controllerHealth() });
      const workflowMatch = /^\/api\/workflows\/([A-Za-z0-9._-]+)(?:\/(cancel|verification))?$/.exec(url.pathname);
      if (workflowMatch && req.method === 'GET' && !workflowMatch[2]) {
        const workflow = store.workflow(workflowMatch[1]);
        return json(res, 200, { ...workflow, progress: workflowProgress(store, workflow) });
      }
      if (workflowMatch?.[2] && req.method === 'POST') {
        if (!origin || req.headers['x-dsh-request'] !== 'dashboard' || !req.headers['content-type']?.startsWith('application/json')) {
          return json(res, 403, { error: 'Same-origin JSON request required.' });
        }
        let body = '';
        for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 65536) return json(res, 413, { error: 'Request too large.' }); }
        const input = JSON.parse(body), id = workflowMatch[1];
        return json(res, 200, workflowMatch[2] === 'cancel' ? store.cancelWorkflow(id)
          : store.verifyWorkflow(id, input.revision, input));
      }
      if (req.method === 'GET' && url.pathname === '/api/tickets') return json(res, 200, { tickets: store.list(), executor: store.health() });
      const ticketMatch = /^\/api\/tickets\/([A-Za-z0-9._-]+)(?:\/(cancel|retry|resolve|verification))?$/.exec(url.pathname);
      if (ticketMatch && req.method === 'GET' && !ticketMatch[2]) {
        const ticket = store.get(ticketMatch[1]);
        return json(res, 200, { ...ticket, issue: currentTicketStatus(store, ticket.id).issue,
          store_path: path.join(directory, 'tickets.sqlite') });
      }
      if (ticketMatch?.[2] && req.method === 'POST') {
        if (!origin || req.headers['x-dsh-request'] !== 'dashboard' || !req.headers['content-type']?.startsWith('application/json')) {
          return json(res, 403, { error: 'Same-origin JSON request required.' });
        }
        let body = '';
        for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 65536) return json(res, 413, { error: 'Request too large.' }); }
        const input = JSON.parse(body), action = ticketMatch[2], id = ticketMatch[1];
        let reply;
        if (action === 'cancel') reply = store.cancel(id, input.assignment_id, input.status);
        else if (action === 'verification') reply = store.verify(id, input.assignment_id, input);
        else {
          reply = store.retry(id, input.assignment_id, input.side_effects_reviewed, input.reason, action === 'resolve');
          if (action === 'retry') reply.executor = await ensureRuntime(directory);
        }
        return json(res, 200, reply);
      }
      if (req.method === 'GET' && url.pathname === '/api/runs') return json(res, 200, { runs: listRuns(directory) });
      const match = /^\/api\/runs\/([0-9a-f-]+)(\/verification)?$/i.exec(url.pathname);
      if (match && req.method === 'GET' && !match[2]) {
        const run = readRun(directory, match[1]);
        const assignment = store.findRun(match[1]);
        if (run && assignment) run.acceptance = store.get(assignment.ticket_id).assignments.find(item => item.id === assignment.id).acceptance;
        return json(res, run ? 200 : 404, run ? { ...run, log_path: runLogPath(directory, run.run_id) } : { error: 'Run not found.' });
      }
      if (match?.[2] && req.method === 'POST') {
        if (!origin || req.headers['x-dsh-request'] !== 'dashboard' || !req.headers['content-type']?.startsWith('application/json')) {
          return json(res, 403, { error: 'Same-origin JSON request required.' });
        }
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (Buffer.byteLength(body) > 65536) return json(res, 413, { error: 'Request too large.' });
        }
        return json(res, 200, verifyRun(directory, match[1], JSON.parse(body)));
      }
      const assets = {
        '/': ['dashboard/index.html', 'text/html; charset=utf-8'],
        '/app.js': ['dashboard/app.js', 'text/javascript; charset=utf-8'],
        '/memory.js': ['dashboard/memory.js', 'text/javascript; charset=utf-8'],
        '/style.css': ['dashboard/style.css', 'text/css; charset=utf-8'],
        '/lucide.js': ['node_modules/lucide/dist/umd/lucide.js', 'text/javascript; charset=utf-8'],
      };
      const asset = assets[url.pathname];
      if (req.method !== 'GET' || !asset) return json(res, 404, { error: 'Not found.' });
      res.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'no-cache' });
      res.end(fs.readFileSync(path.join(here, asset[0])));
    } catch (error) { json(res, 400, { error: sanitize(error.message) }); }
    finally { store?.close(); }
  });
  return { server, listen: () => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address()));
  }) };
}

function history(store, directory, cache, query) {
  const category = query.get('category') || 'all';
  const filter = query.get('status') || 'all';
  const search = (query.get('q') || '').trim().toLowerCase();
  const requestedPage = Math.max(1, Number.parseInt(query.get('page'), 10) || 1);
  const pageSize = 50;
  const rows = [...store.history(), ...indexRuns(directory, cache, store.historicalRunIds()).map(run => ({
    task_id: run.task_id, run_id: run.run_id, at: run.at, status: run.status, acceptance: run.acceptance,
    objective: run.objective, duration_ms: run.duration_ms, category: run.source ? 'sync' : 'legacy',
  }))];
  const counts = { all: rows.length, sync: 0, durable: 0, workflow: 0, legacy: 0 };
  const overview = { active: 0, pending: 0, failed: 0 };
  const matching = rows.filter(run => {
    counts[run.category]++;
    const active = ['submitted', 'working'].includes(run.status);
    const pending = run.status === 'completed' && run.acceptance.verdict === 'pending';
    const failed = ['failed', 'interrupted'].includes(run.status) || run.acceptance.verdict === 'failed';
    if (active) overview.active++;
    if (pending) overview.pending++;
    if (failed) overview.failed++;
    return (category === 'all' || run.category === category) &&
      (!search || `${run.task_id} ${run.objective} ${run.run_id}`.toLowerCase().includes(search)) &&
      (filter === 'all' || filter === 'active' && active || filter === 'pending' && pending ||
        filter === 'failed' && failed || filter === 'passed' && run.acceptance.verdict === 'passed' ||
        filter === 'canceled' && run.status === 'canceled');
  });
  const direction = query.get('sort') === 'oldest' ? 1 : -1;
  matching.sort((a, b) => {
    const first = Date.parse(a.at), second = Date.parse(b.at);
    if (Number.isFinite(first) !== Number.isFinite(second)) return Number.isFinite(first) ? -1 : 1;
    return direction * (first - second) || a.run_id.localeCompare(b.run_id);
  });
  const pages = Math.max(1, Math.ceil(matching.length / pageSize)), page = Math.min(requestedPage, pages);
  return { rows: matching.slice((page - 1) * pageSize, page * pageSize), page, pages,
    total: matching.length, counts, overview, directory, executor: store.health() };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { port: { type: 'string' }, directory: { type: 'string' } } });
  const port = Number(values.port || process.env.DSH_DASHBOARD_PORT || 8766);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port.');
  const { listen } = createDashboard({ port, directory: values.directory || traceDirectory() });
  const address = await listen();
  try { await ensureRuntime(values.directory || traceDirectory()); }
  catch (error) { process.stderr.write(`${sanitize(error.message)}\n`); }
  process.stdout.write(`DSH dashboard http://127.0.0.1:${address.port}\n`);
}
