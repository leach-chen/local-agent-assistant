'use strict';

function createProjectRunner({ request, editProject }) {
  const get = id => document.getElementById(id);
  const controls = get('project-run-controls');
  const menu = get('project-run-menu');
  const toggle = get('project-run-toggle');
  const run = get('assistant-project-run-button');
  const stop = get('assistant-project-run-stop');
  const logs = get('project-run-logs');
  const panel = get('assistant-project-run-panel');
  const output = get('assistant-project-run-output');
  const status = get('assistant-project-run-status');
  const rows = get('project-run-rows');
  const add = get('project-run-add');
  const selected = new Map();
  const labels = { running: '运行中', completed: '已完成', failed: '运行失败', stopped: '已停止', idle: '未运行' };
  let project, snapshot = {}, timer, revision = 0, busy = false;

  function addRow(config = {}) {
    const row = document.createElement('div');
    row.innerHTML = '<input aria-label="配置名称" maxlength="40" placeholder="名称，如启动前端"><input aria-label="运行命令" maxlength="4096" spellcheck="false" placeholder="例如 npm run dev"><button type="button" class="dialog-close" title="删除命令" aria-label="删除命令">×</button>';
    const [name, command, remove] = row.children;
    const type=document.createElement('select');type.setAttribute('aria-label','运行类型');
    const url=document.createElement('input');url.placeholder='预览地址，例如 http://localhost:5173';url.setAttribute('aria-label','预览地址');
    const group=document.createElement('textarea');group.rows=3;group.placeholder='每行一条命令，最多 8 条，同时启动';group.setAttribute('aria-label','组合命令');
    for(const [value,label] of Object.entries({command:'普通命令',static:'静态 HTML',web:'Web 项目',backend:'后端服务',android:'Android',group:'组合运行'}))type.append(new Option(label,value));
    type.value=config.type||'command';url.value=config.url||'';group.value=config.type==='group'?config.command:'';
    row.append(type,url);
    type.onchange=()=>{
      url.hidden=type.value!=='web';
      command.hidden=type.value==='group';
      if (command.hidden) row.append(group);
      else group.remove();
      command.placeholder=({static:'相对路径，如 index.html',android:'编译安装命令，如 gradlew installDebug',web:'启动命令，如 npm run dev',backend:'服务启动命令'})[type.value]||'例如 npm test';
    };
    type.onchange();
    name.value = config.name || '';
    command.value = config.command || '';
    remove.onclick = () => { row.remove(); add.disabled = false; };
    rows.append(row);
    add.disabled = rows.childElementCount >= 20;
    return name;
  }
  add.onclick = () => addRow().focus();
  function fillEditor(item) {
    rows.replaceChildren();
    add.disabled = false;
    for (const config of item?.runConfigs || []) addRow(config);
    if (!rows.childElementCount) addRow();
  }
  function readEditor() {
    return [...rows.children].map(row => ({
      name: row.children[0].value.trim(), type:row.children[3].value,url:row.children[4].value.trim(), command: (row.children[3].value==='group'?row.children[5]:row.children[1]).value.trim(),
    })).filter(config => config.name || config.command);
  }

  const choice = () => project.runConfigs.find(c => c.name === (selected.get(project.id)||localStorage.getItem('wb-run:'+project.id))) || project.runConfigs[0];
  const endpoint = () => '/api/assistant/projects/' + encodeURIComponent(project.id) + '/run';
  function closeMenu() {
    menu.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
  }
  function configure() {
    closeMenu();
    void editProject(project);
    requestAnimationFrame(() => (rows.querySelector('input') || add).focus());
  }
  get('project-run-edit').onclick = configure;
  toggle.onclick = () => {
    if (!menu.hidden) return closeMenu();
    const options = get('project-run-options');
    options.replaceChildren();
    for (const config of project.runConfigs) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = config.name;
      button.title = config.command;
      button.setAttribute('aria-pressed', String(config === choice()));
      button.onclick = () => {
        selected.set(project.id, config.name);localStorage.setItem('wb-run:'+project.id,config.name);
        closeMenu();
        render();
        run.focus();
      };
      options.append(button);
    }
    menu.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
  };
  document.addEventListener('pointerdown', e => { if (!menu.hidden && !controls.contains(e.target)) closeMenu(); });
  controls.addEventListener('focusout', e => { if (e.relatedTarget && !controls.contains(e.relatedTarget)) closeMenu(); });
  controls.addEventListener('keydown', e => { if (e.key === 'Escape') { closeMenu(); toggle.focus(); } });

  function render() {
    const config = choice();
    const active = snapshot.running;
    const preview = get('assistant-project-preview');
    preview.classList.toggle('running', Boolean(active));
    preview.title = active ? '项目预览 · 运行中' : '项目预览';
    preview.setAttribute('aria-label', preview.title);
    get('project-run-name').textContent = active ? '运行中' : config?.name || '配置运行';
    run.title = active ? '查看运行日志 · ' + snapshot.name : config ? '运行 ' + config.command : '编辑运行配置';
    run.disabled = toggle.disabled = stop.disabled = busy;
    stop.hidden = !active;
    logs.hidden = !snapshot.runId || active;
    logs.setAttribute('aria-expanded', String(!panel.hidden));
    get('assistant-project-run-command-label').textContent = snapshot.command || config?.command || '';
    if (snapshot.status==='failed' && snapshot.runId && panel.dataset.reported!==snapshot.runId && snapshot.output?.length) {
      panel.dataset.reported=snapshot.runId;
      window.taskCenter?.anomaly('项目运行失败',snapshot.name+'\n'+snapshot.output.join('\n'));
    }
    status.textContent = labels[snapshot.status] || '未运行';
    status.classList.toggle('failed', snapshot.status === 'failed');
    if (panel.hidden || !snapshot.output) return;
    const text = snapshot.output.join('\n') || '暂无输出';
    if (output.textContent === text) return;
    const follow = output.scrollTop + output.clientHeight >= output.scrollHeight - 12;
    output.textContent = text;
    if (follow) output.scrollTop = output.scrollHeight;
  }
  // Invalidate in-flight reads when switching projects or starting/stopping a command.
  async function refresh() {
    clearTimeout(timer);
    const token = ++revision;
    try {
      const data = await request(endpoint() + '/status' + (panel.hidden && localStorage.getItem('tc-sense')!=='1' ? '?output=0' : ''));
      if (token !== revision) return;
      snapshot = data;
      render();
    } catch (error) {
      if (token !== revision) return;
      status.textContent = error.message;
    }
    if (snapshot.running) timer = setTimeout(refresh, panel.hidden ? 2500 : 850);
  }
  function sync(item) {
    if (project === item) return;
    const changed = project?.id !== item?.id;
    // A branch/status refresh replaces the project object while the menu may be open.
    if (changed || (!menu.hidden && JSON.stringify(project?.runConfigs) !== JSON.stringify(item?.runConfigs))) closeMenu();
    project = item;
    controls.hidden = !item?.directory;
    if (changed) {
      clearTimeout(timer);
      revision++;
      snapshot = {};
      busy = false;
      panel.hidden = true;
      output.textContent = '';
    }
    if (controls.hidden) return;
    render();
    if (changed) void refresh();
  }
  async function changeRun(stopping) {
    if (busy) return;
    const config = choice();
    if (!stopping && !config) return configure();
    if(!stopping && config.type==='static')return window.workbench.preview(config.command);
    clearTimeout(timer);
    const token = ++revision;
    busy = true;
    closeMenu();
    showPanel(true);
    render();
    status.textContent = stopping ? '正在停止…' : '正在启动…';
    if (!stopping) output.textContent = '';
    try {
      const data = await request(endpoint() + (stopping ? '/stop' : ''), {
        method: 'POST', body: JSON.stringify(stopping ? { runId: snapshot.runId } : { name: config.name }),
      });
      if (token !== revision) return;
      busy = false;
      if (!stopping) {
        snapshot = data;
        if(config.type==='web')window.workbench.preview(config.url,true);
        if(config.type==='android')openAssistantToolDrawer('android-mirroring');
      }
      render();
      await refresh();
    } catch (error) {
      if (token !== revision) return;
      busy = false;
      render();
      status.textContent = error.message;
      status.classList.add('failed');
      if (snapshot.running) timer = setTimeout(refresh, 2500);
    }
  }
  run.onclick = () => snapshot.running ? showPanel(true) : changeRun(false);
  stop.onclick = () => changeRun(true);
  logs.onclick = () => showPanel(panel.hidden);
  get('assistant-project-run-close').onclick = () => showPanel(false);

  const handle = get('project-run-resizer');
  let height = 200, drag;
  function resize(value) {
    const max = Math.max(90, panel.parentElement.clientHeight - get('assistant-form').offsetHeight - 145);
    height = Math.round(Math.min(max, Math.max(90, value)));
    panel.style.height = height + 'px';
    handle.setAttribute('aria-valuemin', '90');
    handle.setAttribute('aria-valuemax', String(max));
    handle.setAttribute('aria-valuenow', String(height));
  }
  function showPanel(open) {
    panel.hidden = !open;
    logs.setAttribute('aria-expanded', String(open));
    if (!open) return;
    resize(height);
    if (!busy) void refresh();
  }
  handle.onpointerdown = e => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, y: e.clientY, height };
  };
  handle.onpointermove = e => { if (drag?.id === e.pointerId) resize(drag.height + drag.y - e.clientY); };
  handle.onlostpointercapture = () => { drag = null; };
  handle.onkeydown = e => {
    if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    resize(height + (e.key === 'ArrowUp' ? 24 : -24));
  };
  new ResizeObserver(() => { if (!panel.hidden) resize(height); }).observe(panel.parentElement);
  return { fillEditor, readEditor, sync };
}
