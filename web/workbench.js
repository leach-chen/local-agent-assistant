(() => {
  'use strict';
  if (window.embeddedTool) return;
  const get = (id) => document.getElementById(id),
    input = get('assistant-input');
  const project = () => assistantProjectById(activeAssistantChat().projectId);
  const api = (action, params = {}) =>
    request('/api/workbench', {
      method: 'POST',
      body: JSON.stringify({ action, projectId: activeAssistantChat().projectId, ...params }),
    });
  const node = (tag, text, cls) => {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  };
  const warn = (e) => {
    get('assistant-status').textContent = e.message || e;
  };
  function button(label, fn, cls) {
    const b = node('button', label, cls);
    b.type = 'button';
    b.onclick = () => Promise.resolve().then(fn).catch(warn);
    return b;
  }
  const drawer = get('assistant-tool-drawer');
  const contextTools = [
    'network',
    'terminal',
    'file-browser',
    'android-logcat',
    'android-mirroring',
    'markdown',
    'json',
    'logs',
    'qrcode',
  ];
  const bar = button('引用到对话', () => fromPane(assistantTools.current()), 'wb-share');
  drawer.querySelector('.assistant-tool-drawer-actions').prepend(bar);
  function bindPane(pane) {
    if (!contextTools.includes(pane.tool)) return;
    const b = button('@', () => fromPane(pane), 'wb-share');
    b.title = '选中内容或当前工具内容加入对话';
    pane.pin.before(b);
  }
  const selected = (pane) => {
    bar.hidden = !contextTools.includes(pane.tool);
  };
  let owner, projectKey;
  function remember() {
    if (projectKey && projectKey !== 'workbench-layout:none')
      try {
        localStorage.setItem(projectKey, JSON.stringify(assistantTools.snapshot()));
      } catch {}
  }
  function activate(chat) {
    if (!assistantHistory?.ready || (chat.projectId && !assistantProjectsLoaded && !project())) return;
    const key = 'workbench-layout:' + (chat.projectId || 'none');
    if (owner !== chat.id) dialog.close();
    owner = chat.id;
    if (key === projectKey) return;
    remember();
    projectKey = key;
    let state;
    try {
      state = JSON.parse(localStorage.getItem(key));
    } catch {}
    if (!state && !assistantTools.current()) return;
    assistantTools.loadWorkspace(state);
  }
  window.addEventListener('pagehide', remember);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) remember();
  });
  new MutationObserver(remember).observe(drawer, {
    attributes: true,
    subtree: true,
    attributeFilter: ['data-slot', 'hidden', 'aria-pressed', 'data-direction', 'style', 'data-tool'],
  });
  function insert(text) {
    if (!text) return;
    if (input.value.length + text.length > 8000) throw Error('草稿过长，请先整理输入内容');
    input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  }
  async function attach(label, content, prompt = '', chatId = owner) {
    if (owner !== chatId) throw Error('会话已切换，请重新选择引用');
    if (!content) throw Error('没有可引用的内容');
    if (window.assistantPlans?.running(owner)) throw Error('计划运行期间请先暂停再添加引用');
    const safe = label.replace(/[\\/:*?"<>|]/g, '-').slice(-100);
    const file =
      typeof content === 'string'
        ? new File([content], safe + (/\.(md|txt|json)$/i.test(safe) ? '' : '.txt'), { type: 'text/plain' })
        : content;
    if (dialog.open) dialog.close();
    if (!drawer.hidden) assistantTools.close();
    const count = assistantPendingAttachments.length;
    await uploadAssistantFiles([file]);
    if (owner === chatId && assistantPendingAttachments.length > count) {
      if (prompt) insert((input.value ? '\n' : '') + prompt);
      input.focus();
      warn('已加入输入框，请核对后发送');
    }
  }
  async function fromPane(pane) {
    const { tool, frame } = pane,
      doc = frame.contentDocument,
      w = frame.contentWindow,
      chatId = owner;
    if (!doc) throw Error('工具还没有就绪');
    const val = (id) => doc.getElementById(id)?.value || '';
    const field = doc.activeElement;
    let text = String(w.getSelection() || '');
    if (field?.selectionStart != null && field.selectionEnd > field.selectionStart)
      text = field.value.slice(field.selectionStart, field.selectionEnd);
    if (!text)
      switch (tool) {
        case 'network':
          text = [
            val('network-method') + ' ' + val('network-url'),
            val('network-body'),
            doc.getElementById('network-response-status').textContent,
            doc.getElementById('network-response-body').textContent,
          ].join('\n');
          break;
        case 'terminal':
          text = w.workbenchTerminalText?.();
          break;
        case 'file-browser':
          text = doc.querySelector('.file-browser-editor')?.value;
          break;
        case 'markdown':
          text = val('markdown-input');
          break;
        case 'json':
          text = val('json-input');
          break;
        case 'logs':
          text = w.workbenchText?.();
          break;
        case 'android-logcat':
          text = doc.getElementById('android-logcat-output').innerText;
          break;
        case 'qrcode':
          text = doc.querySelector('.qr-content')?.value;
          break;
        case 'android-mirroring': {
          const canvas = doc.getElementById('android-mirroring-screen');
          if (canvas.hidden || !canvas.width) throw Error('请先开始投屏');
          const blob = await new Promise((resolve) => canvas.toBlob(resolve));
          if (!blob) throw Error('无法截取当前画面');
          return attach('手机截图', new File([blob], '手机截图.png', { type: 'image/png' }), '', chatId);
        }
      }
    await attach(frame.title, text, '', chatId);
  }
  const dialog = node('dialog', null, 'wb-context'),
    header = node('header'),
    list = node('div', null, 'wb-list');
  const query = node('input'),
    tip = node('small', '引用会添加到输入框，确认发送前可预览和删除。');
  query.type = 'search';
  query.placeholder = '搜索会话、文档、知识记忆、需求…';
  header.append(
    node('strong', '引用上下文'),
    button('×', () => dialog.close())
  );
  dialog.append(header, query, list, tip);
  document.body.append(dialog);
  const add = (name, fn) =>
    list.append(
      button(name, async () => {
        try {
          await fn();
        } catch (e) {
          tip.textContent = e.message;
        }
      })
    );
  const section = (name) => list.append(node('small', name));
  let seq = 0;
  const repos = () => (project()?.repositories?.length ? project().repositories : [project()]);
  async function browseFiles(repo, folder = '', select) {
    const token = ++seq;
    const { files, total } = await api('files', { repo, folder, query: query.value });
    if (seq !== token) return;
    list.replaceChildren();
    add('‹  返回' + (folder ? '上级' : '引用列表'), () => {
      query.value = '';
      return folder ? filesAt(folder.split('/').slice(0, -1).join('/')) : sources();
    });
    const filesAt = (dir) => filesView(repo, dir, select);
    section((folder || '项目根目录') + ' · ' + total + ' 项' + (total > 500 ? '，显示前 500 项' : ''));
    if (!select)
      add('引用此目录路径与清单', () =>
        attach(
          '目录清单',
          (repos()[repo].path || project().directory) +
            '/' +
            folder +
            '\n' +
            files.map((f) => f.name + (f.dir ? '/' : '')).join('\n')
        )
      );
    for (const item of files) {
      const name = [folder, item.name].filter(Boolean).join('/');
      if (item.dir)
        add('▸  ' + item.name, () => {
          query.value = '';
          return filesAt(name);
        });
      else if (!select || /\.html?$/i.test(name))
        add(item.name, async () => {
          const id = owner;
          if (select) {
            dialog.close();
            return select(name, repo);
          }
          await attach(name, (await api('file', { name, repo })).text, '', id);
        });
    }
  }
  function filesView(repo, folder, select) {
    query.placeholder = '筛选当前目录';
    query.oninput = () => browseFiles(repo, folder, select).catch(warn);
    return browseFiles(repo, folder, select);
  }
  async function sources() {
    const token = ++seq,
      id = owner;
    query.placeholder = '搜索会话、文档、知识记忆、需求…';
    query.oninput = () => sources().catch(warn);
    list.replaceChildren();
    const term = query.value.trim().toLowerCase();
    if (!term) {
      if (project()) {
        section('当前项目');
        repos().forEach((r, i) => {
          add('▱ ' + (r.name || project().name) + ' · 文件与目录', () => filesView(i, ''));
          add('⑂ ' + (r.name || project().name) + ' · Git 差异', async () =>
            attach('Git差异', (await api('diff', { repo: i })).diff, '', id)
          );
        });
        if (get('assistant-project-run-output').textContent)
          add('运行日志', () => attach('运行日志', get('assistant-project-run-output').textContent));
      }
      section('工具 · 可先选中文字');
      for (const name of contextTools) {
        const pane = assistantTools
          .frames()
          .find(
            (p) =>
              p.tool === name &&
              (name !== 'file-browser' || p.key === name + ':' + activeAssistantChat().projectId) &&
              (name !== 'terminal' ||
                p.key === 'terminal:' + assistantProjectWorkingDirectory() ||
                p.key === 'terminal')
          );
        add(ASSISTANT_TOOL_LABELS[name] + (pane ? '' : ' · 打开'), () => {
          if (pane) return fromPane(pane);
          dialog.close();
          return openAssistantToolDrawer(name);
        });
      }
    }
    const results = await api('search', { query: term });
    if (token !== seq) return;
    const chats = assistantState.chats.filter(
      (c) => c.title.toLowerCase().includes(term) || results.messages.some((m) => m.id === c.id)
    );
    if (chats.length) section('历史会话 · 最近 30 条');
    for (const chat of chats.slice(0, 30))
      add(chat.title, async () => attach(chat.title, (await api('chat', { id: chat.id })).text, '', id));
    if (results.documents.length) section('MD文档');
    for (const d of results.documents)
      add(d.title, async () => attach(d.title + '.md', (await api('document', { id: d.id })).text, '', id));
    if (results.memories.length) section('知识记忆');
    for (const m of results.memories) add(m.title, () => attach(m.title, m.content));
    if (results.issues.length) section('需求');
    for (const i of results.issues)
      add(i.title, () => attach(i.title, [i.detail, i.links, i.tests, i.delivery].join('\n')));
    if (!list.childElementCount) section('未找到匹配内容');
  }
  function show() {
    query.value = '';
    dialog.showModal();
    query.focus();
    tip.textContent = '引用会加入输入框，确认发送前请核对是否包含敏感信息。';
  }
  function mention() {
    show();
    sources().catch((e) => {
      tip.textContent = e.message;
    });
  }
  input.addEventListener('beforeinput', (e) => {
    if (
      e.data === '@' &&
      !e.isComposing &&
      !/[\w.]/.test(input.value.slice(input.selectionStart - 1, input.selectionStart))
    ) {
      e.preventDefault();
      mention();
    }
  });
  const at = button('@ 引用', mention, 'assistant-skill-button');
  at.title = '引用文件、文档或工具内容';
  get('plan-button').before(at);
  get('assistant-project-run-close').before(
    button(
      '引用到对话',
      () => attach('运行日志', get('assistant-project-run-output').textContent),
      'log-text-button'
    )
  );

  async function open(tool, mode) {
    await assistantTools.open(tool, mode);
    const pane = assistantTools.current();
    if (pane?.tool !== tool) throw Error('请先关闭一个分屏或取消固定');
    const w = pane.frame.contentWindow;
    if (
      !pane.frame.contentDocument?.body ||
      w.location.href === 'about:blank' ||
      pane.frame.contentDocument.readyState === 'loading'
    ) {
      await new Promise((resolve) => pane.frame.addEventListener('load', resolve, { once: true }));
    }
    return pane.frame.contentWindow;
  }
  async function preview(value, retry = false) {
    try {
      (await open('preview')).wbShow(value, 0, retry);
    } catch (e) {
      warn(e);
    }
  }
  function reply(chat, result) {
    if (chat.id !== owner || !result?.text) return;
    const data = result.workspaceAction;
    if (!data) return;
    if (!Array.isArray(data.tools)) return;
    const tools = [...new Set(data.tools)]
      .filter((name) => Object.hasOwn(ASSISTANT_TOOL_LABELS, name))
      .slice(0, 4);
    if (!tools.length) return;
    const prompt =
      '打开' +
      tools.map((t) => ASSISTANT_TOOL_LABELS[t]).join('、') +
      '？' +
      (tools.includes('qrcode') && data.text ? '\n二维码内容：' + String(data.text).slice(0, 500) : '');
    void window.siteDialog
      .confirm(prompt, { title: '工作台工具', confirmLabel: '打开' })
      .then(async (ok) => {
        if (!ok || owner !== chat.id) return;
        for (const [index, name] of tools.entries()) {
          if (owner !== chat.id) return;
          const w = await open(name, index ? 'add' : 'switch');
          if (name === 'qrcode' && typeof data.text === 'string') {
            await w.workbenchQr(data.text);
          }
        }
      })
      .catch(warn);
  }
  let searchTimer;
  const search = get('assistant-command-search');
  search.placeholder = '搜索工具、会话、消息、文档和需求…';
  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const term = search.value.trim(),
      id = owner;
    if (!term) return;
    searchTimer = setTimeout(async () => {
      const results = await api('search', { query: term }).catch(() => null);
      if (!results || term !== search.value.trim() || id !== owner) return;
      const list = get('assistant-command-list');
      const item = (title, fn) => {
        list.querySelector('.assistant-command-empty')?.remove();
        const b = button(
          '',
          () => {
            get('assistant-command-palette').close();
            return fn();
          },
          'assistant-command-option'
        );
        b.append(node('span', '⌕'), node('strong', title.slice(0, 90)));
        list.append(b);
      };
      for (const c of assistantState.chats) {
        const msg = results.messages.find((m) => m.id === c.id);
        if (msg || c.title.toLowerCase().includes(term.toLowerCase()))
          item('会话 · ' + c.title + (msg ? ' — ' + msg.label : ''), () => activateAssistantChat(c));
      }
      for (const d of results.documents)
        item('文档 · ' + d.title, async () => inspect(d.title, (await api('document', { id: d.id })).text));
      for (const m of results.memories) item('记忆 · ' + m.title, () => inspect(m.title, m.content));
      for (const i of results.issues) item('需求 · ' + i.title, async () => (await open('issues')).wbIssue(i));
    }, 220);
  });
  function inspect(title, text) {
    show();
    query.hidden = true;
    dialog.addEventListener('close', () => (query.hidden = false), { once: true });
    list.replaceChildren(node('strong', title), node('pre', text, 'wb-output'));
    add('引用到对话', () => attach(title, text));
  }
  const autoRepo = () => localStorage.getItem('wb-auto-point:' + activeAssistantChat().projectId);
  const needsPoint = () => Boolean(project() && autoRepo() !== null);
  async function beforeRun() {
    if (!needsPoint()) return;
    const chatId = owner,
      projectId = activeAssistantChat().projectId,
      repo = Number(autoRepo());
    await assistantHistory.flush();
    if (owner !== chatId || projectId !== activeAssistantChat().projectId) throw Error('会话已切换');
    try {
      await api('checkpoint', { repo, chatId });
    } catch (e) {
      throw Error('检查点失败，请到 Git 改动中检查自动保存设置。' + e.message);
    }
    if (owner !== chatId || projectId !== activeAssistantChat().projectId) throw Error('会话已切换');
  }
  window.workbench = {
    checkLaunch() {
      if (assistantInteractionBlocked()) throw Error('请先等待聊天记录加载完成，并处理待发送的附件。');
      if (assistantState.chats.length >= MAX_ASSISTANT_CHATS)
        throw Error('会话数量已达上限，请先清理不需要的会话。');
    },
    async registerChat(data, origin, review) {
      const chat = normalizeAssistantChat({ ...data, messages: [] });
      if (!chat) throw Error('加载需求会话失败，请刷新工作台。');
      chat._historyLoaded = false;
      assistantState.chats.unshift(chat);
      assistantHistory.remember(chat);
      renderAssistantConversations();
      window.assistantPlans.resume([chat.id]);
      if (owner !== origin || assistantInteractionBlocked()) return;
      await activateAssistantChat(chat);
      if (review && owner === chat.id) {
        assistantTools.close();
        await window.assistantPlans.open();
      }
    },
    needsPoint,
    beforeRun,
    api,
    activate,
    bindPane,
    selected,
    preview,
    attach,
    reply,
    project,
    active: activeAssistantChat,
    chats: () => assistantState.chats,
    go: (id) => {
      const chat = assistantState.chats.find((c) => c.id === id);
      if (chat) {
        assistantTools.close();
        return activateAssistantChat(chat);
      }
    },
    showPlan: async (id) => {
      await window.workbench.go(id);
      if (owner !== id) throw Error('无法切换会话，请检查待发送附件或刷新工作台');
      await window.assistantPlans.open();
    },
    choose: (callback, repo = 0) => {
      show();
      filesView(repo, '', callback).catch((e) => (tip.textContent = e.message));
    },
    open,
    inspect,
    close: assistantTools.close,
    confirm: (message) => window.siteDialog.confirm(message, { confirmLabel: '确认' }),
    plan: (id) => request('/api/assistant/plans/' + id),
    flush: () => assistantHistory.flush(),
  };
  if (assistantHistory.ready) activate(activeAssistantChat());
})();
