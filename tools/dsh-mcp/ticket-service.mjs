import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { TicketStore, processAlive } from './ticket-store.mjs';
import { createTrace, traceDirectory, recordVerification } from './trace-store.mjs';
import { normalizeTask } from './task-builder.mjs';
import { canceledResult, failureResult } from './task-runner.mjs';

export async function ensureRuntime(directory = traceDirectory(), env = process.env, idleExit = false) {
  const store = new TicketStore(directory);
  try {
    const health = store.health();
    if (health.alive) return health;
    if (processAlive(health.pid)) throw new Error('Executor heartbeat is stale but its process exists. Inspect executor.log before restarting.');
    const log = fs.openSync(path.join(directory, 'executor.log'), 'a');
    let child, launchError;
    try {
      const args = [fileURLToPath(new URL('./runtime.mjs', import.meta.url)), '--directory', directory];
      if (idleExit) args.push('--exit-when-idle');
      child = spawn(process.execPath, args, {
        env: { ...env, DSH_MAX_WORKERS: env.DSH_MAX_WORKERS || String(health.workers ?? 1) },
        detached: true, windowsHide: true, stdio: ['ignore', log, log],
      });
      child.on('error', error => { launchError = error; }); child.unref();
    } finally { fs.closeSync(log); }
    for (let attempt = 0; attempt < 50; attempt++) {
      const current = store.health();
      if (current.alive) return current;
      if (launchError) throw launchError;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Executor did not start; queued task is durable. Inspect executor.log.');
  } finally { store.close(); }
}

export async function submitTicket(task, directory = traceDirectory(), env = process.env) {
  const store = new TicketStore(directory);
  let ticket;
  try { ticket = store.submit(task); } finally { store.close(); }
  try { return { ...ticket, executor: await ensureRuntime(directory, env) }; }
  catch (error) { return { ...ticket, executor: { alive: false, error: error.message } }; }
}

export async function waitForDelegation(input, { signal, env = process.env, execution = {}, source = 'mcp' } = {}) {
  if (signal?.aborted) return canceledResult(input);
  let task;
  try { task = normalizeTask(input); }
  catch (error) {
    const outcome = failureResult(input, 'validation', 'INVALID_TASK', error.message.replace(/^INVALID_TASK: /, ''));
    await createTrace(input, env, source)?.finish(outcome.result);
    return outcome;
  }
  let store;
  try {
    const directory = traceDirectory(env);
    store = new TicketStore(directory);
    // The source labels the original submission; it is independent of deduplication.
    const ticket = store.submit(task, execution, source);
    const attempt = ticket.assignments.length + (ticket.status === 'submitted' ? 1 : 0);
    if (['submitted', 'working'].includes(ticket.status)) {
      if (signal?.aborted && !ticket.deduplicated) store.cancelWait(ticket.id, attempt);
      else {
        try { await ensureRuntime(directory, env, source === 'cli'); }
        catch (error) {
          if (!ticket.deduplicated) store.cancelWait(ticket.id, attempt);
          return failureResult(task, 'launch', 'EXECUTOR_UNAVAILABLE', `${error.message} Ticket: ${ticket.id}`, 3);
        }
      }
    }
    let nextHealthCheck = Date.now() + 1000;
    while (true) {
      const current = store.get(ticket.id);
      const assignment = current.assignments[attempt - 1];
      if (assignment?.result) {
        const { events, ...result } = assignment.result;
        const code = result.error?.code;
        const exitCode = result.status === 'completed' ? 0 : result.status === 'canceled' ? 130 :
          code === 'TIMEOUT' ? 124 : ['PROCESS_CLEANUP_FAILED', 'WRAPPER_ERROR'].includes(code) || result.error?.stage === 'launch' ? 3 :
          result.error?.stage === 'validation' ? 2 : 1;
        return { result: execution.includeEvents && events ? { ...result, events } : result, exitCode };
      }
      if (assignment?.status === 'interrupted') {
        return failureResult(task, 'launch', 'ASSIGNMENT_INTERRUPTED', `Inspect processes and side effects for ticket ${ticket.id}, assignment ${assignment.id}.`, 3);
      }
      if (current.status === 'canceled' && !assignment) return canceledResult(task);
      if (signal?.aborted) {
        if (ticket.deduplicated) return canceledResult(task);
        if (current.status === 'submitted' || assignment?.status === 'working') {
          store.cancelWait(ticket.id, attempt);
          if (current.status === 'submitted') return canceledResult(task);
        }
      }
      if (Date.now() >= nextHealthCheck) {
        if (!store.health().alive) {
          store.recover();
          if (!assignment && current.status === 'submitted' && store.health().state === 'offline') {
            await ensureRuntime(directory, env, source === 'cli');
          } else if (!processAlive(assignment?.pid)) {
            return failureResult(task, 'launch', 'EXECUTOR_UNAVAILABLE', `Executor is offline. Inspect ticket ${ticket.id} before retrying.`, 3);
          }
        }
        nextHealthCheck = Date.now() + 1000;
      }
      await delay(100);
    }
  } catch (error) {
    if (error.message.startsWith('TASK_CONFLICT:')) return failureResult(task, 'validation', 'TASK_CONFLICT', error.message);
    return failureResult(task, 'launch', 'SCHEDULER_ERROR', error.message, 3);
  } finally { store?.close(); }
}

export function verifyRun(directory, runId, verification) {
  const store = new TicketStore(directory);
  try {
    const assignment = store.findRun(runId);
    if (assignment) return store.verify(assignment.ticket_id, assignment.id, verification);
    return recordVerification(directory, runId, verification);
  } finally { store.close(); }
}
