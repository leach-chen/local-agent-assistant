'use strict';

const navigationById = (id) => document.getElementById(id);
let navigationLinks = [];
let navigationCategories = [];
let selectedNavigationCategory = 'all';

function navigationCategoryById(id) {
  return navigationCategories.find((category) => category.id === id);
}

function fillNavigationCategorySelect(selectedId = '') {
  const select = navigationById('navigation-category');
  select.replaceChildren();
  const uncategorized = document.createElement('option');
  uncategorized.value = '';
  uncategorized.textContent = '未分类';
  select.append(uncategorized);
  for (const category of navigationCategories) {
    const option = document.createElement('option');
    option.value = category.id;
    option.textContent = category.depth === 2 ? `　↳ ${category.name}` : category.name;
    select.append(option);
  }
  select.value = navigationCategoryById(selectedId) ? selectedId : '';
}

function fillNavigationParentSelect(selectedId = '', editingId = '') {
  const select = navigationById('navigation-category-parent');
  select.replaceChildren();
  const topLevel = document.createElement('option');
  topLevel.value = '';
  topLevel.textContent = '无（一级分类）';
  select.append(topLevel);
  for (const category of navigationCategories.filter((item) => item.depth === 1 && item.id !== editingId)) {
    const option = document.createElement('option');
    option.value = category.id;
    option.textContent = category.name;
    select.append(option);
  }
  select.value = navigationCategoryById(selectedId)?.depth === 1 ? selectedId : '';
}

async function navigationApi(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
  return data;
}

function setNavigationNotice(text, error = false) {
  const notice = navigationById('navigation-notice');
  notice.textContent = text;
  notice.classList.toggle('error', error);
}

function renderNavigationCategories() {
  const tabs = navigationById('navigation-categories');
  const subtabs = navigationById('navigation-subcategories');
  tabs.replaceChildren();
  subtabs.replaceChildren();
  const choices = [{ id: 'all', name: '全部分类', depth: 1 }, ...navigationCategories.filter((category) => category.depth === 1)];
  if (selectedNavigationCategory !== 'all' && !navigationCategoryById(selectedNavigationCategory)) selectedNavigationCategory = 'all';
  const selectedCategory = navigationCategoryById(selectedNavigationCategory);
  const activeTopLevelId = selectedCategory?.depth === 2 ? selectedCategory.parentId : selectedNavigationCategory;
  for (const category of choices) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = `navigation-category-tab${category.id === activeTopLevelId ? ' active' : ''}`;
    tab.textContent = category.name;
    if (category.childCount) {
      const childCount = document.createElement('span');
      childCount.className = 'navigation-category-child-count';
      childCount.textContent = String(category.childCount);
      childCount.title = `${category.childCount} 个二级分类`;
      tab.append(childCount);
    }
    tab.setAttribute('aria-pressed', String(category.id === activeTopLevelId));
    tab.addEventListener('click', () => {
      selectedNavigationCategory = category.id;
      renderNavigationCategories();
      renderNavigationLinks();
    });
    tabs.append(tab);
  }

  const activeTopLevel = navigationCategoryById(activeTopLevelId);
  const children = activeTopLevel
    ? navigationCategories.filter((category) => category.parentId === activeTopLevel.id)
    : [];
  subtabs.hidden = children.length === 0;
  if (children.length) {
    const label = document.createElement('span');
    label.className = 'navigation-subcategory-label';
    label.textContent = '二级分类';
    subtabs.append(label);
    const childChoices = [{ id: activeTopLevel.id, name: '全部' }, ...children];
    for (const category of childChoices) {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = `navigation-subcategory-tab${category.id === selectedNavigationCategory ? ' active' : ''}`;
      tab.textContent = category.name;
      tab.setAttribute('aria-pressed', String(category.id === selectedNavigationCategory));
      tab.addEventListener('click', () => {
        selectedNavigationCategory = category.id;
        renderNavigationCategories();
        renderNavigationLinks();
      });
      subtabs.append(tab);
    }
  }
  renderManagedNavigationCategories();
}

function setNavigationCategoryEdit(category = null) {
  navigationById('navigation-category-id').value = category?.id || '';
  navigationById('navigation-category-name').value = category?.name || '';
  fillNavigationParentSelect(category?.parentId || '', category?.id || '');
  navigationById('navigation-category-parent').disabled = Boolean(category?.childCount);
  navigationById('navigation-category-parent').title = category?.childCount ? '包含二级分类的一级分类不能移动到其他分类' : '';
  navigationById('navigation-category-submit').textContent = category ? '保存修改' : '新增分类';
  navigationById('navigation-category-cancel-edit').hidden = !category;
}

function renderManagedNavigationCategories() {
  const list = navigationById('navigation-category-list');
  if (!list) return;
  list.replaceChildren();
  if (!navigationCategories.length) {
    const empty = document.createElement('div');
    empty.className = 'navigation-empty';
    empty.textContent = '还没有分类，可先创建一级分类。';
    list.append(empty);
    return;
  }
  for (const category of navigationCategories) {
    const row = document.createElement('div');
    row.className = `network-category-row${category.depth === 2 ? ' child' : ''}`;
    const info = document.createElement('div');
    info.className = 'network-category-info';
    const name = document.createElement('span');
    name.className = 'network-category-name';
    name.textContent = category.name;
    const count = document.createElement('span');
    count.className = 'network-category-count';
    const details = [`${category.linkCount} 个网址`];
    if (category.childCount) details.push(`${category.childCount} 个二级分类`);
    if (category.linkCount || category.childCount) details.push('需先清空才能删除');
    count.textContent = details.join(' · ');
    info.append(name, count);
    const actions = document.createElement('div');
    actions.className = 'network-category-row-actions';
    const siblings = navigationCategories.filter(item => item.parentId === category.parentId);
    const position = siblings.findIndex(item => item.id === category.id);
    for (const [direction, label, disabled] of [['up', '上移', position <= 0], ['down', '下移', position < 0 || position >= siblings.length - 1]]) {
      const move = document.createElement('button');
      move.className = 'network-category-move';
      move.type = 'button';
      move.textContent = direction === 'up' ? '↑' : '↓';
      move.title = disabled ? `${label}（已到边界）` : label;
      move.setAttribute('aria-label', `${label} ${category.name}`);
      move.disabled = disabled;
      move.addEventListener('click', async () => {
        move.disabled = true;
        try { await navigationApi(`/api/navigation-categories/${encodeURIComponent(category.id)}/move`, { method: 'POST', body: JSON.stringify({ direction }) }); await loadNavigationLinks(); }
        catch (error) { setNavigationNotice(error.message, true); }
      });
      actions.append(move);
    }
    const edit = document.createElement('button');
      edit.className = 'network-category-edit';
      edit.type = 'button';
      edit.textContent = '修改';
      edit.addEventListener('click', () => {
        setNavigationCategoryEdit(category);
        navigationById('navigation-category-name').focus();
      });
      const remove = document.createElement('button');
      remove.className = 'network-category-remove';
      remove.type = 'button';
      remove.textContent = '删除';
      remove.disabled = category.linkCount > 0 || category.childCount > 0;
      remove.title = remove.disabled ? '请先移走网址并删除或移动二级分类' : `删除空分类“${category.path}”`;
      remove.addEventListener('click', async () => {
        if (category.linkCount > 0 || category.childCount > 0) return;
        if (!(await window.siteDialog.confirm(`删除空分类“${category.path}”？`, {
          title: '删除分类', confirmLabel: '删除', danger: true, tone: 'danger',
        }))) return;
        try {
          await navigationApi(`/api/navigation-categories/${encodeURIComponent(category.id)}`, { method: 'DELETE' });
          await loadNavigationLinks();
          setNavigationCategoryEdit();
          navigationById('navigation-category-message').textContent = '';
          setNavigationNotice(`分类“${category.name}”已删除。`);
        } catch (error) { navigationById('navigation-category-message').textContent = error.message; }
      });
    actions.append(edit, remove);
    row.append(info, actions);
    list.append(row);
  }
}

function renderNavigationLinks() {
  const list = navigationById('navigation-list');
  const query = navigationById('navigation-search').value.trim().toLocaleLowerCase();
  const selectedCategory = navigationCategoryById(selectedNavigationCategory);
  const visible = navigationLinks.filter((link) => {
    const categoryPath = link.categoryPath || '未分类';
    const matchesCategory = selectedNavigationCategory === 'all'
      || link.categoryId === selectedNavigationCategory
      || (selectedCategory?.depth === 1 && link.parentCategoryId === selectedNavigationCategory);
    return matchesCategory && (!query || `${link.name} ${link.url} ${categoryPath} ${link.description || ''}`.toLocaleLowerCase().includes(query));
  });
  navigationById('navigation-count').textContent = `${visible.length} 条网址`;
  list.replaceChildren();
  if (!visible.length) {
    const empty = document.createElement('div');
    empty.className = 'navigation-empty';
    empty.textContent = query ? '没有找到匹配的网址。' : selectedNavigationCategory !== 'all' ? '这个分类下还没有网址。可以添加网址并选择此分类。' : '还没有保存网址。可以手动添加，或让机器人/在线助手按你的要求添加。';
    list.append(empty);
    return;
  }
  for (const link of visible) {
    const row = document.createElement('article');
    row.className = 'navigation-card';
    const mark = document.createElement('span');
    mark.className = 'navigation-card-mark';
    mark.textContent = link.name.slice(0, 1).toLocaleUpperCase();
    const info = document.createElement('div');
    info.className = 'navigation-link-info';
    const name = document.createElement('strong');
    name.className = 'navigation-link-title';
    name.textContent = link.name;
    const url = document.createElement('a');
    url.className = 'navigation-link-url';
    url.href = link.url;
    url.target = '_blank';
    url.rel = 'noopener noreferrer';
    url.textContent = link.url;
    const domain = document.createElement('span');
    domain.className = 'navigation-link-domain';
    try { domain.textContent = new URL(link.url).hostname; } catch { domain.textContent = ''; }
    const category = document.createElement('span');
    category.className = 'navigation-link-category';
    category.textContent = link.categoryPath || '未分类';
    const description = document.createElement('span');
    description.className = 'navigation-link-description';
    description.textContent = link.description || '';
    info.append(name, domain, category, url);
    if (description.textContent) info.append(description);

    const actions = document.createElement('div');
    actions.className = 'navigation-row-actions';
    const open = document.createElement('a');
    open.className = 'primary-button navigation-open';
    open.href = link.url;
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    open.textContent = '打开';
    open.setAttribute('aria-label', `打开 ${link.name}`);
    const edit = document.createElement('button');
    edit.className = 'icon-button';
    edit.type = 'button';
    edit.textContent = '✎';
    edit.title = `编辑 ${link.name}`;
    edit.setAttribute('aria-label', `编辑 ${link.name}`);
    edit.addEventListener('click', () => showNavigationDialog(link));
    const remove = document.createElement('button');
    remove.className = 'icon-button';
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = `删除 ${link.name}`;
    remove.setAttribute('aria-label', `删除 ${link.name}`);
    remove.addEventListener('click', async () => {
      if (!(await window.siteDialog.confirm(`删除导航“${link.name}”？`, {
        title: '删除网址导航', confirmLabel: '删除', danger: true, tone: 'danger',
      }))) return;
      try {
        await navigationApi(`/api/navigation-links/${encodeURIComponent(link.id)}`, { method: 'DELETE' });
        await loadNavigationLinks();
        setNavigationNotice(`已删除“${link.name}”。`);
      } catch (error) { setNavigationNotice(error.message, true); }
    });
    actions.append(open, edit, remove);
    row.append(mark, info, actions);
    list.append(row);
  }
}

async function loadNavigationLinks() {
  try {
    const data = await navigationApi('/api/navigation-links');
    navigationLinks = data.links;
    navigationCategories = data.categories || [];
    renderNavigationCategories();
    renderNavigationLinks();
    return true;
  } catch (error) {
    navigationLinks = [];
    navigationCategories = [];
    renderNavigationCategories();
    renderNavigationLinks();
    setNavigationNotice(error.message, true);
    return false;
  }
}

function showNavigationDialog(link = null) {
  navigationById('navigation-form').reset();
  navigationById('navigation-form-message').textContent = '';
  navigationById('navigation-dialog-title').textContent = link ? '编辑网址' : '添加网址';
  navigationById('navigation-id').value = link?.id || '';
  navigationById('navigation-name').value = link?.name || '';
  navigationById('navigation-url').value = link?.url || '';
  navigationById('navigation-description').value = link?.description || '';
  const selectedCategory = navigationCategoryById(selectedNavigationCategory);
  fillNavigationCategorySelect(link?.categoryId || selectedCategory?.id || '');
  navigationById('navigation-dialog').showModal();
  navigationById('navigation-name').focus();
}

navigationById('navigation-add').addEventListener('click', () => showNavigationDialog());
navigationById('navigation-search').addEventListener('input', renderNavigationLinks);
navigationById('navigation-manage-categories').addEventListener('click', () => {
  setNavigationCategoryEdit();
  navigationById('navigation-category-message').textContent = '';
  navigationById('navigation-category-dialog').showModal();
  navigationById('navigation-category-name').focus();
});
navigationById('navigation-category-cancel-edit').addEventListener('click', () => setNavigationCategoryEdit());
navigationById('navigation-category-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = navigationById('navigation-category-id').value;
  const payload = {
    name: navigationById('navigation-category-name').value.trim(),
    parentId: navigationById('navigation-category-parent').value,
    ...(id ? { id } : {}),
  };
  try {
    const { category } = await navigationApi('/api/navigation-categories', { method: 'POST', body: JSON.stringify(payload) });
    await loadNavigationLinks();
    setNavigationCategoryEdit();
    navigationById('navigation-category-message').textContent = '';
    setNavigationNotice(`${id ? '已修改' : '已新增'}分类“${category.path}”。`);
    navigationById('navigation-category-name').focus();
  } catch (error) { navigationById('navigation-category-message').textContent = error.message; }
});
navigationById('navigation-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = navigationById('navigation-id').value;
  const payload = {
    ...(id ? { id } : {}),
    name: navigationById('navigation-name').value.trim(),
    url: navigationById('navigation-url').value.trim(),
    description: navigationById('navigation-description').value.trim(),
    categoryId: navigationById('navigation-category').value,
  };
  try {
    const { link } = await navigationApi('/api/navigation-links', { method: 'POST', body: JSON.stringify(payload) });
    navigationById('navigation-dialog').close();
    await loadNavigationLinks();
    setNavigationNotice(`${id ? '已更新' : '已添加'}“${link.name}”。`);
  } catch (error) {
    navigationById('navigation-form-message').textContent = error.message;
  }
});
for (const buttonId of ['navigation-dialog-close', 'navigation-cancel']) {
  navigationById(buttonId).addEventListener('click', () => navigationById('navigation-dialog').close());
}
for (const button of document.querySelectorAll('[data-navigation-close]')) {
  button.addEventListener('click', () => navigationById(button.dataset.navigationClose).close());
}
window.loadNavigationLinks = loadNavigationLinks;
