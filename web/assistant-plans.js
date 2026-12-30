(() => {
  'use strict';
  if (window.embeddedTool) return;
  const get = id => document.getElementById(id);
  const dialog = get('plan-dialog'), body = get('plan-body'), tabs = get('plan-tabs'), actions = get('plan-actions');
  const strip = get('plan-strip'), quick = get('plan-quick'), error = get('plan-error');
  const states = { draft: '待执行', running: '执行中', paused: '已暂停', stopping: '正在终止', pausing: '即将暂停',
    failed: '失败', stopped: '已终止', completed: '已完成', review: '待验收', pending: '待执行', passed: '通过', error: '出错' };
  const modes = { auto: '自动执行', checkpoint: '关键步骤确认', manual: '逐步确认' };
  const cache = new Map();
  const running = id => ['running','stopping','pausing'].includes(cache.get(id)?.plan?.status);
  const url = id => '/api/assistant/plans/' + encodeURIComponent(id);
  const post = (id, payload) => request(url(id), { method: 'POST', body: JSON.stringify(payload) });
  let activeId, tab = 0, editing = false, busy = false, generation = 0;
  const active = () => cache.get(activeId) || {};
  const plan = () => active().plan;
  const done = p => p.steps.filter(s => s.status === 'completed');
  const amount = p => done(p).length + '/' + p.steps.length;
  const element = (tag, text, cls) => {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  };
  function warn(text = '') {
    error.hidden = !text;
    error.textContent = text;
    if (!dialog.open && text) get('assistant-status').textContent = text;
  }
  function button(label, handler, cls = '') {
    const node = element('button', label, cls);
    node.type = 'button';
    node.onclick = handler;
    return node;
  }
  function footer(label, handler, primary = false) {
    actions.append(button(label, handler, primary ? 'primary-button' : 'secondary-button'));
  }
  function paintStrip() {
    updateTaskSummaryButton();
    const p = plan();
    strip.hidden = !p;
    if (!p) return;
    const pending = p.steps.find(s => s.status !== 'completed');
    const waiting = active().interactions?.length;
    strip.querySelector('strong').textContent = p.title;
    const marker = waiting ? '需要确认' : states[p.status];
    const stage = active().progress?.steps?.at(-1)?.title;
    const info = [amount(p), marker, pending?.title, stage].filter(Boolean).join(' · ');
    strip.querySelector('span').textContent = info;
    get('plan-open').title = p.title + ' · ' + info;
    const progress = strip.querySelector('progress');
    progress.max = p.steps.length; progress.value = done(p).length;
    quick.textContent = waiting ? '去确认' : p.status === 'running' ? '暂停' : '查看计划';
    quick.onclick = !waiting && p.status === 'running' ? () => command('pause') : open;
  }
  const timers = new Map();
  const badge = id => {
    const data = cache.get(id);
    if (data?.interactions?.length) return '等待确认';
    if (running(id) || ['review','failed'].includes(data?.plan?.status)) return states[data.plan.status];
    return '';
  };
  function schedule(id, delay = id === activeId ? 1200 : 3000) {
    clearTimeout(timers.get(id));
    timers.delete(id);
    if (running(id)) timers.set(id, setTimeout(() => refresh(id), delay));
  }
  async function mergeResults(id, p) {
    const chat = assistantState.chats.find(c => c.id === id);
    if (!chat?._historyLoaded || !p?.goalMessageId) return;
    const known = new Set(chat.messages.map(m => m.id));
    const missing = [p.goalMessageId, ...p.attempts.map(a => a.messageId)].filter(key => !known.has(key));
    if (!missing.length) return;
    while (missing.length) {
      const { messages } = await post(id, { action: 'messages', ids: missing.splice(0, 10) });
      assistantHistory.mergePlanMessages(chat, messages);
    }
    if (id === activeId) renderAssistantMessages();
    renderAssistantConversations();
  }
  async function accept(id, data) {
    const before = cache.get(id)?.plan;
    if (data.revision != null) {
      if (before?.revision !== data.revision) return;
      data.plan = before;
    }
    if (before && data.plan && before.revision > data.plan.revision) return;
    const wasRunning = running(id), oldBadge = badge(id);
    cache.set(id, data);
    schedule(id);
    if (oldBadge !== badge(id)) renderAssistantConversations();
    if (id !== activeId) return;
    if (wasRunning !== running(id)) {
      updateAssistantAttachmentControls(); renderAssistantProjectContext();
    }
    paintStrip();
    if (dialog.open && !editing) render();
    if (data.plan && (data.revision == null || before?.revision !== data.plan.revision)) {
      await mergeResults(id, data.plan);
      if (id === activeId && dialog.open && !editing && tab) render();
    }
  }
  async function refresh(id, full = false) {
    try {
      const revision = cache.get(id)?.plan?.revision;
      const data = await request(url(id) + (!full && revision ? '?revision=' + revision : ''));
      if (id !== activeId || !busy) await accept(id, data);
    } catch (err) {
      if (id === activeId && dialog.open) warn(err.message);
      schedule(id, 3000);
    }
  }
  function resume(ids) {
    for (const id of ids) if (id !== activeId) void refresh(id);
  }
  function activate(chat) {
    if (activeId === chat.id) return;
    activeId = chat.id;
    if (dialog.open) dialog.close();
    paintStrip();
    void refresh(chat.id, true);
  }
  async function perform(work) {
    if (busy) return;
    const id = activeId;
    busy = true; warn();
    actions.inert = true; dialog.setAttribute('aria-busy', 'true');
    try {
      await assistantHistory.flush();
      if (activeId !== id) return;
      return await work(id);
    } catch (err) {
      if (activeId === id) warn(err.message);
    } finally {
      busy = false; actions.inert = false; dialog.removeAttribute('aria-busy');
      schedule(id);
      if (activeId !== id) void refresh(activeId, true);
    }
  }
  async function command(action, extra = {}) {
    if (action === 'stop' && !await window.siteDialog.confirm('终止当前计划？已经写入的文件会保留。', { title: '终止计划', confirmLabel: '终止' })) return;
    return perform(async id => {
      if(['run','retry'].includes(action))await window.workbench?.beforeRun();
      if(activeId!==id)return;
      const data = await post(id, { action, revision: plan()?.revision, ...extra });
      if (id === activeId) { editing = false; tab = 0; }
      await accept(id, data);
      return true;
    });
  }
  async function supplement(text) {
    const chat = activeAssistantChat();
    if (!await command('note', { text }) || chat.id !== activeId) return;
    if (get('assistant-input').value.trim() === text) {
      chat.draft = ''; get('assistant-input').value = ''; persistAssistantState();
    }
    get('assistant-status').textContent = '已记录补充要求，本步结束后可调整剩余计划。';
  }
  function makeStep(step = {}) {
    const row = element('article', null, 'plan-edit-step');
    row.innerHTML = '<div class="plan-row"><button type="button" class="plan-grip" draggable="true" title="拖动排序">⠿</button><b></b><input aria-label="步骤名称" placeholder="步骤名称" maxlength="160"><button type="button" title="上移">↑</button><button type="button" title="下移">↓</button><button type="button" title="删除步骤">×</button></div>' +
      '<div class="plan-row"><select aria-label="步骤执行者"></select><label><input type="checkbox">关键步骤</label></div>' +
      '<textarea rows="2" aria-label="执行说明" placeholder="执行说明（可选）" maxlength="3000"></textarea><input aria-label="验收条件" placeholder="验收条件，如编译通过且登录测试成功" maxlength="1500">';
    const [title, checkpoint, criteria] = row.querySelectorAll('input');
    title.value = step.title || ''; criteria.value = step.criteria || ''; checkpoint.checked = !!step.checkpoint;
    row.querySelector('textarea').value = step.detail || '';
    const select = row.querySelector('select');
    select.append(new Option('跟随会话选择', ''));
    for (const child of get('assistant-target-select').children) if (!child.disabled) select.append(child.cloneNode(true));
    select.value = step.target || '';
    if (select.selectedIndex < 0) { select.append(new Option('执行者不可用，请重新选择', step.target)); select.value = step.target; }
    const options=element('div',null,'plan-row wb-verify');
    const verify=element('select'), rework=element('select');
    verify.setAttribute('aria-label','验收命令');
    rework.setAttribute('aria-label','失败返工');
    verify.append(new Option('模型验收 · 不运行命令',''));
    for(const config of assistantProjectById(activeAssistantChat().projectId)?.runConfigs||[]){
      if(config.type && config.type!=='command')continue;
      const option=new Option('验收 · '+config.name,config.name);option.title=config.command;verify.append(option);
    }
    if(step.verify) {
      verify.value=step.verify.name;
      if(verify.selectedIndex<0)verify.selectedIndex=0;
    }
    const hint=element('small');
    verify.onchange=()=>{hint.textContent=verify.value?'自动运行 '+verify.selectedOptions[0].title+' · 输出会写入聊天，限时 5 分钟':'可在项目运行配置中添加普通测试命令';};
    verify.onchange();
    rework.dataset.initial=String(step.rework||0);
    title.onchange=renumber;
    options.append(verify,rework);row.append(options,hint);
    const [grip, up, down, remove] = row.querySelectorAll('button');
    up.onclick = () => { if (row.previousElementSibling) row.previousElementSibling.before(row); renumber(); };
    down.onclick = () => { if (row.nextElementSibling) row.nextElementSibling.after(row); renumber(); };
    remove.onclick = () => { row.remove(); renumber(); };
    grip.ondragstart = e => { e.dataTransfer.setData('text/plain', 'step'); row.classList.add('moving'); };
    grip.ondragend = () => row.classList.remove('moving');
    row.ondragover = e => {
      const moving = body.querySelector('.moving');
      if (!moving || moving === row) return;
      e.preventDefault();
      if (e.clientY < row.getBoundingClientRect().top + row.offsetHeight / 2) row.before(moving);
      else row.after(moving);
      renumber();
    };
    return row;
  }
  function renumber() {
    const count = Number(body.dataset.done);
    const rows=[...body.querySelectorAll('.plan-edit-step')];
    const completed=count ? done(plan()) : [];
    rows.forEach((row,i)=>{
      const el=row.querySelector('.wb-verify select:last-child');
      const target=el.selectedOptions[0]?.targetRow;
      const previous=target ? count+rows.indexOf(target)+1 : Number(el.dataset.initial || el.value);
      delete el.dataset.initial;
      el.replaceChildren(new Option('失败时重试本步','0'));
      for(let n=1;n<=count+i;n++){
        const ref=rows[n-count-1];
        const title=ref?.querySelector('input').value || completed[n-1]?.title || '';
        const option=new Option('退回第 '+n+' 步 · '+title.slice(0,22),String(n));
        option.targetRow=ref;
        el.append(option);
      }
      el.value=previous<=count+i && (!target || rows.includes(target))?String(previous):'0';
    });
    body.querySelectorAll('.plan-edit-step b').forEach((node,i) => { node.textContent = String(count+i+1).padStart(2,'0'); });
  }
  function readEditor() {
    return { title: get('plan-name').value.trim(), goal: get('plan-goal').value.trim(), mode: get('plan-mode').value,
      steps: [...body.querySelectorAll('.plan-edit-step')].map(row => {
        const [title, checkpoint, criteria] = row.querySelectorAll('input');
        return { title: title.value.trim(), detail: row.querySelector('textarea').value.trim(), criteria: criteria.value.trim(),
          verifyName:row.querySelector('.wb-verify select').value, rework:Number(row.querySelector('.wb-verify select:last-child').value), checkpoint: checkpoint.checked, target: row.querySelector('select').value };
      }) };
  }
  function editor(replace = false) {
    editing = true;
    const existing = replace ? null : plan();
    const chat = activeAssistantChat();
    const token = ++generation;
    get('plan-heading').textContent = existing ? '调整开发计划' : '新建开发计划';
    get('plan-subtitle').textContent = '按顺序执行，可为每一步单独指定智能体或协作编排。保存后再确认开始。';
    tabs.replaceChildren(); actions.replaceChildren(); get('plan-interactions').replaceChildren(); delete get('plan-interactions').dataset.ids; warn();
    body.innerHTML = '<div class="plan-row"><input id="plan-name" aria-label="计划名称" maxlength="100" placeholder="计划名称"><select id="plan-mode" aria-label="执行方式"></select></div>' +
      '<textarea id="plan-goal" rows="3" maxlength="8000" placeholder="描述需要完成的需求，或根据已有聊天生成计划" aria-label="需求"></textarea>' +
      '<div class="plan-row plan-generate"></div><div id="plan-editor-list"></div>';
    const list = get('plan-editor-list'), name = get('plan-name'), goal = get('plan-goal'), mode = get('plan-mode');
    for (const [value, label] of Object.entries(modes)) mode.append(new Option(label, value));
    name.value = existing?.title || ''; goal.value = existing?.goal || chat.draft || ''; mode.value = existing?.mode || 'auto';
    mode.onchange = () => {
      body.dataset.mode = mode.value;
      get('plan-subtitle').textContent = {
        auto: '验收通过后自动执行下一步，结果不明确时暂停并请你确认。',
        checkpoint: '勾选需要验收的关键步骤，其他步骤自动执行。',
        manual: '每步执行后等待你验收，通过后再执行下一步。',
      }[mode.value];
    };
    mode.onchange();
    body.dataset.done = existing ? done(existing).length : 0;
    if (existing?.notes.length) goal.after(element('p', '补充要求\n' + existing.notes.join('\n'), 'plan-note'));
    if (+body.dataset.done) list.before(element('small', '已保留 ' + body.dataset.done + ' 个完成步骤，仅编辑后续工作。'));
    const add = () => { const row = makeStep(); list.append(row); renumber(); row.querySelector('input').focus(); };
    for (const step of existing?.steps || []) if (step.status !== 'completed') list.append(makeStep(step));
    if (!list.childElementCount) list.append(makeStep());
    renumber();
    const generate = useHistory => perform(async id => {
      const before = readEditor();
      if (!useHistory && !before.goal) throw new Error('请先填写需求');
      body.inert = true; get('plan-subtitle').textContent = '正在分析需求并生成步骤…';
      try {
        const { draft } = await post(id, { action: 'generate', ...before, useHistory, replace });
        if (token !== generation || !dialog.open || activeId !== id) return;
        name.value = before.title || draft.title; goal.value = draft.goal;
        list.replaceChildren(...draft.steps.map(step=>makeStep({...step,verify:null,rework:0}))); renumber();
      } finally {
        body.inert = false;
        if (token === generation) mode.onchange();
      }
    });
    body.querySelector('.plan-generate').append(button('AI 拆分步骤', () => generate(false)), button('根据对话生成', () => generate(true)));
    if (existing || replace) footer('返回', () => { editing = false; render(); });
    footer('＋ 添加步骤', add);
    footer('保存计划', async () => {
      const value = readEditor();
      if (!value.title) value.title = value.goal.slice(0, 40);
      if (await command('save', { ...value, replace })) {
        if (chat.title === '新对话') chat.title = value.title.slice(0, 60);
        if (chat.draft && value.goal === chat.draft.trim()) { chat.draft = ''; get('assistant-input').value = ''; }
        chat.updatedAt = new Date().toISOString();
        persistAssistantState(); renderAssistantProjectContext(); renderAssistantConversations();
      }
    }, true);
    body.scrollTop = 0;
  }

  function showInteractions() {
    const box = get('plan-interactions');
    const items = active().interactions || [];
    const ids = items.map(item => item.id).join(',');
    if (box.dataset.ids === ids) return;
    box.dataset.ids = ids;
    box.replaceChildren(...items.map(item => createAssistantInteractionCard(activeId, item, async (chatId, interaction, choice, text) => {
      try {
        await request('/api/assistant/interactions/' + interaction.id + '/respond', {
          method: 'POST', body: JSON.stringify({ chatId, choiceId: choice.id, customText: text }),
        });
        await refresh(chatId);
      } catch (err) { warn(err.message); }
    })));
  }
  function render() {
    const p = plan();
    if (!p) return editor();
    const chat = activeAssistantChat();
    const top = body.scrollTop;
    const expanded = new Set([...body.querySelectorAll('details[open]')].map(el => el.dataset.key));
    get('plan-heading').textContent = p.title;
    get('plan-subtitle').textContent = [states[p.status], '完成 ' + amount(p), modes[p.mode],
      '累计 ' + assistantDuration(p.attempts.reduce((sum,a) => sum+a.elapsedMs,0))].join('   ·   ');
    showInteractions();
    tabs.replaceChildren();
    ['开发计划','执行过程','文件改动'].forEach((name,index) => {
      const b = button(name, () => { tab = index; body.scrollTop = 0; render(); });
      b.setAttribute('aria-pressed', String(tab === index));
      tabs.append(b);
    });
    tabs.append(button('会话详情 ↗', renderAssistantTaskDetails));
    body.replaceChildren(); actions.replaceChildren();
    if (!tab) {
      const goal = element('details', null, 'plan-goal');
      goal.dataset.key = 'goal'; goal.open = expanded.has('goal');
      goal.append(element('summary', p.goal), element('p', p.goal));
      goal.ontoggle = () => { goal.firstChild.textContent = goal.open ? '收起需求' : p.goal; };
      body.append(goal);
      if (p.notes.length) body.append(element('p', '补充要求\n' + p.notes.join('\n'), 'plan-note'));
      if (p.notice) body.append(element('p', p.notice, 'plan-note'));
      p.steps.forEach((s,i) => {
        const row = element('details', null, 'plan-step');
        row.dataset.key = s.id; row.dataset.state = s.status;
        row.open = expanded.has(s.id) || s.status === 'review';
        const title = element('summary');
        const target = [...get('assistant-target-select').options].find(o => o.value === s.target)?.textContent;
        const time = (s.elapsedMs || 0) + (s.status === 'running' ? Math.max(0, Date.now()-s.startedAt) : 0);
        title.append(element('b', s.status === 'completed' ? '✓' : String(i+1).padStart(2,'0')),
          element('strong', s.title), element('small', [s.executor || target || '跟随会话', s.checkpoint && p.mode === 'checkpoint' ? '关键步骤' : '', time ? assistantDuration(time) : ''].filter(Boolean).join(' · ')),
          element('span', s.repair && s.status === 'running' ? '修复 ' + s.repair + '/3' : states[s.status]));
        row.append(title);
        if(s.verify)row.append(element('p','自动验收 · '+s.verify.command));
        if(s.rework)row.append(element('p','失败时退回第 '+s.rework+' 步 · 已返工 '+(s.returns||0)+' 次'));
        if (s.detail) row.append(element('p', s.detail));
        row.append(element('small','验收条件'),element('p',s.criteria || '根据步骤目标检查结果并给出证据'));
        if (s.summary) row.append(element('small','本步交付'),element('p',s.summary));
        body.append(row);
      });
      if (running(activeId)) body.append(element('small','可以关闭窗口，计划会在后台执行。通过聊天框补充要求后，本步结束时暂停。'));
    } else {
      const attempts = [...p.attempts];
      const step = p.steps.find(s => s.status === 'running');
      if (step) attempts.push({ id: step.id, title: step.title, verdict:'running', trace:active().progress?.steps || [] });
      for (const a of attempts.reverse()) {
        const message = chat.messages.find(m => m.id === a.messageId);
        const trace = a.trace || message?.executionTrace?.steps || [];
        const section = element('article', null, 'plan-record');
        section.append(element('strong', a.title + (a.repair ? ' · 修复 ' + a.repair : '') + ' · ' + states[a.verdict]));
        if (tab === 1) {
          for (const entry of trace) section.append(element('p', (states[entry.status] || '记录') + '  ' + entry.title));
          if(a.returnTo)section.append(element('p','已退回第 '+a.returnTo+' 步'));
          if(a.evidence)section.append(element('pre',a.evidence.name+' · 退出码 '+a.evidence.code+'\n'+a.evidence.output,'wb-output'));
          if (a.summary) section.append(element('p', a.summary, 'plan-note'));
        } else {
          const files = new Map();
          for (const entry of trace) for (const file of assistantExecutionFiles(entry)) {
            if (file.action !== 'read' && entry.status !== 'failed') files.set(file.path, file);
          }
          for (const file of files.values()) section.append(assistantFileReferenceButton(file, chat));
          if (!files.size) continue;
        }
        body.append(section);
      }
      if (!body.childElementCount) body.append(element('p', tab === 1 ? '还没有执行记录。' : '还没有记录到文件改动。'));
    }
    body.scrollTop = top;
    if (['completed','stopped'].includes(p.status)) footer('新建计划', () => editor(true), true);
    else {
      if (p.status !== 'stopping') footer('终止计划', () => command('stop'));
      if (['draft','paused','failed'].includes(p.status)) footer(p.adjust ? '按补充调整' : '编辑计划', () => editor(), p.adjust);
      if (p.status === 'running') footer('本步结束后暂停', () => command('pause'), true);
      if (p.status === 'review' || (p.status === 'failed' && !p.adjust)) footer('重试本步', () => command('retry'), p.status === 'failed');
      if (p.status === 'review') footer('验收通过', () => command('approve'), true);
      if (['draft','paused'].includes(p.status) && !p.adjust) footer(p.status === 'draft' ? '开始执行' : '继续执行', () => command('run'), true);
    }
  }
  async function open() {
    if (!assistantHistory.ready || busy) return;
    const id = activeId;
    await refresh(id, true);
    if (id !== activeId) return;
    editing = false; tab = 0; warn(); body.scrollTop = 0;
    render();
    if (!dialog.open) dialog.showModal();
  }
  get('plan-button').onclick = get('plan-open').onclick = open;
  get('plan-close').onclick = () => dialog.close();
  dialog.onclose = () => { generation++; editing = false; };
  window.assistantPlans = { open, activate, running, supplement, resume, refresh, badge, current: id => cache.get(id)?.plan, has: id => Boolean(cache.get(id)?.plan) };
  activate(activeAssistantChat());
})();
