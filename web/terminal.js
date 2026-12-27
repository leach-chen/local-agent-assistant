'use strict';

(() => {
  const tabsElement = document.getElementById('terminal-tabs');
  const frame = document.getElementById('terminal-frame');
  const newButton = document.getElementById('terminal-new');
  const clearButton = document.getElementById('terminal-clear');
  const status = document.getElementById('terminal-status');
  const MAX_TERMINALS = 10;
  const terminals = [];
  let active = null;
  window.workbenchTerminalText=()=>{
    const term=active?.terminal,buffer=term?.buffer?.active;
    if(!buffer)return '';
    if(term.hasSelection())return term.getSelection();
    const out=[];
    for(let i=Math.max(0,buffer.length-200);i<buffer.length;i++)out.push(buffer.getLine(i)?.translateToString(true)||'');
    return out.join('\n').trim();
  };
  let sequence = 0;

  const theme = {
    background: '#101719', foreground: '#e0e9e8', cursor: '#73c5b7',
    selectionBackground: '#345752', black: '#182224', red: '#d46b68',
    green: '#78bf9d', yellow: '#d6b66b', blue: '#78a9ca',
    magenta: '#bd8fc0', cyan: '#71bdb7', white: '#d8e1e0',
  };
  function terminalTheme() {
    return document.documentElement.dataset.theme === 'dark'
      ? { ...theme, background: '#080808', foreground: '#d8d8d8', cursor: '#c6d4cb', selectionBackground: '#3c4640', black: '#121212', white: '#d8d8d8' }
      : theme;
  }
  window.addEventListener('themechange', () => {
    for (const session of terminals) session.terminal.options.theme = terminalTheme();
  });

  function setStatus(label, kind) {
    status.replaceChildren();
    const indicator = document.createElement('span');
    indicator.className = `status-indicator ${kind}`;
    const text = document.createElement('span');
    text.textContent = label;
    status.append(indicator, text);
  }

  function send(session, message) {
    if (session.socket && session.socket.readyState === WebSocket.OPEN) {
      session.socket.send(JSON.stringify(message));
    }
  }

  function fit(session) {
    if (!session || session.container.hidden || window.location.hash !== '#terminal') return false;
    const frameRect = frame.getBoundingClientRect();
    const containerRect = session.container.getBoundingClientRect();
    if (frameRect.width < 40 || frameRect.height < 40 || containerRect.width < 40 || containerRect.height < 40) return false;
    try {
      const previousCols = session.terminal.cols;
      const previousRows = session.terminal.rows;
      session.fitAddon.fit();
      if (session.started && (session.terminal.cols !== previousCols || session.terminal.rows !== previousRows)) {
        send(session, { type: 'resize', cols: session.terminal.cols, rows: session.terminal.rows });
      }
      return true;
    } catch {
      return false;
    }
  }

  function updateControls() {
    clearButton.disabled = !active;
    if (!active) {
      setStatus('未启动', 'idle');
      newButton.disabled = terminals.length >= MAX_TERMINALS;
      return;
    }
    setStatus(active.started ? `运行中 · ${active.shell}` : (active.connecting ? '正在连接' : '未启动'),
      active.started ? 'online' : (active.connecting ? 'warning' : 'idle'));
    newButton.disabled = terminals.length >= MAX_TERMINALS;
  }

  function renderTabs() {
    tabsElement.replaceChildren();
    for (const session of terminals) {
      const tab = document.createElement('div');
      tab.className = `terminal-tab${session === active ? ' active' : ''}`;
      tab.setAttribute('role', 'presentation');
      const select = document.createElement('button');
      select.className = 'terminal-tab-select';
      select.type = 'button';
      select.setAttribute('role', 'tab');
      select.setAttribute('aria-selected', String(session === active));
      select.textContent = session.label;
      select.addEventListener('click', () => activate(session));
      const close = document.createElement('button');
      close.className = 'terminal-tab-close';
      close.type = 'button';
      close.title = `关闭${session.label}`;
      close.setAttribute('aria-label', `关闭${session.label}`);
      close.textContent = '×';
      close.addEventListener('click', () => void closeSession(session));
      tab.append(select, close);
      tabsElement.append(tab);
    }
    newButton.disabled = terminals.length >= MAX_TERMINALS;
  }

  function activate(session) {
    if (!terminals.includes(session)) return;
    active = session;
    for (const item of terminals) item.container.hidden = item !== session;
    renderTabs();
    updateControls();
    requestAnimationFrame(() => {
      if (fit(session)) session.terminal.focus();
    });
  }

  async function closeSession(session) {
    const index = terminals.indexOf(session);
    if (index < 0) return;
    if (!(await window.siteDialog.confirm(`确定关闭“${session.label}”吗？该终端中的当前显示内容将不再保留。`, {
      title: '关闭终端', confirmLabel: '关闭终端', danger: true, tone: 'warning',
    }))) return;
    if (session.socket) session.socket.close(1000, 'terminal tab closed');
    session.terminal.dispose();
    session.container.remove();
    terminals.splice(index, 1);
    if (active === session) active = terminals[Math.max(0, index - 1)] || null;
    if (active) activate(active);
    renderTabs();
    updateControls();
  }

  function createSession() {
    if (terminals.length >= MAX_TERMINALS) return;
    const container = document.createElement('div');
    container.className = 'terminal-instance';
    container.hidden = true;
    frame.append(container);
    const terminal = new Terminal({
      cursorBlink: false,
      cursorStyle: 'block',
      cursorInactiveStyle: 'block',
      convertEol: true,
      scrollback: 5000,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: 13,
      theme: terminalTheme(),
    });
    const fitAddon = new FitAddon.FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(container);
    container.addEventListener('dragover', (event) => {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
    });
    container.addEventListener('drop', (event) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      event.stopPropagation();
      setStatus('浏览器无法获取拖入文件的完整路径，请复制文件路径后粘贴到终端。', 'warning');
    });
    terminal.writeln('本机终端已就绪。启动后可输入命令，Ctrl-C 中断当前进程。');
    const session = {
      id: ++sequence,
      label: `终端 ${sequence}`,
      container,
      terminal,
      fitAddon,
      socket: null,
      started: false,
      connecting: false,
      shell: '',
    };
    terminal.onData((data) => send(session, { type: 'input', data }));
    terminals.push(session);
    activate(session);
    renderTabs();
    updateControls();
    start(session);
  }

  function start(session) {
    if (!session || (session.socket && session.socket.readyState <= WebSocket.OPEN)) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    session.socket = new WebSocket(`${protocol}//${window.location.host}/terminal`);
    session.connecting = true;
    updateControls();
    session.socket.addEventListener('open', () => {
      fit(session);
      send(session, {
        type: 'start',
        cwd: new URLSearchParams(window.location.search).get('cwd') || undefined,
        cols: session.terminal.cols, rows: session.terminal.rows,
      });
    });
    session.socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        session.terminal.writeln('\r\n终端服务返回了无法识别的数据。');
        return;
      }
      if (message.type === 'ready') {
        session.started = true;
        session.connecting = false;
        session.shell = message.shell;
        if (session === active) {
          updateControls();
          session.terminal.focus();
        }
      } else if (message.type === 'output') {
        session.terminal.write(message.data);
      } else if (message.type === 'clear') {
        session.terminal.clear();
      } else if (message.type === 'error') {
        session.terminal.writeln(`\r\n${message.message}`);
        session.connecting = false;
        session.started = false;
        if (session === active) setStatus('启动失败', 'error');
      } else if (message.type === 'exit') {
        session.terminal.writeln(`\r\n[终端已退出，状态码 ${message.exitCode}]`);
      }
    });
    session.socket.addEventListener('error', () => {
      session.terminal.writeln('\r\n无法连接本机终端服务。');
      if (session === active) setStatus('连接失败', 'error');
    });
    session.socket.addEventListener('close', () => {
      session.socket = null;
      session.started = false;
      session.connecting = false;
      if (session === active) updateControls();
    });
  }

  newButton.addEventListener('click', createSession);
  clearButton.addEventListener('click', () => active?.terminal.clear());
  window.addEventListener('resize', () => { for (const session of terminals) fit(session); });
  if ('ResizeObserver' in window) {
    new ResizeObserver(() => {
      if (active && window.location.hash === '#terminal') fit(active);
    }).observe(frame);
  }
  window.addEventListener('hashchange', () => {
    if (window.location.hash !== '#terminal') return;
    if (!active) createSession();
    else requestAnimationFrame(() => fit(active));
  });
  if (window.location.hash === '#terminal') createSession();
})();
