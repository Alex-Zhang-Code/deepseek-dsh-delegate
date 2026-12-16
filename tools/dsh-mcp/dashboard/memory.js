const memoryState = { page: 1, kind: '', key: '', request: null };
const memoryKinds = { project: '项目记忆', global: '全局记忆', summary: '历史摘要' };
const typeLabels = { decision: '决策', discovery: '发现', bugfix: '修复', architecture: '架构', pattern: '惯例',
  session_summary: '会话摘要', learning: '经验', manual: '笔记', config: '配置' };
let searchTimer;
let previousView;
const selections = new Map();
function memoryDate(value) {
  if (!value) return '时间未知';
  return date(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? value.replace(' ', 'T') + 'Z' : value);
}
function showMemory(data) {
  const list = $('#memories'), detail = $('#memory-detail'), project = $('#memory-project');
  const previous = project.value;
  project.replaceChildren(new Option('全部项目', ''), ...data.projects.map(name => new Option(name, name)));
  if (previous && !data.projects.includes(previous)) project.add(new Option(previous, previous));
  project.value = previous;
  $('#memory-count').textContent = `共 ${data.total} 条`;
  $('#memory-page').textContent = `${data.page} / ${data.pages}`;
  $('#memory-prev').disabled = data.page === 1;
  $('#memory-next').disabled = data.page === data.pages;
  memoryState.page = data.page;
  memoryState.key = data.selected || '';
  const selected = data.rows.find(row => row.key === data.selected);
  const top = list.scrollTop;
  const focused = document.activeElement?.dataset.memoryKey;
  list.replaceChildren();
  if (!selected) {
    list.append(node('div', 'no-results', '暂无匹配记录'));
    detail.replaceChildren(node('div', 'empty', '暂无记忆'));
    return;
  }
  for (const row of data.rows) {
    const chosen = row.key === selected.key;
    const button = node('button', 'task-row' + (chosen ? ' selected' : ''));
    button.dataset.memoryKey = row.key;
    button.setAttribute('aria-pressed', String(chosen));
    const title = node('div', 'row-top');
    title.append(node('strong', 'task-id', row.title), node('span', 'badge', memoryKinds[row.kind]));
    const bottom = node('div', 'row-bottom');
    bottom.append(node('span', '', row.project || '全局'), node('time', '', memoryDate(row.stamp)));
    const preview = row.preview.replace(/\*\*(What|Why|Where|Learned)\*\*/g, '').trim();
    button.append(title, node('p', 'task-desc', preview), bottom);
    button.onclick = () => {
      if (memoryState.key === row.key) return;
      memoryState.key = row.key;
      void refreshMemory();
    };
    list.append(button);
    if (focused === row.key) button.focus({ preventScroll: true });
  }
  list.scrollTop = top;
  const tags = node('div', 'memory-tags');
  tags.append(node('span', 'badge', typeLabels[selected.type] || selected.type),
    node('span', 'muted', selected.project || '全局'), node('time', 'muted', memoryDate(selected.stamp)));
  const heading = node('h2', '', selected.title);
  const body = node('article', 'memory-body');
  const sections = data.content.split(/\*\*(What|Why|Where|Learned)\*\*/g);
  const fields = { What: '内容', Why: '原因', Where: '位置', Learned: '经验' };
  for (const [index, section] of sections.entries()) {
    if (section.trim()) body.append(index % 2 ? node('h3', '', fields[section]) : node('p', '', section.trim()));
  }
  if (data.truncated) body.append(node('p', 'muted', '仅显示前 32,000 个字符'));
  const scroll = detail.dataset.key === selected.key ? detail.scrollTop : 0;
  detail.dataset.key = selected.key;
  detail.replaceChildren(heading, tags, body);
  detail.scrollTop = scroll;
}
async function refreshMemory() {
  clearTimeout(searchTimer);
  memoryState.request?.abort();
  const request = new AbortController();
  memoryState.request = request;
  const params = new URLSearchParams({ page: memoryState.page, kind: memoryState.kind,
    project: $('#memory-project').value, q: $('#memory-search').value, key: memoryState.key });
  try {
    const response = await fetch('/api/memories?' + params, { signal: request.signal });
    const data = await response.json();
    if (request.signal.aborted) return;
    if (!response.ok) throw new Error(data.error);
    showMemory(data);
    $('#connection').textContent = '本机已连接';
    $('#connection-dot').classList.add('online');
  } catch (error) {
    if (request.signal.aborted) return;
    $('#connection').textContent = '记忆库不可用';
    $('#connection-dot').classList.remove('online');
    $('#memory-detail').replaceChildren(node('p', 'error', error.message));
    $('#memories').replaceChildren();
    $('#memory-count').textContent = '';
    $('#memory-page').textContent = '—';
    $('#memory-prev').disabled = $('#memory-next').disabled = true;
  }
}
function filterMemories(page = 1, wait = 0) {
  clearTimeout(searchTimer);
  memoryState.request?.abort();
  memoryState.page = page;
  memoryState.key = '';
  $('#memories').replaceChildren();
  $('#memory-detail').replaceChildren();
  $('#memory-prev').disabled = $('#memory-next').disabled = true;
  $('#memory-count').textContent = '读取中';
  searchTimer = setTimeout(refreshMemory, wait);
}
$('#memory-search').oninput = () => filterMemories(1, 200);
$('#memory-project').onchange = () => filterMemories();
$('#memory-prev').onclick = () => filterMemories(memoryState.page - 1);
$('#memory-next').onclick = () => filterMemories(memoryState.page + 1);
for (const button of document.querySelectorAll('[data-kind]')) button.onclick = () => {
  memoryState.kind = button.dataset.kind;
  for (const item of document.querySelectorAll('[data-kind]')) item.setAttribute('aria-pressed', String(item === button));
  filterMemories();
};
function changeView() {
  const view = ['#memory', '#workflows'].includes(location.hash) ? location.hash : '#tasks';
  for (const link of document.querySelectorAll('.views a')) {
    if (link.hash === view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const memory = view === '#memory';
  if (previousView && previousView !== '#memory') selections.set(previousView, state.selected);
  clearTimeout(searchTimer);
  memoryState.request?.abort();
  detailRequest++;
  $('#operations').hidden = memory;
  $('#memory-view').hidden = !memory;
  $('#operations').classList.toggle('workflow-view', view === '#workflows');
  document.title = $('.views a[aria-current]').textContent + ' · Agent 工作台';
  $('#refresh').onclick = memory ? refreshMemory : () => void refresh();
  if (memory) void refreshMemory();
  else {
    state.selected = selections.get(view) || null;
    state.signature = state.attempt = null;
    $('#detail').replaceChildren(node('div', 'empty', view === '#workflows' ? '暂无后台流程' : '暂无任务记录'));
    void refresh();
  }
  previousView = view;
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', changeView);
changeView();
