'use strict';

const devKnowledgeById = (id) => document.getElementById(id);
let devKnowledgeProjects = [];
let devKnowledgeProjectsLoaded = false;
let devKnowledgeCurrentProject = '';
let devKnowledgeScan = null;
let devKnowledgeItems = [];
let devKnowledgeEditing = null;
let devKnowledgeLoadId = 0;
let devKnowledgeSelected = new Set();
let devKnowledgeBatchBusy = false;
const developmentMemoryMounts = new Map();

async function devKnowledgeRequest(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `请求失败（${response.status}）`);
  return result;
}

function devKnowledgeNotice(message, error = false) {
  const node = devKnowledgeById('development-knowledge-notice');
  node.textContent = message;
  node.classList.toggle('error', error);
}

function appendDevText(parent, tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = text;
  parent.append(node);
  return node;
}

function createDevelopmentMemoryConfirmation(item, { projects = [], currentProjectId = '', onChange } = {}) {
  const card = document.createElement('article');
  card.className = 'development-memory-confirmation';
  appendDevText(card, 'strong', 'development-memory-heading', '知识记忆 · 待确认');
  appendDevText(card, 'p', 'development-memory-hint', '确认适用范围后才会用于后续对话。');
  appendDevText(card, 'strong', 'development-knowledge-card-title', item.title);
  appendDevText(card, 'p', 'development-knowledge-card-content', item.content);
  const fields = document.createElement('div');
  fields.className = 'development-memory-fields';
  const field = (label, control) => {
    const node = document.createElement('label');
    appendDevText(node, 'span', '', label);
    node.append(control);
    fields.append(node);
    return node;
  };
  const scope = document.createElement('select');
  scope.setAttribute('aria-label', '记忆适用范围');
  scope.append(new Option('所有项目', 'global'), new Option('记忆项目', 'project'), new Option('指定仓库', 'repository'));
  scope.value = item.scope;
  field('适用范围（可调整）', scope);
  const usage = document.createElement('select');
  usage.setAttribute('aria-label', '记忆使用方式');
  usage.append(new Option('常驻规范 · 开发任务固定携带', 'always'), new Option('按需经验 · 匹配问题时携带', 'retrieval'));
  usage.value = item.usageMode || 'retrieval';
  field('使用方式（可调整）', usage);
  const project = document.createElement('select');
  project.setAttribute('aria-label', '记忆所属项目');
  project.append(new Option('选择记忆项目', ''));
  for (const entry of projects) project.append(new Option(entry.name, entry.id));
  project.value = item.projectId || currentProjectId;
  const projectField = field('记忆项目', project);
  const repository = document.createElement('select');
  repository.setAttribute('aria-label', '记忆所属仓库');
  const repositoryField = field('仓库', repository);
  const sync = () => {
    projectField.hidden = scope.value === 'global';
    repositoryField.hidden = scope.value !== 'repository';
    const selected = projects.find((entry) => entry.id === project.value);
    const repositories = selected?.repositories?.length ? selected.repositories : selected?.directory
      ? [{ path: selected.directory, name: selected.name }] : [];
    const previous = repository.value || item.repositoryPath;
    repository.replaceChildren();
    for (const entry of repositories) repository.append(new Option(entry.name || entry.path, entry.path));
    if (repositories.some((entry) => entry.path === previous)) repository.value = previous;
  };
  scope.addEventListener('change', sync);
  project.addEventListener('change', sync);
  sync();
  card.append(fields);
  const edit = document.createElement('details');
  edit.className = 'development-memory-edit';
  appendDevText(edit, 'summary', '', '修改记忆内容');
  const title = document.createElement('input');
  title.value = item.title; title.maxLength = 160; title.setAttribute('aria-label', '记忆标题');
  const content = document.createElement('textarea');
  content.value = item.content; content.maxLength = 8000; content.rows = 4; content.setAttribute('aria-label', '记忆内容');
  edit.append(title, content);
  card.append(edit);
  const actions = document.createElement('div');
  actions.className = 'development-memory-actions';
  const notice = appendDevText(card, 'p', 'development-memory-notice', '');
  notice.setAttribute('role', 'status');
  const approve = document.createElement('button');
  approve.type = 'button'; approve.className = 'primary-button'; approve.textContent = '确认记住';
  const ignore = document.createElement('button');
  ignore.type = 'button'; ignore.className = 'secondary-button'; ignore.textContent = '忽略';
  const finish = async (ignored) => {
    if (!ignored && (!title.value.trim() || !content.value.trim()
      || (scope.value !== 'global' && !project.value) || (scope.value === 'repository' && !repository.value))) {
      notice.textContent = '请填写标题、内容并选择适用的项目或仓库。';
      return;
    }
    approve.disabled = true; ignore.disabled = true;
    try {
      if (ignored) {
        await devKnowledgeRequest(`/api/assistant/development-knowledge/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
      } else {
        await devKnowledgeRequest('/api/assistant/development-knowledge', {
          method: 'POST', body: JSON.stringify({
            ...item, scope: scope.value, projectId: project.value, usageMode: usage.value,
            repositoryPath: scope.value === 'repository' ? repository.value : '',
            title: title.value.trim(), content: content.value.trim(), status: 'active',
          }),
        });
      }
      card.replaceChildren();
      card.classList.add('resolved');
      appendDevText(card, 'span', '', ignored ? '已忽略此条知识记忆' : '✓ 已记住，将按确认的范围用于后续对话');
      onChange?.();
      window.dispatchEvent(new CustomEvent('development-memory-changed', { detail: { id: item.id } }));
    } catch (error) {
      notice.textContent = error.message;
      approve.disabled = false; ignore.disabled = false;
    }
  };
  approve.addEventListener('click', () => void finish(false));
  ignore.addEventListener('click', () => void finish(true));
  actions.append(ignore, approve);
  card.append(actions);
  return card;
}

window.mountDevelopmentMemoryConfirmation = (container, id, options) => {
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(id)) return;
  const refresh = async () => {
    try {
      const [{ knowledge }, projectData] = await Promise.all([
        devKnowledgeRequest(`/api/assistant/development-knowledge/${encodeURIComponent(id)}`),
        devKnowledgeRequest('/api/assistant/memory-projects'),
      ]);
      if (!container.isConnected) return;
      const messages = container.closest('#assistant-messages');
      const atBottom = messages && messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
      container.replaceChildren();
      if (knowledge.status === 'pending') container.append(createDevelopmentMemoryConfirmation(knowledge, { ...options, projects: projectData.projects }));
      else appendDevText(container, 'div', 'development-memory-confirmation resolved', knowledge.source === 'user-request'
        ? '✓ 已按你的明确要求记住，无需再次确认' : '✓ 此条知识记忆已确认');
      if (atBottom) messages.scrollTop = messages.scrollHeight;
    } catch (error) {
      if (!container.isConnected) return;
      container.replaceChildren();
      appendDevText(container, 'div', 'development-memory-notice', error.message === '记忆条目不存在' ? '此条知识记忆已忽略或删除' : `知识记忆读取失败：${error.message}`);
    }
  };
  for (const node of developmentMemoryMounts.keys()) {
    if (!node.isConnected) developmentMemoryMounts.delete(node);
  }
  developmentMemoryMounts.set(container, { id, refresh });
  void refresh();
};

window.addEventListener('development-memory-changed', (event) => {
  for (const [node, entry] of developmentMemoryMounts) {
    if (!node.isConnected) developmentMemoryMounts.delete(node);
    else if (entry.id === event.detail.id) void entry.refresh();
  }
});

function renderDevKnowledgeRepositories() {
  const container = devKnowledgeById('development-knowledge-repositories');
  container.replaceChildren();
  if (!devKnowledgeCurrentProject) {
    appendDevText(container, 'div', 'development-knowledge-empty', '全局记忆适用于所有会话。选择记忆项目可查看专属经验及关联代码仓库。');
    return;
  }
  if (!devKnowledgeScan?.repositories?.length) {
    appendDevText(container, 'div', 'development-knowledge-empty', '可在在线助手的项目设置中关联此记忆项目，关联后可扫描代码仓库。');
    return;
  }
  for (const repository of devKnowledgeScan.repositories) {
    const card = document.createElement('article');
    card.className = 'development-repository-card';
    const heading = document.createElement('div');
    heading.className = 'development-repository-heading';
    const title = appendDevText(heading, 'strong', '', repository.name || '代码仓库');
    title.title = repository.path;
    appendDevText(heading, 'span', 'development-repository-branch', repository.branch || '非 Git 仓库');
    card.append(heading);
    appendDevText(card, 'div', 'development-repository-path', repository.path);
    const facts = [repository.packageName, repository.description, ...(repository.technology || [])].filter(Boolean);
    appendDevText(card, 'p', 'development-repository-facts', facts.join(' · ') || '暂未识别技术栈');
    const scripts = Object.entries(repository.scripts || {}).slice(0, 8);
    if (scripts.length) {
      const scriptList = document.createElement('div');
      scriptList.className = 'development-repository-scripts';
      for (const [name, command] of scripts) {
        const script = document.createElement('code');
        script.textContent = `${name}: ${command}`;
        scriptList.append(script);
      }
      card.append(scriptList);
    }
    const sourceNames = (repository.sources || []).map((source) => source.file);
    appendDevText(card, 'div', 'development-repository-sources', sourceNames.length ? `已读取：${sourceNames.join('、')}` : '未发现说明文件或支持的项目配置');
    container.append(card);
  }
}

function renderDevKnowledgeList(container, items, pending = false) {
  container.replaceChildren();
  if (!items.length) {
    appendDevText(container, 'div', 'development-knowledge-empty', pending
      ? '没有待确认知识。你明确提出长期偏好时，助手会自动整理候选。'
      : (devKnowledgeById('development-knowledge-usage-filter').value || devKnowledgeById('development-knowledge-search').value.trim())
        ? '没有符合当前搜索或使用方式的已确认记忆。'
        : devKnowledgeCurrentProject ? '还没有补充知识。仓库说明和项目脚本会自动参与助手上下文。' : '暂无全局知识记忆，可通过“添加知识”创建，也可在对话中要求助手记住长期偏好。');
    return;
  }
  for (const item of items) {
    if (pending) {
      container.append(createDevelopmentMemoryConfirmation(item, {
        projects: devKnowledgeProjects,
        currentProjectId: devKnowledgeCurrentProject,
        onChange: () => void loadDevelopmentKnowledge({ knowledgeOnly: true }),
      }));
      continue;
    }
    const card = document.createElement('article');
    card.className = 'development-knowledge-card';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox'; checkbox.className = 'development-knowledge-checkbox';
    checkbox.setAttribute('aria-label', `选择记忆：${item.title}`);
    checkbox.checked = devKnowledgeSelected.has(item.id);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) devKnowledgeSelected.add(item.id); else devKnowledgeSelected.delete(item.id);
      updateDevKnowledgeBatch();
    });
    card.append(checkbox);
    const info = document.createElement('div');
    info.className = 'development-knowledge-card-info';
    const badge = appendDevText(info, 'span', 'development-knowledge-usage-badge', item.usageMode === 'always' ? '常驻规范' : '按需经验');
    badge.classList.toggle('always', item.usageMode === 'always');
    appendDevText(info, 'strong', 'development-knowledge-card-title', item.title);
    appendDevText(info, 'p', 'development-knowledge-card-content', item.content);
    const scopeName = item.scope === 'global' ? '所有项目' : item.scope === 'repository'
      ? (item.repositoryPath || '仓库') : (devKnowledgeProjects.find((project) => project.id === item.projectId)?.name || '待选择记忆项目');
    const kindName = ({ preference: '偏好', convention: '开发约定', decision: '架构决策', pitfall: '常见问题', workflow: '开发流程' })[item.kind] || item.kind;
    const sourceName = item.source === 'assistant-suggestion' ? '助手整理' : item.source === 'user-request' ? '用户明确要求' : '手动维护';
    appendDevText(info, 'span', 'development-knowledge-card-meta', `${scopeName} · ${kindName} · ${sourceName} · ${new Date(item.updatedAt).toLocaleString()}`);
    card.append(info);
    const actions = document.createElement('div');
    actions.className = 'development-knowledge-card-actions';
    const edit = document.createElement('button');
    edit.type = 'button'; edit.className = 'icon-button'; edit.title = '编辑知识'; edit.setAttribute('aria-label', '编辑知识'); edit.textContent = '✎';
    edit.addEventListener('click', () => openDevKnowledgeDialog(item));
    const remove = document.createElement('button');
    remove.type = 'button'; remove.className = 'icon-button danger'; remove.title = '删除知识'; remove.setAttribute('aria-label', '删除知识'); remove.textContent = '×';
    remove.addEventListener('click', async () => {
      if (!await window.siteDialog.confirm(`删除“${item.title}”？`, { title: '删除知识记忆', confirmLabel: '删除', danger: true })) return;
      try {
        await devKnowledgeRequest(`/api/assistant/development-knowledge/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
        await loadDevelopmentKnowledge({ knowledgeOnly: true });
      } catch (error) { devKnowledgeNotice(error.message, true); }
    });
    actions.append(edit, remove);
    card.append(actions);
    container.append(card);
  }
}

function renderDevKnowledgeItems() {
  const pending = devKnowledgeItems.filter((item) => item.status === 'pending');
  const confirmed = visibleDevKnowledge();
  const visibleIds = new Set(confirmed.map((item) => item.id));
  devKnowledgeSelected = new Set([...devKnowledgeSelected].filter((id) => visibleIds.has(id)));
  devKnowledgeById('development-knowledge-pending-count').textContent = String(pending.length);
  renderDevKnowledgeList(devKnowledgeById('development-knowledge-pending-list'), pending, true);
  renderDevKnowledgeList(devKnowledgeById('development-knowledge-list'), confirmed);
  updateDevKnowledgeBatch();
}

function visibleDevKnowledge() {
  const mode = devKnowledgeById('development-knowledge-usage-filter').value;
  return devKnowledgeItems.filter((item) => item.status === 'active' && (!mode || (item.usageMode || 'retrieval') === mode));
}

function updateDevKnowledgeBatch() {
  const count = devKnowledgeSelected.size;
  const visible = visibleDevKnowledge();
  const all = devKnowledgeById('development-knowledge-select-all');
  all.checked = visible.length > 0 && count === visible.length;
  all.indeterminate = count > 0 && count < visible.length;
  all.disabled = devKnowledgeBatchBusy || !visible.length;
  devKnowledgeById('development-knowledge-selected').textContent = `已选 ${count} 条`;
  for (const id of ['development-knowledge-pin', 'development-knowledge-unpin']) {
    devKnowledgeById(id).disabled = devKnowledgeBatchBusy || !count;
  }
}

function renderStandingSummary(standing) {
  const node = devKnowledgeById('development-standing-summary');
  node.textContent = standing ? standing.warning || `当前范围常驻规范 ${standing.totalCount} 条（去重后），占用 ${standing.chars} / ${standing.budget} 字符。项目范围包含全局规范；实际会话只携带对应仓库的规范。` : '';
  node.classList.toggle('overflow', Boolean(standing?.warning));
}

async function setDevKnowledgeUsage(usageMode) {
  const ids = [...devKnowledgeSelected];
  if (!ids.length || devKnowledgeBatchBusy) return;
  if (ids.length > 500) { devKnowledgeNotice('一次最多设置 500 条，请缩小搜索或筛选范围。', true); return; }
  devKnowledgeBatchBusy = true;
  updateDevKnowledgeBatch();
  try {
    await devKnowledgeRequest('/api/assistant/development-knowledge/usage', { method: 'POST', body: JSON.stringify({ ids, usageMode }) });
    devKnowledgeSelected.clear();
    await loadDevelopmentKnowledge({ knowledgeOnly: true });
    devKnowledgeNotice(`已将 ${ids.length} 条记忆设为${usageMode === 'always' ? '常驻规范' : '按需经验'}。`);
  } catch (error) { devKnowledgeNotice(error.message, true); }
  finally { devKnowledgeBatchBusy = false; updateDevKnowledgeBatch(); }
}

function renderDevKnowledgeProjectOptions() {
  const select = devKnowledgeById('development-knowledge-project');
  const previous = devKnowledgeCurrentProject;
  select.replaceChildren(new Option('全局', ''));
  for (const project of devKnowledgeProjects) select.append(new Option(project.name, project.id));
  if (devKnowledgeProjects.some((project) => project.id === previous)) select.value = previous;
  devKnowledgeCurrentProject = select.value;
  devKnowledgeById('development-knowledge-project-edit').disabled = !devKnowledgeCurrentProject;
  devKnowledgeById('development-knowledge-add').disabled = false;
}

async function loadDevelopmentKnowledge({ refresh = false, refreshProjects = false, knowledgeOnly = false } = {}) {
  const loadId = ++devKnowledgeLoadId;
  const projectSelect = devKnowledgeById('development-knowledge-project');
  try {
    if (!devKnowledgeProjectsLoaded || refreshProjects) {
      const data = await devKnowledgeRequest('/api/assistant/memory-projects');
      if (loadId !== devKnowledgeLoadId) return;
      devKnowledgeProjects = data.projects || [];
      devKnowledgeProjectsLoaded = true;
      renderDevKnowledgeProjectOptions();
    }
    devKnowledgeCurrentProject = projectSelect.value;
    const selectedProject = devKnowledgeProjects.find((project) => project.id === devKnowledgeCurrentProject);
    devKnowledgeById('development-knowledge-refresh').disabled = !selectedProject?.linkedProjects?.length;
    devKnowledgeById('development-knowledge-project-edit').disabled = !selectedProject;
    devKnowledgeById('development-memory-project-info').textContent = selectedProject
      ? [selectedProject.description, selectedProject.linkedProjects.length ? `关联在线助手项目：${selectedProject.linkedProjects.map((project) => project.name).join('、')}` : '尚未关联在线助手项目，可先整理知识记忆。'].filter(Boolean).join(' · ')
      : '默认使用全局记忆；记忆项目独立管理，删除在线助手项目不会删除这里的记忆。';
    if (!devKnowledgeCurrentProject) devKnowledgeScan = null;
    const query = new URLSearchParams({ q: devKnowledgeById('development-knowledge-search').value.trim() });
    if (devKnowledgeCurrentProject) query.set('projectId', devKnowledgeCurrentProject);
    const route = refresh && devKnowledgeCurrentProject
      ? `/api/assistant/memory-projects/${encodeURIComponent(devKnowledgeCurrentProject)}/scan`
      : `/api/assistant/development-knowledge?${query}${knowledgeOnly ? '&scan=0' : ''}`;
    const data = await devKnowledgeRequest(route, refresh && devKnowledgeCurrentProject ? { method: 'POST' } : {});
    if (loadId !== devKnowledgeLoadId) return;
    if (data.scan) devKnowledgeScan = data.scan;
    if (refresh && data.scan) {
      const knowledgeData = await devKnowledgeRequest(`/api/assistant/development-knowledge?${query}&scan=0`);
      if (loadId !== devKnowledgeLoadId) return;
      devKnowledgeItems = knowledgeData.knowledge || [];
      renderStandingSummary(knowledgeData.standing);
      devKnowledgeNotice(`扫描完成，检查了 ${data.scan.repositories.length} 个仓库。`);
    } else {
      devKnowledgeItems = data.knowledge || [];
      renderStandingSummary(data.standing);
      devKnowledgeNotice(devKnowledgeScan?.scannedAt ? `最近扫描：${new Date(devKnowledgeScan.scannedAt).toLocaleString()}` : '');
    }
    renderDevKnowledgeRepositories();
    renderDevKnowledgeItems();
  } catch (error) {
    if (loadId !== devKnowledgeLoadId) return;
    devKnowledgeNotice(error.message, true);
  }
}

function openDevKnowledgeDialog(item = null) {
  devKnowledgeEditing = item;
  const dialog = devKnowledgeById('development-knowledge-dialog');
  const form = devKnowledgeById('development-knowledge-form');
  form.reset();
  devKnowledgeById('development-knowledge-id').value = item?.id || '';
  devKnowledgeById('development-knowledge-dialog-title').textContent = item ? '编辑知识记忆' : '添加知识记忆';
  devKnowledgeById('development-knowledge-scope').value = item?.scope || (devKnowledgeCurrentProject ? 'project' : 'global');
  const target = devKnowledgeById('development-knowledge-target-project');
  target.replaceChildren(new Option('选择记忆项目', ''));
  for (const project of devKnowledgeProjects) target.append(new Option(project.name, project.id));
  target.value = item?.projectId || devKnowledgeCurrentProject;
  devKnowledgeById('development-knowledge-kind').value = item?.kind || 'convention';
  devKnowledgeById('development-knowledge-usage').value = item?.usageMode || 'always';
  devKnowledgeById('development-knowledge-title').value = item?.title || '';
  devKnowledgeById('development-knowledge-content').value = item?.content || '';
  syncDevKnowledgeScope(item?.repositoryPath || '');
  devKnowledgeById('development-knowledge-form-message').textContent = '';
  dialog.showModal();
}

function syncDevKnowledgeScope(repositoryPath = '') {
  const scope = devKnowledgeById('development-knowledge-scope').value;
  devKnowledgeById('development-knowledge-target-field').hidden = scope === 'global';
  devKnowledgeById('development-knowledge-repository-field').hidden = scope !== 'repository';
  const project = devKnowledgeProjects.find((entry) => entry.id === devKnowledgeById('development-knowledge-target-project').value);
  const select = devKnowledgeById('development-knowledge-repository');
  const previous = repositoryPath || select.value;
  select.replaceChildren(new Option('选择仓库', ''));
  for (const entry of project?.repositories || []) select.append(new Option(entry.name, entry.path));
  if (project?.repositories.some((entry) => entry.path === previous)) select.value = previous;
  else if (project?.repositories.length === 1) select.value = project.repositories[0].path;
}

function openMemoryProjectDialog(project = null) {
  devKnowledgeById('memory-project-form').reset();
  devKnowledgeById('memory-project-id').value = project?.id || '';
  devKnowledgeById('memory-project-dialog-title').textContent = project ? '记忆项目设置' : '创建记忆项目';
  devKnowledgeById('memory-project-name').value = project?.name || '';
  devKnowledgeById('memory-project-description').value = project?.description || '';
  devKnowledgeById('memory-project-delete').hidden = !project;
  devKnowledgeById('memory-project-links').textContent = project
    ? `已保存 ${project.knowledgeCount} 条记忆，关联 ${project.linkedProjects.length} 个在线助手项目。删除前需解除关联并移走记忆。`
    : '无需填写代码路径。创建后，在在线助手的新建或编辑项目窗口中选择关联。';
  devKnowledgeById('memory-project-message').textContent = '';
  devKnowledgeById('memory-project-dialog').showModal();
}

function closeMemoryProjectDialog() { devKnowledgeById('memory-project-dialog').close(); }

function closeDevKnowledgeDialog() {
  devKnowledgeById('development-knowledge-dialog').close();
  devKnowledgeEditing = null;
}

devKnowledgeById('development-knowledge-project').addEventListener('change', () => {
  devKnowledgeScan = null;
  devKnowledgeSelected.clear();
  void loadDevelopmentKnowledge();
});
devKnowledgeById('development-knowledge-project-add').addEventListener('click', () => openMemoryProjectDialog());
devKnowledgeById('development-knowledge-project-edit').addEventListener('click', () => openMemoryProjectDialog(devKnowledgeProjects.find((project) => project.id === devKnowledgeCurrentProject)));
devKnowledgeById('memory-project-close').addEventListener('click', closeMemoryProjectDialog);
devKnowledgeById('memory-project-cancel').addEventListener('click', closeMemoryProjectDialog);
devKnowledgeById('memory-project-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    const id = devKnowledgeById('memory-project-id').value;
    const { project } = await devKnowledgeRequest(id ? `/api/assistant/memory-projects/${encodeURIComponent(id)}` : '/api/assistant/memory-projects', {
      method: id ? 'PATCH' : 'POST', body: JSON.stringify({ name: devKnowledgeById('memory-project-name').value.trim(), description: devKnowledgeById('memory-project-description').value.trim() }),
    });
    devKnowledgeCurrentProject = project.id;
    devKnowledgeScan = null;
    closeMemoryProjectDialog();
    await loadDevelopmentKnowledge({ refreshProjects: true });
  } catch (error) { devKnowledgeById('memory-project-message').textContent = error.message; }
  finally { submit.disabled = false; }
});
devKnowledgeById('memory-project-delete').addEventListener('click', async () => {
  if (!await window.siteDialog.confirm('删除此记忆项目？此操作仅适用于没有关联和记忆的空项目。', { title: '删除记忆项目', confirmLabel: '删除', danger: true })) return;
  try {
    await devKnowledgeRequest(`/api/assistant/memory-projects/${encodeURIComponent(devKnowledgeById('memory-project-id').value)}`, { method: 'DELETE' });
    devKnowledgeCurrentProject = ''; devKnowledgeScan = null;
    closeMemoryProjectDialog();
    await loadDevelopmentKnowledge({ refreshProjects: true });
  } catch (error) { devKnowledgeById('memory-project-message').textContent = error.message; }
});
devKnowledgeById('development-knowledge-refresh').addEventListener('click', () => void loadDevelopmentKnowledge({ refresh: true }));
devKnowledgeById('development-knowledge-add').addEventListener('click', () => openDevKnowledgeDialog());
devKnowledgeById('development-knowledge-search').addEventListener('input', () => { devKnowledgeSelected.clear(); void loadDevelopmentKnowledge({ knowledgeOnly: true }); });
devKnowledgeById('development-knowledge-usage-filter').addEventListener('change', () => { devKnowledgeSelected.clear(); renderDevKnowledgeItems(); });
devKnowledgeById('development-knowledge-select-all').addEventListener('change', (event) => {
  devKnowledgeSelected = new Set(event.target.checked ? visibleDevKnowledge().map((item) => item.id) : []);
  renderDevKnowledgeItems();
});
devKnowledgeById('development-knowledge-pin').addEventListener('click', () => void setDevKnowledgeUsage('always'));
devKnowledgeById('development-knowledge-unpin').addEventListener('click', () => void setDevKnowledgeUsage('retrieval'));
devKnowledgeById('development-knowledge-kind').addEventListener('change', (event) => {
  if (!devKnowledgeEditing) devKnowledgeById('development-knowledge-usage').value = event.target.value === 'convention' ? 'always' : 'retrieval';
});
devKnowledgeById('development-knowledge-scope').addEventListener('change', () => syncDevKnowledgeScope());
devKnowledgeById('development-knowledge-target-project').addEventListener('change', () => syncDevKnowledgeScope());
devKnowledgeById('development-knowledge-close').addEventListener('click', closeDevKnowledgeDialog);
devKnowledgeById('development-knowledge-cancel').addEventListener('click', closeDevKnowledgeDialog);
devKnowledgeById('development-knowledge-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const scope = devKnowledgeById('development-knowledge-scope').value;
  const payload = {
    ...(devKnowledgeEditing ? { id: devKnowledgeEditing.id } : {}),
    scope,
    projectId: devKnowledgeById('development-knowledge-target-project').value,
    repositoryPath: scope === 'repository' ? devKnowledgeById('development-knowledge-repository').value : '',
    kind: devKnowledgeById('development-knowledge-kind').value,
    usageMode: devKnowledgeById('development-knowledge-usage').value,
    title: devKnowledgeById('development-knowledge-title').value.trim(),
    content: devKnowledgeById('development-knowledge-content').value.trim(),
    source: devKnowledgeEditing?.source || 'manual',
    status: devKnowledgeEditing?.status === 'pending' ? 'pending' : 'active',
  };
  try {
    await devKnowledgeRequest('/api/assistant/development-knowledge', { method: 'POST', body: JSON.stringify(payload) });
    closeDevKnowledgeDialog();
    await loadDevelopmentKnowledge({ knowledgeOnly: true });
  } catch (error) { devKnowledgeById('development-knowledge-form-message').textContent = error.message; }
});

window.loadDevelopmentKnowledge = loadDevelopmentKnowledge;
