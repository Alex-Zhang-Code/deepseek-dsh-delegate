import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { resultSchema, validateResult, redact } from './task-runner.mjs';
import { sanitize, traceDirectory } from './trace-store.mjs';
import { ensureDashboard } from './dashboard-launcher.mjs';
import { buildTask, builderSchema, delegationSchema } from './task-builder.mjs';
import { TicketStore } from './ticket-store.mjs';
import { submitTicket, ensureRuntime, verifyRun, waitForDelegation } from './ticket-service.mjs';
import { ControllerStore, workflowSchema } from './controller-store.mjs';
import { submitWorkflow } from './controller.mjs';
import { coordinationStatus, resumeCoordination, workflowProgress } from './coordination.mjs';
import { registeredAdapters } from './agent-adapters.mjs';

const ticketIdSchema = { type: 'object', additionalProperties: false, required: ['ticket_id'],
  properties: { ticket_id: { type: 'string', minLength: 1 } } };
const retrySchema = { ...ticketIdSchema, required: ['ticket_id', 'assignment_id', 'side_effects_reviewed', 'reason'],
  properties: { ...ticketIdSchema.properties, assignment_id: { type: ['string', 'null'] },
    side_effects_reviewed: { const: true }, reason: { type: 'string', minLength: 1 } } };
const ticketTools = [
  ['build_deepseek_task', 'Build and validate a full task without running it. Defaults to read_only and never expands allowed paths.', builderSchema],
  ['submit_deepseek_task', 'Submit a durable asynchronous ticket and return immediately. Poll get_deepseek_task; completion does not wake an inactive conversation. No automatic retries.', builderSchema],
  ['get_deepseek_task', 'Read a ticket, its assignments, execution result, acceptance and handoff events.', ticketIdSchema],
  ['list_deepseek_tasks', 'List durable tickets and executor liveness.', { type: 'object', additionalProperties: false }],
  ['cancel_deepseek_task', 'Request cancellation. Running work stops asynchronously; side effects are not rolled back.', ticketIdSchema],
  ['retry_deepseek_task', 'Explicitly requeue after inspecting side effects and processes. Requires latest assignment ID (null if never started) and review evidence.', retrySchema],
  ['resolve_deepseek_task', 'Close a reviewed interrupted ticket without rerunning. Release its workspace reservation only after inspecting surviving processes and effects.', retrySchema],
  ['verify_deepseek_task', 'Record independent acceptance against the latest terminal assignment.', {
    ...ticketIdSchema, required: ['ticket_id', 'assignment_id', 'verdict', 'reviewer', 'evidence'], properties: {
      ...ticketIdSchema.properties, assignment_id: { type: 'string' }, verdict: { enum: ['passed', 'failed'] },
      reviewer: { type: 'string', minLength: 1 }, evidence: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
    },
  }],
].map(([name, description, inputSchema]) => ({ name, description, inputSchema,
  annotations: { readOnlyHint: /^(build|get|list)_/.test(name), destructiveHint: !/^(build|get|list|verify)_/.test(name), openWorldHint: name === 'submit_deepseek_task' } }));
const workflowTools = [
  ['submit_deepseek_workflow', 'Start an explicitly authorized bounded read-only workflow. DSH plans in the background; worker acceptance and final acceptance remain with the caller. No automatic retry.', workflowSchema],
  ['get_deepseek_workflow', 'Read workflow rounds, child ticket IDs, limits and events.', { type: 'object', additionalProperties: false, required: ['workflow_id'], properties: { workflow_id: { type: 'string' } } }],
  ['list_deepseek_workflows', 'List saved workflows and background controller health.', { type: 'object', additionalProperties: false }],
  ['get_agent_coordination', 'Inspect unresolved tickets, workflow blockers, acceptance reminders, and recovery availability. Use on session resume. initiator_id is an optional attribution filter.', {
    type: 'object', additionalProperties: false, properties: { initiator_id: { type: 'string', minLength: 1 } },
  }],
  ['list_agent_adapters', 'List local adapter IDs selectable by callers. Registered modules are configured by the operator.', {
    type: 'object', additionalProperties: false,
  }],
  ['resume_agent_coordination', 'Restart a stopped service for existing work without resubmitting or retrying assignments.', {
    type: 'object', additionalProperties: false, required: ['service'], properties: { service: { enum: ['executor', 'controller'] } },
  }],
  ['cancel_deepseek_workflow', 'Stop planning and request cancellation of this workflow children.', { type: 'object', additionalProperties: false, required: ['workflow_id'], properties: { workflow_id: { type: 'string' } } }],
  ['verify_deepseek_workflow', 'Record final independent acceptance against the latest workflow revision.', {
    type: 'object', additionalProperties: false, required: ['workflow_id', 'revision', 'verdict', 'reviewer', 'evidence'],
    properties: { workflow_id: { type: 'string' }, revision: { type: 'integer', minimum: 1 }, verdict: { enum: ['passed', 'failed'] },
      reviewer: { type: 'string', minLength: 1 }, evidence: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } } },
  }],
].map(([name, description, inputSchema]) => ({ name, description, inputSchema,
  annotations: { readOnlyHint: /^(get|list)_/.test(name), destructiveHint: name.startsWith('cancel_'), openWorldHint: name.startsWith('submit_') } }));
const aliases = new Map([
  ['submit_agent_task', 'submit_deepseek_task'], ['get_agent_task', 'get_deepseek_task'],
  ['verify_agent_task', 'verify_deepseek_task'], ['submit_agent_workflow', 'submit_deepseek_workflow'],
  ['get_agent_workflow', 'get_deepseek_workflow'], ['verify_agent_workflow', 'verify_deepseek_workflow'],
]);
const agentTools = [...aliases].map(([name, original]) =>
  ({ ...[...ticketTools, ...workflowTools].find(tool => tool.name === original), name }));

const server = new Server({ name: 'deepseek-dsh', version: '1.0.0' }, { capabilities: { tools: {} } });
const shutdownController = new AbortController();
const waiters = new Set();
let closing = false;

server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{
  name: 'delegate_to_deepseek',
  description: 'Delegate a bounded task to local DeepSeek Harness and wait for a normalized result. '
    + 'Reads/writes are prompt constraints, not an OS sandbox. completed requires caller semantic verification. '
    + 'Accepts simplified builder fields or a version 1.0 task. Shares the durable executor queue. The execution timeout excludes queue time.',
  inputSchema: delegationSchema,
  outputSchema: resultSchema,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
}, {
  name: 'record_deepseek_verification',
  description: 'Record the caller\'s independent acceptance result for a finished DSH run. Evidence is mandatory; completed alone is not acceptance.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['run_id', 'verdict', 'reviewer', 'evidence'], properties: {
    run_id: { type: 'string', format: 'uuid' }, verdict: { enum: ['passed', 'failed'] },
    reviewer: { type: 'string', minLength: 1 }, evidence: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
  } },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
}, ...ticketTools, ...workflowTools, ...agentTools] }));

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const name = aliases.get(request.params.name) ?? request.params.name;
  if (workflowTools.some(tool => tool.name === name)) {
    const args = request.params.arguments || {};
    try {
      let reply;
      if (name === 'submit_deepseek_workflow') reply = await submitWorkflow(args);
      else if (name === 'list_agent_adapters') reply = { adapter_contract_version: 1, adapter_ids: [...registeredAdapters().keys()] };
      else {
        const store = new ControllerStore();
        try {
          if (name === 'get_deepseek_workflow') {
            const workflow = store.workflow(args.workflow_id);
            reply = { ...workflow, progress: workflowProgress(store, workflow) };
          }
          if (name === 'get_agent_coordination') reply = coordinationStatus(store, args.initiator_id);
          if (name === 'resume_agent_coordination') reply = await resumeCoordination(store, args.service);
          if (name === 'list_deepseek_workflows') reply = { workflows: store.workflows(), controller: store.controllerHealth() };
          if (name === 'cancel_deepseek_workflow') reply = store.cancelWorkflow(args.workflow_id);
          if (name === 'verify_deepseek_workflow') reply = store.verifyWorkflow(args.workflow_id, args.revision,
            { verdict: args.verdict, reviewer: args.reviewer, evidence: args.evidence });
        } finally { store.close(); }
      }
      return { content: [{ type: 'text', text: JSON.stringify(sanitize(reply)) }] };
    } catch (error) { throw new McpError(ErrorCode.InvalidParams, sanitize(error.message)); }
  }
  if (name === 'record_deepseek_verification') {
    try {
      const { run_id, ...verification } = request.params.arguments || {};
      const acceptance = verifyRun(traceDirectory(), run_id, verification);
      return { content: [{ type: 'text', text: JSON.stringify(acceptance) }] };
    } catch (error) { throw new McpError(ErrorCode.InvalidParams, redact(error.message)); }
  }
  if (ticketTools.some(tool => tool.name === name)) {
    try {
      const args = request.params.arguments || {};
      let reply;
      if (name === 'build_deepseek_task') reply = buildTask(args);
      else if (name === 'submit_deepseek_task') reply = await submitTicket(buildTask(args));
      else {
        const store = new TicketStore();
        try {
          if (name === 'get_deepseek_task') reply = store.get(args.ticket_id);
          if (name === 'list_deepseek_tasks') reply = { tickets: store.list(), executor: store.health() };
          if (name === 'cancel_deepseek_task') reply = store.cancel(args.ticket_id);
          if (name === 'retry_deepseek_task' || name === 'resolve_deepseek_task') reply = store.retry(args.ticket_id, args.assignment_id,
            args.side_effects_reviewed, args.reason, name === 'resolve_deepseek_task');
          if (name === 'verify_deepseek_task') reply = store.verify(args.ticket_id, args.assignment_id,
            { verdict: args.verdict, reviewer: args.reviewer, evidence: args.evidence });
        } finally { store.close(); }
        if (name === 'retry_deepseek_task') reply.executor = await ensureRuntime();
      }
      return { content: [{ type: 'text', text: JSON.stringify(redact(reply)) }] };
    } catch (error) { throw new McpError(ErrorCode.InvalidParams, redact(error.message)); }
  }
  if (name !== 'delegate_to_deepseek') {
    throw new McpError(ErrorCode.InvalidParams, 'Unknown tool.');
  }
  const signal = AbortSignal.any([extra.signal, shutdownController.signal]);
  const job = waitForDelegation(request.params.arguments, { signal });
  waiters.add(job);
  const { result } = await job.finally(() => waiters.delete(job));
  if (!validateResult(result)) throw new McpError(ErrorCode.InternalError, 'Invalid normalized task result.');
  return {
    content: [{ type: 'text', text: JSON.stringify(result) }],
    structuredContent: result,
    isError: result.status !== 'completed',
  };
});

async function shutdown() {
  if (closing) return;
  closing = true;
  shutdownController.abort();
  await server.close();
  await Promise.allSettled(waiters);
}

server.onclose = () => { void shutdown(); };
server.onerror = error => { process.stderr.write(`${redact(error.message)}\n`); };
// The SDK transport does not close itself on stdin EOF.
process.stdin.once('end', () => { void shutdown(); });
process.stdin.once('error', () => { void shutdown(); });
process.stdout.once('error', () => { void shutdown(); });
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
await server.connect(new StdioServerTransport());
if (process.env.DSH_DASHBOARD_AUTO_START === '1') {
  void ensureDashboard().catch(error => process.stderr.write(`DSH dashboard: ${redact(error.message)}\n`));
}
