(() => {
  'use strict';
  const watchers = new Set();
  let active = null;
  const dialog = document.createElement('dialog'); dialog.className = 'ai-task-confirmation-dialog';
  document.body.append(dialog);
  const element = (tag, className, text) => { const node = document.createElement(tag); node.className = className; if (text != null) node.textContent = text; return node; };
  function duration(milliseconds) {
    const seconds = Math.max(0, Math.floor(milliseconds / 1000));
    return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  }
  setInterval(() => {
    for (const elapsed of document.querySelectorAll('[data-ai-elapsed-start]')) elapsed.textContent = `用时 ${duration(Date.now() - Number(elapsed.dataset.aiElapsedStart))}`;
  }, 1000);
  function record(message, text, step) {
    if (!text && !step?.title) return;
    const entry = step || { id: `stage-${Date.now()}-${Math.random().toString(36).slice(2)}`, title: String(text).slice(0, 240), status: 'info', startedAt: Date.now() };
    const steps = [...(message.executionSteps || [])];
    const index = steps.findIndex(item => item.id === entry.id);
    if (index >= 0) steps[index] = entry;
    else if (steps.at(-1)?.title !== entry.title || steps.at(-1)?.status !== entry.status) steps.push(entry);
    message.executionSteps = steps.slice(-100);
  }
  function render(container, message, { running = false } = {}) {
    const body = element('div', 'ai-message-body'); body.append(...container.childNodes); container.append(body);
    const meta = element('div', 'ai-message-meta');
    meta.append(element('span', 'ai-message-role', message.role === 'user' ? '你' : 'AI 助手'));
    if (message.createdAt) {
      const date = new Date(message.createdAt);
      const time = element('time', 'ai-message-time', date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }));
      time.dateTime = date.toISOString(); time.title = date.toLocaleString(); meta.append(time);
    }
    if (message.text) {
      const actions = element('div', 'ai-message-actions');
      const copy = element('button', 'ai-message-copy'); copy.type = 'button'; copy.title = '复制消息'; copy.setAttribute('aria-label', '复制消息');
      const icon = '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="6" y="6" width="10" height="11" rx="2" stroke="currentColor" stroke-width="1.5"/><path d="M12 3H5a2 2 0 0 0-2 2v8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
      copy.innerHTML = icon;
      copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(message.text); copy.textContent = '✓'; copy.title = '已复制'; }
        catch { copy.textContent = '!'; copy.title = '复制失败，请检查浏览器剪贴板权限'; }
        setTimeout(() => { copy.innerHTML = icon; copy.title = '复制消息'; }, 1800);
      }); actions.append(copy); container.append(actions);
    }
    container.prepend(meta);
    if (message.executionSteps?.length || running) {
      const details = element('details', 'ai-message-execution');
      details.dataset.running = String(running);
      details.open = message.traceOpen ?? running;
      details.addEventListener('toggle', () => { if (details.isConnected) message.traceOpen = details.open; });
      const summary = element('summary', 'ai-message-execution-summary');
      summary.append(element('strong', '', '执行过程'), element('span', '', `${message.executionSteps?.length || 0} 步`));
      const startedAt = Date.parse(message.createdAt);
      if (Number.isFinite(startedAt)) {
        const elapsed = element('span', 'ai-message-elapsed', `用时 ${duration((message.finishedAt || Date.now()) - startedAt)}`);
        if (running) elapsed.dataset.aiElapsedStart = String(startedAt);
        summary.append(elapsed);
      }
      details.append(summary);
      const list = element('ol', '');
      for (const step of message.executionSteps || []) list.append(element('li', `ai-step-${step.status || 'info'}`, step.title));
      details.append(list); body.prepend(details);
    }
    for (const interaction of message.interactions || []) {
      const card = element('div', 'ai-message-confirmation');
      card.append(element('strong', '', interaction.title));
      if (interaction.status === 'pending') {
        const button = element('button', 'secondary-button', '查看并选择'); button.type = 'button';
        button.addEventListener('click', () => {
          const watcher = [...watchers].find(item => item.taskId === interaction.taskId);
          if (watcher) show(watcher, interaction);
        }); card.append(button);
      } else card.append(element('span', '', interaction.status === 'answered' ? `已选择：${interaction.response?.choiceLabel || '已答复'}` : '已结束'));
      body.append(card);
    }
  }
  function show(watcher, interaction) {
    if (active || !watchers.has(watcher) || !watcher.visible()) return;
    active = { watcher, interaction }; dialog.replaceChildren();
    dialog.append(element('h3', '', interaction.title), element('p', '', interaction.message));
    const choices = element('div', 'ai-task-confirmation-choices');
    const error = element('p', 'error-text');
    const custom = element('input', ''); custom.maxLength = 2000; custom.placeholder = '也可以填写其他方案'; custom.setAttribute('aria-label', '其他方案');
    const submit = async (choiceId, customText = '') => {
      choices.querySelectorAll('button').forEach(button => { button.disabled = true; }); error.textContent = '';
      try {
        const response = await fetch(`/api/assistant/interactions/${interaction.id}/respond`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chatId: watcher.chatId, choiceId, customText }), signal: watcher.signal,
        });
        const data = await response.json(); if (!response.ok) throw new Error(data.error || '确认失败');
        Object.assign(interaction, data.interaction); watcher.change(); dialog.close(); active = null;
      } catch (failure) { error.textContent = failure.message; }
      finally { choices.querySelectorAll('button').forEach(button => { button.disabled = false; }); }
    };
    for (const choice of interaction.options || []) {
      const button = element('button', choice.tone === 'danger' ? 'danger-button' : 'secondary-button', choice.label);
      button.type = 'button'; button.title = choice.description || ''; button.addEventListener('click', () => void submit(choice.id)); choices.append(button);
    }
    const other = element('button', 'secondary-button', '提交其他方案'); other.type = 'button';
    other.addEventListener('click', () => { if (custom.value.trim()) void submit('__custom__', custom.value.trim()); else error.textContent = '请先填写其他方案'; });
    choices.append(other); dialog.append(custom, choices, error); dialog.showModal();
  }
  dialog.addEventListener('close', () => { active = null; });
  function watch({ chatId, taskId, message, signal, change, visible = () => true }) {
    const watcher = { chatId, taskId, signal, change, visible, seen: new Set() }; watchers.add(watcher);
    let polling = false;
    async function poll() {
      if (polling || signal.aborted || !watchers.has(watcher)) return;
      polling = true;
      try {
        const response = await fetch(`/api/assistant/interactions?${new URLSearchParams({ chatId, taskId })}`, { cache: 'no-store', signal });
        if (!response.ok) return;
        const data = await response.json();
        if (!watchers.has(watcher) || signal.aborted) return;
        for (const interaction of data.interactions || []) {
          let current = (message.interactions || []).find(item => item.id === interaction.id);
          if (!current) {
            message.interactions = [...(message.interactions || []), interaction]; change();
            current = interaction;
          }
          if (!watcher.seen.has(interaction.id) && !active && visible()) { watcher.seen.add(interaction.id); show(watcher, current); }
        }
      } catch {} finally { polling = false; }
    }
    const timer = setInterval(() => void poll(), 500); void poll();
    const close = () => {
      clearInterval(timer); watchers.delete(watcher); signal.removeEventListener('abort', close);
      if (active?.watcher === watcher) { dialog.close(); active = null; }
      for (const item of message.interactions || []) if (item.status === 'pending') item.status = 'cancelled';
    };
    signal.addEventListener('abort', close, { once: true });
    return { close };
  }
  function merge(message, steps) { for (const step of steps || []) record(message, '', step); }
  window.AiTaskUI = { record, merge, render, watch };
})();
