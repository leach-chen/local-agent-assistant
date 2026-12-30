(() => {
  'use strict';
  const editor = window.MarkdownEditor;
  if (!editor) return;
  const byId = name => document.getElementById(`markdown-ai-${name}`);
  const states = new Map(); let open = false, activeId = '', job = null, metadata = '使用已配置的智能体';
  const deletedDocuments = new Set();
  const newId = () => `md-ai-${crypto.randomUUID()}`;
  function state(id) {
    if (!states.has(id)) {
      let saved; try { saved = JSON.parse(localStorage.getItem(`markdown-ai:${id}`) || 'null'); } catch {}
      states.set(id, { messages: Array.isArray(saved?.messages) ? saved.messages.slice(-24) : [], attachments: Array.isArray(saved?.attachments) ? saved.attachments.slice(0, 5) : [], chatId: /^md-ai-[\w-]{8,80}$/.test(saved?.chatId || '') ? saved.chatId : newId(), draft: typeof saved?.draft === 'string' ? saved.draft : '', status: '', undo: null });
    }
    return states.get(id);
  }
  function save(id) {
    if (!id || deletedDocuments.has(id)) return;
    const data = state(id);
    try { localStorage.setItem(`markdown-ai:${id}`, JSON.stringify({ chatId: data.chatId, draft: data.draft, attachments: data.attachments, messages: data.messages.slice(-24).map(message => ({ ...message, text: String(message.text || '').slice(0, 12000) })) })); }
    catch { data.status = '浏览器存储空间不足，本次对话暂未保存；文档内容不受影响。'; }
  }
  function same(document, snapshot) { return document?.id === snapshot?.id && document.title === snapshot.title && document.content === snapshot.content; }
  function render() {
    const document = editor.current(); const id = document.id;
    if (activeId !== id) {
      if (job && job.documentId !== id) stop();
      activeId = id; byId('question').value = id ? state(id).draft : '';
      if (id && attachmentManager) attachmentManager.set(state(id).attachments, state(id).chatId);
    }
    byId('panel').hidden = !open; byId('toggle').setAttribute('aria-expanded', String(open));
    if (!open) return;
    byId('agent').textContent = metadata; byId('document').textContent = `关联文档：${document.title}`;
    byId('selection').hidden = !document.selection;
    byId('selection').textContent = document.selection ? `已选中 ${document.selection.end - document.selection.start} 个字符，可要求润色或改写此段。` : '';
    const data = id ? state(id) : null; const busy = Boolean(job);
    byId('send').disabled = !id || busy || attachmentManager?.busy(); byId('clear').disabled = !id || busy || attachmentManager?.busy();
    attachmentManager?.setDisabled(busy);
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
      if (message.role === 'assistant') window.MarkdownMath?.render(bubble);
      window.AiPanelAttachments.renderMessage(bubble, message.attachments, message.attachmentChatId || data.chatId);
      for (const link of bubble.querySelectorAll('a')) { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
      if (message.error) { const error = window.document.createElement('p'); error.className = 'error-text'; error.textContent = message.error; bubble.append(error); }
      window.AiTaskUI?.render(bubble, message, { running: job?.answer === message });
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
    const attachments = attachmentManager.get();
    const question = byId('question').value.trim() || (attachments.length ? '请结合本次附件内容进行创作。' : ''); if (!question) { byId('question').focus(); return; }
    let document;
    try { document = await editor.prepare(); }
    catch (error) { byId('status').textContent = error.message; return; }
    if (job) return;
    if (document.selection && document.selection.end - document.selection.start > 9000) { byId('status').textContent = '选中段落超过 9000 个字符，请缩小范围后发送。'; return; }
    const data = state(document.id); const previous = history(data.messages);
    data.messages.push({ role: 'user', text: question, attachments, attachmentChatId: data.chatId, createdAt: new Date().toISOString() }); const answer = { role: 'assistant', text: '', createdAt: new Date().toISOString() }; data.messages.push(answer); data.messages = data.messages.slice(-24);
    data.attachments = []; attachmentManager.set([], data.chatId);
    data.draft = ''; data.status = ''; byId('question').value = '';
    const currentJob = { documentId: document.id, chatId: data.chatId, answer, controller: new AbortController(), taskId: '', startedAt: Date.now(), phase: '正在提交创作请求…' }; job = currentJob;
    window.AiTaskUI?.record(answer, '正在提交创作请求…');
    render(); save(document.id); let completed = false;
    try {
      const response = await fetch('/api/markdown-ai/chat', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({ documentId: document.id, chatId: data.chatId, question, history: previous, selection: document.selection, attachmentIds: attachments.map(item => item.id) }), signal: currentJob.controller.signal });
      if (!response.ok) { const payload = await response.json(); throw new Error(payload.error || '创作请求失败'); }
      currentJob.taskId = response.headers.get('x-assistant-task-id') || '';
      currentJob.confirmations = window.AiTaskUI?.watch({ chatId: currentJob.chatId, taskId: currentJob.taskId, message: answer, signal: currentJob.controller.signal,
        visible: () => open && editor.current().id === currentJob.documentId, change: () => { save(currentJob.documentId); repaint(); } });
      const consume = block => {
        const lines = block.split(/\r?\n/); const type = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
        const source = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n'); if (!source) return;
        const payload = JSON.parse(source);
        if (type === 'start') { currentJob.taskId = payload.taskId; metadata = `${payload.agentLabel || payload.agent}${payload.model ? ` · ${payload.model}` : ' · CLI 默认模型'}`; }
        if (type === 'progress') { currentJob.phase = payload.text; window.AiTaskUI?.record(answer, payload.text, payload.step); }
        if (type === 'write-request') void applyRequest(currentJob, payload);
        if (type === 'delta') { answer.text += payload.text || ''; currentJob.phase = '正在回复…'; }
        if (type === 'done') { answer.text = payload.text || answer.text; window.AiTaskUI?.merge(answer, payload.executionTrace?.steps); answer.finishedAt = payload.finishedAt || Date.now(); completed = true; data.status = currentJob.undoBefore ? '本轮修改已保存，可继续交流。' : '本轮未写入文档，可继续交流或补充创作要求。'; }
        if (type === 'error') throw new Error(payload.error || '创作失败');
        if (answer.text.length > 60000) throw new Error('回复过长，请分步交流创作');
        repaint();
      };
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
      while (true) { const { value, done } = await reader.read(); buffer += decoder.decode(value, { stream: !done }); const blocks = buffer.split(/\r?\n\r?\n/); buffer = blocks.pop(); for (const block of blocks) consume(block); if (done) { if (buffer.trim()) consume(buffer); break; } }
      if (!completed) throw new Error('连接提前结束，请重试');
    } catch (error) { answer.error = currentJob.stopped || error.name === 'AbortError' ? '创作已停止，已完成的修改会保留。' : error.message; data.status = answer.error; currentJob.controller.abort(); }
    finally { currentJob.confirmations?.close(); answer.finishedAt ||= Date.now(); answer.traceOpen = false; if (job === currentJob) job = null; save(document.id); render(); }
  }
  const attachmentManager = window.AiPanelAttachments.create({ input: byId('question'), fileInput: byId('file-input'), button: byId('attach'), list: byId('attachments'), form: byId('form'), getChatId: () => state(editor.current().id).chatId,
    onChange(items, uploading) { const id = editor.current().id; if (!id) return; state(id).attachments = items; save(id); byId('send').disabled = Boolean(job) || uploading; },
    onStatus(message) { const id = editor.current().id; if (id) { state(id).status = message; render(); } }, disabled: () => Boolean(job) });
  window.AiPanelResizer.attach({ panel: byId('panel'), handle: byId('resizer'), storageKey: 'ai-panel-width:markdown', minWidth: 310, maxWidth: 820, defaultWidth: () => Math.max(310, Math.min(400, window.innerWidth * 0.27)) });
  function removeDocument(id) {
    deletedDocuments.add(id);
    if (job?.documentId === id) stop();
    const data = states.get(id); if (data) void window.AiPanelAttachments.clearChat(data.chatId).catch(() => {});
    states.delete(id);
    try { localStorage.removeItem(`markdown-ai:${id}`); } catch {}
  }
  window.MarkdownAI = { beforeSwitch: stop, removeDocument };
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
  byId('clear').addEventListener('click', () => { const id = editor.current().id; if (!id || job) return; const data = state(id); const oldChatId = data.chatId; data.messages = []; data.attachments = []; data.chatId = newId(); data.draft = ''; data.status = '对话已清空，文档内容已保留。'; byId('question').value = ''; attachmentManager.set([], data.chatId); void window.AiPanelAttachments.clearChat(oldChatId).catch(() => {}); save(id); render(); });
  byId('undo').addEventListener('click', async () => {
    const document = editor.current(); const data = state(document.id); if (job || !data.undo || !same(document, data.undo.after)) return;
    try { if (!(await editor.restore(data.undo.before))) throw new Error('撤销保存失败'); data.undo = null; data.status = '已撤销本轮 AI 修改并保存。'; }
    catch (error) { data.status = error.message; } render();
  });
  for (const button of window.document.querySelectorAll('[data-writing-prompt]')) button.addEventListener('click', () => { byId('question').value = button.dataset.writingPrompt; byId('question').dispatchEvent(new Event('input')); byId('question').focus(); });
})();
