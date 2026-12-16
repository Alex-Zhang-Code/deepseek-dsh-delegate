const $ = selector => document.querySelector(selector);
const state = { runs: [], selected: null, run: null, tab: 'timeline', signature: null, busy: false, attempt: null,
  category: 'all', page: 1, pages: 1, history: null };
let listSignature;
let detailRequest = 0;
const labels = { submitted: '排队中', working: '执行中', completed: '执行完成', failed: '失败', canceled: '已取消', pending: '待验收', passed: '验收通过' };
labels.interrupted = '中断待检查';
const time = value => new Date(value).toLocaleTimeString('zh-CN', { hour12: false });
const date = value => new Date(value).toLocaleString('zh-CN', { hour12: false });
const duration = run => run.duration_ms == null ? '—' : `${(run.duration_ms / 1000).toFixed(1)} s`;
const categoryLabels = { sync: '同步委托', durable: '后台工单', workflow: '流程子任务', legacy: '历史直调' };
const issueLabels = {
  invalid_scope: '工作目录或授权路径无效', adapter_unavailable: '执行器适配器不可用',
  workflow_gate: '流程条件未满足', workspace_review: '工作区被中断的派工占用，待检查',
  workspace_busy: '等待同工作区的任务释放', executor_capacity: '等待并发名额', queue_overdue: '排队超过 30 秒，待检查调度',
  executor_offline: '执行器未运行', executor_stale: '执行器进程仍在，心跳已过期',
  controller_offline: '控制器未运行', controller_stale: '控制器进程仍在，心跳已过期',
  supervisor_missing: '派工进程未启动或已退出', supervisor_stale: '派工心跳已过期',
  execution_overdue: '运行超出预期时限，等待确认', timeout: '执行已超时',
  interrupted: '中断，待检查进程和副作用', acceptance_rejected: '验收未通过',
  awaiting_acceptance: '待人工验收', awaiting_final_acceptance: '待最终验收',
  workflow_blocked: '流程阻塞', workflow_stopped: '流程已停止', workflow_overdue: '已达到流程时限，等待控制器处理',
  cancel_requested: '正在等待取消结果', failed: '执行失败', canceled: '已取消',
};
const adapterLabel = id => !id || id === 'deepseek-harness' ? 'DeepSeek Harness' : id;
const icons = () => window.lucide?.createIcons();
function node(tag, className, text) { const element = document.createElement(tag); if (className) element.className = className; if (text !== undefined) element.textContent = text; return element; }
function badge(status) { return node('span', `badge ${status}`, labels[status] || status); }
function chooseTask(id) {
  if (state.selected === id) return;
  state.selected = id;
  state.attempt = null;
  state.signature = null;
  renderList();
  void refreshDetail().catch(error => {
    if (state.selected === id) $('#detail').replaceChildren(node('p', 'error', error.message));
  });
}
function renderList(resetScroll = false) {
  if (!state.history) return;
  const { counts, overview, total } = state.history;
  $('#total').textContent = counts.all;
  for (const key of ['active', 'pending', 'failed']) $(`#${key}`).textContent = overview[key];
  for (const button of $('#categories').querySelectorAll('button')) {
    const category = button.dataset.category;
    button.setAttribute('aria-pressed', String(category === state.category));
    button.textContent = `${categoryLabels[category] || '全部任务'} ${counts[category]}`;
  }
  $('#previous').disabled = state.page <= 1;
  $('#next').disabled = state.page >= state.pages;
  $('#page').textContent = `${state.page} / ${state.pages}`;
  const filtered = state.runs;
  if (!state.selected && filtered.length && location.hash !== '#workflows') state.selected = filtered[0].run_id;
  $('#count').textContent = `本页 ${filtered.length} / 共 ${total} 项`;
  const tasks = $('#tasks');
  if (resetScroll) tasks.scrollTop = 0;
  const signature = JSON.stringify([state.selected, Boolean(counts.all), filtered.map(run =>
    [run.run_id, run.task_id, run.status, run.at, run.duration_ms, run.objective, run.category, run.acceptance.verdict])]);
  if (signature === listSignature) return;
  listSignature = signature;
  const topEdge = tasks.getBoundingClientRect().top;
  const anchor = tasks.scrollTop > 0 ? Array.from(tasks.children).find(row => row.getBoundingClientRect().bottom > topEdge) : null;
  const offset = anchor && anchor.getBoundingClientRect().top - topEdge;
  const focused = document.activeElement?.dataset.runId;
  const rows = document.createDocumentFragment();
  for (const run of filtered) {
    const button = node('button', `task-row${state.selected === run.run_id ? ' selected' : ''}`);
    button.dataset.runId = run.run_id;
    const top = node('div', 'row-top');
    const status = run.status === 'completed' ? run.acceptance.verdict : run.status;
    top.append(node('span', 'task-id', run.task_id), badge(status));
    const bottom = node('div', 'row-bottom');
    const category = run.role === 'planner' ? '流程规划' : run.role === 'worker' ? '流程执行' : categoryLabels[run.category];
    bottom.append(node('span', '', Number.isFinite(Date.parse(run.at)) ? date(run.at) : '时间未知'),
      node('span', '', category), node('span', '', duration(run)));
    button.append(top, node('p', 'task-desc', run.objective), bottom);
    button.onclick = () => chooseTask(run.run_id);
    rows.append(button);
  }
  if (!filtered.length) rows.append(node('div', 'no-results', counts.all ? '无匹配任务' : '暂无任务'));
  tasks.replaceChildren(rows);
  if (anchor?.dataset.runId) {
    const replacement = tasks.querySelector(`[data-run-id="${CSS.escape(anchor.dataset.runId)}"]`);
    if (replacement) tasks.scrollTop += replacement.getBoundingClientRect().top - topEdge - offset;
  }
  if (focused) tasks.querySelector(`[data-run-id="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}
function eventText(event) {
  if (event.detail) return [({ assigned: '派工', interrupted: '执行中断', retry_requested: '重新排队', resolved: '已关闭', cancel_requested: '申请取消', finished: '执行结束', verification: '验收记录' })[event.kind] || event.kind,
    [event.detail.assignment_id, event.detail.status, event.detail.reason, event.detail.message].filter(Boolean).join(' · ')];
  if (event.kind === 'submitted') return [`${event.delegated_by} → ${event.assigned_to || 'DeepSeek Harness'}`, '任务已提交'];
  if (event.kind === 'working') return ['启动 DSH', '执行进程已启动'];
  if (event.kind === 'result') return [labels[event.result.status], event.result.error ? `${event.result.error.stage} · ${event.result.error.code}: ${event.result.error.message}` : '协议通过，等待结果验收'];
  if (event.kind === 'verification') return [event.verification.verdict === 'passed' ? '验收通过' : '验收未通过', `${event.verification.reviewer} · ${event.verification.evidence.join('；')}`];
  if (event.kind === 'export') return ['Langfuse', event.status === 'sent' ? '追踪已发送' : event.message];
  const item = event.event || {};
  const tool = item.toolName || item.tool_name || item.detail?.tool || item.name;
  const title = tool ? `${item.type === 'tool_result' ? '工具返回' : '调用工具'} · ${tool}` : item.phase || item.type || event.kind;
  return [title, [item.turn && `轮次 ${item.turn}`, item.step && `步骤 ${item.step}`, item.reason?.kind, item.status,
    item.detail?.input?.description, item.usage && `${item.usage.totalTokens ?? '—'} tokens`].filter(Boolean).join(' · ')];
}
function renderTab() {
  const run = state.run;
  const target = $('#tab-content');
  target.replaceChildren();
  $('.tabs').querySelectorAll('button').forEach(button => button.classList.toggle('selected', button.dataset.tab === state.tab));
  if (state.tab === 'timeline') {
    const list = node('ol', 'timeline');
    for (const event of run.events) {
      const row = node('li');
      const [title, detail] = eventText(event);
      const description = node('div', 'event-title');
      description.append(node('strong', '', title), node('span', 'event-detail', detail));
      row.append(node('time', '', time(event.at)), node('span', 'marker'), description);
      list.append(row);
    }
    target.append(list);
  } else if (state.tab === 'result') {
    if (run.result?.error) target.append(node('p', 'error', JSON.stringify(run.result.error, null, 2)));
    target.append(node('pre', '', run.result?.final_text || '尚无返回结果'));
    if (run.result) target.append(node('p', 'result-meta', `Token: ${run.result.usage?.total_tokens ?? '未提供'} · 协议: ${run.result.protocol?.passed ? '通过' : '未通过'} · 会话: ${run.result.session_id || '—'}`));
  } else {
    const heading = node('div', 'verification-label'); heading.append(node('h2', '', '验收标准'), badge(run.acceptance.verdict)); target.append(heading);
    const list = node('ol', 'acceptance-list');
    for (const criterion of run.acceptance_criteria) list.append(node('li', '', criterion));
    target.append(list);
    if (run.acceptance.reviewer) target.append(node('p', 'evidence', `${run.acceptance.reviewer}：${run.acceptance.evidence.join('；')}`));
    const form = node('form', 'verification-form');
    const reviewerLabel = node('label', '', '验收人'); const reviewer = node('input'); reviewer.name = 'reviewer'; reviewer.required = true; reviewer.maxLength = 128; reviewer.value = run.acceptance.reviewer || '用户'; reviewerLabel.append(reviewer);
    const evidenceLabel = node('label', '', '检查证据'); const evidence = node('textarea'); evidence.name = 'evidence'; evidence.required = true; evidence.maxLength = 16000; evidenceLabel.append(evidence);
    const actions = node('div', 'verification-actions');
    const approve = node('button', 'command-button'); approve.type = 'submit'; approve.value = 'passed'; approve.innerHTML = '<i data-lucide="check"></i>验收通过'; approve.disabled = run.status !== 'completed' || run.stale;
    const reject = node('button', 'command-button reject'); reject.type = 'submit'; reject.value = 'failed'; reject.innerHTML = '<i data-lucide="x"></i>验收未通过'; reject.disabled = !['completed', 'failed', 'canceled'].includes(run.status) || run.stale;
    const error = node('p', 'error');
    actions.append(approve, reject); form.append(reviewerLabel, evidenceLabel, actions, error);
    form.onsubmit = async event => {
      event.preventDefault();
      try {
        const endpoint = run.ticket ? `/api/tickets/${run.ticket.id}/verification` : `/api/runs/${run.run_id}/verification`;
        const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Request': 'dashboard' }, body: JSON.stringify({ ...(run.ticket ? { assignment_id: run.assignment?.id } : {}), verdict: event.submitter.value, reviewer: reviewer.value, evidence: evidence.value.split('\n').filter(line => line.trim()) }) });
        const reply = await response.json(); if (!response.ok) throw new Error(reply.error);
        state.signature = null; await refresh();
      } catch (err) { error.textContent = err.message; }
    };
    target.append(form);
  }
  icons();
}
async function refreshDetail() {
  if (!state.selected) return;
  const request = ++detailRequest;
  if (state.selected.startsWith('workflow:')) return refreshWorkflow(state.selected.slice(9), request);
  const isTicket = state.selected.startsWith('ticket:');
  const response = await fetch(isTicket ? `/api/tickets/${state.selected.slice(7)}` : `/api/runs/${state.selected}`);
  if (!response.ok) throw new Error('无法读取任务详情');
  let run = await response.json();
  if (isTicket) {
    const ticket = run;
    const assignment = ticket.assignments.find(item => item.id === state.attempt) || ticket.assignments.at(-1);
    const traceResponse = assignment?.run_id ? await fetch(`/api/runs/${assignment.run_id}`) : null;
    const traced = traceResponse?.ok ? await traceResponse.json() : null;
    run = { ...ticket.task, ticket, assignment, run_id: state.selected, at: ticket.created_at,
      delegated_by: ticket.task.metadata?.delegated_by || 'caller', parent_task_id: ticket.task.metadata?.parent_task_id,
      status: ticket.status, acceptance: assignment?.acceptance || { verdict: 'pending' },
      result: assignment?.result, duration_ms: assignment?.result?.duration_ms ?? null,
      trace_id: traced?.trace_id || '—', log_path: traced?.log_path,
      stale: (assignment?.id ?? null) !== ticket.current_assignment,
      events: [...ticket.events, ...(traced?.events || [])].sort((a, b) => a.at.localeCompare(b.at)) };
  }
  if (request !== detailRequest) return;
  const signature = JSON.stringify([run.run_id, run.events.length, run.status, run.assignment?.id, run.acceptance, run.ticket?.issue]);
  state.run = run;
  if (signature === state.signature) return;
  state.signature = signature;
  const detail = $('#detail');
  const scrollTop = detail.dataset.selection === state.selected ? detail.scrollTop : 0;
  detail.dataset.selection = state.selected;
  detail.replaceChildren($('#detail-template').content.cloneNode(true));
  $('#run-label').textContent = run.run_id;
  $('#task-title').textContent = run.task_id;
  $('#task-status').replaceWith(Object.assign(badge(run.status), { id: 'task-status' }));
  $('#objective').textContent = run.objective;
  $('#caller').textContent = run.delegated_by;
  $('#assigned-agent').textContent = run.assigned_to || adapterLabel(run.adapter_id);
  const parent = run.ticket?.task.metadata?.delegated_by === 'dsh-controller' && run.parent_task_id
    ? detailLink(`workflow:${run.parent_task_id}`, run.parent_task_id) : run.parent_task_id || '—';
  for (const [key, value] of [['工作目录', run.working_directory], ['上级任务', parent], ['开始时间', date(run.at)], ['执行耗时', duration(run)], ['Trace ID', run.trace_id]]) {
    const content = node('dd'); content.append(value ?? '—');
    $('#metadata').append(node('dt', '', key), content);
  }
  $('#metadata').append(node('dt', '', '运行日志'), node('dd', 'log-path', run.log_path || '暂无单次运行日志'));
  if (run.ticket?.store_path) $('#metadata').append(node('dt', '', '工单记录'), node('dd', 'log-path', run.ticket.store_path));
  if (run.ticket?.issue && !run.stale) {
    const issue = node('dd'); issue.append(issueDescription(run.ticket.issue));
    $('#metadata').append(node('dt', '', '当前状态'), issue);
  }
  if (run.result?.error?.code === 'TIMEOUT') {
    const last = run.events.findLast(event => event.kind === 'dsh_event' || event.kind === 'working');
    const message = last ? `${date(last.at)} · ${eventText(last)[0]}` : '无可用事件';
    $('#metadata').append(node('dt', '', '超时前事件'), node('dd', '', message));
  }
  if (run.ticket) renderTicketControls(run);
  $('.tabs').querySelectorAll('button').forEach(button => { button.onclick = () => { state.tab = button.dataset.tab; renderTab(); }; });
  renderTab();
  detail.scrollTop = scrollTop;
}
function renderTicketControls(run) {
  const target = $('#ticket-controls'), ticket = run.ticket;
  const attemptLabel = node('label', '', '派工记录 '), attempts = node('select');
  attempts.setAttribute('aria-label', '派工记录');
  for (const item of ticket.assignments) attempts.append(new Option(`#${item.number} · ${labels[item.status] || item.status}`, item.id));
  if (run.assignment) attempts.value = run.assignment.id;
  attempts.onchange = () => { state.attempt = attempts.value; state.signature = null; void refreshDetail(); };
  attemptLabel.append(attempts); target.append(attemptLabel);
  if (run.stale) {
    target.append(node('p', 'muted', '历史派工仅供查看。切换到最新派工后可操作。'));
    return;
  }
  const assignmentId = run.assignment?.id ?? null;
  const actions = node('div', 'verification-actions'), error = node('p', 'error');
  async function action(name, body = {}) {
    try {
      const reply = await fetch(`/api/tickets/${ticket.id}/${name}`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-DSH-Request': 'dashboard' }, body: JSON.stringify(body) });
      const result = await reply.json(); if (!reply.ok) throw new Error(result.error);
      state.signature = null; state.attempt = null; await refresh();
    } catch (err) { error.textContent = err.message; }
  }
  if (['submitted', 'working'].includes(ticket.status)) {
    const cancel = node('button', 'command-button reject'); cancel.innerHTML = '<i data-lucide="square"></i>取消任务';
    cancel.disabled = Boolean(run.assignment?.cancel_requested);
    cancel.onclick = () => void action('cancel', { assignment_id: assignmentId, status: ticket.status }); actions.append(cancel);
  } else if (['completed', 'failed', 'canceled', 'interrupted'].includes(ticket.status) && run.assignment?.acceptance.verdict !== 'passed' &&
    (ticket.task.metadata?.delegated_by !== 'dsh-controller' || ticket.status === 'interrupted')) {
    const form = node('form', 'retry-form');
    const review = node('input'); review.type = 'checkbox'; review.required = true;
    const reviewLabel = node('label', 'review-checkbox'); reviewLabel.append(review, document.createTextNode('已检查副作用，并确认旧执行进程已停止'));
    const reason = node('textarea'); reason.required = true; reason.placeholder = '检查证据与处理原因'; reason.setAttribute('aria-label', '重试检查证据'); reason.maxLength = 8000;
    const retry = node('button', 'command-button'); retry.type = 'submit'; retry.value = 'retry'; retry.innerHTML = '<i data-lucide="rotate-cw"></i>重新排队';
    if (ticket.task.metadata?.delegated_by !== 'dsh-controller') actions.append(retry);
    if (ticket.status === 'interrupted') {
      const resolve = node('button', 'command-button reject'); resolve.type = 'submit'; resolve.value = 'resolve'; resolve.innerHTML = '<i data-lucide="archive"></i>关闭工单'; actions.append(resolve);
    }
    form.append(reviewLabel, reason, actions);
    form.onsubmit = event => { event.preventDefault(); void action(event.submitter.value, { assignment_id: assignmentId, side_effects_reviewed: review.checked, reason: reason.value }); };
    target.append(form, error); return;
  }
  target.append(actions, error);
}
function historyQuery() {
  return new URLSearchParams({ category: state.category, page: state.page, q: $('#search').value,
    status: $('#filter').value, sort: $('#sort').value }).toString();
}
let resetQueueScroll = false;
async function refresh() {
  if (state.busy || location.hash === '#memory') return;
  state.busy = true;
  const query = historyQuery();
  let queryAccepted = false;
  try {
    const [response, workflowResponse, coordinationResponse] = await Promise.all([
      fetch(`/api/history?${query}`), fetch('/api/workflows'), fetch('/api/coordination'),
    ]);
    if (!response.ok || !workflowResponse.ok || !coordinationResponse.ok) throw new Error('连接失败');
    if (location.hash === '#memory') return;
    renderCoordination(await coordinationResponse.json());
    renderWorkflows(await workflowResponse.json());
    const history = await response.json();
    const executor = history.executor;
    const status = executor.alive ? `执行器在线 · 并发上限 ${executor.workers} · 心跳 ${time(executor.heartbeat)}`
      : issueLabels['executor_' + executor.state] || '执行器未运行';
    $('#executor').replaceChildren(node('span', '', status), node('span', 'log-path', `日志目录 ${history.directory}`));
    if (query === historyQuery()) {
      queryAccepted = true;
      state.history = history;
      state.runs = history.rows;
      state.page = history.page;
      state.pages = history.pages;
      renderList(resetQueueScroll);
      resetQueueScroll = false;
    }
    await refreshDetail();
    if (location.hash === '#memory') return;
    $('#connection').textContent = '本机已连接'; $('#connection-dot').classList.add('online');
  } catch (error) {
    if (location.hash !== '#memory') { $('#connection').textContent = '连接中断'; $('#connection-dot').classList.remove('online'); }
  }
  finally {
    state.busy = false;
    if ((!queryAccepted && query !== historyQuery()) || (queryAccepted && resetQueueScroll)) void refresh();
  }
}
function updateHistory(page = 1) {
  state.page = page;
  resetQueueScroll = true;
  void refresh();
}
$('#search').oninput = $('#filter').onchange = $('#sort').onchange = () => updateHistory();
for (const button of $('#categories').querySelectorAll('button')) button.onclick = () => {
  state.category = button.dataset.category;
  updateHistory();
};
$('#previous').onclick = () => updateHistory(state.page - 1);
$('#next').onclick = () => updateHistory(state.page + 1);
function detailLink(id, label) {
  const link = node('button', 'detail-link', label);
  link.type = 'button';
  link.onclick = () => chooseTask(id);
  return link;
}

let coordinationSignature;
let resuming = false;
function renderCoordination(data) {
  const signature = JSON.stringify([data.issues, data.count, data.recovery]);
  if (signature === coordinationSignature || resuming) return;
  coordinationSignature = signature;
  $('#coordination-count').textContent = `待处理事项 ${data.count}`;
  const recovery = $('#recovery'), issues = $('#coordination-issues');
  recovery.replaceChildren(); issues.replaceChildren();
  const error = node('p', 'error'); error.hidden = true;
  for (const [service, label] of [['executor', '恢复执行器'], ['controller', '恢复控制器']]) {
    if (!data.recovery[service]) continue;
    const button = node('button', 'command-button', label); button.type = 'button';
    button.onclick = async () => {
      resuming = true;
      for (const control of recovery.querySelectorAll('button')) control.disabled = true;
      try {
        const response = await fetch(`/api/coordination/resume/${service}`, { method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-DSH-Request': 'dashboard' }, body: '{}' });
        const reply = await response.json(); if (!response.ok) throw new Error(reply.error);
        coordinationSignature = null;
      } catch (err) { error.hidden = false; error.textContent = err.message; }
      finally {
        resuming = false;
        for (const control of recovery.querySelectorAll('button')) control.disabled = false;
        void refresh();
      }
    };
    recovery.append(button);
  }
  recovery.append(error);
  for (const issue of data.issues) {
    const entry = node('li');
    entry.append(detailLink(`${issue.kind}:${issue.id}`, issue.title), issueDescription(issue));
    issues.append(entry);
  }
  if (data.count > data.issues.length) issues.append(node('li', 'muted', `显示最近 ${data.issues.length} 项`));
}

function issueDescription(issue) {
  const item = node('p', 'issue-description', issueLabels[issue.code] || issue.code);
  if (issue.detail) item.append(document.createTextNode(` · ${issue.detail}`));
  if (issue.blocker_id) item.append(' ', detailLink(`ticket:${issue.blocker_id}`, '查看占用任务'));
  return item;
}

const workflowLabels = { planning: '规划中', working: '执行中', awaiting_acceptance: '等待子任务验收',
  awaiting_final_acceptance: '等待最终验收', completed: '已完成', blocked: '需要处理', stopped: '达到上限', canceled: '已取消' };
function renderWorkflows(data) {
  $('#controller').textContent = data.controller.alive ? '控制器在线' : issueLabels['controller_' + data.controller.state] || '控制器未启动';
  const target = $('#workflows'); target.replaceChildren();
  if (!data.workflows.length) { target.append(node('p', 'muted', '暂无后台流程')); return; }
  if (location.hash === '#workflows' && !state.selected) state.selected = 'workflow:' + data.workflows[0].id;
  for (const item of data.workflows) {
    const row = node('button', 'workflow-row');
    if (state.selected === 'workflow:' + item.id) row.classList.add('selected');
    row.append(node('strong', '', item.id), node('span', '', workflowLabels[item.state.status] || item.state.status),
      node('span', 'muted', `${item.state.rounds.length}/${item.config.max_rounds} 轮`), node('span', 'workflow-goal', item.config.objective));
    row.onclick = () => chooseTask(`workflow:${item.id}`);
    target.append(row);
  }
}
async function refreshWorkflow(id, request) {
  const response = await fetch(`/api/workflows/${encodeURIComponent(id)}`);
  if (!response.ok) throw new Error('无法读取后台流程');
  const item = await response.json();
  if (request !== detailRequest) return;
  const signature = JSON.stringify([item.id, item.revision, item.progress]);
  if (state.signature === signature) return;
  state.signature = signature;
  const target = $('#detail');
  const currentForm = target.dataset.selection === state.selected ? target.querySelector('.verification-form') : null;
  const draft = currentForm ? new FormData(currentForm) : null;
  const scrollTop = target.dataset.selection === state.selected ? target.scrollTop : 0;
  target.dataset.selection = state.selected;
  target.replaceChildren();
  const heading = node('div', 'detail-header');
  heading.append(node('h2', '', item.id), node('span', 'badge', workflowLabels[item.state.status])); target.append(heading);
  target.append(node('p', 'objective', item.config.objective));
  const metadata = node('dl', 'metadata');
  for (const [name, value] of [['发起智能体', item.config.initiator_id || '—'], ['工作目录', item.config.working_directory], ['已用轮次', `${item.state.rounds.length} / ${item.config.max_rounds}`],
    ['已派子任务', `${item.state.rounds.reduce((n, round) => n + round.workers.length, 0)} / ${item.config.max_tasks}`],
    ['已报告 Token', `${item.state.total_tokens} / ${item.config.max_total_tokens}`], ['时间上限', `${item.config.max_duration_seconds} s`]]) {
    metadata.append(node('dt', '', name), node('dd', '', value));
  }
  target.append(metadata);
  if (item.state.reason) target.append(node('p', 'evidence', item.state.reason));
  if (item.state.summary) target.append(node('pre', '', item.state.summary));
  const error = node('p', 'error');
  async function mutate(action, body = {}) {
    try {
      const reply = await fetch(`/api/workflows/${encodeURIComponent(id)}/${action}`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-DSH-Request': 'dashboard' }, body: JSON.stringify(body) });
      const result = await reply.json(); if (!reply.ok) throw new Error(result.error);
      state.signature = null; await refresh();
    } catch (err) { error.textContent = err.message; }
  }
  if (!['completed', 'blocked', 'stopped', 'canceled'].includes(item.state.status)) {
    const cancel = node('button', 'command-button reject'); cancel.innerHTML = '<i data-lucide="square"></i>取消流程';
    cancel.onclick = () => void mutate('cancel'); target.append(cancel);
  }
  const list = node('ol', 'workflow-rounds');
  const names = new Map();
  for (const round of item.progress) {
    names.set(round.planner.id, `第 ${round.number} 轮规划`);
    for (const [index, child] of round.workers.entries()) names.set(child.id, `第 ${round.number} 轮子任务 ${index + 1}`);
  }
  function branch(ticket) {
    const entry = node('li', 'workflow-branch');
    const title = ticket.role === 'planner' ? names.get(ticket.id) : ticket.objective;
    entry.append(detailLink(`ticket:${ticket.id}`, title),
      badge(ticket.status === 'completed' && ticket.role !== 'planner' ? ticket.acceptance : ticket.status),
      node('span', 'muted branch-agent', adapterLabel(ticket.adapter_id)));
    if (ticket.depends_on.length) {
      const dependencies = node('p', 'muted branch-dependencies', ticket.role === 'planner' ? '依赖验收 ' : '依赖规划 ');
      for (const id of ticket.depends_on) dependencies.append(detailLink(`ticket:${id}`, names.get(id)), ' ');
      entry.append(dependencies);
    }
    if (ticket.issue) entry.append(issueDescription(ticket.issue));
    return entry;
  }
  for (const round of item.progress) {
    const li = node('li'); li.append(node('h3', '', `第 ${round.number} 轮`));
    const children = node('ul', 'workflow-tree');
    const planner = branch(round.planner);
    if (round.decision) planner.append(node('p', 'muted', round.decision));
    if (round.workers.length) {
      const workers = node('ul', 'workflow-tree');
      workers.append(...round.workers.map(branch)); planner.append(workers);
    }
    children.append(planner); li.append(children);
    list.append(li);
  }
  target.append(list);
  if (item.state.status === 'awaiting_final_acceptance') {
    const form = node('form', 'verification-form');
    const reviewer = node('input'); reviewer.name = 'reviewer'; reviewer.required = true; reviewer.value = draft?.get('reviewer') ?? '用户'; reviewer.maxLength = 128;
    const reviewerLabel = node('label', '', '验收人'); reviewerLabel.append(reviewer);
    const evidence = node('textarea'); evidence.name = 'evidence'; evidence.required = true; evidence.maxLength = 16000; evidence.value = draft?.get('evidence') ?? '';
    const evidenceLabel = node('label', '', '最终验收证据'); evidenceLabel.append(evidence);
    const actions = node('div', 'verification-actions');
    for (const [verdict, label, icon] of [['passed', '验收通过', 'check'], ['failed', '验收未通过', 'x']]) {
      const button = node('button', 'command-button'); button.type = 'submit'; button.value = verdict;
      button.innerHTML = `<i data-lucide="${icon}"></i>${label}`; actions.append(button);
    }
    form.append(reviewerLabel, evidenceLabel, actions);
    form.onsubmit = event => { event.preventDefault(); void mutate('verification', { revision: item.revision,
      verdict: event.submitter.value, reviewer: reviewer.value, evidence: evidence.value.split('\n').filter(value => value.trim()) }); };
    target.append(form);
  }
  const events = node('ol', 'timeline');
  for (const event of item.events) {
    const li = node('li'); li.append(node('time', '', time(event.at)), node('span', 'marker'),
      node('span', 'event-detail', `${event.kind} ${event.detail.reason || ''}`)); events.append(li);
  }
  target.append(error, events); icons();
  target.scrollTop = scrollTop;
}

icons();
setInterval(() => void refresh(), 2000);
