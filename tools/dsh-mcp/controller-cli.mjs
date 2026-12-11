import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { ControllerStore } from './controller-store.mjs';
import { submitWorkflow, ensureController } from './controller.mjs';
import { traceDirectory, sanitize } from './trace-store.mjs';

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    directory: { type: 'string' }, file: { type: 'string' }, id: { type: 'string' },
  } });
  const directory = values.directory || traceDirectory(), command = positionals[0];
  let reply;
  const read = () => JSON.parse(fs.readFileSync(values.file, 'utf8').replace(/^\uFEFF/, ''));
  if (command === 'start') reply = await ensureController(directory);
  else if (command === 'submit') reply = await submitWorkflow(read(), directory);
  else {
    const store = new ControllerStore(directory);
    try {
      if (command === 'list') reply = { workflows: store.workflows(), controller: store.controllerHealth() };
      else if (command === 'get') reply = store.workflow(values.id);
      else if (command === 'cancel') reply = store.cancelWorkflow(values.id);
      else if (command === 'verify') { const { revision, ...verification } = read(); reply = store.verifyWorkflow(values.id, revision, verification); }
      else throw new Error('Commands: start, submit --file, list, get/cancel --id, verify --id --file.');
    } finally { store.close(); }
  }
  process.stdout.write(`${JSON.stringify(sanitize(reply))}\n`);
} catch (error) { process.stderr.write(`${sanitize(error.message)}\n`); process.exitCode = 2; }
