(() => {
  'use strict';
  const editor = window.MarkdownEditor;
  if (!editor) return;
  const byId = name => document.getElementById(`markdown-ai-${name}`);
  const states = new Map(); let open = false, activeId = '', job = null, metadata = '使用已配置的智能体';
  const newId = () => `md-ai-${crypto.randomUUID()}`;
  function state(id) {
    if (!states.has(id)) {
      let saved; try { saved = JSON.parse(localStorage.getItem(`markdown-ai:${id}`) || 'null'); } catch {}
      states.set(id, { messages: Array.isArray(saved?.messages) ? saved.messages.slice(-24) : [], chatId: /^md-ai-[\w-]{8,80}$/.test(saved?.chatId || '') ? saved.chatId : newId(), draft: typeof saved?.draft === 'string' ? saved.draft : '', status: '', undo: null });
    }
    return states.get(id);
  }
  function save(id) {
    if (!id) return;
    const data = state(id);
    try { localStorage.setItem(`markdown-ai:${id}`, JSON.stringify({ chatId: data.chatId, draft: data.draft, messages: data.messages.slice(-24).map(message => ({ ...message, text: String(message.text || '').slice(0, 12000) })) })); }
    catch { data.status = '浏览器存储空间不足，本次对话暂未保存；文档内容不受影响。'; }
  }
  function same(document, snapshot) { return document?.id === snapshot?.id && document.title === snapshot.title && document.content === snapshot.content; }
  function render() {
    const document = editor.current(); const id = document.id;
    if (activeId !== id) {
      if (job && job.documentId !== id) stop();
      activeId = id; byId('question').value = id ? state(id).draft : '';
    }
    byId('panel').hidden = !open; byId('toggle').setAttribute('aria-expanded', String(open));
    if (!open) return;
    byId('agent').textContent = metadata; byId('document').textContent = `关联文档：${document.title}`;
    byId('selection').hidden = !document.selection;
    byId('selection').textContent = document.selection ? `已选中 ${document.selection.end - document.selection.start} 个字符，可要求润色或改写此段。` : '';
    const data = id ? state(id) : null; const busy = Boolean(job);
    byId('send').disabled = !id || busy; byId('clear').disabled = !id || busy;
    byId('stop').hidden = !busy; byId('undo').disabled = !data?.undo || busy || !same(document, data.undo.after);
    byId('status').textContent = data?.status || '';
    const host = byId('messages'); const nearBottom = host.scrollHeight - host.scrollTop - host.clientHeight < 80;
    host.replaceChildren();
    if (!data?.messages.length) {
      const empty = window.document.createElement('p'); empty.className = 'markdown-ai-empty';
      empty.textContent = '可以先讨论思路，再让 AI 写入文档；也可以直接说“生成一份方案并写入当前文档”。'; host.append(empty);
    }
    for (const message of data?.messages || []) {
      const bubble = window.document.createElement('div'); bubble.className = `markdown-ai-message ${message.role}`;
      if (message.role === 'assistant') bubble.innerHTML = DOMPurify.sanitize(marked.parse(message.text || '', { gfm: true }));
      else bubble.textContent = message.text;
      for (const link of bubble.querySelectorAll('a')) { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
      if (message.error) { const error = window.document.createElement('p'); error.className = 'error-text'; error.textContent = message.error; bubble.append(error); }
      if (job?.answer === message) {
        const progress = window.document.createElement('div'); progress.className = 'markdown-ai-progress'; progress.setAttribute('role', 'status');
        const elapsed = Math.floor((Date.now() - job.startedAt) / 1000);
        progress.textContent = `${job.phase || '正在创作…'} · ${elapsed < 60 ? `${elapsed} 秒` : `${Math.floor(elapsed / 60)} 分钟`}`; bubble.append(progress);
      }
      host.append(bubble);
    }
    if (nearBottom || busy) host.scrollTop = host.scrollHeight;
  }
  let paintTimer;
  function repaint() { if (!paintTimer) paintTimer = setTimeout(() => { paintTimer = null; render(); }, 90); }
  async function json(url, body) {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const payload = await response.json(); if (!response.ok) throw new Error(payload.error || '请求失败'); return payload;
  }
  function stop() {
    if (!job) return;
    job.stopped = true; job.controller.abort();
    if (job.taskId) void json(`/api/assistant/tasks/${encodeURIComponent(job.taskId)}/stop`, { chatId: job.chatId }).catch(() => {});
  }
  async function applyRequest(currentJob, payload) {
    const before = { ...payload.before, id: payload.documentId }; let locked = false;
    try {
      if (currentJob.controller.signal.aborted || currentJob !== job || !same(editor.current(), before)) throw new Error('文档已切换或被手动修改，本次 AI 内容未覆盖，请重新发送要求');
      editor.lock(true); locked = true;
      await editor.prepare();
      if (currentJob.controller.signal.aborted || currentJob !== job || !same(editor.current(), before)) throw new Error('文档已修改，本次 AI 内容未覆盖');
      const result = await json(`/api/markdown-ai/tasks/${encodeURIComponent(currentJob.taskId)}/tool-result`, { chatId: currentJob.chatId, requestId: payload.requestId, approved: true });
      if (same(editor.current(), before)) {
        const data = state(currentJob.documentId);
        const undoBefore = currentJob.undoBefore ||= before;
        data.undo = { before: undoBefore, after: { id: result.document.id, title: result.document.title, content: result.document.content } };
        editor.apply(result.document); data.status = 'AI 内容已写入并保存，可继续交流或撤销本轮修改。'; render();
      } else throw new Error('文档已切换，AI 已完成的内容保存在原文档中。');
      await json(`/api/markdown-ai/tasks/${encodeURIComponent(currentJob.taskId)}/tool-result`, { chatId: currentJob.chatId, requestId: payload.requestId, applied: true });
    } catch (error) {
      state(currentJob.documentId).status = error.message; repaint();
      if (!currentJob.controller.signal.aborted) void json(`/api/markdown-ai/tasks/${encodeURIComponent(currentJob.taskId)}/tool-result`, { chatId: currentJob.chatId, requestId: payload.requestId, approved: false, error: error.message }).catch(() => {});
    } finally { if (locked) editor.lock(false); }
  }
  function history(messages) {
    const turns = []; let size = 0;
    for (const message of messages.filter(message => !message.error && message.text).slice(-10).reverse()) {
      if (size + message.text.length > 4000) break;
      turns.unshift({ role: message.role, text: message.text }); size += message.text.length;
    }
    return turns;
  }
  async function send(event) {
    event.preventDefault(); if (job) return;
    const question = byId('question').value.trim(); if (!question) { byId('question').focus(); return; }
    let document;
    try { document = await editor.prepare(); }
    catch (error) { byId('status').textContent = error.message; return; }
    if (job) return;
    if (document.selection && document.selection.end - document.selection.start > 9000) { byId('status').textContent = '选中段落超过 9000 个字符，请缩小范围后发送。'; return; }
    const data = state(document.id); const previous = history(data.messages);
    data.messages.push({ role: 'user', text: question }); const answer = { role: 'assistant', text: '' }; data.messages.push(answer); data.messages = data.messages.slice(-24);
    data.draft = ''; data.status = ''; byId('question').value = '';
    const currentJob = { documentId: document.id, chatId: data.chatId, answer, controller: new AbortController(), taskId: '', startedAt: Date.now(), phase: '正在连接智能体…' }; job = currentJob;
    const timer = setInterval(render, 1000); render(); save(document.id); let completed = false;
    try {
      const response = await fetch('/api/markdown-ai/chat', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({ documentId: document.id, chatId: data.chatId, question, history: previous, selection: document.selection }), signal: currentJob.controller.signal });
      if (!response.ok) { const payload = await response.json(); throw new Error(payload.error || '创作请求失败'); }
      currentJob.taskId = response.headers.get('x-assistant-task-id') || '';
      const consume = block => {
        const lines = block.split(/\r?\n/); const type = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
        const source = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n'); if (!source) return;
        const payload = JSON.parse(source);
        if (type === 'start') { currentJob.taskId = payload.taskId; metadata = `${payload.agentLabel || payload.agent}${payload.model ? ` · ${payload.model}` : ' · CLI 默认模型'}`; }
        if (type === 'progress') currentJob.phase = /启动.*(?:codex|claude|tddc|opencode)/i.test(payload.text || '') ? '正在连接智能体…' : payload.text;
        if (type === 'write-request') void applyRequest(currentJob, payload);
        if (type === 'delta') { answer.text += payload.text || ''; currentJob.phase = '正在回复…'; }
        if (type === 'done') { answer.text = payload.text || answer.text; completed = true; data.status = currentJob.undoBefore ? '本轮修改已保存，可继续交流。' : '可以继续补充创作要求。'; }
        if (type === 'error') throw new Error(payload.error || '创作失败');
        if (answer.text.length > 60000) throw new Error('回复过长，请分步交流创作');
        repaint();
      };
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
      while (true) { const { value, done } = await reader.read(); buffer += decoder.decode(value, { stream: !done }); const blocks = buffer.split(/\r?\n\r?\n/); buffer = blocks.pop(); for (const block of blocks) consume(block); if (done) { if (buffer.trim()) consume(buffer); break; } }
      if (!completed) throw new Error('连接提前结束，请重试');
    } catch (error) { answer.error = currentJob.stopped || error.name === 'AbortError' ? '创作已停止，已完成的修改会保留。' : error.message; data.status = answer.error; currentJob.controller.abort(); }
    finally { clearInterval(timer); if (job === currentJob) job = null; save(document.id); render(); }
  }
  window.MarkdownAI = { beforeSwitch: stop };
  window.addEventListener('markdown-document-change', render);
  window.addEventListener('pagehide', stop);
  byId('toggle').addEventListener('click', async () => {
    if (open) { open = false; render(); return; }
    try { await editor.prepare(); open = true; render(); byId('question').focus();
      const response = await fetch('/api/markdown-ai/config'); if (response.ok) { const config = await response.json(); metadata = `${config.agentLabel || config.agent}${config.model ? ` · ${config.model}` : ' · CLI 默认模型'}`; render(); }
    } catch (error) { byId('toggle').title = error.message; }
  });
  byId('close').addEventListener('click', () => { open = false; render(); });
  byId('stop').addEventListener('click', stop);
  byId('form').addEventListener('submit', send);
  byId('question').addEventListener('input', () => { const id = editor.current().id; if (id) { state(id).draft = byId('question').value; save(id); } });
  byId('question').addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); byId('form').requestSubmit(); } });
  byId('clear').addEventListener('click', () => { const id = editor.current().id; if (!id || job) return; const data = state(id); data.messages = []; data.chatId = newId(); data.draft = ''; data.status = '对话已清空，文档内容已保留。'; byId('question').value = ''; save(id); render(); });
  byId('undo').addEventListener('click', async () => {
    const document = editor.current(); const data = state(document.id); if (job || !data.undo || !same(document, data.undo.after)) return;
    try { if (!(await editor.restore(data.undo.before))) throw new Error('撤销保存失败'); data.undo = null; data.status = '已撤销本轮 AI 修改并保存。'; }
    catch (error) { data.status = error.message; } render();
  });
  for (const button of window.document.querySelectorAll('[data-writing-prompt]')) button.addEventListener('click', () => { byId('question').value = button.dataset.writingPrompt; byId('question').dispatchEvent(new Event('input')); byId('question').focus(); });
})();
