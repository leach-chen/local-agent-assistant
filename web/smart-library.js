'use strict';

const libraryById = (id) => document.getElementById(id);
const libraryState = { favorites: [], experiences: [] };

async function libraryApi(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
  return data;
}

function showLibraryNotice(kind, message, error = false) {
  const notice = libraryById(`${kind}-notice`);
  notice.textContent = message;
  notice.classList.toggle('error', error);
}

function formatLibraryDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  });
}

function addLibraryActions(row, item, kind) {
  const actions = document.createElement('div');
  actions.className = `${kind}-card-actions`;
  const edit = document.createElement('button');
  const displayTitle = item.title || (kind === 'favorite' ? item.content.slice(0, 32) : '未命名经验') || '未命名收藏';
  edit.className = 'icon-button';
  edit.type = 'button';
  edit.textContent = '✎';
  edit.title = `编辑${kind === 'favorite' ? '收藏' : '经验'}：${displayTitle}`;
  edit.setAttribute('aria-label', edit.title);
  edit.addEventListener('click', () => openLibraryDialog(kind, item));
  const remove = document.createElement('button');
  remove.className = 'icon-button';
  remove.type = 'button';
  remove.textContent = '×';
  remove.title = `删除${kind === 'favorite' ? '收藏' : '经验'}：${displayTitle}`;
  remove.setAttribute('aria-label', remove.title);
  remove.addEventListener('click', async () => {
    const noun = kind === 'favorite' ? '收藏' : '经验';
    if (!(await window.siteDialog.confirm(`删除${noun}“${displayTitle}”？`, {
      title: `删除${noun}`, confirmLabel: '删除', danger: true, tone: 'danger',
    }))) return;
    try {
      await libraryApi(`/api/smart-${kind === 'favorite' ? 'favorites' : 'experiences'}/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
      await (kind === 'favorite' ? loadSmartFavorites() : loadSmartExperiences());
      showLibraryNotice(kind, `已删除“${displayTitle}”。`);
    } catch (error) { showLibraryNotice(kind, error.message, true); }
  });
  actions.append(edit, remove);
  row.append(actions);
}

function renderFavorites() {
  const list = libraryById('favorite-list');
  const query = libraryById('favorite-search').value.trim().toLocaleLowerCase();
  const visible = libraryState.favorites.filter((item) => !query || `${item.title || ''} ${item.content} ${item.description || ''} ${(item.tags || []).join(' ')}`.toLocaleLowerCase().includes(query));
  libraryById('favorite-count').textContent = `${visible.length} 条收藏`;
  list.replaceChildren();
  if (!visible.length) {
    const empty = document.createElement('div');
    empty.className = 'knowledge-empty';
    empty.textContent = query ? '没有找到匹配的收藏。' : '还没有收藏内容。可手动添加，或让机器人/在线助手帮你收藏。';
    list.append(empty);
    return;
  }
  for (const item of visible) {
    const row = document.createElement('article');
    row.className = 'favorite-card';
    const info = document.createElement('div');
    info.className = 'knowledge-item-info';
    const title = document.createElement('strong');
    title.className = 'knowledge-item-title';
    title.textContent = item.title || '未命名收藏';
    const content = document.createElement('p');
    content.className = 'favorite-card-content';
    content.textContent = item.content;
    info.append(title, content);
    const time = document.createElement('span');
    time.className = 'favorite-card-time';
    time.textContent = `收藏时间：${formatLibraryDate(item.createdAt)}`;
    if (item.createdAt) info.append(time);
    if (item.description) {
      const meta = document.createElement('span');
      meta.className = 'favorite-card-meta';
      meta.textContent = item.description;
      info.append(meta);
    }
    if (item.tags?.length) {
      const tags = document.createElement('div');
      tags.className = 'favorite-card-meta';
      appendTagPills(tags, item.tags);
      info.append(tags);
    }
    row.append(info);
    addLibraryActions(row, item, 'favorite');
    list.append(row);
  }
}

function renderExperiences() {
  const list = libraryById('experience-list');
  const query = libraryById('experience-search').value.trim().toLocaleLowerCase();
  const visible = libraryState.experiences.filter((item) => !query || `${item.title} ${item.problem} ${item.cause || ''} ${item.solution} ${(item.tags || []).join(' ')}`.toLocaleLowerCase().includes(query));
  libraryById('experience-count').textContent = `${visible.length} 条经验`;
  list.replaceChildren();
  if (!visible.length) {
    const empty = document.createElement('div');
    empty.className = 'knowledge-empty';
    empty.textContent = query ? '没有找到匹配的经验。' : '还没有沉淀经验。可手动记录，或让机器人/在线助手保存已验证的解决方法。';
    list.append(empty);
    return;
  }
  for (const item of visible) {
    const row = document.createElement('article');
    row.className = 'experience-card';
    const info = document.createElement('div');
    info.className = 'knowledge-item-info';
    const title = document.createElement('strong');
    title.className = 'knowledge-item-title';
    title.textContent = item.title;
    info.append(title);
    const time = document.createElement('span');
    time.className = 'experience-card-time';
    time.textContent = `沉淀时间：${formatLibraryDate(item.createdAt)}`;
    if (item.createdAt) info.append(time);
    const fields = document.createElement('div');
    fields.className = 'experience-card-fields';
    for (const [label, value, fieldClass] of [['问题现象', item.problem, 'problem'], ['原因分析', item.cause, 'cause'], ['解决方案', item.solution, 'solution']]) {
      if (!value) continue;
      const section = document.createElement('section');
      section.className = `experience-field experience-field-${fieldClass}`;
      const fieldLabel = document.createElement('span');
      fieldLabel.className = 'experience-field-label';
      fieldLabel.textContent = label;
      const fieldValue = document.createElement('p');
      fieldValue.className = 'experience-field-value';
      fieldValue.textContent = value;
      section.append(fieldLabel, fieldValue);
      fields.append(section);
    }
    info.append(fields);
    if (item.tags?.length) {
      const tags = document.createElement('div');
      tags.className = 'experience-card-tags';
      appendTagPills(tags, item.tags);
      info.append(tags);
    }
    row.append(info);
    addLibraryActions(row, item, 'experience');
    list.append(row);
  }
}

async function loadSmartFavorites() {
  try {
    const query = new URLSearchParams({ q: libraryById('favorite-search').value });
    libraryState.favorites = (await libraryApi(`/api/smart-favorites?${query}`)).favorites;
    renderFavorites();
    return true;
  } catch (error) {
    libraryState.favorites = [];
    renderFavorites();
    showLibraryNotice('favorite', error.message, true);
    return false;
  }
}

async function loadSmartExperiences() {
  try {
    const query = new URLSearchParams({ q: libraryById('experience-search').value });
    libraryState.experiences = (await libraryApi(`/api/smart-experiences?${query}`)).experiences;
    renderExperiences();
    return true;
  } catch (error) {
    libraryState.experiences = [];
    renderExperiences();
    showLibraryNotice('experience', error.message, true);
    return false;
  }
}

function openLibraryDialog(kind, item = null) {
  const prefix = kind === 'favorite' ? 'favorite' : 'experience';
  const dialog = libraryById(`${prefix}-dialog`);
  const form = libraryById(`${prefix}-form`);
  form.reset();
  libraryById(`${prefix}-form-message`).textContent = '';
  libraryById(`${prefix}-id`).value = item?.id || '';
  libraryById(`${prefix}-dialog-title`).textContent = item ? (kind === 'favorite' ? '编辑收藏' : '编辑经验') : (kind === 'favorite' ? '添加收藏' : '记录经验');
  if (kind === 'favorite') {
    libraryById('favorite-title').value = item?.title || '';
    libraryById('favorite-content').value = item?.content || '';
    libraryById('favorite-description').value = item?.description || '';
    libraryById('favorite-tags').value = (item?.tags || []).join(', ');
  } else {
    libraryById('experience-title').value = item?.title || '';
    libraryById('experience-problem').value = item?.problem || '';
    libraryById('experience-cause').value = item?.cause || '';
    libraryById('experience-solution').value = item?.solution || '';
    libraryById('experience-tags').value = (item?.tags || []).join(', ');
  }
  dialog.showModal();
}

function parseTags(value) {
  return [...new Set(value.split(/[,，\n]/).map((tag) => tag.trim()).filter(Boolean))];
}

function appendTagPills(container, tags) {
  for (const tag of tags || []) {
    const pill = document.createElement('span');
    pill.className = 'knowledge-tag';
    pill.textContent = tag;
    container.append(pill);
  }
}

libraryById('favorite-add').addEventListener('click', () => openLibraryDialog('favorite'));
libraryById('experience-add').addEventListener('click', () => openLibraryDialog('experience'));
libraryById('favorite-search').addEventListener('input', () => void loadSmartFavorites());
libraryById('experience-search').addEventListener('input', () => void loadSmartExperiences());

libraryById('favorite-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = libraryById('favorite-id').value;
  const payload = {
    ...(id ? { id } : {}),
    title: libraryById('favorite-title').value.trim(),
    content: libraryById('favorite-content').value.trim(),
    description: libraryById('favorite-description').value.trim(),
    tags: parseTags(libraryById('favorite-tags').value),
  };
  try {
    const { favorite } = await libraryApi('/api/smart-favorites', { method: 'POST', body: JSON.stringify(payload) });
    libraryById('favorite-dialog').close();
    await loadSmartFavorites();
    showLibraryNotice('favorite', `${id ? '已更新' : '已收藏'}“${favorite.title || '未命名收藏'}”。`);
  } catch (error) { libraryById('favorite-form-message').textContent = error.message; }
});

libraryById('experience-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = libraryById('experience-id').value;
  const payload = {
    ...(id ? { id } : {}),
    title: libraryById('experience-title').value.trim(),
    problem: libraryById('experience-problem').value.trim(),
    cause: libraryById('experience-cause').value.trim(),
    solution: libraryById('experience-solution').value.trim(),
    tags: parseTags(libraryById('experience-tags').value),
  };
  try {
    const { experience } = await libraryApi('/api/smart-experiences', { method: 'POST', body: JSON.stringify(payload) });
    libraryById('experience-dialog').close();
    await loadSmartExperiences();
    showLibraryNotice('experience', `${id ? '已更新' : '已沉淀'}“${experience.title}”。`);
  } catch (error) { libraryById('experience-form-message').textContent = error.message; }
});

for (const button of document.querySelectorAll('[data-knowledge-close]')) {
  button.addEventListener('click', () => libraryById(button.dataset.knowledgeClose).close());
}
window.loadSmartFavorites = loadSmartFavorites;
window.loadSmartExperiences = loadSmartExperiences;
