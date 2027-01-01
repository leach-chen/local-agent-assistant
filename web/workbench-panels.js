(() => {
  'use strict';
  const wb = parent.workbench;
  if (!wb) return;
  const tool = location.hash.slice(1),
    projectId = new URLSearchParams(location.search).get('projectId');
  const project = wb.project();
  const make = (tag, text, cls) => {
    const n = document.createElement(tag);
    if (text) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };
  const row = (...nodes) => {
    const div = make('div', null, 'wb-row');
    div.append(...nodes);
    return div;
  };
  const note = make('div', null, 'wb-note'),
    head = row(),
    body = make('main');
  const error = (e) => {
    note.textContent = e.message || String(e);
  };
  const syncTheme = () => (document.documentElement.dataset.theme = parent.document.documentElement.dataset.theme);
  syncTheme();
  new MutationObserver(syncTheme).observe(parent.document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
  const btn = (title, fn, cls) => {
    const b = make('button', title, cls);
    b.type = 'button';
    b.onclick = async () => {
      note.textContent = '';
      b.disabled = true;
      try {
        await fn();
      } catch (e) {
        error(e);
      } finally {
        b.disabled = false;
      }
    };
    return b;
  };
  const field = (title, value = '', multi = false) => {
    const n = make(multi ? 'textarea' : 'input');
    n.value = value;
    n.placeholder = title;
    n.setAttribute('aria-label', title);
    if (multi) n.rows = 3;
    return n;
  };
  document.body.append(head, note, body);
  if (!project) {
    error('请先在对话中选择项目。');
    return;
  }
  const gitRepos = project.gitRepos || [];
  let repo = tool === 'git' ? (gitRepos.find(r => r.changeCount > 0) || gitRepos[0])?.index ?? 0 : 0;
  function api(action, params = {}) {
    if (wb.active().projectId !== projectId) throw Error('项目已切换');
    return wb.api(action, { repo, projectId, ...params });
  }
  function repoSelect(onchange) {
    const select = make('select');
    select.setAttribute('aria-label', '代码仓库');
    const roots = project.repositories?.length ? project.repositories : [project];
    roots.forEach((r, i) => {
      if (tool === 'git' && gitRepos.length && !gitRepos.some(g => g.index === i)) return;
      select.append(new Option(r.name || r.path || project.name, i));
    });
    select.value = String(repo);
    select.onchange = () => {
      repo = Number(select.value);
      onchange();
    };
    return select;
  }
  if (tool === 'preview') {
    const address = field('index.html 或 http://localhost:5173'),
      frame = make('iframe');
    frame.title = '项目页面';
    const restrictedSandbox = 'allow-scripts allow-forms';
    frame.setAttribute('sandbox', restrictedSandbox);
    frame.referrerPolicy = 'no-referrer';
    const picker = btn('选元素', () => {
      picking = !picking;
      picker.classList.toggle('primary', picking);
      frame.contentWindow.postMessage({ type: 'pick', active: picking }, '*');
      note.textContent = picking ? '点击页面元素，将结构加入聊天草稿。' : '';
    });
    picker.disabled = true;
    const auto = make('input');
    auto.type = 'checkbox';
    auto.id = 'hot';
    const label = make('label');
    label.append(auto, ' 自动刷新');
    const repos = repoSelect(() => {
      revision++;
      clearInterval(watcher);
      if (key) api('closePreview', { key }).catch(error);
      key = null;
      picking = false;
      picker.disabled = true;
      picker.classList.remove('primary');
      address.value = '';
      frame.src = 'about:blank';
      note.textContent = '';
    });
    let key,
      picking,
      revision = 0,
      watcher;
    async function show(value, which = repo, retry = false) {
      const token = ++revision;
      clearInterval(watcher);
      note.textContent = '';
      repo = which;
      repos.value = which;
      address.value = value.trim();
      picker.disabled = true;
      picking = false;
      picker.classList.remove('primary');
      if (key) await api('closePreview', { key });
      if (token !== revision) return;
      key = null;
      if (/^https?:\/\//i.test(address.value)) {
        const url = new URL(address.value);
        if (
          url.origin === location.origin ||
          url.username ||
          url.password ||
          (!['127.0.0.1', 'localhost'].includes(url.hostname) && url.protocol !== 'https:')
        )
          throw Error('请使用独立的本地开发服务或 HTTPS 网页');
        note.textContent = '网页由开发服务刷新。若目标站点不允许嵌入，请在新标签页打开。';
        frame.setAttribute('sandbox', restrictedSandbox);
        frame.src = url.href;
        if (retry) {
          let retries = 0;
          watcher = setInterval(async () => {
            try {
              await fetch(url.href, { mode: 'no-cors', credentials: 'omit', signal: AbortSignal.timeout(1500) });
              if (token === revision) {
                clearInterval(watcher);
                frame.src = url.href;
              }
            } catch {
              if (++retries >= 25 && token === revision) clearInterval(watcher);
            }
          }, 1200);
        }
      } else {
        const data = await api('preview', { name: address.value.replaceAll('\\', '/') });
        if (token !== revision) {
          await api('closePreview', { key: data.key });
          return;
        }
        // Only the dedicated static preview server needs its own storage origin.
        const previewUrl = new URL(data.url);
        if (previewUrl.protocol !== 'http:' || previewUrl.hostname !== '127.0.0.1' || previewUrl.origin === location.origin)
          throw Error('静态预览需要独立的本地服务地址');
        key = data.key;
        frame.setAttribute('sandbox', restrictedSandbox + ' allow-same-origin');
        frame.src = data.url;
        picker.disabled = false;
        let last;
        watcher = setInterval(async () => {
          if (!auto.checked || !frame.getBoundingClientRect().width) return;
          try {
            const res = await fetch(data.url, { cache: 'no-store' });
            if (!res.ok || token !== revision) return;
            const next = await res.text();
            if (last !== undefined && last !== next) frame.src = data.url;
            last = next;
          } catch {}
        }, 1600);
      }
    }
    window.wbShow = (...args) => show(...args).catch(error);
    window.addEventListener('message', (e) => {
      if (
        !picking ||
        !key ||
        e.source !== frame.contentWindow ||
        e.data?.type !== 'element' ||
        typeof e.data.text !== 'string'
      )
        return;
      picking = false;
      picker.classList.remove('primary');
      note.textContent = '';
      wb.attach('页面元素', address.value + '\n' + e.data.text.slice(0, 4000), '请调整选中的页面元素，').catch(
        error
      );
    });
    address.onkeydown = (e) => {
      if (e.key === 'Enter') window.wbShow(address.value);
    };
    head.append(
      repos,
      btn('选择 HTML', () => wb.choose((file, i) => window.wbShow(file, i), repo)),
      picker,
      label
    );
    body.className = 'wb-web';
    body.append(
      row(
        address,
        btn('打开', () => show(address.value), 'primary'),
        btn('刷新', () => show(address.value)),
        btn('新标签页', () => {
          if (frame.src && frame.src !== 'about:blank') window.open(frame.src, '_blank', 'noopener,noreferrer');
        })
      ),
      frame
    );
    return;
  }
  if (tool === 'git') {
    let view = 0,
      showingList = false;
    function diffView(text) {
      const box = make('pre', null, 'wb-diff');
      for (const line of text.split('\n').slice(0, 3500)) {
        const n = make(
          'span',
          line + '\n',
          line.startsWith('+') ? 'plus' : line.startsWith('-') ? 'minus' : line.startsWith('@@') ? 'hunk' : ''
        );
        box.append(n);
      }
      return box;
    }
    async function ask(prompt, name) {
      const id = wb.active().id;
      const { diff } = await api('diff', { name });
      await wb.attach('Git差异', diff, prompt, id);
    }
    async function openDiff(name, id) {
      showingList = false;
      const token = ++view;
      const data = await api(id ? 'compare' : 'diff', { id, name });
      if (view !== token) return;
      const tools = row(
        btn('‹ 返回', () => (id ? compare(id) : load())),
        make('strong', name || '全部改动'),
        btn('引用差异', () => wb.attach('文件差异', data.diff))
      );
      if (id && (data.diff || data.expected==='missing'))
        tools.append(
          btn(
            '还原本文件',
            async () => {
              if (
                !(await wb.confirm(
                  '用检查点版本覆盖 ' + name + ' 现在的全部内容？期间手动编辑的内容也会被替换，暂存区保持不变。'
                ))
              )
                return;
              await api('restore', { id, name, expected: data.expected });
              await compare(id);
            },
            'danger'
          )
        );
      body.replaceChildren(tools, diffView(data.diff || '没有可显示的文本差异'));
    }
    async function compare(id) {
      showingList = false;
      const token = ++view;
      note.textContent = '正在核对检查点…';
      const { files } = await api('compare', { id });
      if (token !== view) return;
      note.textContent = '可查看修改、恢复已删除文本文件。包含手动改动，请逐个核对。';
      body.replaceChildren(
        row(
          btn('‹ 返回', load),
          make('strong', '检查点差异 · ' + files.length),
          btn('删除检查点', async () => {
            if (await wb.confirm('删除该检查点？仓库文件不会改变。')) {
              await api('forget', { id });
              await load();
            }
          })
        )
      );
      for (const f of files) body.append(btn(f.state + '   ' + f.name, () => openDiff(f.name, id), 'entry'));
    }
    async function load() {
      const token = ++view;
      showingList = true;
      note.textContent = '正在读取仓库…';
      body.replaceChildren();
      const data = await api('git');
      if (token !== view) return;
      note.textContent = '';
      body.append(
        row(
          make('strong', '⑂ ' + (data.branch || '分离 HEAD') + ' · ' + data.files.length + ' 个改动'),
          btn('全部差异', () => openDiff()),
          btn('AI 审查', () => ask('请审查附件中的差异，按风险列出缺陷、位置和验证建议。')),
          btn('生成提交说明', () => ask('请根据附件中的代码差异拟一份 Git 提交说明，不执行提交。'))
        )
      );
      for (const f of data.files) body.append(btn(f.state + '    ' + f.name, () => openDiff(f.name), 'entry'));
      body.append(
        make('h3', '检查点'),
        make('small', '修改前手动创建，含未提交的文本内容，每个仓库保留最近 5 份。')
      );
      for (const point of data.points) {
        const chat = wb.chats().find((c) => c.id === point.chatId);
        body.append(
          btn(
            new Date(point.date).toLocaleString() +
              ' · ' +
              (chat?.title || '已删除会话') +
              (point.planId ? ' · 计划' : ''),
            () => compare(point.id),
            'entry'
          )
        );
      }
      body.append(make('h3', '最近提交'));
      for (const line of data.history.filter(Boolean)) body.append(make('div', line, 'history'));
    }
    const auto = make('input');
    auto.type = 'checkbox';
    const autoKey = 'wb-auto-point:' + projectId;
    const update = () => {
      auto.checked = localStorage.getItem(autoKey) === String(repo);
    };
    auto.onchange = () => {
      if (auto.checked) localStorage.setItem(autoKey, String(repo));
      else localStorage.removeItem(autoKey);
    };
    const label = make('label');
    label.title = '本项目每次发送或启动计划前，为所选仓库建立检查点。仅能选择一个仓库。';
    label.append(auto, ' 发送前保存');
    update();
    head.append(
      repoSelect(() => {
        update();
        load().catch(error);
      }),
      label,
      btn('刷新', load),
      btn(
        '创建检查点',
        async () => {
          await wb.flush();
          note.textContent = '正在保存检查点…';
          const result = await api('checkpoint', { chatId: wb.active().id });
          await load();
          note.textContent = '已保存 ' + result.count + ' 个文本文件';
        },
        'primary'
      )
    );
    window.wbRefresh = () => {
      if (showingList) load().catch(error);
    };
    load().catch(error);
    return;
  }
  const states = ['待处理', '开发中', '待验收', '已完成'];
  const labels = {
    draft: '待启动',
    running: '执行中',
    pausing: '正在暂停',
    paused: '已暂停',
    stopping: '正在终止',
    stopped: '已终止',
    failed: '执行失败',
    review: '需要确认步骤',
    completed: '等待验收',
  };
  let version = 0,
    items = [],
    editing = null,
    refreshing = false,
    launching = false;
  const filter = field('搜索需求');
  function setItems(rows) {
    items = rows;
    wb.updateIssueCount(projectId, rows);
  }
  function progress(item) {
    const run = item.run,
      section = make('div', null, 'wb-run');
    if (!run) return section;
    const meter = make('progress');
    meter.max = run.total;
    meter.value = run.done;
    section.append(
      make('strong', (item.acceptedAt ? '已验收' : labels[run.status]) + ' · ' + run.done + '/' + run.total),
      meter
    );
    if (run.current) section.append(make('small', run.current));
    return section;
  }
  function draw() {
    version++;
    editing = null;
    filter.disabled = false;
    const board = make('div', null, 'board');
    for (const state of states) {
      const group = make('section');
      const relevant = items.filter(
        (i) => i.state === state && (i.title + i.detail).toLowerCase().includes(filter.value.toLowerCase())
      );
      group.append(make('strong', state + '   ' + relevant.length));
      group.ondragover = (e) => e.preventDefault();
      group.ondrop = async (e) => {
        e.preventDefault();
        const item = items.find((i) => i.id === e.dataTransfer.getData('application/x-wb-issue'));
        if (item && !item.run && item.state !== state)
          try {
            await save({ ...item, state });
          } catch (e) {
            error(e);
          }
      };
      for (const item of relevant) {
        const card = btn('', () => edit(item), 'card');
        card.draggable = !item.run;
        card.ondragstart = (e) => e.dataTransfer.setData('application/x-wb-issue', item.id);
        card.append(make('b', item.title));
        if (item.run) card.append(progress(item));
        card.append(make('small', item.chats.length + ' 个会话 · ' + new Date(item.updated).toLocaleDateString()));
        group.append(card);
      }
      group.append(btn('＋ 添加', () => edit({ state }), 'add'));
      board.append(group);
    }
    body.replaceChildren(board);
  }
  const chats = () => wb.chats().filter((c) => c.projectId === projectId);
  async function save(item, stay = false) {
    await wb.flush();
    item.chats = item.chats.filter((id) => chats().some((c) => c.id === id) || item.run?.chatId === id);
    const result = await api('saveIssue', item);
    setItems(result.items);
    if (!stay) draw();
    return items.find((i) => i.id === result.itemId);
  }
  async function load(silent = false) {
    const token = version;
    const result = await api('issues', silent ? { known: items.map((i) => [i.id, i.updated]) } : {});
    if (result.unchanged) return;
    if (token !== version || launching) return;
    if (
      silent &&
      items.length === result.items.length &&
      items.every((i, n) => i.id === result.items[n].id && i.updated === result.items[n].updated)
    )
      return;
    setItems(result.items);
    if (silent && editing) {
      const current = items.find((i) => i.id === editing.id);
      if (current) editing.update(current);
      return;
    }
    draw();
  }
  function edit(item = {}) {
    version++;
    filter.disabled = true;
    const inputs = {},
      state = make('select');
    states.forEach((s) => state.append(new Option(s, s)));
    state.value = item.state || states[0];
    state.disabled = !!item.run;
    const fields = make('section', null, 'fields');
    const live = make('section', null, 'wb-live');
    fields.append(row(btn('‹ 看板', draw), state));
    if (item.run) fields.append(make('strong', item.title, 'wb-issue-title'));
    fields.append(live);
    const linked = new Set(item.chats || []);
    const value = () => ({
      ...item,
      state: state.value,
      chats: [...linked],
      ...Object.fromEntries(Object.entries(inputs).map(([k, n]) => [k, n.value])),
    });
    for (const [key, label] of Object.entries({
      title: '需求标题',
      detail: '需求说明与验收条件',
      links: '原型、截图或文件链接',
      tests: '测试结果',
      delivery: '代码改动与交付说明',
    })) {
      const n = (inputs[key] = field(label, item[key], key !== 'title'));
      n.maxLength = key === 'title' ? 100 : 12000;
      n.readOnly = !!item.run && ['title', 'detail', 'links'].includes(key);
      if (key === 'tests') {
        const notes = make('details');
        notes.append(make('summary', '手动补充测试与交付说明'));
        fields.append(notes);
      }
      if (n.readOnly && (key === 'title' || !n.value)) continue;
      const target = ['tests', 'delivery'].includes(key) ? fields.querySelector('details') : fields;
      target.append(make('label', label), n);
    }
    const links = make('details');
    links.append(make('summary', '关联会话与开发计划 · ' + linked.size));
    if (!item.run) links.append(make('small', '勾选会话并保存后，助手可根据实际开发进度更新状态。也可以在会话中发送“把当前需求标记为待验收”。关联多条需求时，请用完整标题指定。'));
    for (const c of chats()) {
      const box = make('input');
      box.type = 'checkbox';
      box.checked = linked.has(c.id);
      box.disabled = item.run?.chatId === c.id;
      box.onchange = () => {
        if (box.checked) linked.add(c.id);
        else linked.delete(c.id);
        links.firstChild.textContent = '关联会话与开发计划 · ' + linked.size;
      };
      const label = make('label');
      label.append(box, c.title);
      const line = row(
        label,
        btn('对话', () => wb.go(c.id))
      );
      links.append(line);
      if (box.checked)
        wb.plan(c.id)
          .then(({ plan }) => {
            if (!plan) return;
            const done = plan.steps.filter((s) => s.status === 'completed').length;
            line.append(btn(plan.title + ' · ' + done + '/' + plan.steps.length, () => wb.showPlan(c.id)));
            const checks = plan.attempts.filter((a) => a.evidence);
            if (checks.length)
              line.append(
                btn('填入测试结果', () => {
                  inputs.tests.value += checks
                    .map((a) => '\n' + a.title + ' · ' + a.evidence.name + ' · 退出码 ' + a.evidence.code)
                    .join('');
                })
              );
          })
          .catch(error);
    }
    fields.append(links);
    const setup = make('section', null, 'wb-setup');
    const verify = make('select');
    verify.setAttribute('aria-label', '最终验收命令');
    verify.append(new Option('由智能体验证 · 不额外执行命令', ''));
    for (const config of wb.project()?.runConfigs || []) {
      if (!config.type || config.type === 'command') {
        const option = new Option('最终验收 · ' + config.name, config.name);
        option.title = config.command;
        verify.append(option);
      }
    }
    const review = make('input');
    review.type = 'checkbox';
    const reviewLabel = make('label');
    reviewLabel.append(review, ' 先审阅计划');
    const feedback = field('请填写希望修复的问题', '', true);
    setup.append(
      make('strong', 'AI 开发'),
      make('small', '自动创建项目会话并拆分步骤，使用项目默认智能体执行。'),
      row(verify, reviewLabel),
      feedback
    );
    fields.append(setup);
    const footer = row();
    async function launch() {
      if (!inputs.title.value.trim()) throw Error('请填写需求标题');
      const reason = feedback.hidden ? '' : feedback.value.trim();
      if (!feedback.hidden && !reason) {
        feedback.focus();
        throw Error('请填写希望修复的问题');
      }
      wb.checkLaunch();
      const origin = wb.active().id;
      if (
        !(await wb.confirm(
          (review.checked
            ? '创建会话并生成计划，等你确认后再执行'
            : '创建会话、自动拆分并开始执行，智能体可能修改项目文件') +
            '？' +
            (verify.value ? '\n最后一步将运行 ' + verify.selectedOptions[0].title : '')
        ))
      )
        return;
      if (origin !== wb.active().id) return;
      launching = true;
      document.body.inert = true;
      try {
        item = await save(value(), true);
        note.textContent = '已保存需求，AI 正在拆分步骤…';
        const result = await api('startIssue', {
          id: item.id,
          updated: item.updated,
          feedback: reason,
          reviewFirst: review.checked,
          verifyName: verify.value,
          checkpointRepo: wb.needsPoint() ? Number(localStorage.getItem('wb-auto-point:' + projectId)) : null,
        });
        setItems(result.items);
        note.textContent = '';
        draw();
        await wb.registerChat(result.chat, origin, review.checked);
      } finally {
        launching = false;
        document.body.inert = false;
      }
    }
    function renderLive() {
      const run = item.run;
      state.value = item.state || states[0];
      live.replaceChildren();
      live.hidden = !run;
      if (run) {
        live.append(
          progress(item),
          btn('查看开发计划', () => wb.showPlan(run.chatId))
        );
        if (item.feedback) live.append(make('small', '返工意见 · ' + item.feedback));
        if (run.notice) live.append(make('small', run.notice));
        const report = make('details');
        report.open = run.status === 'completed';
        report.append(
          make('summary', '执行记录 · ' + run.fileCount + ' 个改动文件 · ' + run.checkCount + ' 次命令验收')
        );
        if (run.files.length) report.append(make('pre', run.files.join('\n'), 'wb-output'));
        else report.append(make('small', '执行记录中暂未发现文件改动'));
        if (!run.checkCount) report.append(make('small', '未记录独立验收命令，请核对步骤报告。'));
        for (const check of run.checks)
          report.append(make('pre', check.name + ' · 退出码 ' + check.code + '\n' + check.output, 'wb-output'));
        for (const s of run.summaries) {
          const d = make('details');
          d.append(make('summary', s.title), make('pre', s.summary, 'wb-output'));
          report.append(d);
        }
        live.append(report);
      }
      const waiting = run?.status === 'completed' && !item.acceptedAt;
      setup.hidden = !!run && !waiting && run.status !== 'stopped';
      setup.firstElementChild.textContent = waiting ? '需要返工时填写' : 'AI 开发';
      feedback.hidden = !waiting;
      footer.replaceChildren(
        btn('保存需求', () => save(value()), setup.hidden ? 'primary' : ''),
        btn('引用到对话', () =>
          wb.attach(
            '需求说明',
            [
              ...Object.values(inputs).map((n) => n.value),
              ...(run?.summaries || []).map((s) => s.title + '\n' + s.summary),
            ].join('\n')
          )
        )
      );
      if (!setup.hidden)
        footer.append(btn(waiting ? '打回返工' : '启动 AI 开发', launch, waiting ? '' : 'primary'));
      if (waiting || (!run && item.state === '待验收'))
        footer.append(
          btn(
            '验收通过',
            async () => {
              if (!(await wb.confirm('确认验收通过并将需求标记为已完成？'))) return;
              if (!run) return save({ ...value(), state: '已完成' });
              item = await save(value(), true);
              setItems((await api('acceptIssue', { id: item.id, updated: item.updated })).items);
              draw();
            },
            'primary'
          )
        );
      if (item.id && (!run || ['completed', 'stopped'].includes(run.status)))
        footer.append(
          btn(
            '删除',
            async () => {
              if (await wb.confirm('删除此需求？关联会话与仓库不受影响。')) {
                setItems((await api('removeIssue', { id: item.id, updated: item.updated })).items);
                draw();
              }
            },
            'danger'
          )
        );
    }
    fields.querySelector('details').append(
      btn('填入改动清单', async () => {
        const data = await api('git');
        inputs.delivery.value += '\n' + data.files.map((f) => f.state + ' ' + f.name).join('\n');
      })
    );
    editing = {
      id: item.id,
      update(next) {
        if (next.updated === item.updated) return;
        if (!item.run && !next.run && state.value === item.state &&
            ['title', 'detail', 'links', 'tests', 'delivery', 'chats'].every(key => JSON.stringify(next[key]) === JSON.stringify(item[key]))) {
          item = next;
          renderLive();
          return;
        }
        if (!item.run || next.run?.planId !== item.run.planId) {
          note.textContent = '需求已在其他页面更新，请刷新后查看。';
          return;
        }
        if (['tests', 'delivery', 'chats'].some((key) => JSON.stringify(next[key]) !== JSON.stringify(item[key])))
          return;
        item = next;
        renderLive();
      },
    };
    renderLive();
    fields.append(footer);
    body.replaceChildren(fields);
    body.scrollTop = 0;
    if (!item.run) inputs.title.focus();
  }
  filter.oninput = draw;
  window.wbIssue = edit;
  head.append(
    filter,
    btn('刷新', () => load()),
    btn('＋ 新建需求', () => edit(), 'primary')
  );
  window.wbRefresh = (silent = false) => {
    if (silent || !editing) load(silent).catch(error);
  };
  setInterval(async () => {
    if (
      refreshing ||
      launching ||
      document.hidden ||
      !window.frameElement?.getBoundingClientRect().width ||
      wb.active().projectId !== projectId
    )
      return;
    if (
      !items.some((i) =>
        ['running', 'pausing', 'stopping', 'review', 'draft', 'paused', 'failed'].includes(i.run?.status)
      )
    )
      return;
    refreshing = true;
    try {
      await load(true);
    } catch (e) {
      error(e);
    } finally {
      refreshing = false;
    }
  }, 2500);
  load().catch(error);
})();
