import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { canceledResult, executeTask, failureResult, validateResult } from './task-runner.mjs';

export const defaultAdapter = 'deepseek-harness';
export const adapterIdPattern = '^[a-z][a-z0-9-]{0,63}$';
const validId = new RegExp(adapterIdPattern);

// Deployment configuration is trusted. Requests can select an ID only.
export function registeredAdapters(env = process.env) {
  const modules = JSON.parse(env.DSH_AGENT_ADAPTERS || '{}');
  if (!modules || typeof modules !== 'object' || Array.isArray(modules)) throw new Error('DSH_AGENT_ADAPTERS must be an object.');
  const registry = new Map([[defaultAdapter, null]]);
  for (const [id, filename] of Object.entries(modules)) {
    if (!validId.test(id) || registry.has(id) || typeof filename !== 'string' ||
        !path.isAbsolute(filename) || !filename.endsWith('.mjs')) {
      throw new Error('Invalid DSH_AGENT_ADAPTERS entry. Use a unique adapter ID and an absolute .mjs path.');
    }
    registry.set(id, filename);
  }
  return registry;
}

export function assertAdapter(id = defaultAdapter, mode = 'read_only', registry = registeredAdapters()) {
  if (!registry.has(id)) throw new Error(`AGENT_ADAPTER_UNAVAILABLE: ${id}`);
  if (id !== defaultAdapter && mode !== 'read_only') throw new Error('External adapters require read_only tasks.');
}

export async function executeWithAdapter(task, options) {
  const id = task.adapter_id ?? defaultAdapter;
  if (id === defaultAdapter) return executeTask(task, options);
  const { trace, signal } = options;
  const timeout = AbortSignal.timeout((options.timeoutSeconds ?? task.timeout_seconds ?? 120) * 1000);
  const stop = AbortSignal.any([signal, timeout]);
  const interrupted = () => failureResult(task, 'protocol', 'PROCESS_CLEANUP_FAILED',
    'Adapter did not confirm cleanup. Review side effects before resolving the assignment.', 3);
  let guard;
  let onAbort;
  let outcome;
  try {
    const registry = registeredAdapters();
    assertAdapter(id, task.mode, registry);
    if (stop.aborted) outcome = canceledResult(task);
    else {
      const cleanupDeadline = new Promise(resolve => {
        onAbort = () => { guard = setTimeout(() => resolve(interrupted()), 3000); };
        stop.addEventListener('abort', onAbort, { once: true });
      });
      const invoke = async () => {
        const adapter = await import(pathToFileURL(registry.get(id)).href);
        if (adapter.adapterVersion !== 1 || typeof adapter.execute !== 'function') {
          throw new Error('Adapter must export adapterVersion = 1 and execute(task, context).');
        }
        if (stop.aborted) return timeout.aborted
          ? failureResult(task, 'launch', 'TIMEOUT', 'Adapter did not load before its execution timeout.', 124)
          : canceledResult(task);
        const result = await adapter.execute(task, { signal: stop, trace });
        if (!validateResult(result) || result.task_id !== task.task_id ||
            !['completed', 'failed', 'canceled'].includes(result.status) ||
            (result.status === 'completed' && (!result.protocol.passed || !result.final_text.trim() ||
              result.verification.protocol !== 'passed' || result.verification.output_format !== 'passed'))) {
          throw new Error('Adapter returned an invalid terminal result.');
        }
        if (stop.aborted && (result.status !== 'canceled' || result.error?.code !== 'CANCELED')) return interrupted();
        if (timeout.aborted) return failureResult(task, 'dsh', 'TIMEOUT', 'Adapter exceeded its execution timeout and confirmed cleanup.', 124);
        if (result.status === 'completed' && task.expected_output.format === 'json') JSON.parse(result.final_text);
        return { result };
      };
      try { outcome = await Promise.race([invoke(), cleanupDeadline]); }
      catch { outcome = interrupted(); }
    }
  } catch (error) {
    outcome = failureResult(task, 'launch', 'AGENT_ADAPTER_UNAVAILABLE', error.message, 3);
  } finally {
    clearTimeout(guard);
    if (onAbort) stop.removeEventListener('abort', onAbort);
  }
  // Persist only the supervisor's trace identity.
  delete outcome.result.observability;
  await trace?.finish(outcome.result);
  return outcome;
}
