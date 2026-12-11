import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ControllerStore } from './controller-store.mjs';
import { ensureRuntime } from './ticket-service.mjs';
import { traceDirectory, sanitize } from './trace-store.mjs';
import { processAlive } from './ticket-store.mjs';

export async function ensureController(directory = traceDirectory(), env = process.env) {
  const store = new ControllerStore(directory);
  try {
    const health = store.controllerHealth();
    if (health.alive) return health;
    if (processAlive(health.pid)) throw new Error('Controller heartbeat stale but process exists; inspect controller.log.');
    const log = fs.openSync(path.join(directory, 'controller.log'), 'a');
    let failure;
    try {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--directory', directory],
        { env, windowsHide: true, detached: true, stdio: ['ignore', log, log] });
      child.on('error', error => { failure = error; }); child.unref();
    } finally { fs.closeSync(log); }
    for (let attempt = 0; attempt < 50; attempt++) {
      if (failure) throw failure;
      const current = store.controllerHealth(); if (current.alive) return current;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Controller did not start; workflow is saved. Inspect controller.log.');
  } finally { store.close(); }
}

export async function submitWorkflow(input, directory = traceDirectory(), env = process.env) {
  const store = new ControllerStore(directory);
  let workflow;
  try { workflow = store.createWorkflow(input); } finally { store.close(); }
  try { return { ...workflow, controller: await ensureController(directory, env) }; }
  catch (error) { return { ...workflow, controller: { alive: false, error: sanitize(error.message) } }; }
}

export function startController(directory = traceDirectory(), env = process.env) {
  const store = new ControllerStore(directory);
  if (!store.acquireController()) { store.close(); return null; }
  let closed = false, startingRuntime = false;
  const tick = () => {
    store.controllerPulse();
    const active = store.activeWorkflowIds();
    for (const { id } of active) {
      try { store.advanceWorkflow(id); }
      catch (error) {
        store.tx(() => {
          if (store.activeWorkflowIds().some(row => row.id === id)) {
            store.stopWorkflow(store.workflow(id), `Controller error: ${sanitize(error.message)}`, 'blocked');
          }
        });
      }
    }
    if (active.length && !store.health().alive && !startingRuntime) {
      startingRuntime = true;
      void ensureRuntime(directory, env).catch(error => process.stderr.write(`${sanitize(error.message)}\n`))
        .finally(() => { startingRuntime = false; });
    }
  };
  tick();
  const timer = setInterval(() => { try { tick(); } catch (error) { process.stderr.write(`${sanitize(error.message)}\n`); } }, 500);
  return { store, close() {
    if (closed) return;
    closed = true; clearInterval(timer); store.releaseController(); store.close();
    // Durable children continue; restarting the controller recovers their tickets.
  } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { directory: { type: 'string' } } });
  const runtime = startController(values.directory || traceDirectory());
  if (runtime) {
    process.once('SIGINT', () => runtime.close()); process.once('SIGTERM', () => runtime.close());
  }
}
