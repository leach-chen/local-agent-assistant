(() => {
  'use strict';
  window.TextAnalysis = { init({ getActive, capture, retrieve, locate, jump, persist, notify }) {
    const byId = name => document.getElementById(`log-ai-${name}`);
    const running = new Map();
    let metadata = '使用已配置的智能体';
    let renderedTab = null;
    let messageTab = null;
    let messageContext = null;
    let messageJob = null;
    let knowledgeBases = [];
    let knowledgeKey = '';
    let knowledgeData = null;
    let renderedMessages = [];
    let refreshTimer;
    let limits = { characters: 8000, lines: 120, historyCharacters: 4000 };
    const preparing = new Set();
    let menuSelection = null;
    const selectionMenu = byId('selection-menu');
    const editorHost = document.getElementById('log-editor-host');
    const previewDetails = byId('preview').closest('details');
    const defaultQuestion = '请梳理这段日志的执行过程，分析异常原因，引用关键行号并给出下一步排查建议。';
    const newId = () => `text-ai-${globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2)}`;
    const state = tab => tab.ai ||= { open: false, sourceCollapsed: false, composerCollapsed: false, context: null, messages: [], attachments: [], question: '', contextLines: 10, chatId: newId(), status: '' };
    const save = tab => { if (!tab.closed) persist(tab); };
    function update() {
      clearTimeout(refreshTimer); refreshTimer = null;
      const tab = getActive();
      const data = tab ? state(tab) : null;
      const busy = tab && (running.has(tab) || preparing.has(tab));
      byId('toggle').disabled = !tab?.ready;
      byId('toggle').setAttribute('aria-expanded', String(Boolean(data?.open)));
      byId('results-inline').disabled = !tab?.ready || Boolean(busy);
      const hasMenuSelection = Boolean(menuSelection && menuSelection.tab === tab && menuSelection.revision === tab?.revision && menuSelection.from < menuSelection.to);
      byId('analyze-selection').disabled = !tab?.ready || !hasMenuSelection || Boolean(busy);
      byId('copy-selection').disabled = !tab?.ready || !hasMenuSelection;
      byId('cut-selection').disabled = !tab?.ready || !hasMenuSelection;
      byId('paste-selection').disabled = !tab?.ready || !tab.editor;
      for (const name of ['copy-path', 'reveal-file']) byId(name).disabled = !tab?.ready || Boolean(tab.isDraft && !tab.handle);
      if (menuSelection && (menuSelection.tab !== tab || menuSelection.revision !== tab?.revision)) hideSelectionMenu();
      byId('panel').hidden = !data?.open;
      if (!data?.open) {
        renderedTab = null; return;
      }
      if (renderedTab !== tab) {
        byId('question').value = data.question || '';
        byId('context').value = String(data.contextLines ?? 10);
        previewDetails.open = Boolean(data.previewOpen);
        renderedTab = tab;
        attachmentManager?.set(data.attachments, data.chatId);
      }
      byId('panel').classList.toggle('source-collapsed', Boolean(data.sourceCollapsed));
      byId('panel').classList.toggle('composer-collapsed', Boolean(data.composerCollapsed));
      byId('toggle-source').setAttribute('aria-expanded', String(!data.sourceCollapsed));
      byId('toggle-source').textContent = data.sourceCollapsed ? '展开日志信息' : '收起日志信息';
      byId('toggle-composer').setAttribute('aria-expanded', String(!data.composerCollapsed));
      byId('toggle-composer').textContent = data.composerCollapsed ? '展开输入区' : '收起输入区';
      byId('agent').textContent = data.agent || metadata;
      renderKnowledge(data, busy);
      byId('file').textContent = `关联日志：${tab.file.name}`;
      const context = data.context;
      const source = context?.kind === 'file' ? (context.limited ? '当前文件（抽样）' : '当前文件') : context?.kind === 'results' ? '搜索结果' : '选中文字';
      byId('scope').textContent = context ? `分析来源：${source} · 已加入 ${context.lines.length} 行（原文第 ${context.lines[0].line}–${context.lines.at(-1).line} 行）· ${context.lines.reduce((count, row) => count + row.text.length, 0).toLocaleString()} 字符` : `本会话已关联当前日志，共 ${(tab.editor?.lineCount || tab.meta?.lineCount || 1).toLocaleString()} 行。AI 根据问题按需检索，普通聊天不读取正文。`;
      const warning = context && (context.revision !== tab.revision ? (context.kind === 'file' ? '文件已修改，下次提问会读取最新日志。旧回复仍可按当前文件行号跳转，内容可能已有偏移。' : '文件已修改，当前问答仍基于之前的片段。请重新选取分析范围；旧引用仍可跳转，内容可能已有偏移。') : context.limited ? `片段超过单次分析范围，已截取最多 ${context.limits?.lines || 600} 行、${context.limits?.characters || 80000} 字符；截断的长行已标注，请先核对预览。` : '');
      byId('warning').textContent = warning || ''; byId('warning').hidden = !warning;
      byId('preview').textContent = context ? context.lines.map(row => `${row.line}\t${row.text}${row.truncated ? ' …〔本行已截断〕' : ''}`).join('\n') : '';
      byId('preview-actions').hidden = !context;
      byId('clear-context').disabled = Boolean(busy) || !context;
      for (const name of ['context', 'clear']) byId(name).disabled = Boolean(busy);
      byId('context').disabled = Boolean(busy) || !context || context.kind === 'file';
      byId('question').disabled = Boolean(busy);
      byId('send').disabled = Boolean(busy) || !tab?.ready || attachmentManager?.busy();
      attachmentManager?.setDisabled(Boolean(busy));
      byId('send').title = context ? '' : '按问题需要检索当前日志和关联知识库';
      byId('send').textContent = running.has(tab) ? '分析中…' : preparing.has(tab) ? '正在准备…' : data.messages?.some(turn => turn.role === 'assistant' && turn.text && !turn.error) ? '继续提问' : '开始分析';
      byId('stop').hidden = !running.has(tab);
      byId('status').textContent = data.status || '';
      renderMessages(tab);
    }
    function renderMessages(tab) {
      const data = state(tab); const list = byId('messages');
      const job = running.get(tab);
      if (messageTab === tab && messageContext === data.context && messageJob === job && renderedMessages.length === data.messages.length && renderedMessages.every((message, index) => message.role === data.messages[index].role && message.text === data.messages[index].text && message.error === data.messages[index].error && message.evidence === data.messages[index].evidence && message.savedExperience === data.messages[index].savedExperience && message.executionSteps === data.messages[index].executionSteps && message.uiRevision === data.messages[index].uiRevision)) return;
      messageTab = tab; messageContext = data.context; messageJob = job; renderedMessages = data.messages.map(message => ({ ...message }));
      const bottom = list.scrollHeight - list.clientHeight - list.scrollTop < 70;
      list.replaceChildren();
      if (!data.messages?.length) {
        const hint = document.createElement('p'); hint.className = 'text-ai-empty';
        hint.textContent = data.context ? '已准备分析内容。核对后点击“开始分析”，也可以先修改问题。' : '可以直接提问；需要分析日志时，AI 会按需检索当前文件和相关知识库。也可以选中文字后右键分析，或使用搜索结果区的分析按钮。';
        list.append(hint);
      }
      for (const message of data.messages || []) {
        if (!message.text && !message.error && !message.savedExperience && !message.executionSteps?.length && !message.interactions?.length) continue;
        const item = document.createElement('div'); item.className = `text-ai-message ${message.role}`;
        if (message.role === 'user' || !window.marked || !window.DOMPurify) item.textContent = message.text;
        else {
          const source = message.text.replace(/\]\(log-line:(\d+)\)/g, '](#text-ai-line-$1)').replace(/\]\(code-source:([\w-]+)\)/g, '](#text-ai-code-$1)');
          item.innerHTML = window.DOMPurify.sanitize(window.marked.parse(source), { FORBID_TAGS: ['img', 'video', 'audio', 'iframe', 'form', 'input', 'style'] });
          window.MarkdownMath?.render(item);
          for (const link of item.querySelectorAll('a')) {
            const match = /^#text-ai-line-(\d+)$/.exec(link.getAttribute('href') || '');
            if (match) {
              const line = Number(match[1]);
              const log = message.evidence?.logs?.find(source => source.lines.some(row => row.line === line)) || data.context;
              if (!log?.lines.some(row => row.line === line)) { link.replaceWith(document.createTextNode(link.textContent)); continue; }
              link.addEventListener('click', event => {
                event.preventDefault();
                jump(tab, line);
                if (tab.revision !== log.revision) { data.status = '文件已修改，已按当前文件行号定位，内容可能已有偏移。'; update(); }
              });
            } else if (/^#text-ai-code-/.test(link.getAttribute('href') || '')) {
              const id = link.getAttribute('href').slice('#text-ai-code-'.length);
              const sources = message.evidence?.code?.filter(source => source.sourceId === id);
              if (!sources?.length) { link.replaceWith(document.createTextNode(link.textContent)); continue; }
              link.addEventListener('click', event => { event.preventDefault();
                byId('evidence-title').textContent = sources[0].file;
                const rows = new Map(); for (const source of sources) for (const row of source.lines) rows.set(row.line, row.text);
                byId('evidence-content').textContent = [...rows].sort((a, b) => a[0] - b[0]).map(([line, text]) => `${line}\t${text}`).join('\n');
                byId('evidence-dialog').showModal();
              });
            } else if (link.getAttribute('href') !== '#experiences') { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
          }
        }
        if (message.error) { const error = document.createElement('p'); error.className = 'text-ai-message-error'; error.textContent = message.error; item.append(error); }
        window.AiPanelAttachments.renderMessage(item, message.attachments, message.attachmentChatId || data.chatId);
        if (message.savedExperience) { const link = document.createElement('a'); link.href = '#experiences'; link.textContent = `已保存到问题沉淀：${message.savedExperience.title}`; item.append(link); }
        window.AiTaskUI?.render(item, message, { running: job?.answer === message });
        list.append(item);
      }
      if (bottom) list.scrollTop = list.scrollHeight;
    }
    function progress(tab, job, phase, step) {
      const text = String(phase || '').trim().slice(0, 200); if (!text) return;
      job.phase = text;
      window.AiTaskUI?.record(job.answer, text, step);
      state(tab).status = text;
      if (tab === getActive()) { renderMessages(tab); byId('status').textContent = text; }
    }
    async function prepare(kind, sourceSelection) {
      const tab = getActive(); if (!tab?.ready || running.has(tab) || preparing.has(tab)) return;
      const data = state(tab); preparing.add(tab); data.open = true; data.status = '正在准备分析片段…'; update();
      try {
        await loadConfig();
        const selection = kind === 'selection' ? sourceSelection || data.sourceSelection : null;
        const context = await capture(tab, kind, Number(data.contextLines ?? 10), limits, selection);
        if (tab.closed) return;
        const previousChatId = data.chatId;
        data.context = context; data.messages = []; data.attachments = []; data.chatId = newId(); data.question = defaultQuestion;
        attachmentManager.set([], data.chatId); void window.AiPanelAttachments.clearChat(previousChatId).catch(() => {});
        data.previewOpen = true;
        data.sourceSelection = selection ? { from: selection.from, to: selection.to, revision: selection.revision } : null;
        data.status = '片段仅在点击分析后发送。';
        renderedTab = null; save(tab);
      } catch (error) { data.status = error.message; }
      finally { preparing.delete(tab); }
      if (tab === getActive()) update();
    }
    function historyFor(messages) {
      const history = []; let size = 0;
      for (const turn of messages.filter(message => !message.error && message.text).slice(-8).reverse()) {
        if (turn.text.length + size > limits.historyCharacters) break;
        history.unshift({ role: turn.role, text: turn.text }); size += turn.text.length;
      }
      return history;
    }
    async function send(event) {
      event.preventDefault();
      const tab = getActive(); if (!tab?.ready || running.has(tab) || preparing.has(tab)) return;
      const data = state(tab); const attachments = attachmentManager.get(); const question = byId('question').value.trim() || (attachments.length ? '请结合本次附件内容分析。' : '');
      if (!question) { data.status = '请输入问题后再发送。'; update(); byId('question').focus(); return; }
      if (data.context && data.context.kind !== 'file' && data.context.revision !== tab.revision) { data.status = '文件已修改，请重新选取分析范围或清空发送内容后再提问。'; update(); return; }
      if (data.context?.kind === 'file') data.context = null;
      const history = historyFor(data.messages);
      data.previewOpen = false; previewDetails.open = false;
      data.messages.push({ role: 'user', text: question, attachments, attachmentChatId: data.chatId, createdAt: new Date().toISOString() });
      const answer = { role: 'assistant', text: '', createdAt: new Date().toISOString() }; data.messages.push(answer);
      data.messages = data.messages.slice(-16);
      data.question = ''; data.attachments = []; attachmentManager.set([], data.chatId); byId('question').value = '';
      const job = { controller: new AbortController(), taskId: '', stopped: false, startedAt: Date.now(), phase: '', steps: [], answer }; running.set(tab, job);
      progress(tab, job, '正在准备问题…');
      update(); save(tab);
      let completed = false;
      try {
        await loadConfig();
        if (job.controller.signal.aborted || tab.closed) throw new DOMException('已停止', 'AbortError');
        if (data.context) data.context.name = tab.file.name.slice(0, 255);
        const document = { name: tab.file.name.slice(0, 255), revision: tab.revision, totalLines: tab.editor?.lineCount || tab.meta?.lineCount || 1 };
        progress(tab, job, '正在提交分析请求…');
        const response = await fetch('/api/text-analysis/chat', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
          body: JSON.stringify({ chatId: data.chatId, question, document, knowledgeBases: data.knowledgeBases ?? 'auto', context: data.context, history, attachmentIds: attachments.map(item => item.id) }), signal: job.controller.signal });
        if (!response.ok) { const error = await response.json(); throw new Error(error.error || `分析请求失败 (${response.status})`); }
        job.taskId = response.headers.get('x-assistant-task-id') || '';
        job.confirmations = window.AiTaskUI?.watch({ chatId: data.chatId, taskId: job.taskId, message: answer, signal: job.controller.signal,
          visible: () => tab === getActive() && data.open, change: () => { answer.uiRevision = (answer.uiRevision || 0) + 1; save(tab); if (tab === getActive()) update(); } });
        const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
        const consume = block => {
          const lines = block.split(/\r?\n/); const type = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
          const content = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!content) return;
          const payload = JSON.parse(content);
          if (type === 'start') { job.taskId = payload.taskId || job.taskId; data.agent = `${payload.agentLabel || payload.agent}${payload.model ? ` · ${payload.model}` : ' · CLI 默认模型'}`; progress(tab, job, '问题已发送，智能体正在处理…'); }
          if (type === 'tool-request') void respondToTool(tab, job, payload, document);
          if (type === 'evidence') {
            if (payload.kind === 'experience') { answer.savedExperience = payload; return; }
            if (payload.kind === 'experience-reference') { answer.experienceReferences = [...(answer.experienceReferences || []), payload]; return; }
            const previous = answer.evidence || { logs: [], code: [] };
            const key = payload.kind === 'log' ? 'logs' : 'code';
            answer.evidence = { ...previous, [key]: [...previous[key], payload].slice(-20) };
          }
          if (type === 'progress') progress(tab, job, /启动.*(?:codex|claude|tddc|opencode)/i.test(payload.text || '') ? '正在连接智能体…' : payload.text, payload.step);
          if (type === 'delta') { answer.text += payload.text || ''; if (job.phase !== '正在生成分析结果…') progress(tab, job, '正在生成分析结果…'); }
          if (type === 'done') { answer.text = payload.text || answer.text; window.AiTaskUI?.merge(answer, payload.executionTrace?.steps); answer.finishedAt = payload.finishedAt || Date.now(); completed = true; data.status = '分析完成，可继续提问。'; }
          if (type === 'error') throw new Error(payload.error || '分析失败');
          if (answer.text.length > 60000) { answer.text = answer.text.slice(0, 60000); throw new Error('回复超过显示上限，请缩小分析范围后重试。'); }
          if (!refreshTimer) refreshTimer = setTimeout(() => { refreshTimer = null; save(tab); if (tab === getActive()) update(); }, 90);
        };
        while (true) {
          const { value, done } = await reader.read(); buffer += decoder.decode(value, { stream: !done });
          const blocks = buffer.split(/\r?\n\r?\n/); buffer = blocks.pop(); for (const block of blocks) consume(block);
          if (done) { if (buffer.trim()) consume(buffer); break; }
        }
        if (!completed) throw new Error('分析连接提前结束，可以重新提问。');
      } catch (error) {
        answer.error = job.stopped || error.name === 'AbortError' ? '分析已停止' : error.message;
        data.status = answer.error;
        job.controller.abort();
      } finally {
        job.confirmations?.close(); answer.finishedAt ||= Date.now(); answer.traceOpen = false;
        running.delete(tab); save(tab); if (tab === getActive()) update();
      }
    }
    async function respondToTool(tab, job, request, document) {
      let result; let error;
      try {
        if (job.controller.signal.aborted || JSON.stringify(request.document) !== JSON.stringify(document)) throw new Error('分析版本已失效');
        if (!['log_overview', 'search_log', 'read_log'].includes(request.name)) throw new Error('未知日志读取操作');
        result = await retrieve(tab, request.name, request.arguments || {}, document, job.controller.signal);
      } catch (failure) { error = failure.message; }
      if (job.controller.signal.aborted) return;
      try {
        const response = await fetch(`/api/text-analysis/tasks/${encodeURIComponent(job.taskId)}/tool-result`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatId: state(tab).chatId, requestId: request.requestId, result, error }), signal: job.controller.signal });
        if (!response.ok) throw new Error('日志读取请求已失效');
      } catch (failure) { if (!job.controller.signal.aborted) { state(tab).status = failure.message; job.controller.abort(); } }
    }
    function renderKnowledge(data, busy) {
      const selection = data.knowledgeBases ?? 'auto';
      byId('knowledge-mode').textContent = selection === 'auto' ? `自动选择 · ${knowledgeBases.length ? `${knowledgeBases.length} 个可用` : '未配置'}` : `${selection.length ? `已选 ${selection.length} 个` : '不关联'}`;
      const key = JSON.stringify([selection, knowledgeBases, Boolean(busy)]);
      if (knowledgeKey === key && knowledgeData === data) return; knowledgeKey = key; knowledgeData = data;
      const host = byId('knowledge-options'); host.replaceChildren();
      const option = (type, value, text, checked, change) => {
        const label = document.createElement('label'); const input = document.createElement('input');
        input.type = type; input.name = type === 'radio' ? 'text-ai-knowledge-mode' : ''; input.value = value; input.checked = checked; input.disabled = Boolean(busy);
        input.addEventListener('change', change); label.append(input, document.createTextNode(text)); host.append(label);
      };
      const changeMode = mode => { data.knowledgeBases = mode; save(getActive()); update(); };
      option('radio', 'auto', '自动选择：按问题和知识库描述判断', selection === 'auto', () => changeMode('auto'));
      option('radio', 'manual', '手动选择（不勾选则不关联）', selection !== 'auto', () => changeMode([]));
      if (selection !== 'auto') for (const root of knowledgeBases) {
        option('checkbox', root.id, `${root.name}${root.description ? ` · ${root.description}` : ''}`, selection.includes(root.id), event => {
          data.knowledgeBases = event.target.checked ? [...selection, root.id] : selection.filter(id => id !== root.id); save(getActive()); update();
        });
        host.lastChild.title = root.path;
      }
    }
    async function stop(tab) {
      const job = running.get(tab); if (!job) return;
      job.stopped = true;
      progress(tab, job, '正在停止分析…');
      if (job.taskId) {
        void fetch(`/api/assistant/tasks/${encodeURIComponent(job.taskId)}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatId: state(tab).chatId }) }).catch(() => {});
      }
      job.controller.abort();
    }
    function hideSelectionMenu(restoreFocus = false) {
      const tab = menuSelection?.tab;
      selectionMenu.hidden = true; menuSelection = null;
      if (restoreFocus && tab === getActive()) tab.editor?.focus();
    }
    function showSelectionMenu(event) {
      event.preventDefault();
      const tab = getActive(); const range = tab?.editor?.view.state.selection.main;
      menuSelection = tab ? { tab, from: range?.from ?? 0, to: range?.to ?? 0, revision: tab.revision } : null;
      selectionMenu.hidden = false;
      const bounds = selectionMenu.getBoundingClientRect();
      const caret = event.clientX || event.clientY ? null : tab?.editor?.view.coordsAtPos(range?.head ?? 0);
      selectionMenu.style.left = `${Math.max(8, Math.min(event.clientX || caret?.left || 8, document.documentElement.clientWidth - bounds.width - 8))}px`;
      selectionMenu.style.top = `${Math.max(8, Math.min(event.clientY || caret?.bottom || 8, window.innerHeight - bounds.height - 8))}px`;
      const hasSelection = Boolean(tab?.ready && range && !range.empty);
      byId('copy-selection').disabled = !hasSelection;
      byId('cut-selection').disabled = !hasSelection;
      byId('paste-selection').disabled = !tab?.ready || !tab.editor;
      byId('analyze-selection').disabled = !hasSelection || running.has(tab) || preparing.has(tab);
      for (const name of ['copy-path', 'reveal-file']) byId(name).disabled = !tab?.ready || Boolean(tab.isDraft && !tab.handle);
      const focusTarget = selectionMenu.querySelector('button:not(:disabled)') || selectionMenu;
      focusTarget.focus({ preventScroll: true });
    }
    editorHost.addEventListener('contextmenu', showSelectionMenu);
    editorHost.addEventListener('keydown', event => {
      if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) {
        showSelectionMenu(event);
      }
    });
    byId('analyze-selection').addEventListener('click', () => {
      const selection = menuSelection; hideSelectionMenu();
      if (selection?.tab === getActive() && selection.from < selection.to) void prepare('selection', selection);
    });
    const clipboardNotice = (message, error = false) => { notify?.(message, error); };
    const attachmentManager = window.AiPanelAttachments.create({ input: byId('question'), fileInput: byId('file-input'), button: byId('attach'), list: byId('attachments'), form: byId('form'), getChatId: () => state(getActive()).chatId,
      onChange(items, uploading) { const tab = getActive(); if (!tab) return; state(tab).attachments = items; save(tab); byId('send').disabled = Boolean(running.has(tab) || preparing.has(tab)) || uploading || !tab.ready; },
      onStatus(message) { const tab = getActive(); if (tab) { state(tab).status = message; update(); save(tab); } }, disabled: () => { const tab = getActive(); return !tab?.ready || Boolean(running.has(tab) || preparing.has(tab)); } });
    window.AiPanelResizer.attach({ panel: byId('panel'), handle: byId('resizer'), storageKey: 'ai-panel-width:logs', minWidth: 340, maxWidth: 820, defaultWidth: () => Math.max(340, Math.min(470, window.innerWidth * 0.31)) });
    const validClipboardSelection = selection => selection && !selection.tab.closed && selection.tab === getActive() && selection.tab.revision === selection.revision;
    async function writeSelection(cut = false) {
      const selection = menuSelection; hideSelectionMenu(true);
      if (!validClipboardSelection(selection) || selection.from === selection.to) return;
      try {
        const view = selection.tab.editor.view;
        await navigator.clipboard.writeText(view.state.sliceDoc(selection.from, selection.to));
        if (cut) {
          if (!validClipboardSelection(selection)) { clipboardNotice('内容已变化，未执行剪切，请重新选中文字后重试。', true); return; }
          view.dispatch({ changes: { from: selection.from, to: selection.to, insert: '' }, selection: { anchor: selection.from }, scrollIntoView: true, userEvent: 'delete.cut' });
          view.focus();
        }
        clipboardNotice(cut ? '已剪切选中文字，可按 Ctrl / ⌘ + Z 撤销。' : '已复制选中文字。');
      } catch { clipboardNotice(cut ? '无法写入剪贴板，未删除文字。请在编辑区按 Ctrl / ⌘ + X 剪切。' : '复制失败，请在编辑区按 Ctrl / ⌘ + C 复制。', true); }
    }
    byId('cut-selection').addEventListener('click', () => void writeSelection(true));
    byId('copy-selection').addEventListener('click', () => void writeSelection());
    for (const [name, reveal] of [['copy-path', false], ['reveal-file', true]]) byId(name).addEventListener('click', async () => {
      const tab = menuSelection?.tab; hideSelectionMenu(true); if (!tab) return;
      try {
        const location = await locate(tab, reveal); if (!location) return;
        if (!reveal) await navigator.clipboard.writeText(location.path);
        clipboardNotice(reveal ? '已在系统文件管理器中显示。' : '已复制文件绝对路径。');
      } catch (error) { clipboardNotice(error.message, true); }
    });
    byId('paste-selection').addEventListener('click', async () => {
      const selection = menuSelection; hideSelectionMenu(true);
      if (!validClipboardSelection(selection)) return;
      try {
        const text = await navigator.clipboard.readText();
        if (!validClipboardSelection(selection)) { clipboardNotice('内容已变化，未执行粘贴，请重新定位后重试。', true); return; }
        if (!text) { clipboardNotice('剪贴板中没有文本内容。'); return; }
        const view = selection.tab.editor.view; const insert = view.state.toText(text);
        view.dispatch({ changes: { from: selection.from, to: selection.to, insert }, selection: { anchor: selection.from + insert.length }, scrollIntoView: true, userEvent: 'input.paste' });
        view.focus(); clipboardNotice('已粘贴文本，可按 Ctrl / ⌘ + Z 撤销。');
      } catch { clipboardNotice('无法读取剪贴板，请在编辑区按 Ctrl / ⌘ + V 粘贴，或允许浏览器访问剪贴板。', true); }
    });
    selectionMenu.addEventListener('keydown', event => {
      if (event.key === 'Escape' || event.key === 'Tab') { hideSelectionMenu(true); if (event.key === 'Escape') event.preventDefault(); }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault(); const items = [...selectionMenu.querySelectorAll('button:not(:disabled)')];
        const index = items.indexOf(document.activeElement); items[(index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
      }
    });
    selectionMenu.addEventListener('contextmenu', event => event.preventDefault());
    document.addEventListener('pointerdown', event => { if (!selectionMenu.contains(event.target)) hideSelectionMenu(); });
    document.addEventListener('scroll', () => hideSelectionMenu(), true);
    window.addEventListener('resize', () => hideSelectionMenu());
    window.addEventListener('hashchange', () => hideSelectionMenu());
    byId('results-inline').addEventListener('click', () => void prepare('results'));
    byId('toggle').addEventListener('click', () => { const tab = getActive(); if (tab) { state(tab).open = !state(tab).open; update(); save(tab); } });
    byId('close').addEventListener('click', () => { const tab = getActive(); if (tab) { state(tab).open = false; update(); save(tab); } });
    byId('toggle-source').addEventListener('click', () => { const tab = getActive(); if (tab) { state(tab).sourceCollapsed = !state(tab).sourceCollapsed; update(); save(tab); } });
    byId('toggle-composer').addEventListener('click', () => { const tab = getActive(); if (tab) { state(tab).composerCollapsed = !state(tab).composerCollapsed; update(); save(tab); } });
    byId('context').addEventListener('change', () => { const tab = getActive(); if (!tab) return; const data = state(tab); data.contextLines = Number(byId('context').value); if (data.context) void prepare(data.context.kind); });
    byId('question').addEventListener('input', () => { const tab = getActive(); if (tab) { state(tab).question = byId('question').value; save(tab); } });
    byId('question').addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); byId('form').requestSubmit(); }
    });
    byId('evidence-close').addEventListener('click', () => byId('evidence-dialog').close());
    function clearContext(data) {
      data.context = null; data.sourceSelection = null; data.previewOpen = false;
      previewDetails.open = false;
    }
    byId('clear-context').addEventListener('click', () => {
      const tab = getActive(); if (!tab || running.has(tab) || preparing.has(tab)) return;
      const data = state(tab); clearContext(data);
      data.status = '本次发送内容已清空，历史问答已保留。下次提问按需检索当前日志。';
      save(tab); update();
    });
    byId('clear').addEventListener('click', () => {
      const tab = getActive(); if (!tab || running.has(tab) || preparing.has(tab)) return;
      const data = state(tab); const oldChatId = data.chatId; data.messages = []; data.attachments = []; data.question = ''; data.chatId = newId(); attachmentManager.set([], data.chatId); void window.AiPanelAttachments.clearChat(oldChatId).catch(() => {});
      clearContext(data);
      byId('question').value = '';
      data.status = '问答和本次发送内容已清空。下次提问按需检索当前日志。';
      save(tab); update();
    });
    byId('form').addEventListener('submit', event => void send(event));
    previewDetails.addEventListener('toggle', () => {
      const tab = getActive(); if (!tab || renderedTab !== tab) return;
      const data = state(tab);
      if (data.previewOpen !== previewDetails.open) { data.previewOpen = previewDetails.open; save(tab); }
    });
    byId('stop').addEventListener('click', () => { if (getActive()) void stop(getActive()); });
    async function loadConfig() {
      try {
        const response = await fetch('/api/text-analysis/config');
        if (!response.ok) return;
        const config = await response.json();
        metadata = `${config.agentLabel || config.agent}${config.model ? ` · ${config.model}` : ' · CLI 默认模型'}`;
        if (config.limits) limits = config.limits;
        knowledgeBases = config.knowledgeBases || [];
      } catch {}
    }
    void loadConfig().then(update);
    update();
    return { update, stop, showFileMenu(event) { showSelectionMenu(event); }, snapshot(tab) {
      if (!tab.ai) return null;
      const data = tab.ai;
      return { ...data, messages: data.messages.slice(-12).map(turn => ({ ...turn, text: turn.text.slice(0, 60000) })), status: running.has(tab) ? '上次分析未完成，可重新提问。' : data.status };
    } };
  } };
})();
