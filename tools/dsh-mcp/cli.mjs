import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { failureResult } from './task-runner.mjs';
import { waitForDelegation } from './ticket-service.mjs';

let outcome;
try {
  const { values } = parseArgs({ options: {
    'task-file': { type: 'string' }, 'dsh-path': { type: 'string' }, 'dsh-home': { type: 'string' },
    'timeout-seconds': { type: 'string' }, 'include-events': { type: 'boolean', default: false },
  } });
  if (!values['task-file']) throw new Error('--task-file is required.');
  const json = fs.readFileSync(values['task-file'], 'utf8').replace(/^\uFEFF/, '');
  const task = JSON.parse(json);
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  const timeoutSeconds = values['timeout-seconds'] === undefined ? undefined : Number(values['timeout-seconds']);
  if (timeoutSeconds !== undefined && (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300)) {
    outcome = failureResult(task, 'validation', 'INVALID_TIMEOUT', 'Timeout must be an integer between 1 and 300 seconds.');
  } else {
    const execution = {
      ...(values['dsh-path'] ? { dshPath: path.resolve(values['dsh-path']) } : {}),
      ...(values['dsh-home'] ? { dshHome: path.resolve(values['dsh-home']) } : {}),
      ...(values['include-events'] ? { includeEvents: true } : {}),
    };
    outcome = await waitForDelegation(timeoutSeconds === undefined ? task : { ...task, timeout_seconds: timeoutSeconds },
      { source: 'cli', execution, signal: controller.signal });
  }
} catch (error) {
  outcome = failureResult(null, 'validation', 'INVALID_TASK_INPUT', error.message);
}
process.stdout.write(`${JSON.stringify(outcome.result)}\n`);
process.exitCode = outcome.exitCode;
