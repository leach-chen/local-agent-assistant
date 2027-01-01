'use strict';

const byId = (id) => document.getElementById(id);
const embeddedToolName = window.embeddedTool;
if (embeddedToolName) {
  document.documentElement.classList.add('embedded-tool');
  document.documentElement.classList.toggle('tool-expanded', window.frameElement?.dataset.expanded === 'true');
  if (!window.location.hash) window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${embeddedToolName}`);
}
const credentialForm = byId('credentials-form');
const testForm = byId('test-form');
let renderedMessageIds = '';
let renderedConversationIds = '';
let renderedDeviceState = '';
let latestStatus = null;
let updateCommand = '';
const announcedUpdateVersions = new Set();
let directAccessDirty = false;
let credentialsDirty = false;
let assistantFilePreviewSequence = 0;
const ASSISTANT_STORAGE_KEY = 'local-agent-assistant-chats-v2';
const ASSISTANT_PANEL_COLLAPSED_KEY = 'local-agent-assistant-conversations-collapsed-v1';
const ASSISTANT_PROJECTS_COLLAPSED_KEY = 'local-agent-assistant-projects-collapsed-v1';
const UNASSIGNED_ASSISTANT_PROJECT_ID = '__unassigned__';
const ASSISTANT_CHAT_DRAG_TYPE = 'application/x-local-agent-assistant-chat';
let assistantDraggedChatId = '';
const MAX_ASSISTANT_CHATS = 50;
const RECENT_ASSISTANT_TOOLS_KEY = 'local-agent-assistant-recent-tools-v1';
const RECENT_ASSISTANT_TOOLS_LIMIT = 6;
let assistantProgressSaveTimer = 0;
let assistantPageLeaving = false;
let assistantTaskPanelCollapsed = localStorage.getItem('assistant-task-panel-collapsed') === '1';
const assistantMessageViewport = { chatId: '', visible: false, followLatest: true, observer: null };

const assistantCommandByTool = new Map(ASSISTANT_COMMANDS.map(command => [command.tool, command]));

const ASSISTANT_TOOL_GROUPS = new Map();
for (const command of ASSISTANT_COMMANDS) {
  if (!ASSISTANT_TOOL_GROUPS.has(command.group)) ASSISTANT_TOOL_GROUPS.set(command.group, []);
  ASSISTANT_TOOL_GROUPS.get(command.group).push(command);
}

const ASSISTANT_TOOL_LABELS = Object.fromEntries(ASSISTANT_COMMANDS.map(item => [item.tool, item.title]));

function readRecentAssistantTools() {
  try {
    const value = JSON.parse(localStorage.getItem(RECENT_ASSISTANT_TOOLS_KEY) || '[]');
    return Array.isArray(value) ? [...new Set(value)].filter(tool => assistantCommandByTool.has(tool)).slice(0, RECENT_ASSISTANT_TOOLS_LIMIT) : [];
  } catch { return []; }
}

function recordRecentAssistantTool(tool) {
  if (!assistantCommandByTool.has(tool) || embeddedToolName) return;
  const recent = [tool, ...readRecentAssistantTools().filter(item => item !== tool)].slice(0, RECENT_ASSISTANT_TOOLS_LIMIT);
  try { localStorage.setItem(RECENT_ASSISTANT_TOOLS_KEY, JSON.stringify(recent)); } catch {}
  renderRecentAssistantTools();
}

function renderRecentAssistantTools() {
  const section = byId('assistant-recent-tools');
  const recent = readRecentAssistantTools().filter(projectToolAvailable);
  section.hidden = !recent.length;
  section.querySelector('div').replaceChildren(...recent.map(tool => {
    const item = assistantCommandByTool.get(tool);
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = item.title;
    button.title = item.detail;
    button.onclick = () => openAssistantToolDrawer(tool);
    return button;
  }));
}

function clearRecentAssistantTools(event) {
  event.preventDefault();
  try { localStorage.removeItem(RECENT_ASSISTANT_TOOLS_KEY); } catch { return; }
  renderRecentAssistantTools();
  if (byId('assistant-command-palette').open) {
    renderAssistantCommandList(byId('assistant-command-search').value);
    byId('assistant-command-search').focus();
  } else byId('assistant-all-tools').querySelector('summary')?.focus({ preventScroll: true });
}
byId('assistant-recent-tools').querySelector('.recent-tools-clear').onclick = clearRecentAssistantTools;

function appendAssistantCommandBadge(parent, command) {
  if (!command.mcp) return;
  const badge = document.createElement('span');
  badge.className = 'assistant-tool-badge';
  badge.title = '支持 MCP · ' + command.mcp;
  badge.setAttribute('aria-label', badge.title);
  parent.append(badge);
}
let initialProjectContext;

function assistantExecutionFiles(step) {
  let files = Array.isArray(step?.files) ? step.files : [];
  if (!files.length && step?.kind === 'file') {
    const match = String(step.title || '').match(/(?:更新|修改|新增|删除)文件[：:]\s*(.+?)(?:\s*·.*)?$/);
    if (match) files = [{ path: match[1], action: 'update', line: 1 }];
  }
  if (window.AssistantFileReferences?.normalizeFiles) return window.AssistantFileReferences.normalizeFiles(files);
  return files.slice(0, 30).filter(file => typeof file?.path === 'string' && file.path.length <= 4096 && !/[\u0000-\u001f]/.test(file.path))
    .map(file => ({ path: file.path, line: Math.max(1, Number(file.line) || 1), action: ['add', 'update', 'delete', 'rename', 'read'].includes(file.action) ? file.action : 'update' }));
}
function newAssistantChatId() {
  return globalThis.crypto?.randomUUID?.() || `web-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
const ASSISTANT_ATTACHMENT_LIMIT_MB = 50;
const ASSISTANT_ATTACHMENT_COUNT = 20;
const ASSISTANT_ATTACHMENT_COUNT_ERROR = `每条消息最多添加 ${ASSISTANT_ATTACHMENT_COUNT} 个附件。`;
function normalizeAssistantAttachments(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((attachment) => attachment
    && /^[0-9a-f-]{36}$/i.test(attachment.id)
    && typeof attachment.filename === 'string')
    .slice(0, ASSISTANT_ATTACHMENT_COUNT)
    .map((attachment) => ({
      id: attachment.id,
      filename: attachment.filename.slice(0, 180),
      mimeType: typeof attachment.mimeType === 'string' ? attachment.mimeType : 'application/octet-stream',
      size: Number(attachment.size) || 0,
      previewable: attachment.previewable === true,
    }));
}
function normalizeAssistantGeneratedFiles(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((file) => file
    && /^[0-9a-f-]{36}$/i.test(file.id)
    && typeof file.filename === 'string'
    && typeof file.path === 'string')
    .slice(0, 12)
    .map((file) => ({
      id: file.id,
      filename: file.filename.slice(0, 180),
      path: file.path.slice(0, 4096),
      mimeType: typeof file.mimeType === 'string' ? file.mimeType : 'application/octet-stream',
      size: Number(file.size) || 0,
      previewable: file.previewable === true,
      sourceType: file.sourceType === 'markdown-document' ? 'markdown-document' : 'file',
    }));
}
function normalizeAssistantMessages(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((message) => ['user', 'assistant', 'error'].includes(message?.role)
    && typeof message.text === 'string')
    .map((message) => ({
      ...message,
      createdAt: typeof message.createdAt === 'string' && Number.isFinite(Date.parse(message.createdAt))
        ? message.createdAt
        : '',
      attachments: normalizeAssistantAttachments(message.attachments),
      generatedFiles: normalizeAssistantGeneratedFiles(message.generatedFiles),
      executionTrace: normalizeAssistantExecutionTrace(message.interrupted && message.executionTrace ? { ...message.executionTrace, outcome: 'disconnected' } : message.executionTrace),
    }));
}
function normalizeAssistantSkillIds(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(id)))].slice(0, 10);
}
function projectChatTarget(projectId) {
  return (projectId && assistantProjectById(projectId)?.defaultAssistantTarget) || 'project';
}
function assistantChatBusy(id) {
  return assistantRequestStates.has(id) || Boolean(window.assistantPlans?.running(id));
}
function isEmptyAssistantChat(chat) {
  return chat._historyLoaded !== false && !chat.messageCount && !chat.messages.length && !chat.draft;
}
function newAssistantChat(projectId = '') {
  const now = new Date().toISOString();
  return { id: newAssistantChatId(), title: '新对话', projectId, assistantTarget: projectChatTarget(projectId), messages: [], draft: '', skillIds: [], createdAt: now, updatedAt: now, _historyLoaded: true };
}
function normalizeAssistantChat(value) {
  if (!value || !/^[A-Za-z0-9_-]{16,80}$/.test(value.id)) return null;
  const createdAt = Number.isFinite(Date.parse(value.createdAt)) ? value.createdAt : new Date().toISOString();
  const updatedAt = Number.isFinite(Date.parse(value.updatedAt)) ? value.updatedAt : createdAt;
  const messages = normalizeAssistantMessages(value.messages);
  const pending = value.pendingResponse && typeof value.pendingResponse === 'object' ? value.pendingResponse : null;
  const resumable = pending && (typeof pending.taskId === 'string' && /^[A-Za-z0-9_-]{16,220}$/.test(pending.taskId)
    || typeof pending.requestId === 'string' && /^[A-Za-z0-9_-]{16,80}$/.test(pending.requestId));
  if (pending && !resumable) {
    messages.push({ role: 'assistant', text: String(value.pendingResponse.text || ''), interrupted: true,
      projectId: value.pendingResponse.projectId ?? value.projectId ?? '',
      executionTrace: normalizeAssistantExecutionTrace({ ...value.pendingResponse.executionTrace, outcome: 'disconnected' }),
      createdAt: value.pendingResponse.createdAt || updatedAt });
  }
  return {
    id: value.id,
    title: typeof value.title === 'string' && value.title.trim() ? value.title.trim().slice(0, 60) : '新对话',
    projectId: typeof value.projectId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(value.projectId) ? value.projectId : '',
    assistantTarget: typeof value.assistantTarget === 'string' ? value.assistantTarget : 'project',
    messages,
    ...(value.followupSubmission && typeof value.followupSubmission.id === 'string' ? { followupSubmission: value.followupSubmission } : {}),
    ...(resumable ? { pendingResponse: pending } : {}),
    draft: typeof value.draft === 'string' ? value.draft.slice(0, 8000) : '',
    skillIds: normalizeAssistantSkillIds(value.skillIds),
    createdAt,
    updatedAt,
  };
}
function loadAssistantState() {
  try {
    const saved = JSON.parse(localStorage.getItem(ASSISTANT_STORAGE_KEY) || '{}');
    const chats = Array.isArray(saved.chats)
      ? saved.chats.map(normalizeAssistantChat).filter(Boolean).slice(0, MAX_ASSISTANT_CHATS)
      : [];
    if (chats.length) {
      const activeChatId = chats.some((chat) => chat.id === saved.activeChatId) ? saved.activeChatId : chats[0].id;
      return { activeChatId, chats, sqliteCache: saved.sqliteCache === true, outbox: Array.isArray(saved.outbox) ? saved.outbox : [] };
    }
  } catch {}
  const chat = newAssistantChat();
  return { activeChatId: chat.id, chats: [chat] };
}
const assistantState = embeddedToolName ? { activeChatId: '', chats: [] } : loadAssistantState();
void fetch('/api/storage-paths').then(response => response.ok ? response.json() : Promise.reject()).then(data => {
  if (byId('app-storage-root')) byId('app-storage-root').textContent = data.paths.root;
}).catch(() => { if (byId('app-storage-root')) byId('app-storage-root').textContent = '目录读取失败，请刷新重试。'; });
let assistantPendingAttachments = [];
let assistantUploadsInFlight = 0;
let assistantUploadBytesInFlight = 0;
const assistantRequestStates = new Map();
let assistantHistory;
for (const chat of assistantState.chats) if (chat.pendingResponse) {
  const pending = chat.pendingResponse;
  assistantRequestStates.set(chat.id, {
    requestId: pending.requestId || '', taskId: pending.taskId || '', background: pending.background === true,
    currentTurnId: pending.currentTurnId, followupMode: pending.followupMode,
    projectId: pending.projectId ?? chat.projectId, streamedText: String(pending.text || ''),
    startedAt: Number(pending.startedAt) || Date.parse(pending.createdAt) || Date.now(), lastEventAt: Date.now(),
    status: '正在恢复后台任务…', recovering: true, executionSteps: pending.executionTrace?.steps || [],
    interactions: [], progressSteps: [], progressSequence: 0, traceOpen: false,
  });
}
let assistantAvailableSkills = [];
let assistantExtensionsLoaded = false;
let assistantProjects = [];
let assistantProjectsLoaded = false;
const projectRunner = createProjectRunner({ request, editProject: openAssistantProjectDialog });
const assistantProjectStatusRequests = new Set();
let assistantConversationMenuChatId = '';
let assistantProjectMenuId = '';
let assistantProjectRepositoryPaths = [];
let assistantEditingProject = null;
let assistantProjectDirectoryPicking = false;
let assistantRenamingChatId = '';
let assistantConversationPanelCollapsed = false;
let assistantCollapsedProjectIds = new Set();
let assistantInputComposing = false;
try { assistantConversationPanelCollapsed = localStorage.getItem(ASSISTANT_PANEL_COLLAPSED_KEY) === 'true'; } catch {}
try {
  assistantCollapsedProjectIds = new Set(JSON.parse(localStorage.getItem(ASSISTANT_PROJECTS_COLLAPSED_KEY) || '[]'));
} catch {}

function activeAssistantChat() {
  let chat = assistantState.chats.find((item) => item.id === assistantState.activeChatId);
  if (!chat) {
    chat = newAssistantChat();
    assistantState.chats.unshift(chat);
    assistantState.activeChatId = chat.id;
  }
  return chat;
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
  return data;
}

function npmUpdateCommand(packageName) {
  const platform = navigator.userAgentData?.platform || navigator.platform || '';
  const isMac = /mac/i.test(platform) && !(navigator.maxTouchPoints > 1);
  return `${isMac ? 'sudo ' : ''}npm install -g ${packageName}@latest --registry=https://registry.npmjs.org/`;
}

async function showUpdateNotification(update, repeat = false) {
  if (!repeat && announcedUpdateVersions.has(update.latestVersion)) return;
  announcedUpdateVersions.add(update.latestVersion);
  const command = npmUpdateCommand(update.packageName);
  await window.siteDialog.prompt(`当前版本 v${update.currentVersion}，发现新版本 v${update.latestVersion}。可在本机终端执行以下命令升级，完成后重启服务。`, command, {
    title: `发现新版本 v${update.latestVersion}`, inputLabel: '升级命令', readOnly: true,
    cancelLabel: '稍后再说', confirmLabel: '复制升级命令', submitBusyLabel: '正在复制…',
    onSubmit: async value => {
      try { await navigator.clipboard.writeText(value); }
      catch { throw new Error('浏览器未允许自动复制，请手动复制上方命令。'); }
    },
  });
}

async function refreshUpdateStatus(force = false, { background = false, notify = false, repeatPrompt = false } = {}) {
  const status = byId('update-check-status');
  const button = byId('check-update-button');
  if (force && !background) {
    status.textContent = '正在检查 npm 仓库…';
    button.disabled = true;
  }
  try {
    const update = await request(`/api/update-status${force ? '?refresh=1' : ''}`, { cache: 'no-store' });
    const sidebarUpdate = byId('sidebar-update');
    const copyButton = byId('copy-update-command');
    sidebarUpdate.classList.toggle('update-available', update.updateAvailable);
    copyButton.hidden = !update.updateAvailable;
    const assistantCopyButton = byId('assistant-copy-update');
    if (assistantCopyButton) assistantCopyButton.hidden = !update.updateAvailable;
    if (update.state === 'unpublished') {
      status.textContent = `当前版本 v${update.currentVersion} · npm 上尚未发布`;
    } else if (update.state === 'ready' && update.updateAvailable) {
      status.textContent = `发现新版 v${update.latestVersion}`;
      updateCommand = npmUpdateCommand(update.packageName);
      if (notify) void showUpdateNotification(update, repeatPrompt).catch(() => {});
    } else if (update.state === 'ready') {
      status.textContent = `已是最新版本 v${update.currentVersion}`;
    } else if (update.state === 'error') {
      status.textContent = `检查失败：${update.error}`;
    } else {
      status.textContent = `当前版本 v${update.currentVersion} · 检查中`;
    }
  } catch (error) {
    status.textContent = `检查失败：${error.message}`;
  } finally {
    const assistantUpdateStatus = byId('assistant-update-status');
    if (assistantUpdateStatus) assistantUpdateStatus.textContent = status.textContent;
    if (!background) button.disabled = false;
  }
}

function setIndicator(id, state) {
  byId(id).className = `status-indicator ${state}`;
}

// Both layouts use the same inline SVG so the eyes inherit the shared animation.
document.querySelector('.assistant-workbench-brand').prepend(document.querySelector('.sidebar .brand-mark').cloneNode(true));

function renderConnectionStatus(connected) {
  const dot = byId('brand-connection-dot');
  const label = byId('brand-connection-label');
  dot.classList.toggle('connected', Boolean(connected));
  label.textContent = connected ? '机器人已连接' : '机器人未连接';
  dot.title = connected ? '机器人已连接' : '机器人未连接';
  const assistantStatus = byId('assistant-connection-status');
  if (assistantStatus) {
    assistantStatus.title = label.textContent;
    const assistantDot = assistantStatus.querySelector('.brand-connection-dot');
    assistantDot?.classList.toggle('connected', Boolean(connected));
    byId('assistant-connection-label').textContent = label.textContent;
  }
  const systemDot = byId('assistant-system-connection-dot');
  const systemLabel = byId('assistant-system-connection-label');
  if (systemDot) systemDot.classList.toggle('connected', Boolean(connected));
  if (systemLabel) systemLabel.textContent = connected ? '机器人已连接' : '机器人未连接';
}

function renderTaskStatus(count) {
  const activeTaskCount = Math.max(0, Number(count) || 0);
  const running = activeTaskCount > 0;
  document.querySelector('.app-shell').classList.toggle('task-running', running);
  for (const label of [byId('brand-status-label'), byId('assistant-brand-task')]) {
    label.hidden = !running;
    label.textContent = running ? '任务执行中' : '';
    label.title = running ? `${activeTaskCount} 项任务正在执行` : '';
  }
  byId('brand-connection-label').hidden = running;
  byId('assistant-connection-label').hidden = running;
  byId('listen-status-value').classList.toggle('task-active', running);
  if (running) {
    byId('listen-label').textContent = activeTaskCount === 1 ? '正在执行任务' : `正在执行 ${activeTaskCount} 项任务`;
    byId('listen-detail').textContent = '正在处理钉钉机器人消息';
    setIndicator('listen-indicator', 'running');
    return;
  }

  if (!latestStatus) return;
  const centralWorker = latestStatus.mode === 'worker' && latestStatus.connectionMode === 'central';
  const configured = latestStatus.configured;
  byId('listen-label').textContent = centralWorker
    ? (latestStatus.connected ? '待命接收任务' : '连接中')
    : (latestStatus.connected ? '正在监听' : (configured ? '等待连接' : '等待配置'));
  byId('listen-detail').textContent = centralWorker ? '中央服务任务通道' : 'Stream 模式长连接';
  setIndicator('listen-indicator', latestStatus.connected ? 'online' : (configured ? 'warning' : 'idle'));
}

function updateMessageTaskTimes(messages) {
  const byMessageId = new Map(messages.map((message) => [message.id, message]));
  for (const element of document.querySelectorAll('.message-task-time')) {
    const message = byMessageId.get(element.dataset.messageId);
    if (!message) continue;
    const startedAt = Date.parse(message.taskStartedAt);
    const end = message.executionStatus === 'running' ? Date.now() : Date.parse(message.finishedAt);
    const seconds = Math.max(0, Math.floor((end - startedAt) / 1000));
    if (!Number.isFinite(seconds)) continue;
    const duration = seconds >= 3600 ? `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分`
      : seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
    const quietSince = Math.max(Date.parse(message.lastActivityAt || message.taskStartedAt),
      Date.parse(message.taskPhaseStartedAt || message.taskStartedAt));
    const quiet = Date.now() - quietSince;
    const showQuiet = message.executionStatus === 'running' && message.taskPhase !== 'queued'
      && message.taskPhase !== 'cancelling' && quiet >= 120000;
    element.textContent = `已用时 ${duration}${showQuiet ? ` · ${Math.floor(quiet / 60000)} 分钟没有新输出，长任务可能仍在运行，可手动取消` : ''}`;
    element.classList.toggle('task-quiet', showQuiet);
  }
}

function renderMessages(messages) {
  const nextState = JSON.stringify(messages.map((message) => [
    message.id,
    message.result,
    message.quotedText,
    message.imageAttachments,
    message.mediaAttachments,
    message.replyStatus,
    message.replyError,
    message.executionStatus,
    message.canCancel,
    message.taskPhase,
    message.taskProgress,
    message.cancellationRequestedAt,
  ]));
  if (nextState === renderedMessageIds) { updateMessageTaskTimes(messages); return; }
  renderedMessageIds = nextState;
  const list = byId('message-list');
  list.replaceChildren();
  if (!messages.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = '<span class="empty-icon">↘</span><span>还没有收到消息</span>';
    list.append(empty);
    return;
  }

  for (const message of messages) {
    const item = document.createElement('article');
    item.className = 'message-row';
    const source = document.createElement('span');
    source.className = `message-source ${message.source === 'dingtalk' ? 'source-dingtalk' : 'source-test'}`;
    source.textContent = message.source === 'dingtalk' ? '钉钉' : (message.source === 'web-outbound' ? '网页发送' : '网页测试');
    const body = document.createElement('div');
    body.className = 'message-body';
    const headline = document.createElement('div');
    headline.className = 'message-meta';
    const sender = document.createElement('strong');
    sender.textContent = message.senderStaffId
      ? `${message.sender || '未知用户'}（工号：${message.senderStaffId}）`
      : (message.sender || '未知用户');
    const time = document.createElement('time');
    time.dateTime = message.receivedAt;
    time.textContent = new Date(message.receivedAt).toLocaleString();
    headline.append(sender, time);
    const text = document.createElement('p');
    text.className = 'message-text';
    text.textContent = message.text;
    body.append(headline, text);
    if (message.quotedText) {
      const quote = document.createElement('blockquote');
      quote.className = 'message-quote';
      const quoteLabel = document.createElement('strong');
      quoteLabel.textContent = '引用内容';
      const quoteText = document.createElement('span');
      quoteText.textContent = message.quotedText;
      quote.append(quoteLabel, quoteText);
      body.append(quote);
    }
    for (const attachment of message.imageAttachments || []) {
      if (attachment.id) {
        const image = document.createElement('img');
        image.className = 'message-image';
        image.src = `/api/message-media/${encodeURIComponent(attachment.id)}`;
        image.alt = attachment.filename || '钉钉图片';
        image.loading = 'lazy';
        image.addEventListener('click', () => window.open(image.src, '_blank', 'noopener,noreferrer'));
        body.append(image);
      } else if (attachment.error) {
        const warning = document.createElement('p');
        warning.className = 'message-image-error';
        warning.textContent = `图片接收失败：${attachment.error}`;
        body.append(warning);
      }
    }
    for (const attachment of message.mediaAttachments || []) {
      const media = document.createElement('section');
      media.className = 'message-media';
      const heading = document.createElement('div');
      heading.className = 'message-media-heading';
      const label = { audio: '语音', video: '视频', file: '文件' }[attachment.kind] || '附件';
      const name = document.createElement('strong');
      name.textContent = `${label} · ${attachment.filename || '未命名附件'}`;
      heading.append(name);
      if (attachment.id) {
        const url = `/api/message-media/${encodeURIComponent(attachment.id)}`;
        const download = document.createElement('a');
        download.href = `${url}?download=1`;
        download.textContent = '下载';
        download.download = attachment.filename || '附件';
        heading.append(download);
        media.append(heading);
        const detail = document.createElement('span');
        detail.className = 'message-media-detail';
        detail.textContent = attachment.size >= 1024 * 1024
          ? `${(attachment.size / (1024 * 1024)).toFixed(1)} MB`
          : `${Math.max(1, Math.ceil(attachment.size / 1024))} KB`;
        media.append(detail);
        if (['audio', 'video'].includes(attachment.kind)) {
          const player = document.createElement(attachment.kind);
          player.controls = true;
          player.preload = 'none';
          player.src = url;
          player.addEventListener('error', () => {
            detail.textContent += ' · 当前浏览器无法播放，请下载后查看';
          }, { once: true });
          media.append(player);
        }
      } else {
        media.append(heading);
      }
      if (attachment.transcription) {
        const transcription = document.createElement('p');
        transcription.className = 'message-media-transcription';
        transcription.textContent = `语音识别：${attachment.transcription}`;
        media.append(transcription);
      }
      if (attachment.error) {
        const warning = document.createElement('p');
        warning.className = 'message-image-error';
        warning.textContent = `${label}接收失败：${attachment.error}`;
        media.append(warning);
      }
      body.append(media);
    }
    const result = document.createElement('p');
    result.className = 'message-result';
    result.textContent = message.result;
    body.append(result);
    if (message.taskStartedAt) {
      const task = document.createElement('div');
      task.className = 'message-task-status';
      const detail = document.createElement('span');
      const statusLabels = { completed: '已完成', cancelled: '已取消', interrupted: '已中断', 'timed-out': '已超时', failed: '执行失败' };
      detail.textContent = message.executionStatus === 'running'
        ? message.taskProgress || '正在运行…'
        : statusLabels[message.executionStatus] || '已结束';
      const elapsed = document.createElement('span');
      elapsed.className = 'message-task-time';
      elapsed.dataset.messageId = message.id;
      task.append(detail, elapsed);
      if (message.canCancel) {
        const stop = document.createElement('button');
        stop.type = 'button';
        stop.className = 'secondary-button message-task-stop';
        stop.textContent = message.cancellationRequestedAt ? '正在取消…' : '取消任务';
        stop.disabled = Boolean(message.cancellationRequestedAt);
        stop.addEventListener('click', async () => {
          stop.disabled = true;
          stop.textContent = '正在取消…';
          try {
            await request(`/api/messages/${encodeURIComponent(message.id)}/stop`, { method: 'POST' });
            await refresh();
          } catch (error) {
            stop.disabled = false;
            stop.textContent = '重试取消';
            detail.textContent = error.message || '取消失败，请重试';
          }
        });
        task.append(stop);
      }
      body.append(task);
    }
    if (message.source === 'dingtalk' && message.replyStatus !== 'not-applicable') {
      const reply = document.createElement('p');
      reply.className = `reply-state reply-${message.replyStatus || 'pending'}`;
      const labels = {
        pending: '正在准备回复…',
        sending: '正在回复钉钉会话…',
        sent: '已回复到钉钉会话',
        failed: `回复失败：${message.replyError || '未知错误'}`,
      };
      reply.textContent = labels[message.replyStatus] || '回复状态未知';
      body.append(reply);
    }
    item.append(source, body);
    list.append(item);
  }
  updateMessageTaskTimes(messages);
}

function persistAssistantState() {
  for (const chat of assistantState.chats) {
    const state = assistantRequestStates.get(chat.id);
    if (state && !state.completed) chat.pendingResponse = { text: state.streamedText || '', projectId: state.projectId ?? chat.projectId,
      requestId: state.requestId || '', taskId: state.taskId || '', currentTurnId: state.currentTurnId, followupMode: state.followupMode, background: state.background === true, startedAt: state.startedAt,
      executionTrace: assistantTraceSnapshot(state, 'stopped'), createdAt: new Date(state.startedAt).toISOString() };
    else delete chat.pendingResponse;
  }
  if (!assistantHistory?.ready) return;
  assistantHistory.schedule();
  cacheAssistantState();
}

function cacheAssistantState() {
  if (!assistantHistory?.ready) return;
  // SQLite owns complete history. This bounded copy only speeds up recovery
  // and remembers the active conversation in this browser.
  try {
    const chats = assistantState.chats.map(({ messages, ...chat }) => ({ ...chat, messages: messages.slice(-20) }));
    localStorage.setItem(ASSISTANT_STORAGE_KEY, JSON.stringify({ activeChatId: assistantState.activeChatId, sqliteCache: true, chats, outbox: assistantHistory.outbox() }));
  } catch {} // Browser quota cannot prevent the independent database write.
}

function scheduleAssistantProgressSave() {
  if (assistantProgressSaveTimer) return;
  assistantProgressSaveTimer = setTimeout(() => { assistantProgressSaveTimer = 0; persistAssistantState(); }, 300);
}
window.addEventListener('pagehide', () => { assistantPageLeaving = true; persistAssistantState(); assistantHistory?.keepalive(); });

function formatAssistantConversationTime(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const today = new Date();
  const sameDay = date.getFullYear() === today.getFullYear()
    && date.getMonth() === today.getMonth()
    && date.getDate() === today.getDate();
  return sameDay
    ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString([], { month: '2-digit', day: '2-digit' });
}

function deriveAssistantChatTitle(text, attachments) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (normalized) return normalized.length > 26 ? `${normalized.slice(0, 26)}…` : normalized;
  const filename = attachments?.[0]?.filename || '';
  return filename ? `分析 ${filename}`.slice(0, 60) : '新对话';
}

function assistantInteractionBlocked() {
  if (!assistantHistory?.ready) return true;
  if (assistantUploadsInFlight) {
    byId('assistant-status').textContent = '请等待附件上传完成。';
    return true;
  }
  if (assistantPendingAttachments.length) {
    byId('assistant-status').textContent = '请先发送或移除当前会话中待发送的附件。';
    return true;
  }
  return false;
}

function assistantProjectById(id) {
  return assistantProjects.find((project) => project.id === id) || null;
}

function persistAssistantCollapsedProjects() {
  try { localStorage.setItem(ASSISTANT_PROJECTS_COLLAPSED_KEY, JSON.stringify([...assistantCollapsedProjectIds])); } catch {}
}

function renderAssistantProjectContext() {
  const chat = activeAssistantChat();
  window.assistantPlans?.activate(chat);
  window.workbench?.activate(chat);
  const select = byId('assistant-project-select');
  const knownProjectIds = new Set(assistantProjects.map((project) => project.id));
  if (assistantProjectsLoaded && chat.projectId && !knownProjectIds.has(chat.projectId)) {
    chat.projectId = '';
    persistAssistantState();
  }
  select.replaceChildren();
  for (const project of assistantProjects) select.append(new Option(project.name, project.id));
  select.append(new Option('未归属', ''));
  select.value = chat.projectId || '';
  byId('assistant-new-chat').title = '新建对话 · ' + (select.selectedOptions[0]?.textContent || '未归属');
  select.disabled = assistantChatBusy(chat.id) || assistantUploadsInFlight > 0;
  select.title = select.disabled ? '任务执行或附件上传期间暂不可更改归属' : '选择当前会话所属项目或未归属';
  const project = assistantProjectById(chat.projectId);
  const targetSelect = byId('assistant-target-select');
  if (targetSelect) {
    const selectedTarget = chat.assistantTarget || 'project';
    for (const option of targetSelect.querySelectorAll('[data-unavailable-target]')) option.remove();
    if (![...targetSelect.options].some(option => option.value === selectedTarget)) {
      const label = targetSelect.dataset.targetsError ? '所选智能体加载失败，请重试'
        : targetSelect.dataset.targetsLoaded ? '所选智能体已停用或删除，请重新选择' : '正在加载所选智能体…';
      const option = new Option(label, selectedTarget);
      option.disabled = true; option.dataset.unavailableTarget = 'true'; targetSelect.append(option);
    }
    targetSelect.value = selectedTarget;
    targetSelect.disabled = assistantChatBusy(chat.id);
    targetSelect.title = '选择智能体或协作编排';
  }
  renderAssistantProjectBranch(project);
  renderAssistantWorkbench();
}
window.addEventListener('assistant-targets-updated', () => renderAssistantProjectContext());

function renderAssistantProjectBranch(project) {
  const branch = byId('assistant-project-branch');
  const name = project?.branch || '';
  branch.hidden = !name;
  branch.querySelector('span:last-child').textContent = name;
  branch.title = name;
  byId('assistant-project-actions').hidden = !project;
  const git = byId('assistant-project-git');
  const count = byId('assistant-git-count');
  git.hidden = !project?.gitRepos?.length;
  const total = project?.gitRepos?.every(repo => Number.isInteger(repo.changeCount))
    ? project.gitRepos.reduce((sum, repo) => sum + repo.changeCount, 0) : null;
  count.hidden = total === null;
  count.textContent = total === null ? '' : String(total);
  git.classList.toggle('has-changes', total > 0);
  git.title = total === null ? 'Git 改动' : 'Git 改动 · ' + total + ' 个文件';
  git.setAttribute('aria-label', git.title);
  for (const tab of byId('assistant-tool-tabs').children) tab.hidden = !projectToolAvailable(tab.dataset.tool);
  renderRecentAssistantTools();
  if (project && project.branch === undefined) void refreshAssistantProjectStatus(project);
}

function projectToolAvailable(tool) {
  if (tool === 'git') return !byId('assistant-project-git').hidden;
  if (tool === 'preview') return !byId('assistant-project-actions').hidden;
  return true;
}

function updateActiveProjectStatus() {
  if (document.hidden || window.embeddedTool || !byId('assistant-form').getClientRects().length) return;
  const project = assistantProjectById(activeAssistantChat().projectId);
  void window.workbench?.refreshIssueCount();
  if (project) void refreshAssistantProjectStatus(project);
}
window.addEventListener('focus', updateActiveProjectStatus);
if (!window.embeddedTool) setInterval(() => {
  const chat = activeAssistantChat();
  const project = assistantProjectById(chat.projectId);
  if (project && Date.now() - (project.lastStatus || 0) >= (assistantChatBusy(chat.id) ? 4000 : 28000)) updateActiveProjectStatus();
}, 5000);

async function refreshAssistantProjectStatus({ id, directory }) {
  const key = JSON.stringify([id, directory]);
  if (assistantProjectStatusRequests.has(key)) return;
  assistantProjectStatusRequests.add(key);
  let gitRepos;
  try {
    const { project } = await request(`/api/assistant/projects/${encodeURIComponent(id)}/status`, { signal: AbortSignal.timeout(10000) });
    if (project.directory === directory) gitRepos = project.repositories.map((repo, index) => ({ ...repo, index })).filter(repo => repo.isGitRepository);
  } catch {}
  finally { assistantProjectStatusRequests.delete(key); }
  // A list refresh may replace the project object while Git is still running.
  const current = assistantProjectById(id);
  if (!current || current.directory !== directory) return;
  current.lastStatus = Date.now();
  if (gitRepos) current.gitRepos = gitRepos;
  current.branch = current.gitRepos?.[0]?.branch || '';
  if (activeAssistantChat().projectId === id) renderAssistantProjectBranch(current);
}

async function refreshAssistantProjects() {
  try {
    const data = await request('/api/assistant/projects');
    assistantProjects = Array.isArray(data.projects) ? data.projects : [];
    assistantProjectsLoaded = true;
  } catch (error) {
    byId('assistant-status').textContent = `项目读取失败：${error.message}`;
  }
  renderAssistantProjectContext();
  renderAssistantConversations();
}

async function openAssistantProjectDialog(project = null) {
  assistantEditingProject = project;
  byId('assistant-project-dialog-title').textContent = project ? '编辑项目' : '创建项目';
  byId('assistant-project-id').value = project?.id || '';
  byId('assistant-project-name').value = project?.name || '';
  projectRunner.fillEditor(project);
  assistantProjectRepositoryPaths = (project?.repositories?.length
    ? project.repositories.map((repository) => repository.path)
    : project?.directory ? [project.directory] : []);
  renderAssistantProjectFolders();
  byId('assistant-project-message').textContent = '';
  const dialog = byId('assistant-project-dialog');
  const loadId = `${Date.now()}-${Math.random()}`;
  dialog.dataset.memoryLoad = loadId;
  const memorySelect = byId('assistant-project-memory');
  const defaultTarget = byId('assistant-project-default-target');
  defaultTarget.replaceChildren(new Option('正在读取智能体…', ''));
  defaultTarget.disabled = true;
  const knowledgeMode = byId('assistant-project-knowledge-mode');
  knowledgeMode.value = project ? project.knowledgeBaseIds == null ? 'all' : project.knowledgeBaseIds.length ? 'selected' : 'none' : 'none';
  knowledgeMode.disabled = true;
  byId('assistant-project-knowledge-options').replaceChildren();
  byId('assistant-project-knowledge-options').hidden = knowledgeMode.value !== 'selected';
  byId('assistant-project-knowledge-hint').textContent = '正在读取智能配置中的本地知识库…';
  const submit = byId('assistant-project-form').querySelector('button[type="submit"]');
  memorySelect.replaceChildren(new Option('正在读取记忆项目…', ''));
  memorySelect.disabled = true; submit.disabled = true;
  dialog.showModal();
  requestAnimationFrame(() => byId('assistant-project-name').focus());
  try {
    const [data, knowledge, targets] = await Promise.all([
      request('/api/assistant/memory-projects'), request('/api/assistant/knowledge-bases'), window.loadAssistantTargets(),
    ]);
    if (dialog.dataset.memoryLoad !== loadId || !dialog.open) return;
    if (targets) {
      window.fillAssistantTargets(defaultTarget, targets, project?.defaultAssistantTarget);
      defaultTarget.disabled = false;
    } else {
      defaultTarget.replaceChildren(new Option('智能体加载失败，保留原设置', project?.defaultAssistantTarget || 'project'));
    }
    memorySelect.replaceChildren(new Option('仅使用全局记忆', ''));
    for (const entry of data.projects) memorySelect.append(new Option(entry.name, entry.id));
    memorySelect.value = project?.memoryProjectId || '';
    const options = byId('assistant-project-knowledge-options');
    for (const root of knowledge.knowledgeBases) {
      const label = document.createElement('label'); label.className = 'assistant-project-knowledge-option';
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.value = root.id;
      checkbox.checked = project?.knowledgeBaseIds == null || project.knowledgeBaseIds.includes(root.id);
      const text = document.createElement('span');
      const title = document.createElement('strong'); title.textContent = root.name; title.title = root.path;
      const description = document.createElement('small'); description.textContent = root.description || root.path;
      text.append(title, description); label.append(checkbox, text); options.append(label);
    }
    if (!knowledge.knowledgeBases.length) {
      const empty = document.createElement('small'); empty.style.padding = '10px'; empty.textContent = '暂无本地知识库，请先在智能配置中添加并保存。'; options.append(empty);
    }
    const selectedIds = new Set(knowledge.knowledgeBases.map(root => root.id));
    byId('assistant-project-knowledge-hint').textContent = project?.knowledgeBaseIds?.some(id => !selectedIds.has(id))
      ? '部分本地知识库已从智能配置中移除，保存后将取消这些关联。'
      : '来源于智能配置，开发时根据问题按需只读查阅。';
    knowledgeMode.disabled = false;
    memorySelect.disabled = false; submit.disabled = false;
  } catch (error) {
    if (dialog.dataset.memoryLoad === loadId) byId('assistant-project-message').textContent = `项目知识配置读取失败：${error.message}，请关闭后重试。`;
  }
}
window.openAssistantProjectDialog = openAssistantProjectDialog;

function closeAssistantProjectDialog() {
  byId('assistant-project-dialog').close();
}

function renderAssistantProjectFolders() {
  const list = byId('assistant-project-folder-list');
  list.replaceChildren();
  assistantProjectRepositoryPaths.forEach((directory, index) => {
    const name = directory.split(/[\\/]/).filter(Boolean).at(-1) || directory;
    const row = document.createElement('li');
    row.className = 'assistant-project-folder-row';
    row.title = directory;
    row.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7V5a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 2h18"/></svg>';
    const label = document.createElement('span');
    label.className = 'assistant-project-folder-name'; label.textContent = name;
    row.append(label);
    if (index === 0) {
      const badge = document.createElement('span'); badge.className = 'assistant-project-folder-default'; badge.textContent = '默认'; row.append(badge);
    }
    const open = document.createElement('button');
    open.type = 'button'; open.className = 'assistant-project-folder-open';
    open.title = `打开目录：${directory}`; open.setAttribute('aria-label', `打开目录 ${name}`);
    open.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7V5a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v2M3 9h12M15 14h6m-3-3 3 3-3 3"/><path d="M3 9v10a2 2 0 0 0 2 2h7"/></svg>';
    open.addEventListener('click', () => void openAssistantProjectDirectory(assistantEditingProject, directory, byId('assistant-project-message')));
    row.append(open);
    const remove = document.createElement('button');
    remove.type = 'button'; remove.className = 'assistant-project-folder-remove'; remove.textContent = '×';
    remove.title = '从项目移除此目录'; remove.setAttribute('aria-label', `移除目录 ${name}`);
    remove.addEventListener('click', () => {
      assistantProjectRepositoryPaths.splice(index, 1);
      byId('assistant-project-message').textContent = '';
      renderAssistantProjectFolders();
      const buttons = list.querySelectorAll('.assistant-project-folder-remove');
      (buttons[Math.min(index, buttons.length - 1)] || byId('assistant-project-pick-directory')).focus();
    });
    row.append(remove); list.append(row);
  });
  const picker = byId('assistant-project-pick-directory');
  picker.disabled = assistantProjectDirectoryPicking || assistantProjectRepositoryPaths.length >= 10;
  picker.querySelector('span').textContent = assistantProjectDirectoryPicking ? '正在选择…' : '添加目录';
}

async function pickAssistantProjectDirectory() {
  const dialog = byId('assistant-project-dialog');
  const picker = byId('assistant-project-pick-directory');
  if (!dialog.open || picker.disabled) return;
  const dialogVersion = dialog.dataset.memoryLoad;
  const message = byId('assistant-project-message');
  assistantProjectDirectoryPicking = true; renderAssistantProjectFolders(); message.textContent = '';
  try {
    const { directory } = await window.localDirectoryHandles.request('select');
    if (!directory || !dialog.open || dialog.dataset.memoryLoad !== dialogVersion) return;
    const repositories = assistantProjectRepositoryPaths;
    const pathKey = value => /^(?:[a-z]:[\\/]|\\\\)/i.test(value)
      ? value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : value.replace(/\/+$/, '') || '/';
    if (repositories.some(value => pathKey(value) === pathKey(directory.path))) {
      message.textContent = '该目录已在列表中。'; return;
    }
    if (repositories.length >= 10) { message.textContent = '每个项目最多关联 10 个代码仓库。'; return; }
    repositories.push(directory.path);
  } catch (error) {
    if (dialog.open && dialog.dataset.memoryLoad === dialogVersion) message.textContent = `选择目录失败：${error.message}`;
  } finally { assistantProjectDirectoryPicking = false; renderAssistantProjectFolders(); }
}

async function deleteAssistantProject(project) {
  if (assistantState.chats.some((chat) => chat.projectId === project.id && assistantChatBusy(chat.id))) {
    byId('assistant-status').textContent = '该项目下有会话正在回复，请完成后再删除项目。';
    return;
  }
  const chatCount = assistantState.chats.filter((chat) => chat.projectId === project.id).length;
  const confirmed = await window.siteDialog.confirm(
    chatCount
      ? `删除项目“${project.name}”？${chatCount} 个现有会话将保留并移到“未归属”，关联知识记忆和代码目录均会保留。`
      : `删除项目“${project.name}”？关联知识记忆和代码目录均会保留。`,
    { title: '删除项目', confirmLabel: '删除项目', danger: true, tone: 'danger' },
  );
  if (!confirmed) return;
  try {
    await request(`/api/assistant/projects/${encodeURIComponent(project.id)}`, { method: 'DELETE' });
    for (const chat of assistantState.chats) {
      if (chat.projectId === project.id) chat.projectId = '';
    }
    assistantCollapsedProjectIds.delete(project.id);
    assistantProjectMenuId = '';
    persistAssistantCollapsedProjects();
    persistAssistantState();
    await refreshAssistantProjects();
  } catch (error) {
    byId('assistant-status').textContent = `项目删除失败：${error.message}`;
  }
}

async function openAssistantProjectDirectory(project, directory = project?.directory, status = byId('assistant-status')) {
  if (!directory) return;
  if (project) { assistantProjectMenuId = ''; renderAssistantConversations(); }
  status.textContent = '正在打开目录…';
  try {
    await request('/api/local-file-locations/open-directory', {
      method: 'POST', body: JSON.stringify({ rootPath: directory, kind: 'directory' }),
    });
    status.textContent = '已在文件管理器中打开目录。';
  } catch (error) { status.textContent = `打开目录失败：${error.message}`; }
}

function renderAssistantSkillOptions() {
  const list = byId('assistant-skill-options');
  const chat = activeAssistantChat();
  const availableIds = new Set(assistantAvailableSkills.map((skill) => skill.id));
  const selected = assistantExtensionsLoaded ? chat.skillIds.filter((id) => availableIds.has(id)) : chat.skillIds;
  if (selected.length !== chat.skillIds.length) {
    chat.skillIds = selected;
    persistAssistantState();
  }
  byId('assistant-skill-label').textContent = selected.length ? `Skill ${selected.length}` : 'Skill';
  list.replaceChildren();
  if (!assistantAvailableSkills.length) {
    const empty = document.createElement('div');
    empty.className = 'assistant-skill-empty';
    empty.textContent = assistantExtensionsLoaded ? '请先在智能配置中添加 Skill' : '正在读取 Skill 配置…';
    list.append(empty);
    return;
  }
  const busy = assistantChatBusy(chat.id);
  for (const skill of assistantAvailableSkills) {
    const label = document.createElement('label');
    label.className = 'assistant-skill-option';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = skill.id;
    input.checked = selected.includes(skill.id);
    input.disabled = busy;
    const name = document.createElement('strong');
    name.textContent = skill.name;
    input.addEventListener('change', () => {
      const active = activeAssistantChat();
      active.skillIds = [...list.querySelectorAll('input:checked')].map((item) => item.value).slice(0, 10);
      persistAssistantState();
      byId('assistant-skill-label').textContent = active.skillIds.length ? `Skill ${active.skillIds.length}` : 'Skill';
    });
    label.append(input, name);
    if (skill.description) {
      const description = document.createElement('small');
      description.textContent = skill.description;
      label.append(description);
    }
    list.append(label);
  }
}

async function refreshAssistantExtensions() {
  try {
    const data = await request('/api/assistant/extensions');
    assistantAvailableSkills = Array.isArray(data.skills) ? data.skills : [];
    assistantExtensionsLoaded = true;
  } catch {}
  renderAssistantSkillOptions();
}

function renderAssistantConversationPanel() {
  const workspace = document.querySelector('.assistant-workspace');
  const button = byId('assistant-conversation-collapse');
  const collapsed = assistantConversationPanelCollapsed;
  workspace.classList.toggle('assistant-conversations-collapsed', collapsed);
  button.textContent = collapsed ? '›' : '‹';
  button.title = collapsed ? '展开会话列表' : '收起会话列表';
  button.setAttribute('aria-label', button.title);
  button.setAttribute('aria-expanded', String(!collapsed));
}

function attachWorkbenchLayout() {
  const main = document.querySelector('.assistant-workbench-main');
  const more = byId('workbench-more');
  const secondary = byId('workbench-secondary');
  const closeMenu = () => {
    if (more.getAttribute('aria-expanded') === 'true') more.setAttribute('aria-expanded', 'false');
  };
  more.onclick = () => more.setAttribute('aria-expanded', String(more.getAttribute('aria-expanded') !== 'true'));
  secondary.addEventListener('click', closeMenu);
  main.addEventListener('keydown', event => {
    if (event.key === 'Escape' && more.getAttribute('aria-expanded') === 'true') {
      closeMenu();
      more.focus();
    }
  });
  const dismiss = event => {
    if (!more.contains(event.target) && !secondary.contains(event.target)) closeMenu();
  };
  document.addEventListener('pointerdown', dismiss);
  document.addEventListener('focusin', dismiss);
  window.addEventListener('blur', closeMenu);
  window.addEventListener('resize', closeMenu);
}

function renderAssistantWorkbench() {
  const chat = activeAssistantChat();
  const project = assistantProjectById(chat.projectId);
  const projectButton = byId('assistant-workbench-project');
  projectButton.disabled = !project;
  projectButton.textContent = project?.name || '未归属';
  projectButton.title = project ? '编辑项目 · ' + project.name : '未归属';
  const title = byId('assistant-task-title');
  title.textContent = title.title = chat.title || '新对话';
  projectRunner.sync(project);
  renderAssistantToolIndex();
  const workspaceElement = document.querySelector('.assistant-workspace');
  workspaceElement?.classList.toggle('assistant-task-panel-collapsed', assistantTaskPanelCollapsed);
  const panelButton = byId('assistant-task-panel-collapse');
  if (panelButton) {
    panelButton.textContent = assistantTaskPanelCollapsed ? '‹' : '›';
    panelButton.setAttribute('aria-expanded', String(!assistantTaskPanelCollapsed));
    panelButton.title = assistantTaskPanelCollapsed ? '展开工具箱' : '收起工具箱';
    panelButton.setAttribute('aria-label', panelButton.title);
  }
}

function assistantTurnStatus(message) {
  const outcome = message?.executionTrace?.outcome;
  if (!message) return 'idle';
  if (['stopped','disconnected'].includes(outcome)) return 'stopped';
  return message.role === 'error' || outcome === 'failed' ? 'failed' : 'completed';
}

function updateTaskSummaryButton() {
  if (embeddedToolName) return;
  const chat = activeAssistantChat();
  const request = assistantRequestStates.get(chat.id);
  const plan = window.assistantPlans?.current(chat.id);
  const button = byId('assistant-task-summary-button');
  const runningPlan = window.assistantPlans?.running(chat.id);
  const message = chat.messages.findLast(m => m.role === 'assistant' || m.role === 'error');
  const state = request || runningPlan ? 'running' : plan?.status==='failed' ? 'failed' : assistantTurnStatus(message);
  const label = {idle:'任务详情', running:'执行中', failed:'执行失败', completed:'任务详情', stopped:'已终止'}[state];
  if (button.dataset.state !== state) {
    button.dataset.state = state;
    button.querySelector('span').textContent = label;
    button.querySelector('path').setAttribute('d', {
      idle:'M4 2h12v16H4ZM7 6h6M7 10h6M7 14h4',
      running:'M10 2a8 8 0 1 0 0.01 0M10 6v4l3 2',
      completed:'M3 10l5 5 9-10',
      failed:'M10 2a8 8 0 1 0 0.01 0M10 6v5M10 14h.01',
      stopped:'M4 4h12v12H4Z',
    }[state]);
    button.title='任务详情 · '+({completed:'已完成',idle:'当前会话'}[state] || label);
  }
}

function assistantTaskSnapshot(chat, latestAssistant, request) {
  const trace = latestAssistant?.executionTrace || null;
  const steps = request?.executionSteps || trace?.steps || [];
  const files = new Map();
  for (const step of steps) {
    if (step.status === 'failed') continue;
    for (const file of assistantExecutionFiles(step)) {
      if (file.action !== 'read' && file.path) files.set(file.path, { ...file, status: step.status || 'completed' });
    }
  }
  for (const file of latestAssistant?.generatedFiles || []) {
    if (file.path) files.set(file.path, { path: file.path, line: 1, action: 'add', status: 'completed', generated: true, generatedFile: file });
  }
  const elapsedMs = request ? Math.max(0, Date.now() - request.startedAt) : Number(trace?.elapsedMs) || 0;
  const status = request ? '执行中' : {idle:'空闲',failed:'失败',stopped:'已终止',completed:'已完成'}[assistantTurnStatus(latestAssistant)];
  return { chat, request, latestAssistant, trace, steps, files: [...files.values()], elapsedMs, status };
}

function createAssistantTaskMeta(label, value) {
  const item = document.createElement('div'); item.className = 'assistant-task-details-meta-item';
  const caption = document.createElement('small'); caption.textContent = label;
  const content = document.createElement('strong'); content.textContent = value || '—'; content.title = value || '';
  item.append(caption, content); return item;
}

function renderAssistantTaskDetails() {
  const dialog = byId('assistant-task-details-dialog');
  const body = byId('assistant-task-details-body');
  const title = byId('assistant-task-details-title');
  const subtitle = byId('assistant-task-details-subtitle');
  if (!dialog || !body) return;
  const chat = activeAssistantChat();
  const request = assistantRequestStates.get(chat.id);
  const turns = [];
  let question = '';
  for (const message of chat.messages) {
    if (message.role === 'user') question = message.text;
    else if (message.role === 'assistant' || message.role === 'error') turns.push({ question, message });
  }
  if (request) turns.push({ question, request });
  const picker = byId('assistant-task-turn');
  picker.hidden = turns.length < 2;
  picker.replaceChildren();
  turns.forEach(({ question, request }, i) => {
    const text = (question || '附件消息').trim().slice(0, 60);
    picker.prepend(new Option((request ? '执行中' : '第 ' + (i + 1) + ' 轮') + ' · ' + text, i));
  });
  picker.selectedIndex = 0;
  function showTurn() {
    const turn = turns[picker.value];
    renderAssistantTaskTurn(body, assistantTaskSnapshot(chat, turn?.message, turn?.request));
    body.scrollTop = 0;
  }
  picker.onchange = showTurn;
  title.textContent = '任务详情';
  subtitle.textContent = chat.title || '当前在线助手会话';
  showTurn();
  if (!dialog.open) dialog.showModal();
}

function renderAssistantTaskTurn(body, snapshot) {
  const project = assistantProjectById(snapshot.chat.projectId);
  body.replaceChildren();
  const meta = document.createElement('div'); meta.className = 'assistant-task-details-meta';
  meta.append(
    createAssistantTaskMeta('状态', snapshot.status),
    createAssistantTaskMeta('运行时长', assistantDuration(snapshot.elapsedMs)),
    createAssistantTaskMeta('项目', project?.name || '未归属'),
    createAssistantTaskMeta('改动文件', snapshot.files.length + ' 个'),
    createAssistantTaskMeta('消息', `${snapshot.chat.messages?.length || 0} 条`),
    createAssistantTaskMeta('执行步骤', `${snapshot.steps.length} 步`),
  );
  body.append(meta);
  const autoSection = document.createElement('section'); autoSection.className = 'assistant-task-details-section';
  const autoTitle = document.createElement('strong'); autoTitle.textContent = '任务摘要'; autoSection.append(autoTitle);
  const auto = document.createElement('p'); auto.className = 'assistant-task-details-summary';
  const fileCount = snapshot.files.length;
  auto.textContent = snapshot.status === '空闲' ? '当前会话还没有任务。' : snapshot.request
    ? `任务正在执行，已记录 ${snapshot.steps.length} 个执行步骤${fileCount ? `，涉及 ${fileCount} 个文件改动` : ''}。`
    : `任务${snapshot.status === '失败' ? '执行失败' : snapshot.status === '已终止' ? '已终止' : '已完成'}，共记录 ${snapshot.steps.length} 个执行步骤${fileCount ? `，涉及 ${fileCount} 个文件改动` : ''}，运行 ${assistantDuration(snapshot.elapsedMs)}。`;
  autoSection.append(auto); body.append(autoSection);
  const resultSection = document.createElement('section'); resultSection.className = 'assistant-task-details-section';
  const resultTitle = document.createElement('strong'); resultTitle.textContent = '执行与验证结果'; resultSection.append(resultTitle);
  const result = document.createElement('p'); result.className = 'assistant-task-details-summary';
  const resultText = snapshot.latestAssistant?.text?.trim() || (snapshot.request ? '任务正在执行，结果尚未生成。' : '当前会话还没有可展示的执行结果。');
  result.textContent = resultText.length > 6000 ? `${resultText.slice(0, 6000)}\n\n（结果较长，聊天消息中可查看完整内容）` : resultText;
  resultSection.append(result); body.append(resultSection);
  const stepsSection = document.createElement('section'); stepsSection.className = 'assistant-task-details-section';
  const stepsTitle = document.createElement('strong'); stepsTitle.textContent = `执行步骤 · ${snapshot.steps.length}`; stepsSection.append(stepsTitle);
  const list = document.createElement('ol'); list.className = 'assistant-task-details-steps';
  for (const step of snapshot.steps) {
    const row = document.createElement('li'); row.className = 'assistant-task-details-step';
    const state = document.createElement('span'); state.className = 'assistant-task-details-step-state'; state.textContent = ({ running: '进行中', completed: '完成', failed: '失败', waiting: '等待', info: '记录', ended: '结束' })[step.status] || '记录';
    const stepTitle = document.createElement('span'); stepTitle.className = 'assistant-task-details-step-title'; stepTitle.textContent = step.title;
    row.append(state, stepTitle);
    if (step.finishedAt && step.startedAt) { const time = document.createElement('small'); time.className = 'assistant-task-details-step-time'; time.textContent = assistantDuration(step.finishedAt - step.startedAt); row.append(time); }
    list.append(row);
  }
  if (!snapshot.steps.length) { const empty = document.createElement('p'); empty.className = 'assistant-task-details-empty'; empty.textContent = '暂无执行步骤。'; stepsSection.append(empty); }
  else stepsSection.append(list);
  body.append(stepsSection);
  const filesSection = document.createElement('section'); filesSection.className = 'assistant-task-details-section';
  const filesTitle = document.createElement('strong'); filesTitle.textContent = `改动文件 · ${snapshot.files.length}`; filesSection.append(filesTitle);
  const fileList = document.createElement('ul'); fileList.className = 'assistant-task-details-files';
  for (const file of snapshot.files) {
    const row = document.createElement('li'); row.className = 'assistant-task-details-file';
    const action = document.createElement('span'); action.className = 'assistant-task-details-file-action'; action.textContent = ({ add: '新增', update: '修改', delete: '删除', rename: '重命名' })[file.action] || '改动';
    row.append(action, assistantFileReferenceButton(file, snapshot.chat)); fileList.append(row);
  }
  if (!snapshot.files.length) { const empty = document.createElement('p'); empty.className = 'assistant-task-details-empty'; empty.textContent = '当前任务没有记录到文件改动。'; filesSection.append(empty); }
  else filesSection.append(fileList);
  body.insertBefore(filesSection, resultSection);
}

function assistantProjectWorkingDirectory() {
  const project = assistantProjectById(activeAssistantChat()?.projectId);
  return project?.directory || project?.repositories?.[0]?.path || '';
}

function createAssistantToolTabs() {
  const tabs = byId('assistant-tool-tabs');
  let group;
  for (const command of ASSISTANT_COMMANDS) {
    if (!command.tool) continue;
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.dataset.tool = command.tool;
    if (group && command.group !== group) tab.classList.add('tool-group-start');
    group = command.group;
    const title = document.createElement('span');
    title.textContent = command.title;
    tab.append(title);
    appendAssistantCommandBadge(tab, command);
    tab.title = command.detail;
    tab.addEventListener('click', () => command.tool && openAssistantToolDrawer(command.tool));
    tabs.append(tab);
  }
  tabs.addEventListener('wheel', event => {
    if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY) || tabs.scrollWidth <= tabs.clientWidth) return;
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? tabs.clientWidth : 1;
    tabs.scrollLeft += event.deltaY * unit;
  }, { passive: false });
  const revealSelected = () => tabs.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  new ResizeObserver(revealSelected).observe(tabs);
  return tool => {
    for (const tab of tabs.children) tab.setAttribute('aria-selected', String(tab.dataset.tool === tool));
    revealSelected();
  };
}

function createAssistantToolDrawer() {
  const drawer = byId('assistant-tool-drawer');
  const renderAssistantToolTabs = createAssistantToolTabs();
  const stage = byId('assistant-tool-stage');
  const menu = byId('assistant-tool-menu');
  const add = byId('assistant-tool-add');
  const layout = byId('assistant-tool-layout');
  const expand = byId('assistant-tool-expand');
  const restore = byId('assistant-tool-restore');
  const collapse = byId('assistant-tool-close');
  const modifier = /mac/i.test(navigator.userAgentData?.platform || navigator.platform) ? '⌘ ' : 'Ctrl + ';
  const shortcut = modifier + 'J';
  byId('assistant-drawer-shortcut').textContent = shortcut;
  byId('assistant-search-shortcut').textContent = modifier + 'K';
  collapse.title += '（' + shortcut + '）';
  for (const button of [collapse, restore]) button.setAttribute('aria-keyshortcuts', 'Control+J Meta+J');
  const back = byId('assistant-tool-return');
  const pin = byId('assistant-tool-pin');
  const cache = new Map();
  let panes = [], savedSplit;
  const limit = 4;
  let active, zoomed, menuAnchor;
  let expanded = false;
  let direction = window.innerWidth < 760 ? 'rows' : 'columns';

  function label(button, title) {
    button.title = title;
    button.setAttribute('aria-label', title);
  }

  const reveal = byId('assistant-toolbar-reveal');
  const hideToolbar = byId('assistant-toolbar-hide');
  hideToolbar.onclick = event => {
    drawer.classList.add('toolbar-hidden');
    if (!event.detail) reveal.focus({ preventScroll: true });
  };
  reveal.onclick = event => {
    drawer.classList.remove('toolbar-hidden');
    if (!event.detail) byId('assistant-tool-tabs').querySelector('[aria-selected=true]')?.focus();
  };

  function hideMenu() {
    menu.hidden = true;
    menuAnchor?.setAttribute('aria-expanded', 'false');
    menuAnchor = null;
  }

  function showMenu(anchor, content) {
    const same = menuAnchor === anchor;
    hideMenu();
    if (same) return;
    menuAnchor = anchor;
    anchor.setAttribute('aria-expanded', 'true');
    menu.replaceChildren(content);
    menu.hidden = false;
    const rect = anchor.getBoundingClientRect();
    const bounds = drawer.getBoundingClientRect();
    menu.style.left = Math.max(6, Math.min(rect.left - bounds.left, bounds.width - menu.offsetWidth - 8)) + 'px';
    menu.style.top = Math.max(6, Math.min(rect.bottom - bounds.top + 5, bounds.height - menu.offsetHeight - 8)) + 'px';
    menu.scrollTop = 0;
    menu.querySelector('button:enabled')?.focus({ preventScroll: true });
  }

  function showTools(anchor, replace) {
    const groups = document.createElement('div');
    groups.className = 'tool-picker';
    for (const [group, commands] of ASSISTANT_TOOL_GROUPS) {
      const column = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = group;
      column.append(title);
      for (const item of commands) {
        if (!projectToolAvailable(item.tool)) continue;
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = item.title;
        appendAssistantCommandBadge(button, item);
        button.dataset.tool = item.tool;
        button.disabled = panes.some(pane => pane.key === keyFor(item.tool));
        button.title = button.disabled ? '已打开' : item.detail;
        button.onclick = () => {
          hideMenu();
          void open(item.tool, replace ? 'switch' : 'add');
        };
        column.append(button);
      }
      groups.append(column);
    }
    showMenu(anchor, groups);
  }

  add.onclick = () => showTools(add);
  layout.onclick = () => {
    const list = document.createElement('div');
    list.className = 'tool-layout-options';
    for (const [value, title] of [['columns', '左右分屏'], ['rows', '上下分屏']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.direction = value;
      button.setAttribute('aria-pressed', String(direction === value));
      button.append(layout.firstElementChild.cloneNode(true), title);
      button.onclick = () => {
        direction = value;
        zoomed = null;
        hideMenu();
        render();
        if (panes.length === 1) showTools(add);
      };
      list.append(button);
    }
    showMenu(layout, list);
  };
  document.addEventListener('pointerdown', event => {
    if (menuAnchor && !menu.contains(event.target) && !menuAnchor.contains(event.target)) hideMenu();
  });
  drawer.addEventListener('keydown', event => {
    if (event.key === 'Escape' && menuAnchor) {
      menuAnchor.focus();
      hideMenu();
    }
  });
  window.addEventListener('resize', hideMenu);

  function select(pane) {
    active = pane;
    drawer.dataset.tool = pane.tool;
    byId('assistant-tool-title').textContent = pane.frame.title;
    for (const item of panes) item.element.classList.toggle('active', pane === item);
    renderAssistantToolTabs(pane.tool);
    window.workbench?.selected(pane);
  }

  function updatePin(button, pane) {
    button.setAttribute('aria-pressed', String(pane.pinned));
    label(button, (pane.pinned ? '取消固定' : '固定') + pane.frame.title);
  }

  function togglePin(pane) {
    pane.pinned = !pane.pinned;
    updatePin(pane.pin, pane);
    updatePin(pin, pane);
  }

  function keyFor(tool) {
    if (['issues','git','preview','file-browser'].includes(tool)) return tool+':'+activeAssistantChat().projectId;
    const cwd = tool === 'terminal' && assistantProjectWorkingDirectory();
    return cwd ? tool + ':' + cwd : tool;
  }

  function attachMoveHandle(pane, handle) {
    label(handle, '拖动交换位置 · ' + pane.frame.title);
    const swap = target => {
      const from = panes.indexOf(pane), to = panes.indexOf(target);
      if (from < 0 || to < 0 || from === to) return;
      [panes[from], panes[to]] = [target, pane];
      active = pane;
      render();
    };
    const targetAt = event => {
      const element = document.elementFromPoint(event.clientX, event.clientY)?.closest('.tool-pane');
      return panes.find(item => item !== pane && item.element === element);
    };
    let drag;
    function finish() {
      stage.classList.remove('swapping');
      pane.element.classList.remove('swap-source');
      drag?.target?.element.classList.remove('swap-target');
      drag = null;
    }
    handle.onpointerdown = event => {
      if (event.button !== 0 || !event.isPrimary) return;
      handle.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
    };
    handle.onpointermove = event => {
      if (drag?.id !== event.pointerId) return;
      if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return;
      drag.moved = true;
      stage.classList.add('swapping');
      pane.element.classList.add('swap-source');
      const next = targetAt(event);
      if (drag.target === next) return;
      drag.target?.element.classList.remove('swap-target');
      drag.target = next;
      next?.element.classList.add('swap-target');
    };
    handle.onpointerup = event => {
      if (drag?.id !== event.pointerId) return;
      const target = drag.moved && targetAt(event);
      finish();
      if (target) swap(target);
    };
    handle.onlostpointercapture = handle.onpointercancel = finish;
    handle.onkeydown = event => {
      if (event.key === 'Escape') finish();
      if (!['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      const step = ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 1;
      swap(panes[panes.indexOf(pane) + step]);
    };
  }

  // Keep each iframe in its original parent. Moving an iframe reloads its document and connections.
  function createPane(tool, key) {
    const element = byId('assistant-tool-pane').content.firstElementChild.cloneNode(true);
    const frame = element.querySelector('iframe');
    const action = name => element.querySelector('[data-action="' + name + '"]');
    const pane = { key, tool, frame, element, pin: action('pin'), zoom: action('zoom'), pinned: false };
    const url = new URL(window.location.pathname, window.location.origin);
    if(['issues','git','preview'].includes(tool)) { url.pathname='/workbench-panel';url.searchParams.set('projectId',activeAssistantChat().projectId); }
    if(tool==='file-browser')url.searchParams.set('projectId',activeAssistantChat().projectId);
    url.hash = tool;
    url.searchParams.set('embedded', '1');
    url.searchParams.set('tool', tool);
    if (tool === 'terminal' && key !== tool) url.searchParams.set('cwd', assistantProjectWorkingDirectory());
    if (tool === 'android-mirroring') frame.id = 'assistant-mirroring-frame';
    element.dataset.tool = frame.dataset.tool = tool;
    frame.title = ASSISTANT_TOOL_LABELS[tool];
    element.setAttribute('aria-label', frame.title);
    attachMoveHandle(pane, action('move'));
    action('switch').querySelector('strong').textContent = frame.title;
    label(action('switch'), '切换工具 · ' + frame.title);
    action('switch').onclick = () => {
      select(pane);
      showTools(action('switch'), true);
    };
    pane.pin.append(pin.firstElementChild.cloneNode(true));
    pane.pin.onclick = () => togglePin(pane);
    pane.zoom.onclick = () => {
      active = pane;
      zoomed = zoomed ? null : pane;
      render();
    };
    label(action('close'), '关闭分屏 · ' + frame.title);
    action('close').onclick = () => {
      panes.splice(panes.indexOf(pane), 1);
      pane.pinned = false;
      zoomed = null;
      if (active === pane) active = panes[0];
      render();
    };
    frame.addEventListener('load', () => {
      frame.contentDocument?.addEventListener('keydown', toggleDrawerShortcut, true);
      frame.contentDocument?.addEventListener('keydown', assistantPaletteShortcut, true);
      frame.contentDocument?.addEventListener('pointerdown', () => {
        hideMenu();
        if (active !== pane && panes.includes(pane)) select(pane);
      }, true);
    });
    window.workbench?.bindPane(pane);
    frame.src = url.href;
    stage.append(element);
    cache.set(key, pane);
    return pane;
  }

  function render() {
    const multi = panes.length > 1;
    const visible = zoomed ? [zoomed] : panes;
    drawer.hidden = false;
    restore.hidden = true;
    back.hidden = !savedSplit;
    if (!expanded) drawer.classList.remove('toolbar-hidden');
    drawer.classList.toggle('expanded', expanded);
    drawer.classList.toggle('multi', multi);
    drawer.classList.toggle('wide-split', multi && (panes.length > 2 || direction === 'columns'));
    stage.dataset.count = visible.length;
    stage.dataset.direction = direction;
    layout.dataset.direction = direction;
    add.disabled = panes.length === limit;
    label(add, add.disabled ? '最多同时打开四个工具' : '添加工具到分屏');
    pin.hidden = multi;
    updatePin(pin, active);
    expand.setAttribute('aria-pressed', String(expanded));
    label(expand, expanded ? '还原侧边工具' : '全屏打开工具');
    for (const pane of cache.values()) {
      const index = visible.indexOf(pane);
      pane.element.hidden = pane.frame.hidden = index < 0;
      if (index < 0) continue;
      pane.element.dataset.slot = index;
      pane.element.querySelector('[data-action="move"]').hidden = Boolean(zoomed);
      const compact = expanded || multi;
      pane.frame.dataset.expanded = String(compact);
      pane.frame.contentDocument?.documentElement?.classList.toggle('tool-expanded', compact);
      if (!multi) pane.expanded = expanded;
      updatePin(pane.pin, pane);
      pane.zoom.setAttribute('aria-pressed', String(Boolean(zoomed)));
      label(pane.zoom, zoomed ? '还原分屏' : '单独放大' + pane.frame.title);
      pane.element.querySelector('[data-action="switch"]').disabled = pane.pinned;
    }
    select(active);
    document.querySelector('.workbench-header-space').style.setProperty('--drawer-space',drawer.getBoundingClientRect().width+'px');
  }

  // A tool opened from the workbench should not replace a pane in a hidden split.
  function saveSplit() {
    savedSplit = {
      panes, active, zoomed, expanded, direction,
      pinned: panes.map(pane => pane.pinned),
      sizes: ['--assistant-tool-drawer-width', '--split-drawer-width', '--split-x', '--split-y'].map(name => {
        const element = name.endsWith('width') ? drawer : stage;
        return { element, name, value: element.style.getPropertyValue(name) };
      }),
    };
    back.title = '返回分屏 · ' + panes.map(pane => pane.frame.title).join('、');
    panes = [];
    active = zoomed = null;
    expanded = false;
  }

  function loadSplit() {
    ({ panes, active, zoomed, expanded, direction } = savedSplit);
    panes.forEach((pane, i) => { pane.pinned = savedSplit.pinned[i]; });
    for (const { element, name, value } of savedSplit.sizes) element.style.setProperty(name, value);
    savedSplit = null;
  }

  async function open(tool, mode = 'switch') {
    if (!Object.hasOwn(ASSISTANT_TOOL_LABELS, tool)) return;
    // Restore the project before opening a tool, so restoration cannot hide a new drawer.
    if (initialProjectContext) await initialProjectContext;
    hideMenu();
    const key = keyFor(tool);
    if (drawer.hidden && panes.length > 1 && !panes.some(pane => pane.key === key)) saveSplit();
    if (mode === 'switch' && savedSplit?.panes.some(pane => pane.key === key)) loadSplit();
    const existing = panes.find(pane => pane.key === key);
    if (existing) {
      if (existing !== zoomed) zoomed = null;
      active = existing;
    } else {
      const target = mode === 'add' ? null : active?.pinned ? panes.find(pane => !pane.pinned) : active;
      if (!target && panes.length >= limit) {
        render();
        const notice = document.createElement('p');
        notice.textContent = '已固定四个工具，请先取消固定或关闭一个分屏。';
        showMenu(layout, notice);
        return;
      }
      const pane = cache.get(key) || createPane(tool, key);
      if (target) panes[panes.indexOf(target)] = pane;
      else panes.push(pane);
      if (panes.length === 1 && (drawer.hidden || !expanded)) expanded = pane.expanded ?? false;
      active = pane;
      zoomed = null;
    }
    render();
    recordRecentAssistantTool(tool);
    if(tool==='git'||tool==='issues')active.frame.contentWindow?.wbRefresh?.();
  }

  function close() {
    hideMenu();
    drawer.classList.remove('toolbar-hidden');
    drawer.hidden = true;
    for (const pane of panes) pane.frame.hidden = true;
    if (!panes.length) return;
    if (savedSplit && panes.length === 1) loadSplit();
    const caption = panes.length > 1 ? '展开分屏' : '展开工具';
    restore.querySelector('span').textContent = caption;
    restore.setAttribute('aria-label', caption);
    restore.title = caption + ' · ' + panes.map(pane => pane.frame.title).join('、') + '（' + shortcut + '）';
    restore.hidden = false;
  }

  function toggleDrawerShortcut(event) {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.isComposing || event.key.toLowerCase() !== 'j') return;
    if (!panes.length || !drawer.closest('.assistant-mode') || document.querySelector('dialog[open]') || event.currentTarget.querySelector('dialog[open]:not(.tc-standalone)')) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (drawer.hidden) restore.click();
    else {
      close();
      restore.focus({ preventScroll: true });
    }
  }
  if (!embeddedToolName) document.addEventListener('keydown', toggleDrawerShortcut, true);

  restore.onclick = back.onclick = () => {
    hideMenu();
    if (!drawer.hidden && savedSplit) loadSplit();
    render();
    collapse.focus({ preventScroll: true });
  };
  pin.onclick = () => togglePin(active);
  expand.onclick = () => { expanded = !expanded; render(); };
  collapse.onclick = close;
  for (const handle of stage.querySelectorAll('.tool-divider')) attachToolDivider(stage, handle);
  const properties=['--assistant-tool-drawer-width','--split-drawer-width','--split-x','--split-y'];
  function snapshot(){
    const group=drawer.hidden && savedSplit ? savedSplit : {panes,active,direction,expanded};
    return {tools:group.panes.map(p=>({tool:p.tool,pinned:p.pinned})),active:group.active?.tool,
      expanded:group.expanded,direction:group.direction,hidden:drawer.hidden,
      sizes:properties.map(key=>(key.endsWith('width')?drawer:stage).style.getPropertyValue(key))};
  }
  function loadWorkspace(state){
    drawer.classList.remove('toolbar-hidden');
    hideMenu(); savedSplit=null; zoomed=null;
    for(const pane of cache.values())pane.element.hidden=pane.frame.hidden=true;
    panes=[];active=null;restore.hidden=true;drawer.hidden=true;
    direction=state?.direction==='rows'?'rows':'columns';expanded=!!state?.expanded;
    properties.forEach((key,i)=>{
      const value=state?.sizes?.[i];
      (key.endsWith('width')?drawer:stage).style.setProperty(key,/^[0-9.]+(px|%)$/.test(value)?value:'');
    });
    for(const {tool,pinned} of state?.tools?.slice(0,4)||[]){
      if(!Object.hasOwn(ASSISTANT_TOOL_LABELS,tool) || panes.some(p=>p.tool===tool))continue;
      const key=keyFor(tool),pane=cache.get(key)||createPane(tool,key);
      pane.pinned=!!pinned;panes.push(pane);
    }
    if(!panes.length)return;
    active=panes.find(p=>p.tool===state.active)||panes[0];
    render(); if(state.hidden)close();
  }
  return { open, close,snapshot,loadWorkspace,frames:()=>[...cache.values()],current:()=>active };
}

function attachToolDivider(stage, handle) {
  const vertical = handle.getAttribute('aria-orientation') === 'vertical';
  const property = vertical ? '--split-x' : '--split-y';
  function set(value) {
    const size = vertical ? stage.clientWidth : stage.clientHeight;
    const min = size ? Math.min(45, 100 * (vertical ? 200 : 135) / size) : 15;
    const ratio = Math.min(100 - min, Math.max(min, value));
    stage.style.setProperty(property, ratio + '%');
    handle.setAttribute('aria-valuenow', Math.round(ratio));
  }
  handle.hidden = false;
  handle.setAttribute('aria-valuenow', '50');
  handle.title = '拖动调整分屏，双击均分';
  handle.onpointerdown = event => {
    if (event.button !== 0) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    stage.classList.add('dragging');
  };
  handle.onpointermove = event => {
    if (!handle.hasPointerCapture(event.pointerId)) return;
    const rect = stage.getBoundingClientRect();
    set(100 * (vertical ? (event.clientX - rect.left) / rect.width : (event.clientY - rect.top) / rect.height));
  };
  handle.onlostpointercapture = () => stage.classList.remove('dragging');
  handle.ondblclick = () => set(50);
  handle.onkeydown = event => {
    const delta = (vertical ? { ArrowLeft: -3, ArrowRight: 3 } : { ArrowUp: -3, ArrowDown: 3 })[event.key];
    if (delta) { event.preventDefault(); set((parseFloat(stage.style.getPropertyValue(property)) || 50) + delta); }
  };
}

function openAssistantToolDrawer(tool) {
  return assistantTools.open(tool);
}

function attachAssistantToolDrawerResizer() {
  const panel = byId('assistant-tool-drawer');
  const handle = byId('assistant-tool-resizer');
  if (!panel || !handle) return;
  const storageKey = 'assistant-tool-drawer-width';
  const limits = () => ({ min: 360 });
  let width = Number(localStorage.getItem(storageKey)) || Math.max(360, Math.min(560, window.innerWidth * 0.4));
  const setWidth = value => {
    const range = limits();
    width = Math.max(range.min, Number(value) || range.min);
    const property = panel.classList.contains('wide-split') ? '--split-drawer-width' : '--assistant-tool-drawer-width';
    panel.style.setProperty(property, `${Math.round(width)}px`);
    handle.setAttribute('aria-valuemin', String(Math.round(range.min)));
    handle.removeAttribute('aria-valuemax');
    handle.setAttribute('aria-valuenow', String(Math.round(width)));
    handle.setAttribute('aria-valuetext', `${Math.round(width)} 像素`);
  };
  const persist = () => {
    if (panel.classList.contains('wide-split')) return;
    try { localStorage.setItem(storageKey, String(Math.round(width))); } catch {}
  };
  setWidth(width);
  let drag = null;
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || panel.classList.contains('expanded')) return;
    event.preventDefault();
    event.stopPropagation();
    drag = { x: event.clientX, width: panel.getBoundingClientRect().width || width, pointerId: event.pointerId };
    handle.setPointerCapture?.(event.pointerId);
    panel.classList.add('ai-panel-resizing');
    document.body.classList.add('assistant-tool-resizing');
  });
  handle.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    event.preventDefault();
    setWidth(drag.width + drag.x - event.clientX);
  });
  const stopDrag = event => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag = null;
    panel.classList.remove('ai-panel-resizing');
    document.body.classList.remove('assistant-tool-resizing');
    persist();
  };
  handle.addEventListener('pointerup', stopDrag);
  handle.addEventListener('pointercancel', stopDrag);
  handle.addEventListener('lostpointercapture', event => { if (drag) stopDrag(event); });
  handle.addEventListener('keydown', event => {
    width = panel.getBoundingClientRect().width;
    if (event.key === 'ArrowLeft') { event.preventDefault(); setWidth(width + 24); persist(); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); setWidth(width - 24); persist(); }
    else if (event.key === 'Home') { event.preventDefault(); setWidth(limits().min); persist(); }
  });
  const headerSpace = document.querySelector('.workbench-header-space');
  new ResizeObserver(([entry]) => {
    const drawerWidth = entry.borderBoxSize[0].inlineSize;
    headerSpace.style.setProperty('--drawer-space', drawerWidth + 'px');
    if (!drawerWidth) return;
    handle.setAttribute('aria-valuenow', String(Math.round(drawerWidth)));
    handle.setAttribute('aria-valuetext', Math.round(drawerWidth) + ' 像素');
  }).observe(panel, { box: 'border-box' });
}

function renderAssistantToolIndex() {
  const list = byId('assistant-all-tools');
  if (!list) return;
  list.hidden = false;
  if (list.childElementCount) return;
  for (const [group, commands] of ASSISTANT_TOOL_GROUPS) {
    const section = document.createElement('details');
    const key = 'assistant-tool-group-collapsed:' + group;
    section.open = localStorage.getItem(key) !== '1';
    section.addEventListener('toggle', () => {
      try {
        if (section.open) localStorage.removeItem(key);
        else localStorage.setItem(key, '1');
      } catch {}
    });
    const heading = document.createElement('summary');
    heading.className = 'assistant-all-tools-heading';
    heading.textContent = group;
    const items = document.createElement('div');
    section.append(heading, items);
    list.append(section);
    for (const command of commands) {
      if (command.projectAction) continue;
      const button = document.createElement('button');
      button.type = 'button';
      if (command.tool === 'android-mirroring') button.id = 'assistant-mirroring-entry';
      if (command.tool === 'android-logcat') button.id = 'assistant-logcat-entry';
      if (command.tool === 'proxy-capture') button.id = 'assistant-capture-entry';
      const icon = document.createElement('span'); icon.textContent = command.icon;
      const copy = document.createElement('span');
      const title = document.createElement('strong'); title.textContent = command.title;
      const detail = document.createElement('small'); detail.textContent = command.detail;
      const titleRow = document.createElement('span'); titleRow.className = 'assistant-tool-title-row'; titleRow.append(title); appendAssistantCommandBadge(titleRow, command);
      copy.append(titleRow, detail);
      button.append(icon, copy);
      button.addEventListener('click', () => {
        if (command.tool) openAssistantToolDrawer(command.tool);
        else window.location.hash = command.href;
      });
      items.append(button);
    }
  }
}

function renderAssistantCommandList(query = '') {
  const list = byId('assistant-command-list');
  if (!list) return;
  const normalized = String(query || '').trim().toLocaleLowerCase();
  const commands = [...(window.taskCenter?.commands() || []), ...ASSISTANT_COMMANDS.filter(command => projectToolAvailable(command.tool))].filter(command => !normalized
    || `${command.title} ${command.detail} ${command.group || ''} ${command.mcp ? 'MCP' : ''}`.toLocaleLowerCase().includes(normalized));
  list.replaceChildren();
  if (!commands.length) {
    const empty = document.createElement('p');
    empty.className = 'assistant-command-empty';
    empty.textContent = '没有找到匹配的操作';
    list.append(empty);
    return;
  }
  const appendOption = (command, isRecent = false) => {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'assistant-command-option';
    const icon = document.createElement('span'); icon.textContent = command.icon;
    const copy = document.createElement('span');
    const title = document.createElement('strong'); title.textContent = command.title;
    const detail = document.createElement('small'); detail.textContent = command.detail;
    const titleRow = document.createElement('span'); titleRow.className = 'assistant-tool-title-row'; titleRow.append(title);
    if (!isRecent) appendAssistantCommandBadge(titleRow, command);
    copy.append(titleRow, detail);
    const shortcut = document.createElement('kbd'); shortcut.textContent = command.shortcut;
    button.append(icon, copy, shortcut);
    button.addEventListener('click', () => {
      byId('assistant-command-palette')?.close();
      if (command.run) return command.run();
      if (command.tool) openAssistantToolDrawer(command.tool);
      else window.location.hash = command.href;
    });
    list.append(button);
  };
  const recent = normalized ? [] : readRecentAssistantTools()
    .map((tool) => commands.find((command) => command.tool === tool))
    .filter(Boolean);
  if (recent.length) {
    const heading = document.createElement('div');
    heading.className = 'assistant-command-group-heading';
    heading.textContent = '最近使用';
    const clear = byId('assistant-recent-tools').querySelector('.recent-tools-clear').cloneNode(true);
    clear.onclick = clearRecentAssistantTools;
    heading.append(clear);
    list.append(heading);
    recent.forEach(command => appendOption(command, true));
  }
  const remaining = commands.filter((command) => !recent.some((item) => item.tool && item.tool === command.tool));
  if (recent.length && remaining.length) {
    const heading = document.createElement('div');
    heading.className = 'assistant-command-group-heading';
    heading.textContent = '全部操作';
    list.append(heading);
  }
  remaining.forEach(command => appendOption(command));
}

async function deleteAssistantConversation(chat, trigger) {
  if (assistantChatBusy(chat.id)) {
    byId('assistant-status').textContent = '请等待该会话回复完成后再删除。';
    return;
  }
  if (assistantInteractionBlocked()) return;
  if (!(await window.siteDialog.confirm(`删除会话“${chat.title}”？该会话的聊天记录、附件和智能体 Session 都会删除。`, {
    title: '删除会话', confirmLabel: '删除会话', danger: true, tone: 'danger',
  }))) return;
  trigger.disabled = true;
  try {
    await assistantHistory.flush();
    await request('/api/assistant/reset', {
      method: 'POST',
      body: JSON.stringify({ chatId: chat.id }),
    });
    assistantState.chats = assistantState.chats.filter((item) => item.id !== chat.id);
    if (!assistantState.chats.length) assistantState.chats.push(newAssistantChat(assistantProjectById(chat.projectId)?.id || ''));
    if (assistantState.activeChatId === chat.id) assistantState.activeChatId = assistantState.chats[0].id;
    assistantConversationMenuChatId = '';
    assistantRenamingChatId = '';
    assistantPendingAttachments = [];
    persistAssistantState();
    byId('assistant-status').textContent = '';
    byId('assistant-input').value = activeAssistantChat().draft;
    renderAssistantConversations();
    renderAssistantProjectContext();
    renderPendingAssistantAttachments();
    renderAssistantSkillOptions();
    renderAssistantMessages();
    updateAssistantAttachmentControls();
  } catch (error) {
    byId('assistant-status').textContent = `删除失败：${error.message}`;
    trigger.disabled = false;
  }
}

async function addClaudeRevokeAction(chatId, menu, trigger) {
  const url = `/api/assistant/claude-permissions?chatId=${encodeURIComponent(chatId)}`;
  const status = await request(url).catch(() => null);
  if (!status?.active || !menu.isConnected) return;
  const revoke = document.createElement('button');
  revoke.type = 'button';
  revoke.setAttribute('role', 'menuitem');
  revoke.innerHTML = '<span aria-hidden="true">↺</span><span>撤销 Claude 授权</span>';
  revoke.title = '清除此会话记住的全部 Claude Code 操作权限，后续请求将重新确认';
  revoke.addEventListener('click', async () => {
    revoke.disabled = true;
    try {
      await request(url, { method: 'DELETE' });
      assistantConversationMenuChatId = '';
      renderAssistantConversations();
      byId('assistant-status').textContent = '已撤销该会话的 Claude Code 授权。';
    } catch (error) {
      revoke.disabled = false;
      await window.siteDialog.alert(error.message, { title: '撤销授权失败', tone: 'danger' });
    }
  });
  menu.style.width = '156px';
  menu.insertBefore(revoke, menu.lastElementChild);
  positionAssistantMenu(menu, trigger);
}

function positionAssistantMenu(menu, trigger) {
  requestAnimationFrame(() => {
    if (!menu.isConnected) return;
    const triggerRect = trigger.getBoundingClientRect();
    const menuWidth = menu.offsetWidth;
    const menuHeight = menu.offsetHeight;
    menu.style.left = `${Math.max(8, Math.min(window.innerWidth - menuWidth - 8, triggerRect.right - menuWidth))}px`;
    menu.style.top = `${triggerRect.bottom + menuHeight + 6 <= window.innerHeight
      ? triggerRect.bottom + 4
      : Math.max(8, triggerRect.top - menuHeight - 4)}px`;
  });
}

async function activateAssistantChat(chat) {
  if (chat.id === assistantState.activeChatId || assistantInteractionBlocked()) return;
  const current = activeAssistantChat();
  current.draft = byId('assistant-input').value.slice(0, 8000);
  if (current.title === '新对话' && current.draft.trim()) current.title = deriveAssistantChatTitle(current.draft, []);
  assistantState.activeChatId = chat.id;
  assistantConversationMenuChatId = '';
  assistantProjectMenuId = '';
  assistantRenamingChatId = '';
  assistantPendingAttachments = [];
  persistAssistantState();
  byId('assistant-status').textContent = assistantRequestStates.get(chat.id)?.status || '';
  byId('assistant-input').value = chat.draft;
  renderAssistantConversations();
  renderAssistantProjectContext();
  renderPendingAssistantAttachments();
  renderAssistantSkillOptions();
  renderAssistantMessages();
  updateAssistantAttachmentControls();
  if (!chat._historyLoaded) {
    try {
      await assistantHistory.load(chat);
      restoreAssistantPendingState(chat);
      if (assistantState.activeChatId !== chat.id) return;
      byId('assistant-input').value = chat.draft;
      renderAssistantMessages(); updateAssistantAttachmentControls();
      resumeAssistantHistoryTasks(chat);
    } catch (error) { showAssistantHistoryError(`聊天记录加载失败：${error.message}`); }
  }
  byId('assistant-input').focus();
}

function createAssistantConversationRow(chat) {
  const row = document.createElement('div');
  const request = assistantRequestStates.get(chat.id);
  const planBadge = window.assistantPlans?.badge(chat.id);
  row.className = `assistant-conversation-row${chat.id === assistantState.activeChatId ? ' active' : ''}${request || planBadge ? ' executing' : ''}`;
  row.setAttribute('role', 'listitem');
  row.dataset.chatId = chat.id;
  row.draggable = chat.id !== assistantRenamingChatId && !assistantChatBusy(chat.id);
  row.addEventListener('dragstart', event => {
    if (!row.draggable || event.target.closest('.assistant-conversation-actions') || !event.dataTransfer) { event.preventDefault(); return; }
    assistantDraggedChatId = chat.id;
    event.dataTransfer.setData(ASSISTANT_CHAT_DRAG_TYPE, chat.id);
    event.dataTransfer.effectAllowed = 'move';
    row.classList.add('dragging');
  });
  row.addEventListener('dragend', clearAssistantChatDrag);
  if (chat.id === assistantRenamingChatId) {
    row.classList.add('renaming');
    const form = document.createElement('form');
    form.className = 'assistant-conversation-rename';
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 60;
    input.value = chat.title;
    input.setAttribute('aria-label', '会话名称');
    const save = document.createElement('button');
    save.type = 'submit';
    save.title = '保存名称';
    save.setAttribute('aria-label', save.title);
    save.textContent = '✓';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.title = '取消重命名';
    cancel.setAttribute('aria-label', cancel.title);
    cancel.textContent = '×';
    input.addEventListener('input', () => input.setCustomValidity(''));
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      assistantRenamingChatId = '';
      renderAssistantConversations();
    });
    cancel.addEventListener('click', () => {
      assistantRenamingChatId = '';
      renderAssistantConversations();
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const nextTitle = input.value.trim();
      if (!nextTitle) {
        input.setCustomValidity('请输入会话名称');
        input.reportValidity();
        return;
      }
      chat.title = nextTitle.slice(0, 60);
      chat.updatedAt = new Date().toISOString();
      assistantRenamingChatId = '';
      persistAssistantState();
      renderAssistantConversations();
    });
    form.append(input, save, cancel);
    row.append(form);
    requestAnimationFrame(() => { input.focus(); input.select(); });
    return row;
  }
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'assistant-conversation-open';
  open.setAttribute('aria-current', chat.id === assistantState.activeChatId ? 'true' : 'false');
  const title = document.createElement('strong');
  title.textContent = chat.title;
  const titleLine = document.createElement('span');
  titleLine.className = 'assistant-conversation-title-line';
  titleLine.append(title);
  if (request || planBadge) {
    const state = document.createElement('span');
    state.className = 'assistant-conversation-running';
    state.textContent = planBadge || (request.interactions?.some(item => item.status === 'pending') ? '等待确认' : '执行中');
    state.setAttribute('aria-label', state.textContent);
    titleLine.append(state);
  }
  const detail = document.createElement('small');
  detail.textContent = request
    ? `${request.interactions?.some((item) => item.status === 'pending') ? '等待确认' : '正在回复'} · ${formatAssistantConversationTime(chat.updatedAt)}`
    : `${Math.max(chat.messageCount || 0, chat.messages.length)} 条消息 · ${formatAssistantConversationTime(chat.updatedAt)}`;
  open.append(titleLine, detail);
  open.addEventListener('click', () => activateAssistantChat(chat));
  const actions = document.createElement('div');
  actions.className = 'assistant-conversation-actions';
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'assistant-conversation-more';
  more.title = `会话操作：${chat.title}`;
  more.setAttribute('aria-label', more.title);
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', String(assistantConversationMenuChatId === chat.id));
  more.textContent = '•••';
  more.addEventListener('click', () => {
    assistantProjectMenuId = '';
    assistantConversationMenuChatId = assistantConversationMenuChatId === chat.id ? '' : chat.id;
    renderAssistantConversations();
  });
  actions.append(more);
  if (assistantConversationMenuChatId === chat.id) {
    const menu = document.createElement('div');
    menu.className = 'assistant-conversation-menu';
    menu.setAttribute('role', 'menu');
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.setAttribute('role', 'menuitem');
    rename.innerHTML = '<span aria-hidden="true">✎</span><span>重命名</span>';
    rename.addEventListener('click', () => {
      assistantConversationMenuChatId = '';
      assistantRenamingChatId = chat.id;
      renderAssistantConversations();
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'danger';
    remove.setAttribute('role', 'menuitem');
    remove.innerHTML = '<span aria-hidden="true">⌫</span><span>删除</span>';
    remove.addEventListener('click', () => void deleteAssistantConversation(chat, remove));
    menu.append(rename, remove);
    actions.append(menu);
    positionAssistantMenu(menu, more);
    void addClaudeRevokeAction(chat.id, menu, more);
  }
  row.append(open, actions);
  return row;
}

function clearAssistantChatDrag() {
  assistantDraggedChatId = '';
  document.querySelectorAll('.assistant-project-group.drop-target, .assistant-conversation-row.dragging').forEach(node => node.classList.remove('drop-target', 'dragging'));
}

function moveAssistantChat(chat, projectId) {
  if (assistantChatBusy(chat.id) || (chat.id === assistantState.activeChatId && assistantUploadsInFlight)) {
    byId('assistant-status').textContent = '任务执行或附件上传期间暂不可更改会话归属。';
    renderAssistantProjectContext(); return;
  }
  if (projectId && !assistantProjectById(projectId)) return;
  if (chat.projectId === projectId) return;
  chat.projectId = projectId;
  if (isEmptyAssistantChat(chat)) {
    chat.assistantTarget = projectChatTarget(projectId);
  }
  chat.updatedAt = new Date().toISOString();
  assistantCollapsedProjectIds.delete(projectId || UNASSIGNED_ASSISTANT_PROJECT_ID);
  persistAssistantCollapsedProjects(); persistAssistantState();
  renderAssistantConversations(); renderAssistantProjectContext();
}

function renderAssistantConversations() {
  const list = byId('assistant-conversation-list');
  list.replaceChildren();
  const chats = [...assistantState.chats].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const knownIds = new Set(assistantProjects.map((project) => project.id));
  const groups = [...assistantProjects.map((project) => ({ id: project.id, name: project.name, project })), { id: '', name: '未归属', project: null }];
  for (const groupData of groups) {
    const projectChats = chats.filter((chat) => groupData.id
      ? chat.projectId === groupData.id
      : !chat.projectId || !knownIds.has(chat.projectId));
    const group = document.createElement('section');
    group.className = 'assistant-project-group';
    group.dataset.projectId = groupData.id;
    group.addEventListener('dragover', event => {
      const chat = assistantState.chats.find(item => item.id === assistantDraggedChatId);
      if (!chat || chat.projectId === groupData.id || ![...(event.dataTransfer?.types || [])].includes(ASSISTANT_CHAT_DRAG_TYPE)) return;
      event.preventDefault(); event.dataTransfer.dropEffect = 'move'; group.classList.add('drop-target');
    });
    group.addEventListener('dragleave', event => { if (!group.contains(event.relatedTarget)) group.classList.remove('drop-target'); });
    group.addEventListener('drop', event => {
      const chat = assistantState.chats.find(item => item.id === assistantDraggedChatId);
      if (!chat || event.dataTransfer?.getData(ASSISTANT_CHAT_DRAG_TYPE) !== chat.id) return;
      event.preventDefault(); event.stopPropagation(); clearAssistantChatDrag(); moveAssistantChat(chat, groupData.id);
    });
    const header = document.createElement('div');
    header.className = 'assistant-project-group-header';
    const activeChat = assistantState.chats.find(chat => chat.id === assistantState.activeChatId);
    if (activeChat && (groupData.id ? activeChat.projectId === groupData.id : !activeChat.projectId || !knownIds.has(activeChat.projectId))) header.classList.add('active');
    header.tabIndex = 0;
    header.setAttribute('aria-label', `${groupData.name}，展开或收起项目会话`);
    const collapseId = groupData.id || UNASSIGNED_ASSISTANT_PROJECT_ID;
    const collapsed = assistantCollapsedProjectIds.has(collapseId);
    header.setAttribute('aria-expanded', String(!collapsed));
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'assistant-project-toggle';
    toggle.title = collapsed ? '展开项目会话' : '收起项目会话';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.textContent = collapsed ? '›' : '⌄';
    const toggleGroup = () => {
      assistantProjectMenuId = '';
      if (assistantCollapsedProjectIds.has(collapseId)) assistantCollapsedProjectIds.delete(collapseId);
      else assistantCollapsedProjectIds.add(collapseId);
      persistAssistantCollapsedProjects();
      renderAssistantConversations();
    };
    header.addEventListener('click', (event) => {
      if (event.target.closest('.assistant-project-more, .assistant-conversation-menu')) return;
      toggleGroup();
    });
    header.addEventListener('keydown', (event) => {
      if (event.target !== header || !['Enter', ' '].includes(event.key)) return;
      event.preventDefault();
      toggleGroup();
    });
    const title = document.createElement('div');
    title.className = 'assistant-project-title';
    title.title = groupData.name;
    title.innerHTML = `<span class="assistant-project-folder" aria-hidden="true">▱</span><span></span>`;
    title.querySelector('span:last-child').textContent = groupData.name;
    header.append(toggle, title);
    if (groupData.project) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'assistant-project-more';
      more.title = `项目操作：${groupData.name}`;
      more.setAttribute('aria-label', more.title);
      more.setAttribute('aria-expanded', String(assistantProjectMenuId === groupData.id));
      more.textContent = '•••';
      more.addEventListener('click', () => {
        assistantConversationMenuChatId = '';
        assistantProjectMenuId = assistantProjectMenuId === groupData.id ? '' : groupData.id;
        renderAssistantConversations();
      });
      header.append(more);
      if (assistantProjectMenuId === groupData.id) {
        const menu = document.createElement('div');
        menu.className = 'assistant-conversation-menu';
        menu.setAttribute('role', 'menu');
        const create = document.createElement('button');
        create.type = 'button';
        create.innerHTML = '<span aria-hidden="true">＋</span><span>新建会话</span>';
        create.addEventListener('click', () => createNewAssistantChat(groupData.id));
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.innerHTML = '<span aria-hidden="true">✎</span><span>编辑项目</span>';
        edit.addEventListener('click', () => { assistantProjectMenuId = ''; openAssistantProjectDialog(groupData.project); });
        menu.append(edit, create);
        const repositories = groupData.project.repositories?.length ? groupData.project.repositories : [{ path: groupData.project.directory }];
        for (const repository of repositories) {
          const openDirectory = document.createElement('button');
          openDirectory.type = 'button';
          openDirectory.title = repository.path;
          openDirectory.innerHTML = '<span aria-hidden="true">▱</span><span></span>';
          openDirectory.querySelector('span:last-child').textContent = repositories.length === 1 ? '打开目录' : `打开目录：${repository.name || repository.path}`;
          openDirectory.addEventListener('click', () => void openAssistantProjectDirectory(groupData.project, repository.path));
          menu.append(openDirectory);
        }
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'danger';
        remove.innerHTML = '<span aria-hidden="true">⌫</span><span>删除项目</span>';
        remove.addEventListener('click', () => void deleteAssistantProject(groupData.project));
        menu.append(remove);
        header.append(menu);
        positionAssistantMenu(menu, more);
      }
    } else {
      header.append(document.createElement('span'));
    }
    const chatList = document.createElement('div');
    chatList.className = 'assistant-project-chats';
    chatList.hidden = Boolean(collapsed);
    for (const chat of projectChats) chatList.append(createAssistantConversationRow(chat));
    if (!projectChats.length && !collapsed) {
      const empty = document.createElement('button');
      empty.type = 'button';
      empty.className = 'assistant-project-empty';
      empty.textContent = '＋ 新建会话';
      empty.title = '新建会话 · ' + groupData.name;
      empty.addEventListener('click', () => createNewAssistantChat(groupData.id));
      chatList.append(empty);
    }
    group.append(header, chatList);
    list.append(group);
  }
}

function formatAssistantFileSize(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatAssistantMessageTime(value) {
  const timestamp = Date.parse(value || '');
  if (!Number.isFinite(timestamp)) return '时间未知';
  const date = new Date(timestamp);
  const now = new Date();
  const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
  if (date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()) return time;
  const day = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' }).format(date);
  return date.getFullYear() === now.getFullYear() ? `${day} ${time}` : `${date.getFullYear()}/${day} ${time}`;
}

function assistantAttachmentUrl(id) {
  return `/api/assistant/attachments/${encodeURIComponent(id)}`;
}

function assistantAttachmentPreviewUrl(id, chatId) {
  return `${assistantAttachmentUrl(id)}?preview=1&chatId=${encodeURIComponent(chatId)}`;
}

function assistantAttachmentKind(file) {
  if (/\.(?:zip|rar|7z|gz|tar|bz2|xz|docx?|xlsx?|pptx?|bin|dat|db|sqlite)$/i.test(file.filename)) return 'unsupported';
  if (file.mimeType === 'text/markdown' || /\.(?:md|markdown)$/i.test(file.filename)) return 'markdown';
  if (file.mimeType?.startsWith('image/') || /\.(?:png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(file.filename)) return 'image';
  if (file.mimeType?.startsWith('video/') || /\.(?:mp4|webm|mov|m4v|ogv|avi)$/i.test(file.filename)) return 'video';
  if (file.mimeType === 'application/pdf' || /\.pdf$/i.test(file.filename)) return 'pdf';
  return file.mimeType?.startsWith('text/') || ['application/json', 'application/xml'].includes(file.mimeType)
    || /\.(?:txt|log|csv|tsv|jsonl?|xml|ya?ml|toml|ini|conf|cfg|properties|html?|css|scss|[cm]?js|jsx|tsx?|py|java|kt|swift|go|rs|c|cpp|h|cs|sh|sql|vue|svelte)$/i.test(file.filename) ? 'text' : 'unsupported';
}

function bindAssistantAttachmentPreview(link, file, chatId) {
  if (assistantAttachmentKind(file) === 'unsupported') {
    link.href = assistantAttachmentUrl(file.id); link.download = file.filename;
    link.title = `${file.filename} · 仅支持下载`; return;
  }
  link.href = assistantAttachmentPreviewUrl(file.id, chatId);
  link.target = '_blank'; link.rel = 'noopener'; link.title = `预览 ${file.filename}`;
  link.addEventListener('click', event => {
    if (assistantAttachmentKind(file) === 'video') return;
    event.preventDefault(); void openAssistantAttachmentPreview(file, chatId);
  });
}

function assistantGeneratedFileUrl(file, chatId, { download = false } = {}) {
  return `/api/assistant/generated-files/${encodeURIComponent(file.id)}?chatId=${encodeURIComponent(chatId)}${download ? '&download=1' : ''}`;
}

let assistantMermaidTheme = '';
let assistantMermaidRenderSequence = 0;

async function renderAssistantMermaidNodes(diagrams) {
  if (!diagrams.length || !window.mermaid) return;
  const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'neutral';
  if (assistantMermaidTheme !== theme) {
    window.mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme });
    assistantMermaidTheme = theme;
  }
  for (const diagram of diagrams) {
    const source = diagram.textContent || '';
    diagram.dataset.mermaidSource = source;
    try {
      const renderId = `assistant-mermaid-${Date.now()}-${assistantMermaidRenderSequence += 1}`;
      const rendered = await window.mermaid.render(renderId, source);
      diagram.innerHTML = rendered.svg;
      rendered.bindFunctions?.(diagram);
      const figure = diagram.closest('.assistant-chat-mermaid');
      if (figure) {
        figure.querySelectorAll('.assistant-mermaid-download-menu button').forEach((button) => { button.disabled = false; });
        updateAssistantMermaidZoom(figure, Number(figure.dataset.zoom) || 1);
        bindAssistantMermaidViewportGestures(figure);
      }
    } catch (error) {
      diagram.className = 'assistant-mermaid-error';
      diagram.textContent = `Mermaid 图表语法无效，无法渲染。${error?.message ? `\n${error.message}` : ''}`;
    }
  }
}

function createAssistantMermaidCopyButton(source) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'assistant-mermaid-copy';
  button.title = '复制 Mermaid 代码';
  button.setAttribute('aria-label', '复制 Mermaid 代码');
  const icon = document.createElement('span');
  icon.className = 'assistant-copy-icon';
  icon.setAttribute('aria-hidden', 'true');
  button.append(icon);
  const reset = () => {
    button.classList.remove('copied');
    button.title = '复制 Mermaid 代码';
    button.setAttribute('aria-label', '复制 Mermaid 代码');
  };
  button.addEventListener('mouseenter', reset);
  button.addEventListener('focus', reset);
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(source);
      button.classList.add('copied');
      button.title = '已复制 Mermaid 代码';
      button.setAttribute('aria-label', '已复制 Mermaid 代码');
    } catch {
      await window.siteDialog.prompt('浏览器未允许自动复制，请手动复制 Mermaid 代码。', source, {
        title: '复制 Mermaid 代码', inputLabel: 'Mermaid 代码', confirmLabel: '关闭', readOnly: true,
      });
    }
  });
  return button;
}

function triggerAssistantDownload(blob, extension) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `mermaid-diagram-${new Date().toISOString().replace(/[:.]/g, '-')}.${extension}`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function assistantMermaidSvgMarkup(svg) {
  const exported = svg.cloneNode(true);
  exported.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  const natural = assistantMermaidNaturalSize(svg);
  if (natural) {
    exported.setAttribute('width', String(natural.width));
    exported.setAttribute('height', String(natural.height));
  }
  exported.style.removeProperty('width');
  exported.style.removeProperty('height');
  exported.style.removeProperty('max-width');
  exported.style.removeProperty('max-height');
  return new XMLSerializer().serializeToString(exported);
}

function assistantMermaidNaturalSize(svg) {
  const viewBox = (svg.getAttribute('viewBox') || '').trim().split(/[ ,]+/).map(Number);
  const width = viewBox.length === 4 && viewBox[2] > 0 ? viewBox[2] : Number.parseFloat(svg.getAttribute('width'));
  const height = viewBox.length === 4 && viewBox[3] > 0 ? viewBox[3] : Number.parseFloat(svg.getAttribute('height'));
  return width > 0 && height > 0 ? { width, height } : null;
}

function updateAssistantMermaidZoom(figure, zoom) {
  const svg = figure.querySelector('.assistant-mermaid-chart svg');
  const viewport = figure.querySelector('.assistant-mermaid-chart');
  if (!svg || !viewport) return;
  const natural = assistantMermaidNaturalSize(svg);
  if (!natural) return;
  const viewportStyle = getComputedStyle(viewport);
  const horizontalPadding = parseFloat(viewportStyle.paddingLeft) + parseFloat(viewportStyle.paddingRight);
  const verticalPadding = parseFloat(viewportStyle.paddingTop) + parseFloat(viewportStyle.paddingBottom);
  const availableWidth = Math.max(1, viewport.clientWidth - horizontalPadding);
  const baseWidth = Math.min(natural.width, availableWidth);
  // Keep the viewport at the fitted size; only the diagram grows when zooming.
  viewport.style.height = `${baseWidth * natural.height / natural.width + verticalPadding}px`;
  const width = baseWidth * zoom;
  const height = width * natural.height / natural.width;
  figure.dataset.zoom = String(zoom);
  figure.classList.toggle('zoomed', zoom > 1);
  const diagram = figure.querySelector('.assistant-mermaid-chart .mermaid');
  diagram.style.width = `${width}px`;
  diagram.style.minHeight = `${height}px`;
  svg.style.maxWidth = 'none';
  svg.style.width = `${width}px`;
  svg.style.height = `${height}px`;
}

function bindAssistantMermaidViewportGestures(figure) {
  const viewport = figure.querySelector('.assistant-mermaid-chart');
  if (!viewport || viewport.dataset.gesturesBound) return;
  viewport.dataset.gesturesBound = 'true';
  let viewportWidth = viewport.getBoundingClientRect().width;
  const resizeObserver = new ResizeObserver(() => {
    const nextWidth = viewport.getBoundingClientRect().width;
    if (!nextWidth || Math.abs(nextWidth - viewportWidth) < .5) return;
    viewportWidth = nextWidth;
    updateAssistantMermaidZoom(figure, Number(figure.dataset.zoom) || 1);
  });
  resizeObserver.observe(viewport);
  let dragState = null;
  let pinchState = null;
  let gestureStartZoom = 1;
  const pointers = new Map();
  const zoomAt = (nextZoom, clientX, clientY) => {
    const previousZoom = Number(figure.dataset.zoom) || 1;
    const clampedZoom = Math.max(.5, Math.min(4, nextZoom));
    const svg = viewport.querySelector('svg');
    if (!svg) return;
    const viewportRect = viewport.getBoundingClientRect();
    const svgRect = svg.getBoundingClientRect();
    const relativeX = clientX - svgRect.left;
    const relativeY = clientY - svgRect.top;
    const contentX = viewport.scrollLeft + svgRect.left - viewportRect.left;
    const contentY = viewport.scrollTop + svgRect.top - viewportRect.top;
    updateAssistantMermaidZoom(figure, clampedZoom);
    const viewportX = clientX - viewportRect.left;
    const viewportY = clientY - viewportRect.top;
    requestAnimationFrame(() => {
      viewport.scrollLeft = Math.max(0, contentX + relativeX * clampedZoom / previousZoom - viewportX);
      viewport.scrollTop = Math.max(0, contentY + relativeY * clampedZoom / previousZoom - viewportY);
    });
  };
  viewport.addEventListener('wheel', (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const zoom = Number(figure.dataset.zoom) || 1;
    zoomAt(zoom * Math.exp(-event.deltaY * .01), event.clientX, event.clientY);
  }, { passive: false });
  viewport.addEventListener('pointerdown', (event) => {
    if (!event.target.closest('svg')) return;
    const zoom = Number(figure.dataset.zoom) || 1;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, type: event.pointerType });
    if (event.pointerType === 'touch' || zoom > 1) viewport.setPointerCapture(event.pointerId);
    if (pointers.size === 2 && [...pointers.values()].every((pointer) => pointer.type === 'touch')) {
      const [first, second] = [...pointers.values()];
      pinchState = { distance: Math.hypot(second.x - first.x, second.y - first.y), zoom };
      dragState = null;
      event.preventDefault();
    } else if (pointers.size === 1 && zoom > 1) {
      dragState = { x: event.clientX, y: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
      viewport.classList.add('dragging');
    }
  });
  viewport.addEventListener('pointermove', (event) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { ...pointers.get(event.pointerId), x: event.clientX, y: event.clientY });
    const currentZoom = Number(figure.dataset.zoom) || 1;
    if (pinchState && pointers.size >= 2) {
      const [first, second] = [...pointers.values()];
      zoomAt(pinchState.zoom * Math.hypot(second.x - first.x, second.y - first.y) / pinchState.distance,
        (first.x + second.x) / 2, (first.y + second.y) / 2);
      event.preventDefault();
    } else if (dragState && currentZoom > 1) {
      viewport.scrollLeft = dragState.left - (event.clientX - dragState.x);
      viewport.scrollTop = dragState.top - (event.clientY - dragState.y);
      event.preventDefault();
    }
  });
  const releasePointer = (event) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinchState = null;
    if (!pointers.size) {
      dragState = null;
      viewport.classList.remove('dragging');
    } else if ((Number(figure.dataset.zoom) || 1) > 1) {
      const pointer = pointers.values().next().value;
      dragState = { x: pointer.x, y: pointer.y, left: viewport.scrollLeft, top: viewport.scrollTop };
    }
  };
  viewport.addEventListener('pointerup', releasePointer);
  viewport.addEventListener('pointercancel', releasePointer);
  viewport.addEventListener('lostpointercapture', releasePointer);
  viewport.addEventListener('gesturestart', (event) => {
    gestureStartZoom = Number(figure.dataset.zoom) || 1;
    event.preventDefault();
  }, { passive: false });
  viewport.addEventListener('gesturechange', (event) => {
    event.preventDefault();
    const rect = viewport.getBoundingClientRect();
    zoomAt(gestureStartZoom * event.scale, rect.left + rect.width / 2, rect.top + rect.height / 2);
  }, { passive: false });
}

function openAssistantMermaidLightbox(svg) {
  const dialog = document.createElement('dialog');
  dialog.setAttribute('closedby', 'closerequest');
  dialog.className = 'assistant-mermaid-lightbox';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'assistant-mermaid-lightbox-close';
  close.textContent = '×';
  close.title = '关闭全屏预览';
  close.setAttribute('aria-label', close.title);
  const viewport = document.createElement('div');
  viewport.className = 'assistant-mermaid-lightbox-viewport';
  const image = svg.cloneNode(true);
  image.classList.add('assistant-mermaid-lightbox-image');
  image.style.removeProperty('width');
  image.style.removeProperty('height');
  image.style.removeProperty('max-width');
  image.style.removeProperty('max-height');
  image.dataset.zoom = '1';
  const natural = assistantMermaidNaturalSize(image);
  const fitScale = natural
    ? Math.min(1, window.innerWidth * .9 / natural.width, window.innerHeight * .85 / natural.height)
    : 1;
  const baseWidth = natural ? natural.width * fitScale : window.innerWidth * .8;
  const baseHeight = natural ? natural.height * fitScale : window.innerHeight * .8;
  image.style.width = `${baseWidth}px`;
  image.style.height = `${baseHeight}px`;
  let zoom = 1;
  let suppressClick = false;
  let pressOnImage = false;
  let dragState = null;
  let pinchState = null;
  const pointers = new Map();
  const clampZoom = (value) => Math.max(.5, Math.min(4, value));
  const setZoom = (value, anchorX, anchorY) => {
    const previousZoom = zoom;
    const nextZoom = clampZoom(value);
    if (Math.abs(nextZoom - previousZoom) < .001) return;
    const rect = viewport.getBoundingClientRect();
    const imageRect = image.getBoundingClientRect();
    const relativeX = anchorX === undefined ? imageRect.width / 2 : anchorX - imageRect.left;
    const relativeY = anchorY === undefined ? imageRect.height / 2 : anchorY - imageRect.top;
    zoom = nextZoom;
    image.dataset.zoom = String(zoom);
    image.classList.toggle('zoomed', zoom > 1);
    image.style.width = `${baseWidth * zoom}px`;
    image.style.height = `${baseHeight * zoom}px`;
    viewport.classList.toggle('pannable', zoom > 1);
    if (zoom > 1) {
      const paddingLeft = Number.parseFloat(getComputedStyle(viewport).paddingLeft) || 0;
      const paddingTop = Number.parseFloat(getComputedStyle(viewport).paddingTop) || 0;
      const viewportX = anchorX === undefined ? viewport.clientWidth / 2 : anchorX - rect.left;
      const viewportY = anchorY === undefined ? viewport.clientHeight / 2 : anchorY - rect.top;
      requestAnimationFrame(() => {
        viewport.scrollLeft = Math.max(0, paddingLeft + relativeX * nextZoom / previousZoom - viewportX);
        viewport.scrollTop = Math.max(0, paddingTop + relativeY * nextZoom / previousZoom - viewportY);
      });
    } else {
      viewport.scrollLeft = 0;
      viewport.scrollTop = 0;
    }
  };
  close.addEventListener('click', () => dialog.close());
  viewport.addEventListener('click', (event) => {
    if (!pressOnImage && !image.contains(event.target)) return;
    pressOnImage = false;
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    setZoom(zoom > 1 ? 1 : 4);
  });
  viewport.addEventListener('wheel', (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    setZoom(zoom * Math.exp(-event.deltaY * .01), event.clientX, event.clientY);
  }, { passive: false });
  viewport.addEventListener('pointerdown', (event) => {
    if (!image.contains(event.target)) return;
    pressOnImage = true;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, type: event.pointerType });
    if (event.pointerType === 'touch' || zoom > 1) viewport.setPointerCapture(event.pointerId);
    if (pointers.size === 2 && [...pointers.values()].every((pointer) => pointer.type === 'touch')) {
      const [first, second] = [...pointers.values()];
      pinchState = {
        distance: Math.hypot(second.x - first.x, second.y - first.y),
        zoom,
      };
      dragState = null;
      event.preventDefault();
    } else if (pointers.size === 1 && zoom > 1) {
      dragState = { x: event.clientX, y: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
      viewport.classList.add('dragging');
    }
  });
  viewport.addEventListener('pointermove', (event) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { ...pointers.get(event.pointerId), x: event.clientX, y: event.clientY });
    if (pinchState && pointers.size >= 2) {
      const [first, second] = [...pointers.values()];
      const distance = Math.hypot(second.x - first.x, second.y - first.y);
      const centerX = (first.x + second.x) / 2;
      const centerY = (first.y + second.y) / 2;
      setZoom(pinchState.zoom * distance / pinchState.distance, centerX, centerY);
      suppressClick = true;
      event.preventDefault();
    } else if (dragState && zoom > 1) {
      const deltaX = event.clientX - dragState.x;
      const deltaY = event.clientY - dragState.y;
      if (Math.abs(deltaX) + Math.abs(deltaY) > 3) suppressClick = true;
      viewport.scrollLeft = dragState.left - deltaX;
      viewport.scrollTop = dragState.top - deltaY;
      event.preventDefault();
    }
  });
  const releasePointer = (event) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinchState = null;
    if (!pointers.size) {
      dragState = null;
      viewport.classList.remove('dragging');
      window.setTimeout(() => {
        suppressClick = false;
        pressOnImage = false;
      }, 0);
    } else if (zoom > 1) {
      const remaining = pointers.values().next().value;
      dragState = { x: remaining.x, y: remaining.y, left: viewport.scrollLeft, top: viewport.scrollTop };
    }
  };
  viewport.addEventListener('pointerup', releasePointer);
  viewport.addEventListener('pointercancel', releasePointer);
  viewport.addEventListener('lostpointercapture', releasePointer);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  viewport.append(image);
  dialog.append(close, viewport);
  document.body.append(dialog);
  dialog.showModal();
}

async function downloadAssistantMermaid(figure, format) {
  const svg = figure.querySelector('.assistant-mermaid-chart svg');
  const source = figure.querySelector('.assistant-mermaid-code')?.textContent || '';
  if (!svg) return;
  if (format === 'code') {
    triggerAssistantDownload(new Blob([source], { type: 'text/plain;charset=utf-8' }), 'mermaid');
    return;
  }
  const markup = assistantMermaidSvgMarkup(svg);
  if (format === 'svg') {
    triggerAssistantDownload(new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }), 'svg');
    return;
  }
  const url = URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const natural = assistantMermaidNaturalSize(svg) || { width: image.naturalWidth, height: image.naturalHeight };
    const ratio = Math.min(2, 8192 / Math.max(natural.width, natural.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(natural.width * ratio));
    canvas.height = Math.max(1, Math.round(natural.height * ratio));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error('PNG 图片生成失败')), 'image/png'));
    triggerAssistantDownload(blob, 'png');
  } catch (error) {
    await window.siteDialog.alert(`PNG 下载失败：${error.message}`, { title: '下载失败', tone: 'danger' });
  } finally {
    URL.revokeObjectURL(url);
  }
}

function createAssistantMermaidViewer(source) {
  const figure = document.createElement('figure');
  figure.className = 'assistant-chat-mermaid';
  figure.dataset.zoom = '1';

  const toolbar = document.createElement('div');
  toolbar.className = 'assistant-chat-mermaid-toolbar';
  const tabs = document.createElement('div');
  tabs.className = 'assistant-mermaid-tabs';
  const chartTab = document.createElement('button');
  chartTab.type = 'button';
  chartTab.className = 'active';
  chartTab.textContent = '图表';
  chartTab.setAttribute('aria-pressed', 'true');
  const codeTab = document.createElement('button');
  codeTab.type = 'button';
  codeTab.textContent = '代码';
  codeTab.setAttribute('aria-pressed', 'false');
  tabs.append(chartTab, codeTab);

  const actions = document.createElement('div');
  actions.className = 'assistant-mermaid-actions';
  const zoomOut = document.createElement('button');
  zoomOut.type = 'button';
  zoomOut.className = 'assistant-mermaid-zoom';
  zoomOut.textContent = '−';
  zoomOut.title = '缩小图表';
  zoomOut.setAttribute('aria-label', zoomOut.title);
  const zoomIn = document.createElement('button');
  zoomIn.type = 'button';
  zoomIn.className = 'assistant-mermaid-zoom';
  zoomIn.textContent = '+';
  zoomIn.title = '放大图表';
  zoomIn.setAttribute('aria-label', zoomIn.title);

  const download = document.createElement('details');
  download.className = 'assistant-mermaid-download-menu';
  const downloadSummary = document.createElement('summary');
  downloadSummary.textContent = '下载';
  const downloadList = document.createElement('div');
  downloadList.className = 'assistant-mermaid-download-list';
  downloadList.setAttribute('role', 'group');
  for (const [format, label] of [['svg', '下载 SVG'], ['png', '下载 PNG'], ['code', '下载代码']]) {
    const option = document.createElement('button');
    option.type = 'button';
    option.textContent = label;
    option.disabled = true;
    option.addEventListener('click', () => {
      download.open = false;
      void downloadAssistantMermaid(figure, format);
    });
    downloadList.append(option);
  }
  download.append(downloadSummary, downloadList);

  const fullscreen = document.createElement('button');
  fullscreen.type = 'button';
  fullscreen.className = 'assistant-mermaid-fullscreen';
  fullscreen.textContent = '全屏';
  fullscreen.title = '全屏预览';
  fullscreen.setAttribute('aria-label', fullscreen.title);
  const copy = createAssistantMermaidCopyButton(source);
  copy.title = '复制 Mermaid 代码';
  actions.append(zoomOut, zoomIn, download, fullscreen, copy);
  toolbar.append(tabs, actions);

  const chart = document.createElement('div');
  chart.className = 'assistant-mermaid-chart';
  const diagram = document.createElement('div');
  diagram.className = 'mermaid';
  diagram.textContent = source;
  chart.append(diagram);
  const code = document.createElement('pre');
  code.className = 'assistant-mermaid-code';
  code.textContent = source;
  code.hidden = true;
  const copyLabel = document.createElement('span');
  copyLabel.className = 'assistant-mermaid-copy-label';
  copyLabel.textContent = '复制';
  copy.append(copyLabel);
  chartTab.addEventListener('click', () => {
    figure.classList.remove('code-mode');
    chart.hidden = false;
    code.hidden = true;
    chartTab.classList.add('active');
    codeTab.classList.remove('active');
    chartTab.setAttribute('aria-pressed', 'true');
    codeTab.setAttribute('aria-pressed', 'false');
    updateAssistantMermaidZoom(figure, Number(figure.dataset.zoom) || 1);
  });
  codeTab.addEventListener('click', () => {
    figure.classList.add('code-mode');
    chart.hidden = true;
    code.hidden = false;
    codeTab.classList.add('active');
    chartTab.classList.remove('active');
    codeTab.setAttribute('aria-pressed', 'true');
    chartTab.setAttribute('aria-pressed', 'false');
  });
  zoomOut.addEventListener('click', () => updateAssistantMermaidZoom(figure, Math.max(.5, (Number(figure.dataset.zoom) || 1) - .25)));
  zoomIn.addEventListener('click', () => updateAssistantMermaidZoom(figure, Math.min(3, (Number(figure.dataset.zoom) || 1) + .25)));
  fullscreen.addEventListener('click', () => {
    const svg = figure.querySelector('.assistant-mermaid-chart svg');
    if (svg) openAssistantMermaidLightbox(svg);
  });
  figure.append(toolbar, chart, code);
  return { figure, diagram };
}

function extractAssistantMermaidBlocks(container, { copySource = false } = {}) {
  return [...container.querySelectorAll('pre > code.language-mermaid')].map((code) => {
    if (!copySource) {
      const diagram = document.createElement('div');
      diagram.className = 'mermaid';
      diagram.textContent = code.textContent;
      code.parentElement.replaceWith(diagram);
      return diagram;
    }
    const viewer = createAssistantMermaidViewer(code.textContent);
    code.parentElement.replaceWith(viewer.figure);
    return viewer.diagram;
  });
}

function enhanceAssistantMarkdownPreview(preview) {
  for (const table of [...preview.querySelectorAll('table')]) {
    const wrapper = document.createElement('div');
    wrapper.className = 'assistant-markdown-table-wrap';
    table.replaceWith(wrapper);
    wrapper.append(table);
  }
}

async function renderAssistantMarkdownPreview(body, url, sequence = assistantFilePreviewSequence) {
  const loading = document.createElement('div');
  loading.className = 'assistant-file-preview-loading';
  loading.textContent = '正在加载文档…';
  body.append(loading);
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`文档读取失败 (${response.status})`);
    const loaded = await readAssistantPreviewText(response);
    const markdown = loaded.text.slice(0, 100_000);
    if (sequence !== assistantFilePreviewSequence || !byId('assistant-file-preview-dialog').open) return;
    const preview = document.createElement('article');
    preview.className = 'assistant-markdown-preview';
    preview.innerHTML = window.DOMPurify.sanitize(window.marked.parse(markdown, { gfm: true, breaks: false }), {
      USE_PROFILES: { html: true },
    });
    window.MarkdownMath?.render(preview);
    enhanceAssistantMarkdownPreview(preview);
    body.replaceChildren(preview);
    if (loaded.truncated || loaded.text.length > markdown.length) prependAssistantPreviewLimit(body);
    const diagrams = extractAssistantMermaidBlocks(preview);
    await renderAssistantMermaidNodes(diagrams);
  } catch (error) {
    if (sequence !== assistantFilePreviewSequence) return;
    loading.className = 'assistant-file-preview-error';
    loading.textContent = error.message;
  }
}

async function openAssistantAttachmentPreview(file, chatId) {
  const sequence = ++assistantFilePreviewSequence;
  const kind = assistantAttachmentKind(file);
  if (kind === 'unsupported') return;
  const url = assistantAttachmentPreviewUrl(file.id, chatId);
  const dialog = byId('assistant-file-preview-dialog');
  dialog.dataset.previewType = kind === 'markdown' ? 'text/markdown' : kind;
  byId('assistant-file-preview-title').textContent = file.filename;
  byId('assistant-file-preview-path').textContent = `附件 · ${formatAssistantFileSize(file.size)}`;
  const download = byId('assistant-file-preview-download'); download.hidden = false;
  download.href = assistantAttachmentUrl(file.id); download.download = file.filename;
  const newWindow = byId('assistant-file-preview-new-window'); newWindow.hidden = false; newWindow.href = url;
  const body = byId('assistant-file-preview-body'); body.replaceChildren();
  if (!dialog.open) dialog.showModal();
  if (kind === 'markdown') { void renderAssistantMarkdownPreview(body, url, sequence); return; }
  if (kind === 'image') {
    const image = document.createElement('img'); image.src = url; image.alt = file.filename; body.append(image); return;
  }
  if (kind === 'pdf') { const frame = document.createElement('iframe'); frame.src = url; frame.title = file.filename; body.append(frame); return; }
  const loading = document.createElement('p'); loading.className = 'assistant-file-preview-loading'; loading.textContent = '正在读取附件…'; body.append(loading);
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`附件读取失败 (${response.status})`);
    const loaded = await readAssistantPreviewText(response);
    if (sequence !== assistantFilePreviewSequence || !dialog.open) return;
    const preview = document.createElement('pre'); preview.className = 'assistant-attachment-text'; preview.textContent = loaded.text.slice(0, 200_000);
    body.replaceChildren(preview);
    if (loaded.truncated || loaded.text.length > 200_000) prependAssistantPreviewLimit(body);
  } catch (error) {
    if (sequence !== assistantFilePreviewSequence || !dialog.open) return;
    loading.className = 'assistant-file-preview-error'; loading.textContent = error.message;
  }
}

async function readAssistantPreviewText(response) {
  const reader = response.body.getReader(); const decoder = new TextDecoder();
  let bytes = 0; let text = ''; let truncated = false;
  const limit = 512 * 1024;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      if (value.subarray(0, Math.min(value.length, 4096)).includes(0)) throw new Error('二进制文件不支持文本预览，请下载查看');
      const available = Math.max(0, limit - bytes);
      text += decoder.decode(value.subarray(0, available), { stream: true }); bytes += value.length;
      if (bytes >= limit) { truncated = true; await reader.cancel(); break; }
    }
    text += decoder.decode();
    return { text, truncated };
  } finally { reader.releaseLock(); }
}

function prependAssistantPreviewLimit(body) {
  const note = document.createElement('p'); note.className = 'assistant-preview-limit'; note.textContent = '内容较长，当前仅预览部分内容，可下载完整文件。'; body.prepend(note);
}

async function renderAssistantMermaidPreview(body, url) {
  const loading = document.createElement('div');
  loading.className = 'assistant-file-preview-loading';
  loading.textContent = '正在渲染 Mermaid 图表…';
  body.append(loading);
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`图表读取失败 (${response.status})`);
    const diagram = document.createElement('div');
    diagram.className = 'mermaid';
    diagram.textContent = await response.text();
    const preview = document.createElement('article');
    preview.className = 'assistant-markdown-preview assistant-mermaid-preview';
    preview.append(diagram);
    body.replaceChildren(preview);
    await renderAssistantMermaidNodes([diagram]);
  } catch (error) {
    loading.className = 'assistant-file-preview-error';
    loading.textContent = error.message;
  }
}

function openAssistantGeneratedPreview(file, chatId) {
  assistantFilePreviewSequence += 1;
  const dialog = byId('assistant-file-preview-dialog');
  byId('assistant-file-preview-download').hidden = false;
  byId('assistant-file-preview-new-window').hidden = false;
  dialog.dataset.previewType = file.mimeType;
  const url = assistantGeneratedFileUrl(file, chatId);
  byId('assistant-file-preview-title').textContent = file.filename;
  byId('assistant-file-preview-path').textContent = file.path;
  byId('assistant-file-preview-new-window').href = url;
  const download = byId('assistant-file-preview-download');
  download.href = assistantGeneratedFileUrl(file, chatId, { download: true });
  download.download = file.filename;
  const body = byId('assistant-file-preview-body');
  body.replaceChildren();
  if (file.mimeType === 'text/markdown') {
    void renderAssistantMarkdownPreview(body, url);
  } else if (file.mimeType === 'text/mermaid') {
    void renderAssistantMermaidPreview(body, url);
  } else if (file.mimeType === 'text/html' || /\.html?$/i.test(file.filename)) {
    void renderAssistantHtmlPreview(body, url, file.filename, assistantFilePreviewSequence);
  } else if (file.mimeType.startsWith('image/')) {
    const image = document.createElement('img');
    image.src = url;
    image.alt = file.filename;
    body.append(image);
  } else {
    const frame = document.createElement('iframe');
    frame.src = url;
    frame.title = file.filename;
    body.append(frame);
  }
  dialog.showModal();
}

async function renderAssistantHtmlPreview(body, url, filename, sequence) {
  const loading = document.createElement('p'); loading.className = 'assistant-file-preview-loading'; loading.textContent = '正在加载网页预览…'; body.append(loading);
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`网页读取失败 (${response.status})`);
    const loaded = await readAssistantPreviewText(response);
    if (sequence !== assistantFilePreviewSequence || !byId('assistant-file-preview-dialog').open) return;
    const document = new DOMParser().parseFromString(loaded.text, 'text/html');
    document.querySelectorAll('script, iframe, object, embed, base, meta[http-equiv]').forEach(node => node.remove());
    const policy = document.createElement('meta'); policy.httpEquiv = 'Content-Security-Policy';
    policy.content = "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; form-action 'none';";
    document.head.prepend(policy);
    const frame = window.document.createElement('iframe'); frame.title = filename;
    frame.setAttribute('sandbox', '');
    frame.srcdoc = '<!doctype html>\n' + document.documentElement.outerHTML;
    body.replaceChildren(frame);
    if (loaded.truncated) prependAssistantPreviewLimit(body);
  } catch (error) {
    if (sequence !== assistantFilePreviewSequence || !byId('assistant-file-preview-dialog').open) return;
    loading.className = 'assistant-file-preview-error'; loading.textContent = error.message;
  }
}

async function openAssistantFileReference(reference, chat = activeAssistantChat()) {
  const sequence = ++assistantFilePreviewSequence;
  const dialog = byId('assistant-file-preview-dialog');
  const body = byId('assistant-file-preview-body');
  dialog.dataset.previewType = 'source';
  byId('assistant-file-preview-title').textContent = reference.path.replace(/\\/g, '/').split('/').at(-1);
  byId('assistant-file-preview-path').textContent = reference.path;
  byId('assistant-file-preview-download').hidden = true;
  byId('assistant-file-preview-new-window').hidden = true;
  const loading = document.createElement('p'); loading.className = 'assistant-file-preview-loading'; loading.textContent = '正在读取文件…'; body.replaceChildren(loading);
  if (!dialog.open) dialog.showModal();
  try {
    const normalized = value => value.replace(/\\/g, '/');
    const known = [...(assistantRequestStates.get(chat.id)?.executionSteps || []), ...chat.messages.flatMap(message => message.executionTrace?.steps || [])]
      .flatMap(step => step.files || []).map(file => file.path);
    const matches = [...new Set(known.filter(file => normalized(file) === normalized(reference.path) || normalized(file).endsWith(`/${normalized(reference.path).replace(/^\.\//, '')}`)))];
    const filePath = matches.length === 1 ? matches[0] : reference.path;
    const data = await loadAssistantReferencedFile(filePath, reference.line || 1, chat);
    if (sequence !== assistantFilePreviewSequence || !dialog.open) return;
    byId('assistant-file-preview-title').textContent = `${data.filename} · 第 ${data.line} 行`;
    byId('assistant-file-preview-path').textContent = data.path;
    const lines = data.content.split(/\r\n?|\n/);
    const pageSize = 500;
    const render = start => {
      start = Math.max(0, Math.min(start, Math.max(0, lines.length - pageSize)));
      const end = Math.min(lines.length, start + pageSize);
      const layout = document.createElement('section'); layout.className = 'assistant-source-preview';
      const toolbar = document.createElement('div'); toolbar.className = 'assistant-source-toolbar';
      const range = document.createElement('span'); range.textContent = `当前文件 · 只读 · 第 ${start + 1}–${end} 行 / 共 ${lines.length} 行`; toolbar.append(range);
      for (const [title, offset, disabled] of [['上一段', -pageSize, !start], ['下一段', pageSize, end >= lines.length]]) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'text-button'; button.textContent = title; button.disabled = disabled;
        button.addEventListener('click', () => render(start + offset)); toolbar.append(button);
      }
      const code = document.createElement('pre'); code.className = 'assistant-source-lines';
      for (let index = start; index < end; index++) {
        const row = document.createElement('span'); row.className = 'assistant-source-line'; row.classList.toggle('target', index + 1 === data.line);
        const number = document.createElement('span'); number.className = 'assistant-source-number'; number.textContent = String(index + 1);
        const text = document.createElement('code'); text.textContent = lines[index] || ' ';
        row.append(number, text); code.append(row);
      }
      layout.append(toolbar, code); body.replaceChildren(layout);
      if (data.truncated) prependAssistantPreviewLimit(body);
      requestAnimationFrame(() => { if (body.contains(layout)) code.querySelector('.target')?.scrollIntoView({ block: 'center' }); });
    };
    render(data.line - 121);
  } catch (error) {
    if (sequence !== assistantFilePreviewSequence || !dialog.open) return;
    loading.className = 'assistant-file-preview-error'; loading.textContent = /未找到(?:页面|接口)/.test(error.message) ? '文件查看接口尚未加载，请重启本地服务后刷新页面。' : error.message;
  }
}

async function loadAssistantReferencedFile(filePath, line, chat) {
  const normalized = value => {
    const path = String(value || '').replace(/\\/g, '/');
    return /^[A-Za-z]:\//.test(path) ? path.toLowerCase() : path;
  };
  const target = normalized(filePath).replace(/^\.\//, '');
  const matches = new Map();
  for (const file of chat.messages.flatMap(message => normalizeAssistantGeneratedFiles(message.generatedFiles))) {
    const path = normalized(file.path);
    if ((path === target || path.endsWith(`/${target}`)) && ['text', 'markdown'].includes(assistantAttachmentKind(file))) matches.set(path, file);
  }
  if (matches.size === 1) {
    // Existing generated-file URLs work on older services and are already scoped to this chat.
    const file = [...matches.values()][0];
    const response = await fetch(assistantGeneratedFileUrl(file, chat.id));
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || `文件读取失败 (${response.status})`);
    }
    const loaded = await readAssistantPreviewText(response);
    const lineCount = loaded.text.split(/\r\n?|\n/).length;
    return { filename: file.filename, path: file.path, content: loaded.text, line: Math.min(Math.max(1, line), lineCount), lineCount, truncated: loaded.truncated };
  }
  return request('/api/assistant/file-preview', { method: 'POST', body: JSON.stringify({ projectId: chat.projectId || '', path: `${filePath}#L${line}` }) });
}

function assistantFileReferenceButton(reference, chat, text) {
  const button = document.createElement('button'); button.type = 'button'; button.className = 'assistant-file-reference';
  button.title = reference.path; button.dataset.filePath = reference.path;
  const icon = document.createElement('span'); icon.className = 'assistant-code-file-icon'; icon.setAttribute('aria-hidden', 'true');
  icon.textContent = reference.path.split('.').at(-1).slice(0, 4).toUpperCase();
  const label = document.createElement('span'); label.textContent = text || `${reference.path.replace(/\\/g, '/').split('/').slice(-2).join('/')}${reference.line > 1 ? `:${reference.line}` : ''}`;
  button.append(icon, label);
  button.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); void openAssistantFileReference(reference, chat); });
  return button;
}

function renderAssistantReply(content, text, chat) {
  if (!window.AssistantFileReferences) {
    content.innerHTML = window.DOMPurify.sanitize(window.marked.parse(text, { gfm: true, breaks: false }), { USE_PROFILES: { html: true } });
    window.MarkdownMath?.render(content);
    return;
  }
  const renderer = new window.marked.Renderer();
  const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  renderer.link = function(token) {
    const reference = window.AssistantFileReferences.parse(token.href);
    if (!reference) return window.marked.Renderer.prototype.link.call(this, token);
    return `<a href="#" data-assistant-file-path="${escape(reference.path)}" data-assistant-file-line="${reference.line}">${this.parser.parseInline(token.tokens)}</a>`;
  };
  content.innerHTML = window.DOMPurify.sanitize(window.marked.parse(text, { gfm: true, breaks: false, renderer }), { USE_PROFILES: { html: true } });
  window.MarkdownMath?.render(content);
  for (const anchor of content.querySelectorAll('a[data-assistant-file-path]')) {
    const reference = { path: anchor.dataset.assistantFilePath, line: Number(anchor.dataset.assistantFileLine) || 1 };
    anchor.replaceWith(assistantFileReferenceButton(reference, chat, anchor.textContent));
  }
  for (const code of content.querySelectorAll('code')) {
    if (code.closest('pre, button, a')) continue;
    const reference = window.AssistantFileReferences.parse(code.textContent);
    if (reference) code.replaceWith(assistantFileReferenceButton(reference, chat, code.textContent));
  }
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) if (!walker.currentNode.parentElement.closest('a, button, pre, code, svg, .mermaid, .markdown-math')) nodes.push(walker.currentNode);
  const filePattern = /(?:[A-Za-z]:[\/\\]|\.{1,2}[\/\\]|\/)?(?:[\p{L}\p{N}_.@+-]+[\/\\])*[\p{L}\p{N}_@+-]+\.(?:js|jsx|ts|tsx|py|java|kt|swift|go|rs|c|cpp|h|cs|vue|svelte|css|scss|html|json|xml|yaml|yml|toml|md|txt|log|sql|sh)(?:#L\d+|:\d+(?::\d+)?|\s*\(line\s*:?[ ]*\d+\))?(?![\p{L}\p{N}_])/giu;
  for (const node of nodes) {
    let position = 0; const fragment = document.createDocumentFragment();
    for (const match of node.textContent.matchAll(filePattern)) {
      const reference = window.AssistantFileReferences.parse(match[0]); if (!reference) continue;
      fragment.append(document.createTextNode(node.textContent.slice(position, match.index)), assistantFileReferenceButton(reference, chat, match[0]));
      position = match.index + match[0].length;
    }
    if (position) { fragment.append(document.createTextNode(node.textContent.slice(position))); node.replaceWith(fragment); }
  }
  void renderAssistantMermaidNodes(extractAssistantMermaidBlocks(content, { copySource: true }));
}

function createAssistantMessageAttachments(attachments, chatId) {
  const container = document.createElement('div');
  container.className = 'assistant-message-attachments';
  for (const attachment of normalizeAssistantAttachments(attachments)) {
    const link = document.createElement('a');
    const kind = assistantAttachmentKind(attachment);
    link.className = `assistant-message-attachment${kind === 'image' ? ' image' : ''}`;
    bindAssistantAttachmentPreview(link, attachment, chatId);
    if (kind === 'image') {
      const image = document.createElement('img');
      image.src = link.href;
      image.alt = attachment.filename;
      link.append(image);
    } else {
      const fileMark = document.createElement('span');
      fileMark.className = 'assistant-file-mark';
      fileMark.textContent = 'FILE';
      link.append(fileMark);
    }
    const detail = document.createElement('span');
    const name = document.createElement('strong');
    name.textContent = attachment.filename;
    const size = document.createElement('small');
    size.textContent = `${formatAssistantFileSize(attachment.size)}${kind === 'unsupported' ? ' · 仅支持下载' : ''}`;
    detail.append(name, size);
    link.append(detail);
    container.append(link);
  }
  return container;
}

function createAssistantGeneratedFiles(files, chatId, message = {}) {
  const normalized = normalizeAssistantGeneratedFiles(files);
  const container = document.createElement('details');
  container.className = 'assistant-generated-files';
  container.open = message.filesExpanded === true;
  container.addEventListener('toggle', () => { if (container.isConnected) message.filesExpanded = container.open; });
  const heading = document.createElement('summary');
  heading.className = 'assistant-generated-files-heading';
  const title = document.createElement('strong'); title.textContent = '相关文件';
  const count = document.createElement('span'); count.textContent = `${normalized.length} 个`;
  heading.append(title, count);
  container.append(heading);
  const list = document.createElement('div'); list.className = 'assistant-generated-files-list'; container.append(list);
  for (const file of normalized) {
    const item = document.createElement('article');
    item.className = 'assistant-generated-file';
    const mark = document.createElement('span');
    mark.className = 'assistant-generated-file-mark';
    mark.textContent = (file.filename.split('.').pop() || 'FILE').slice(0, 5).toUpperCase();
    const detail = document.createElement('div');
    detail.className = 'assistant-generated-file-detail';
    const name = document.createElement('strong');
    name.textContent = file.filename; name.title = file.path;
    const meta = document.createElement('small');
    meta.textContent = formatAssistantFileSize(file.size);
    detail.append(name, meta);
    const actions = document.createElement('div');
    actions.className = 'assistant-generated-file-actions';
    if (file.previewable) {
      const open = document.createElement('button');
      open.className = 'assistant-generated-file-open';
      open.type = 'button';
      open.textContent = '预览';
      open.addEventListener('click', () => openAssistantGeneratedPreview(file, chatId));
      actions.append(open);
    }
    const download = document.createElement('a');
    download.className = 'assistant-generated-file-download';
    download.href = assistantGeneratedFileUrl(file, chatId, { download: true });
    download.download = file.filename;
    download.textContent = '下载';
    actions.append(download);
    const attach = document.createElement('button');
    attach.className = 'assistant-generated-file-attach';
    attach.type = 'button';
    attach.textContent = '加入聊天框';
    attach.addEventListener('click', () => void attachGeneratedFileToChat(file, chatId, attach));
    actions.append(attach);
    item.append(mark, detail, actions);
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'assistant-generated-file-copy-path';
    copy.textContent = '⧉';
    copy.title = `${file.sourceType === 'markdown-document' ? '复制位置' : '复制路径'}：${file.path}`;
    copy.setAttribute('aria-label', file.sourceType === 'markdown-document' ? '复制位置' : '复制路径');
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(file.path);
        copy.textContent = '✓';
        window.setTimeout(() => { copy.textContent = '⧉'; }, 1600);
      } catch {
        await window.siteDialog.prompt('浏览器未允许自动复制，请手动复制文件路径。', file.path, {
          title: '文件路径', inputLabel: '完整路径', confirmLabel: '关闭', readOnly: true,
        });
      }
    });
    actions.append(copy);
    list.append(item);
  }
  return container;
}

function createAssistantGeneratedImages(files, chatId) {
  const images = normalizeAssistantGeneratedFiles(files).filter(file => file.mimeType.startsWith('image/'));
  if (!images.length) return null;
  const container = document.createElement('div');
  container.className = 'assistant-generated-images';
  for (const file of images) {
    const figure = document.createElement('figure');
    figure.className = 'assistant-generated-image';
    const image = document.createElement('img');
    image.src = assistantGeneratedFileUrl(file, chatId);
    image.alt = file.filename;
    image.loading = 'lazy';
    image.decoding = 'async';
    image.title = `预览 ${file.filename}`;
    image.addEventListener('click', () => openAssistantGeneratedPreview(file, chatId));
    const caption = document.createElement('figcaption');
    caption.textContent = file.filename;
    figure.append(image, caption);
    container.append(figure);
  }
  return container;
}

function assistantAttachmentSizeError(file) {
  const limit = ASSISTANT_ATTACHMENT_LIMIT_MB * 1024 * 1024;
  const name = file.name || file.filename || '附件';
  if (file.size > limit) return `${name} 超过 ${ASSISTANT_ATTACHMENT_LIMIT_MB} MB`;
  const pending = assistantPendingAttachments.reduce((sum, item) => sum + item.size, 0);
  if (pending + assistantUploadBytesInFlight + file.size > limit) {
    return `未添加 ${name}，每条消息的附件合计不能超过 ${ASSISTANT_ATTACHMENT_LIMIT_MB} MB`;
  }
  return '';
}

async function attachGeneratedFileToChat(file, chatId, button) {
  if (activeAssistantChat().id !== chatId) {
    byId('assistant-status').textContent = '请先切换到生成此文件的对话。';
    return;
  }
  if (assistantUploadsInFlight) {
    byId('assistant-status').textContent = '请等待附件上传完成。';
    return;
  }
  if (assistantPendingAttachments.length >= ASSISTANT_ATTACHMENT_COUNT) {
    byId('assistant-status').textContent = ASSISTANT_ATTACHMENT_COUNT_ERROR;
    return;
  }
  const sizeError = assistantAttachmentSizeError(file);
  if (sizeError) {
    byId('assistant-status').textContent = sizeError;
    return;
  }
  assistantUploadsInFlight += 1;
  assistantUploadBytesInFlight += file.size || 0;
  button.disabled = true;
  const label = button.textContent;
  button.textContent = '正在添加…';
  try {
    const attachUrl = `/api/assistant/generated-files/${encodeURIComponent(file.id)}/attach?chatId=${encodeURIComponent(chatId)}`;
    const result = await request(attachUrl, { method: 'POST' });
    if (activeAssistantChat().id !== chatId) return;
    assistantPendingAttachments.push(result.attachment);
    renderPendingAssistantAttachments();
    byId('assistant-status').textContent = `已将 ${file.filename} 添加到聊天框。`;
    byId('assistant-input').focus();
  } catch (error) {
    byId('assistant-status').textContent = `添加附件失败：${error.message}`;
  } finally {
    assistantUploadsInFlight -= 1;
    assistantUploadBytesInFlight -= file.size || 0;
    updateAssistantAttachmentControls();
    button.textContent = label;
    button.disabled = false;
  }
}

function updateAssistantAttachmentControls() {
  const activeBusy = assistantRequestStates.has(activeAssistantChat().id);
  const send = byId('assistant-send');
  const stop = byId('assistant-stop');
  const requestState = assistantRequestStates.get(activeAssistantChat().id);
  const historyLoading = !assistantHistory?.ready || activeAssistantChat()._historyLoaded === false;
  send.disabled = historyLoading || requestState?.stopping === true || requestState?.submittingFollowup === true || (activeBusy && !requestState?.taskId);
  byId('assistant-input').disabled = historyLoading;
  byId('assistant-new-chat').disabled = !assistantHistory?.ready;
  byId('assistant-new-chat-toggle').disabled = !assistantHistory?.ready;
  send.hidden = false;
  send.innerHTML = activeBusy ? '<span aria-hidden="true">＋</span>补充' : '<span aria-hidden="true">➤</span>发送';
  send.title = activeBusy ? requestState?.followupMode === 'steer' ? '将补充要求交给正在执行的智能体' : '当前轮完成后，自动按顺序处理补充内容' : '发送消息';
  byId('assistant-input').placeholder = activeBusy ? requestState?.followupMode === 'steer' ? '补充要求将交给当前任务，保留已有进度…' : '可以继续补充，当前轮完成后自动处理…' : '发消息给在线助手，可粘贴图片或添加文件…';
  stop.hidden = !activeBusy;
  stop.disabled = !requestState?.taskId || requestState?.stopping === true;
  stop.querySelector('span:last-child').textContent = requestState?.stopping ? '正在终止' : '终止';
  const planBusy = window.assistantPlans?.running(activeAssistantChat().id);
  if (planBusy) {
    send.innerHTML = '<span aria-hidden="true">＋</span>补充';
    send.title = '本步结束后暂停，按补充要求调整剩余步骤';
    byId('assistant-input').placeholder = '补充计划要求，本步结束后暂停并调整后续步骤…';
  }
  byId('plan-button').disabled = historyLoading;
  updateTaskSummaryButton();
  byId('assistant-skill-toggle').disabled = activeBusy || planBusy;
  byId('assistant-project-select').disabled = activeBusy || planBusy || assistantUploadsInFlight > 0;
  byId('assistant-skill-options').querySelectorAll('input').forEach((input) => { input.disabled = activeBusy || planBusy; });
  const unavailable = planBusy || historyLoading || requestState?.stopping === true || requestState?.submittingFollowup === true || assistantPendingAttachments.length + assistantUploadsInFlight >= ASSISTANT_ATTACHMENT_COUNT;
  byId('assistant-attach').disabled = unavailable;
  byId('assistant-file-input').disabled = unavailable;
}

function renderPendingAssistantAttachments() {
  const container = byId('assistant-pending-attachments');
  container.replaceChildren();
  container.hidden = assistantPendingAttachments.length === 0;
  for (const attachment of assistantPendingAttachments) {
    const item = document.createElement('div');
    item.className = 'assistant-pending-attachment';
    const preview = document.createElement('a'); preview.className = 'assistant-pending-preview';
    bindAssistantAttachmentPreview(preview, attachment, activeAssistantChat().id);
    if (assistantAttachmentKind(attachment) === 'image') {
      const image = document.createElement('img');
      image.src = preview.href;
      image.alt = '';
      preview.append(image);
    } else {
      const fileMark = document.createElement('span');
      fileMark.className = 'assistant-file-mark';
      fileMark.textContent = 'FILE';
      preview.append(fileMark);
    }
    const detail = document.createElement('span');
    detail.className = 'assistant-pending-detail';
    const name = document.createElement('strong');
    name.textContent = attachment.filename;
    const size = document.createElement('small');
    size.textContent = `${formatAssistantFileSize(attachment.size)}${assistantAttachmentKind(attachment) === 'unsupported' ? ' · 仅支持下载' : ''}`;
    detail.append(name, size);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.title = `移除 ${attachment.filename}`;
    remove.setAttribute('aria-label', remove.title);
    remove.textContent = '×';
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try {
        await request(`${assistantAttachmentUrl(attachment.id)}?chatId=${encodeURIComponent(activeAssistantChat().id)}`, {
          method: 'DELETE',
        });
        assistantPendingAttachments = assistantPendingAttachments.filter((item) => item.id !== attachment.id);
        byId('assistant-status').textContent = '';
        renderPendingAssistantAttachments();
      } catch (error) {
        byId('assistant-status').textContent = `移除失败：${error.message}`;
        remove.disabled = false;
      }
    });
    preview.append(detail); item.append(preview, remove);
    container.append(item);
  }
  updateAssistantAttachmentControls();
}

function assistantTransferFiles(transfer) {
  const files = [...(transfer?.files || [])];
  return files.length ? files : [...(transfer?.items || [])]
    .filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);
}

async function uploadAssistantFiles(fileList) {
  if (byId('assistant-send').disabled) return;
  const chatId = activeAssistantChat().id;
  const available = Math.max(0, ASSISTANT_ATTACHMENT_COUNT - assistantPendingAttachments.length - assistantUploadsInFlight);
  const files = [...fileList].filter(Boolean).slice(0, available);
  if (!files.length) {
    byId('assistant-status').textContent = available ? '没有可上传的文件。' : ASSISTANT_ATTACHMENT_COUNT_ERROR;
    return;
  }
  const skipped = fileList.length - files.length;
  assistantUploadsInFlight += files.length;
  updateAssistantAttachmentControls();
  byId('assistant-status').textContent = `正在上传 ${files.length} 个附件…`;
  const errors = [];
  await Promise.all(files.map(async (file, index) => {
    const sizeError = assistantAttachmentSizeError(file);
    if (sizeError) {
      errors.push(sizeError);
      assistantUploadsInFlight -= 1;
      return;
    }
    assistantUploadBytesInFlight += file.size;
    try {
      const filename = file.name || `pasted-image-${Date.now()}-${index + 1}.png`;
      // Snapshot clipboard/drop files before fetch streams browser-backed file handles.
      const bytes = await file.arrayBuffer();
      const response = await fetch(`/api/assistant/attachments?chatId=${encodeURIComponent(chatId)}`, {
        method: 'POST',
        headers: {
          'content-type': file.type || 'application/octet-stream',
          'x-file-name': encodeURIComponent(filename),
        },
        body: bytes,
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `上传失败 (${response.status})`);
      if (activeAssistantChat().id===chatId) assistantPendingAttachments.push(payload.attachment);
    } catch (error) {
      errors.push(error.message);
    } finally {
      assistantUploadsInFlight -= 1;
      assistantUploadBytesInFlight -= file.size;
    }
  }));
  renderPendingAssistantAttachments();
  if (errors.length) {
    byId('assistant-status').textContent = errors.join('；');
  } else if (skipped > 0) {
    byId('assistant-status').textContent = `已添加 ${files.length} 个附件。${ASSISTANT_ATTACHMENT_COUNT_ERROR}`;
  } else {
    byId('assistant-status').textContent = `已添加 ${files.length} 个附件。`;
  }
  updateAssistantAttachmentControls();
}

async function respondAssistantInteraction(chatId, interaction, choice, customText = '') {
  const state = assistantRequestStates.get(chatId);
  if (!state || interaction.status !== 'pending' || interaction.responding) return;
  const normalizedCustomText = choice.id === '__custom__' ? customText.trim() : '';
  if (choice.id === '__custom__' && !normalizedCustomText) {
    interaction.error = '请输入其他方案';
    if (assistantState.activeChatId === chatId) renderAssistantMessages();
    return;
  }
  interaction.responding = true;
  interaction.error = '';
  if (assistantState.activeChatId === chatId) renderAssistantMessages();
  try {
    const result = await request(`/api/assistant/interactions/${interaction.id}/respond`, {
      method: 'POST',
      body: JSON.stringify({ chatId, choiceId: choice.id, customText: normalizedCustomText }),
    });
    interaction.status = 'answered';
    interaction.choiceId = choice.id;
    interaction.choiceLabel = choice.label;
    interaction.customText = result.interaction?.response?.customText || normalizedCustomText;
    interaction.responding = false;
    recordAssistantProgress(state, choice.id === '__custom__'
      ? '已提交其他方案，智能体继续执行…'
      : `已选择“${choice.label}”，智能体继续执行…`);
    renderAssistantConversations();
  } catch (error) {
    interaction.responding = false;
    interaction.error = error.message;
  }
  if (assistantState.activeChatId === chatId) {
    byId('assistant-status').textContent = state.status || '';
    renderAssistantMessages();
  }
}

function mergeAssistantInteractions(chatId, interactions) {
  const state = assistantRequestStates.get(chatId);
  if (!state || !Array.isArray(interactions)) return false;
  let changed = false;
  for (const interaction of interactions) {
    if (!interaction?.id || state.interactions.some((item) => item.id === interaction.id)) continue;
    state.interactions.push(interaction);
    changed = true;
  }
  if (changed) {
    recordAssistantProgress(state, '等待你确认后继续执行…');
    renderAssistantConversations();
    if (assistantState.activeChatId === chatId) {
      byId('assistant-status').textContent = state.status;
      renderAssistantMessages();
    }
  }
  return changed;
}

async function pollAssistantInteractions(chatId) {
  const state = assistantRequestStates.get(chatId);
  if (!state || state.interactionPollInFlight) return;
  state.interactionPollInFlight = true;
  try {
    const taskQuery = state.taskId ? `&taskId=${encodeURIComponent(state.taskId)}` : '';
    const data = await request(`/api/assistant/interactions?chatId=${encodeURIComponent(chatId)}${taskQuery}`);
    mergeAssistantInteractions(chatId, data.interactions);
  } catch {}
  finally { state.interactionPollInFlight = false; }
}

function createAssistantInteractionCard(chatId, interaction, respond = respondAssistantInteraction) {
  const card = document.createElement('section');
  card.className = 'assistant-interaction-card';
  const heading = document.createElement('div');
  heading.className = 'assistant-interaction-heading';
  const title = document.createElement('strong');
  title.textContent = interaction.title;
  const state = document.createElement('span');
  state.textContent = interaction.status === 'answered'
    ? `已选择：${interaction.choiceLabel || '已确认'}`
    : '需要你的确认';
  heading.append(title, state);
  const message = document.createElement('p');
  message.textContent = interaction.message;
  const choices = document.createElement('div');
  choices.className = 'assistant-interaction-choices';
  for (const choice of interaction.options || []) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `assistant-interaction-choice ${choice.tone || 'default'}`;
    button.disabled = interaction.responding || interaction.status !== 'pending';
    const label = document.createElement('strong');
    label.textContent = choice.label;
    button.append(label);
    if (choice.description) {
      const description = document.createElement('small');
      description.textContent = choice.description;
      button.append(description);
    }
    if (interaction.choiceId === choice.id) button.classList.add('selected');
    button.addEventListener('click', () => void respond(chatId, interaction, choice));
    choices.append(button);
  }
  const custom = document.createElement('div');
  custom.className = `assistant-interaction-custom${interaction.choiceId === '__custom__' ? ' selected' : ''}`;
  const customLabel = document.createElement('label');
  customLabel.textContent = interaction.status === 'answered' && interaction.choiceId === '__custom__'
    ? '已提交的其他方案'
    : '其他方案';
  const customControls = document.createElement('div');
  customControls.className = 'assistant-interaction-custom-controls';
  const customInput = document.createElement('textarea');
  customInput.rows = 2;
  customInput.maxLength = 2000;
  customInput.placeholder = '输入你的处理方式或补充要求';
  customInput.value = interaction.customText || interaction.customDraft || '';
  customInput.disabled = interaction.responding || interaction.status !== 'pending';
  customInput.setAttribute('aria-label', '其他方案');
  const customSubmit = document.createElement('button');
  customSubmit.type = 'button';
  customSubmit.textContent = '提交';
  customSubmit.disabled = customInput.disabled || !customInput.value.trim();
  customInput.addEventListener('input', () => {
    interaction.customDraft = customInput.value;
    interaction.error = '';
    customSubmit.disabled = !customInput.value.trim();
  });
  customSubmit.addEventListener('click', () => void respond(
    chatId,
    interaction,
    { id: '__custom__', label: '自定义方案' },
    customInput.value,
  ));
  customControls.append(customInput, customSubmit);
  custom.append(customLabel, customControls);
  card.append(heading, message, choices);
  if (interaction.type !== 'claude-permission' && (interaction.status === 'pending' || interaction.choiceId === '__custom__')) card.append(custom);
  if (interaction.responding || interaction.error || interaction.status === 'answered') {
    const feedback = document.createElement('div');
    feedback.className = `assistant-interaction-feedback${interaction.error ? ' error' : ''}${interaction.status === 'answered' ? ' continuing' : ''}`;
    if (interaction.status === 'answered' && !interaction.error) {
      const indicator = document.createElement('span');
      indicator.className = 'assistant-progress-indicator';
      indicator.setAttribute('aria-hidden', 'true');
      const text = document.createElement('span');
      text.textContent = interaction.choiceId === '__custom__'
        ? '已提交其他方案，智能体正在继续执行…'
        : `已确认“${interaction.choiceLabel || '当前选项'}”，智能体正在继续执行…`;
      feedback.append(indicator, text);
    } else {
      feedback.textContent = interaction.error || '正在提交选择…';
    }
    card.append(feedback);
  }
  return card;
}

function createAssistantMessageActions(source, { markdown = false, messageElement } = {}) {
  const actions = document.createElement('div');
  actions.className = 'assistant-message-actions';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'assistant-message-copy';
  const copyLabel = markdown ? '复制 Markdown' : '复制消息';
  copy.title = copyLabel;
  copy.setAttribute('aria-label', copyLabel);
  const icon = document.createElement('span');
  icon.className = 'assistant-copy-icon';
  icon.setAttribute('aria-hidden', 'true');
  copy.append(icon);
  const resetCopyState = () => {
    copy.classList.remove('copied');
    copy.title = copyLabel;
    copy.setAttribute('aria-label', copyLabel);
  };
  (messageElement || actions).addEventListener('mouseenter', resetCopyState);
  copy.addEventListener('focus', resetCopyState);
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(source);
      copy.classList.add('copied');
      copy.title = '已复制';
      copy.setAttribute('aria-label', '已复制');
    } catch {
      await window.siteDialog.prompt(`浏览器未允许自动复制，请手动复制${markdown ? ' Markdown' : '消息'}内容。`, source, {
        title: copyLabel, inputLabel: markdown ? 'Markdown 内容' : '消息内容', confirmLabel: '关闭', readOnly: true,
      });
    }
  });
  actions.append(copy);
  return actions;
}

function appendStandingMemoryWarning(parent, standing) {
  if (!standing?.warning) return;
  const notice = document.createElement('div');
  notice.className = 'assistant-standing-warning';
  notice.setAttribute('role', 'status');
  notice.textContent = standing.warning;
  if (Array.isArray(standing.omitted) && standing.omitted.length) {
    const details = document.createElement('details');
    const heading = document.createElement('summary');
    heading.textContent = '查看本次未携带的规范';
    const list = document.createElement('ul');
    for (const entry of standing.omitted) {
      const row = document.createElement('li'); row.textContent = entry.title; list.append(row);
    }
    details.append(heading, list); notice.append(details);
  }
  parent.append(notice);
}

function normalizeAssistantExecutionTrace(value) {
  if (!value || !Array.isArray(value.steps)) return null;
  return { elapsedMs: Math.max(0, Math.min(Number(value.elapsedMs) || 0, 7 * 86400000)), truncated: Boolean(value.truncated || value.steps.length > 40), outcome: ['completed', 'failed', 'stopped', 'disconnected'].includes(value.outcome) ? value.outcome : 'completed',
    steps: value.steps.filter(step => step && typeof step.title === 'string').slice(-40).map(step => ({
      id: String(step.id || '').slice(0, 120), title: step.title.slice(0, 240), kind: String(step.kind || '').slice(0, 30),
      status: ['completed', 'failed', 'info', 'waiting', 'ended'].includes(step.status) ? step.status : 'ended',
      startedAt: Number(step.startedAt) || 0, finishedAt: Number(step.finishedAt) || 0,
      files: assistantExecutionFiles(step),
    })) };
}

function assistantTraceSnapshot(state, outcome = 'completed') {
  if (!state) return null;
  return normalizeAssistantExecutionTrace({ steps: state.executionSteps || [], truncated: state.executionTruncated, elapsedMs: Date.now() - state.startedAt, outcome });
}

function assistantDuration(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function createAssistantExecutionTrace(trace, requestState, chat = activeAssistantChat()) {
  const steps = requestState?.executionSteps || trace?.steps || [];
  if (!steps.length) return null;
  const details = document.createElement('details'); details.className = 'assistant-execution-trace';
  details.open = Boolean(requestState?.traceOpen);
  details.addEventListener('toggle', () => { if (requestState) requestState.traceOpen = details.open; });
  const summary = document.createElement('summary');
  const title = document.createElement('strong'); title.textContent = '执行过程';
  const count = document.createElement('span'); count.className = 'assistant-execution-count'; count.textContent = `${requestState?.executionTruncated || trace?.truncated ? '最近 ' : ''}${steps.length} 步`;
  if (!requestState) {
    const elapsed = document.createElement('span'); elapsed.className = 'assistant-execution-elapsed';
    elapsed.textContent = `用时 ${assistantDuration(trace.elapsedMs)}`;
    summary.append(elapsed);
  }
  summary.prepend(title, count); details.append(summary);
  const current = document.createElement('span'); current.className = 'assistant-execution-current';
  current.textContent = requestState?.status || (trace.outcome === 'disconnected' ? '连接已中断，任务状态待核对' : trace.outcome === 'stopped' ? '任务已终止' : trace.outcome === 'failed' ? '本次执行失败' : '本次执行已结束');
  summary.append(current);
  const list = document.createElement('ol'); list.className = 'assistant-execution-steps';
  for (const step of steps) {
    const row = document.createElement('li'); row.className = `assistant-execution-step ${step.status}`;
    const state = document.createElement('span'); state.className = 'assistant-execution-state';
    state.textContent = ({ running: '进行中', completed: '完成', failed: '失败', info: '记录', waiting: '等待', ended: '已结束' })[step.status] || '记录';
    const description = document.createElement('span'); description.textContent = step.title;
    for (const file of step.files || []) description.append(assistantFileReferenceButton(file, chat));
    row.append(state, description);
    if (step.finishedAt && step.startedAt) { const duration = document.createElement('small'); duration.textContent = assistantDuration(step.finishedAt - step.startedAt); row.append(duration); }
    list.append(row);
  }
  details.append(list);
  if (requestState) {
    const quiet = document.createElement('span'); quiet.className = 'assistant-execution-quiet'; quiet.dataset.assistantQuiet = activeAssistantChat().id; quiet.hidden = true; summary.append(quiet);
  }
  const changed = new Map();
  for (const step of steps) if (step.kind === 'file' && step.status !== 'failed') for (const file of step.files || []) {
    if (file.action !== 'read') changed.set(file.path, { ...file, status: step.status });
  }
  if (!changed.size) return details;
  const wrapper = document.createElement('div'); wrapper.className = 'assistant-execution-with-files'; wrapper.append(details);
  const files = document.createElement('section'); files.className = 'assistant-changed-files';
  const heading = document.createElement('strong'); heading.textContent = `文件改动 · ${changed.size}`; files.append(heading);
  for (const file of changed.values()) {
    const row = document.createElement('div'); row.className = 'assistant-changed-file';
    const action = document.createElement('span'); action.textContent = file.status === 'running' ? '进行中' : ({ add: '新增', delete: '删除', rename: '重命名', update: '修改' })[file.action];
    row.append(action, assistantFileReferenceButton(file, chat)); files.append(row);
  }
  wrapper.append(files);
  return wrapper;
}

setInterval(() => {
  if (byId('assistant-task-summary-button').dataset.state==='running') updateTaskSummaryButton();
  if (!assistantRequestStates.size) return;
  for (const elapsed of document.querySelectorAll('[data-assistant-elapsed]')) {
    const state = assistantRequestStates.get(elapsed.dataset.assistantElapsed);
    if (state) elapsed.textContent = `用时 ${assistantDuration(Date.now() - state.startedAt)}`;
  }
  for (const quiet of document.querySelectorAll('[data-assistant-quiet]')) {
    const state = assistantRequestStates.get(quiet.dataset.assistantQuiet); if (!state) continue;
    const silence = Date.now() - state.lastEventAt;
    quiet.hidden = silence < 60000 || state.interactions?.some(interaction => interaction.status === 'pending');
    const waitingText = `距上次可见进展 ${Math.max(1, Math.floor(silence / 60000))} 分钟，正在等待智能体继续返回，可随时停止。`;
    if (quiet.textContent !== waitingText) quiet.textContent = waitingText;
  }
}, 1000);

function mergeAssistantFollowup(chat, followup, taskId) {
  let message = chat.messages.find(item => item.role === 'user' && item.followupId === followup.id);
  if (!message) {
    message = { id: `user:${followup.id}`, role: 'user', text: followup.text || '', attachments: normalizeAssistantAttachments(followup.attachments),
      projectId: chat.projectId, followupId: followup.id, taskId, createdAt: followup.createdAt, followupStatus: followup.status, appliedTurnId: followup.appliedTurnId };
    chat.messages.push(message);
  }
  return message;
}

function saveAssistantTurn(chat, result, turnId, createdAt = new Date().toISOString()) {
  const taskId = result.taskId || assistantRequestStates.get(chat.id)?.taskId;
  const existing = turnId && chat.messages.find(item => item.role === 'assistant' && item.taskId === taskId && item.turnId === turnId);
  if (existing) return;
  if (result.issueUpdated && activeAssistantChat().projectId === chat.projectId) {
    for (const pane of assistantTools.frames()) {
      if (pane.key === 'issues:' + chat.projectId) pane.frame.contentWindow?.wbRefresh?.(true);
    }
  }
  const message = { id: result.messageId || `assistant:${taskId}:${turnId}`, role: 'assistant', projectId: assistantRequestStates.get(chat.id)?.projectId ?? chat.projectId,
    taskId, turnId, text: typeof result.text === 'string' ? result.text : '',
    generatedFiles: normalizeAssistantGeneratedFiles(result.generatedFiles), knowledgeCandidate: result.knowledgeCandidate || null,
    standingMemory: result.standingMemory || null,
    executionTrace: result.executionTrace ? normalizeAssistantExecutionTrace(result.executionTrace) : assistantTraceSnapshot(assistantRequestStates.get(chat.id)), createdAt };
  const userIndex = chat.messages.findIndex(item => item.role === 'user' && item.followupId === turnId);
  const steeredIndex = chat.messages.findLastIndex(item => item.role === 'user' && item.taskId === taskId && item.appliedTurnId === turnId);
  const queuedIndex = chat.messages.findIndex(item => item.role === 'user' && item.taskId === taskId && item.followupId);
  if (steeredIndex >= 0) chat.messages.splice(steeredIndex + 1, 0, message);
  else if (userIndex >= 0) chat.messages.splice(userIndex + 1, 0, message);
  else if (queuedIndex >= 0) chat.messages.splice(queuedIndex, 0, message);
  else chat.messages.push(message);
}

function syncAssistantFollowups(chatId, task) {
  const chat = assistantState.chats.find(item => item.id === chatId);
  if (!chat) return;
  for (const followup of task.followups || []) {
    const message = mergeAssistantFollowup(chat, followup, task.id);
    const rank = { queued: 0, running: 1, steered: 1, completed: 2, cancelled: 2, 'delivery-failed': 2 };
    if ((rank[followup.status] ?? 0) >= (rank[message.followupStatus] ?? 0)) message.followupStatus = followup.status;
    if (followup.appliedTurnId) message.appliedTurnId = followup.appliedTurnId;
  }
  for (const turn of task.turns || []) saveAssistantTurn(chat, { ...turn.result, taskId: task.id }, turn.turnId, turn.createdAt);
}

function assistantMessagesNearBottom(list) {
  return list.scrollHeight - list.clientHeight - list.scrollTop < 48;
}

function captureAssistantMessageViewport(list, chat, forceLatest = false) {
  const visible = list.clientHeight > 0;
  // A hidden pane cannot scroll. Its initial scrollTop is not a reading position.
  const sameChat = assistantMessageViewport.chatId === chat.id && assistantMessageViewport.visible && visible
    && list.dataset.historyLoading !== 'true';
  const followLatest = forceLatest || !sameChat || assistantMessagesNearBottom(list);
  const top = list.scrollTop;
  const listTop = list.getBoundingClientRect().top;
  const anchor = followLatest ? null : [...list.children].find(item => item.dataset.messageKey && item.getBoundingClientRect().bottom > listTop);
  assistantMessageViewport.chatId = chat.id;
  assistantMessageViewport.visible = visible;
  assistantMessageViewport.followLatest = followLatest;
  return { followLatest, top, anchorKey: anchor?.dataset.messageKey, anchorOffset: anchor ? anchor.getBoundingClientRect().top - listTop : 0 };
}

function restoreAssistantMessageViewport(list, viewport) {
  if (viewport.followLatest) list.scrollTop = list.scrollHeight;
  else {
    list.scrollTop = viewport.top;
    const anchor = [...list.children].find(item => item.dataset.messageKey === viewport.anchorKey);
    if (anchor) list.scrollTop += anchor.getBoundingClientRect().top - list.getBoundingClientRect().top - viewport.anchorOffset;
  }
  // Markdown diagrams and attachments can finish laying out after the reply renders.
  assistantMessageViewport.observer?.disconnect();
  assistantMessageViewport.observer?.observe(list);
  for (const item of list.children) assistantMessageViewport.observer?.observe(item);
}

function renderAssistantMessages(pendingText, { followLatest = false } = {}) {
  const list = byId('assistant-messages');
  const chat = activeAssistantChat();
  renderAssistantWorkbench();
  const viewport = captureAssistantMessageViewport(list, chat, followLatest);
  const messages = chat.messages;
  const requestState = assistantRequestStates.get(chat.id);
  const effectivePendingText = pendingText === undefined
    ? (requestState?.streamedText ?? null)
    : pendingText;
  list.replaceChildren();
  list.dataset.historyLoading = String(chat._historyLoaded === false);
  if (chat._historyLoaded === false) {
    const loading = document.createElement('p'); loading.className = 'assistant-history-loading'; loading.textContent = '正在加载聊天记录…'; list.append(loading); restoreAssistantMessageViewport(list, viewport); return;
  }
  if (chat._historyHasMore) {
    const more = document.createElement('button'); more.type = 'button'; more.className = 'log-text-button assistant-history-more'; more.textContent = '加载更早消息';
    more.addEventListener('click', async () => {
      more.disabled = true;
      const height = list.scrollHeight; const top = list.scrollTop;
      try {
        await assistantHistory.load(chat, true);
        if (activeAssistantChat().id !== chat.id) return;
        renderAssistantMessages(); list.scrollTop = list.scrollHeight - height + top;
      } catch (error) { showAssistantHistoryError(`聊天记录加载失败：${error.message}`); more.disabled = false; }
    });
    list.append(more);
  }
  if (!messages.length && effectivePendingText === null) {
    const empty = document.createElement('section');
    empty.className = 'assistant-empty';
    const heading = document.createElement('h2');
    heading.textContent = '与你配置的智能体直接交流';
    const capabilities = document.createElement('ol');
    for (const capability of [
      '沿用“智能配置”中的智能体与模型，若未配置模型需先前往“智能配置”中进行配置；',
      '支持关联本地知识库，并通过已启用的 MCP 查询工作台工具中的内容；',
      '兼具编程助手能力，内置 Harness 机制及记忆能力，辅助完成开发、验证与经验积累；',
      '支持控制本机，可执行自定义规则与工作流，灵活处理日常操作和自动化任务；',
      '经过个性化改造，支持问题确认、文档及图片预览下载等；',
      '以上能力也可通过机器人交互使用。',
    ]) {
      const item = document.createElement('li');
      item.textContent = capability;
      capabilities.append(item);
    }
    empty.append(heading, capabilities);
    list.append(empty);
    restoreAssistantMessageViewport(list, viewport);
    return;
  }
  for (const [index, message] of messages.entries()) {
    const item = document.createElement('article');
    item.dataset.messageKey = message.id || `message-${index}`;
    item.className = `assistant-message ${message.role === 'user' ? 'user' : (message.role === 'error' ? 'assistant error' : 'assistant')}`;
    if (message.followupId) item.dataset.followupStatus = message.followupStatus;
    const role = document.createElement('span');
    role.className = 'assistant-message-meta';
    const speaker = document.createElement('span');
    speaker.className = 'assistant-message-role';
    speaker.textContent = message.role === 'user' ? '你' : '在线助手';
    const time = document.createElement('time');
    time.className = 'assistant-message-time';
    if (message.createdAt) time.dateTime = message.createdAt;
    time.textContent = formatAssistantMessageTime(message.createdAt);
    role.append(speaker, time);
    if (message.followupId) {
      const label = document.createElement('span'); label.className = 'assistant-followup-status';
      label.textContent = ({ queued: '补充待执行', running: '正在执行补充', steered: '补充已加入当前任务', completed: '补充已完成', cancelled: '补充已取消', 'delivery-failed': '补充未确认送达' })[message.followupStatus] || '补充消息';
      label.title = ({ queued: '已保存，将在当前轮完成后自动执行', running: '正在处理这条补充内容', steered: '已提交给当前正在执行的智能体，继续使用已有进度', completed: '这条补充内容已处理完成', cancelled: '这条补充已取消，不会继续执行', 'delivery-failed': '未确认送达，请核对任务结果后再决定是否重发' })[message.followupStatus] || '';
      role.append(label);
      if (message.followupStatus === 'queued') {
        const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'assistant-followup-cancel'; cancel.textContent = '取消'; cancel.setAttribute('aria-label', '取消补充');
        cancel.addEventListener('click', async () => {
          cancel.disabled = true;
          try {
            const response = await fetch(`/api/assistant/tasks/${encodeURIComponent(message.taskId)}/followups/${encodeURIComponent(message.followupId)}/cancel`, {
              method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatId: chat.id }),
            });
            const payload = await response.json(); if (!response.ok) throw new Error(payload.error || '取消失败');
            syncAssistantFollowups(chat.id, payload.task); persistAssistantState();
            if (activeAssistantChat().id === chat.id) renderAssistantMessages();
          } catch (error) { if (activeAssistantChat().id === chat.id) byId('assistant-status').textContent = error.message; cancel.disabled = false; }
        }); role.append(cancel);
      }
    }
    const content = document.createElement('div');
    content.className = 'assistant-message-content';
    const messageChat = { ...chat, projectId: message.projectId ?? chat.projectId };
    if (message.role === 'assistant' && window.marked && window.DOMPurify) {
      try { renderAssistantReply(content, message.text, messageChat); }
      catch { content.textContent = message.text; }
    } else {
      content.textContent = message.text;
    }
    item.append(role);
    if (message.interrupted) {
      const notice = document.createElement('p'); notice.className = 'assistant-execution-recovery-note';
      notice.textContent = '上次执行连接已中断，已保留收到的回复和执行进度；连接中断不代表任务已终止。'; item.append(notice);
    }
    const trace = createAssistantExecutionTrace(message.executionTrace, null, messageChat);
    if (trace) item.append(trace);
    appendStandingMemoryWarning(item, message.standingMemory);
    if (message.text) item.append(content);
    if (message.attachments?.length) item.append(createAssistantMessageAttachments(message.attachments, chat.id));
    if (message.generatedFiles?.length) {
      const images = createAssistantGeneratedImages(message.generatedFiles, chat.id);
      if (images) item.append(images);
      item.append(createAssistantGeneratedFiles(message.generatedFiles, chat.id, message));
    }
    if (message.role === 'assistant' && message.knowledgeCandidate?.id && window.mountDevelopmentMemoryConfirmation) {
      const memory = document.createElement('div');
      item.append(memory);
      window.mountDevelopmentMemoryConfirmation(memory, message.knowledgeCandidate.id, {
        currentProjectId: assistantProjectById(chat.projectId)?.memoryProjectId || '',
      });
    }
    if (message.text) item.append(createAssistantMessageActions(message.text, { markdown: message.role === 'assistant', messageElement: item }));
    list.append(item);
  }
  if (effectivePendingText !== null) {
    const item = document.createElement('article');
    item.className = 'assistant-message assistant pending';
    item.dataset.messageKey = 'pending';
    const role = document.createElement('span');
    role.className = 'assistant-message-role';
    role.textContent = '在线助手';
    const content = document.createElement('div');
    content.className = 'assistant-message-content';
    const trace = createAssistantExecutionTrace(null, requestState);
    if (trace) content.append(trace);
    if (effectivePendingText) {
      const reply = document.createElement('div'); reply.className = 'assistant-streamed-reply'; reply.textContent = effectivePendingText; content.append(reply);
    } else if (!trace) {
      const heading = document.createElement('div');
      heading.className = 'assistant-progress-heading';
      const indicator = document.createElement('span');
      indicator.className = 'assistant-progress-indicator';
      indicator.setAttribute('aria-hidden', 'true');
      const title = document.createElement('strong');
      title.textContent = '执行进度';
      heading.append(indicator, title);
      const progress = document.createElement('ol');
      progress.className = 'assistant-progress-list';
      const steps = requestState?.progressSteps?.length
        ? requestState.progressSteps
        : [requestState?.status || '正在处理任务…'];
      for (const [index, step] of steps.entries()) {
        const row = document.createElement('li');
        row.classList.toggle('current', index === steps.length - 1);
        row.textContent = step;
        progress.append(row);
      }
      content.append(heading, progress);
    }
    for (const interaction of requestState?.interactions || []) {
      content.append(createAssistantInteractionCard(chat.id, interaction));
    }
    item.append(role);
    appendStandingMemoryWarning(item, requestState?.standingMemory);
    item.append(content);
    list.insertBefore(item, list.querySelector('[data-followup-status="queued"]'));
  }
  restoreAssistantMessageViewport(list, viewport);
}

function recordAssistantProgress(state, text, step) {
  const normalized = typeof text === 'string' ? text.trim() : '';
  if (!state || !normalized) return;
  state.status = normalized;
  state.lastEventAt = Date.now();
  state.executionSteps ||= [];
  const entry = step && typeof step.title === 'string' ? { ...step, title: step.title.slice(0, 240), files: assistantExecutionFiles(step) }
    : { id: `client-${++state.progressSequence}`, title: normalized.slice(0, 240), kind: 'stage', status: 'info', startedAt: Date.now() };
  const index = state.executionSteps.findIndex(item => item.id === entry.id);
  if (index >= 0) state.executionSteps[index] = entry;
  else if (state.executionSteps.at(-1)?.title !== entry.title || state.executionSteps.at(-1)?.status !== entry.status) state.executionSteps.push(entry);
  state.executionTruncated ||= state.executionSteps.length > 100;
  state.executionSteps = state.executionSteps.slice(-100);
  state.progressSteps ||= [];
  if (state.progressSteps.at(-1) !== normalized) {
    state.progressSteps.push(normalized);
    state.progressSteps = state.progressSteps.slice(-5);
  }
}

async function streamAssistantMessage(chatId, text, attachmentIds = [], skillIds = [], projectId = '', assistantTarget = 'project') {
  const response = await fetch('/api/assistant/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ chatId, text, attachmentIds, skillIds, projectId, acceptance:assistantRequestStates.get(chatId)?.acceptance, workbenchState: window.workbench?.snapshot(), requestId: assistantRequestStates.get(chatId)?.requestId, ...(assistantTarget === 'project' ? {} : { assistantTarget }) }),
  });
  if (!response.ok) {
    const data = await response.json();
    if (response.status === 409 && assistantRequestStates.get(chatId)?.requestId) return waitForAssistantBackgroundResult(chatId);
    throw new Error(data.error || `请求失败 (${response.status})`);
  }

  const responseTaskId = response.headers.get('x-assistant-task-id') || '';
  const responseState = assistantRequestStates.get(chatId);
  if (responseState && responseTaskId) {
    responseState.taskId = responseTaskId;
    responseState.background = response.headers.get('x-assistant-background-task') === 'true';
    scheduleAssistantProgressSave();
    updateAssistantAttachmentControls();
  }

  const reader = response.body.getReader();
  const interactionPollTimer = window.setInterval(() => void pollAssistantInteractions(chatId), 750);
  void pollAssistantInteractions(chatId);
  const decoder = new TextDecoder();
  let buffer = '';
  let result = null;
  function consume(eventBlock) {
    let eventName = '';
    const data = [];
    for (const line of eventBlock.split(/\r?\n/)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (!data.length) return;
    const payload = JSON.parse(data.join('\n'));
    if (eventName === 'start') {
      showAssistantAgentLabel(payload);
      if (payload.project) {
        const index = assistantProjects.findIndex((project) => project.id === payload.project.id);
        if (index >= 0) assistantProjects[index] = payload.project;
        renderAssistantProjectContext();
      }
      const state = assistantRequestStates.get(chatId);
      if (state) { state.taskId = payload.taskId || ''; state.currentTurnId = payload.turnId || state.requestId; state.standingMemory = payload.standingMemory || null; state.startedAt = Math.min(state.startedAt, Number(payload.startedAt) || state.startedAt); }
      updateAssistantAttachmentControls();
      if (assistantState.activeChatId === chatId) {
        byId('assistant-status').textContent = state?.status || '';
        renderAssistantMessages();
      }
    } else if (eventName === 'delta') {
      const state = assistantRequestStates.get(chatId);
      if (state) {
        state.streamedText += payload.text || '';
        state.status = '正在生成回复…';
        state.lastEventAt = Date.now();
      }
      if (assistantState.activeChatId === chatId) {
        byId('assistant-status').textContent = state?.status || '';
        renderAssistantMessages();
      }
    } else if (eventName === 'progress') {
      const state = assistantRequestStates.get(chatId);
      recordAssistantProgress(state, payload.text || '正在调用工具…', payload.step);
      if (assistantState.activeChatId === chatId) {
        byId('assistant-status').textContent = state?.status || '';
        renderAssistantMessages();
      }
    } else if (eventName === 'heartbeat') {
      const state = assistantRequestStates.get(chatId);
      if (state) { state.startedAt = Math.min(state.startedAt, Date.now() - (Number(payload.elapsedMs) || 0)); state.lastEventAt = Date.now() - (Number(payload.quietMs) || 0); }
    } else if (eventName === 'interaction') {
      const interaction = payload.interaction;
      mergeAssistantInteractions(chatId, interaction ? [interaction] : []);
    } else if (['followup', 'followup-update', 'turn-start', 'turn-done', 'control'].includes(eventName)) {
      const chat = assistantState.chats.find(item => item.id === chatId);
      const state = assistantRequestStates.get(chatId);
      if (!chat || !state) return;
      if (eventName === 'control') state.followupMode = payload.mode;
      if (eventName === 'followup') mergeAssistantFollowup(chat, payload, state.taskId);
      if (eventName === 'followup-update') {
        const message = chat.messages.find(item => item.followupId === payload.id);
        if (message) { message.followupStatus = payload.status; message.appliedTurnId = payload.appliedTurnId; }
      }
      if (eventName === 'turn-done') {
        saveAssistantTurn(chat, payload.result, payload.turnId, payload.createdAt);
        for (const message of chat.messages) if (message.followupId === payload.turnId || (message.appliedTurnId === payload.turnId && message.taskId === state.taskId)) message.followupStatus = 'completed';
      }
      if (eventName === 'turn-start') {
        state.currentTurnId = payload.turnId; state.streamedText = ''; state.executionSteps = []; state.progressSteps = [];
        state.startedAt = payload.startedAt; state.lastEventAt = payload.startedAt; state.interactions = []; state.executionTruncated = false;
        state.status = '正在处理补充内容…';
        const message = chat.messages.find(item => item.followupId === payload.turnId);
        if (message) message.followupStatus = 'running';
      }
      persistAssistantState(); updateAssistantAttachmentControls();
      if (assistantState.activeChatId === chatId) renderAssistantMessages();
    } else if (eventName === 'done') {
      result = payload;
    } else if (eventName === 'error') {
      const state = assistantRequestStates.get(chatId);
      if (state) { state.terminalStatus = payload.stopped ? 'stopped' : 'failed'; if (payload.stopped) state.stopping = true; }
      throw new Error(payload.error || '智能体处理失败');
    }
    if (['start', 'delta', 'progress'].includes(eventName)) scheduleAssistantProgressSave();
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        consume(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) consume(buffer);
  } finally {
    window.clearInterval(interactionPollTimer);
  }
  if (!result) throw new Error('智能体连接已中断');
  return result;
}

async function waitForAssistantBackgroundResult(chatId) {
  const state = assistantRequestStates.get(chatId);
  if (!state) throw new Error('任务恢复状态不存在');
  state.recovering = true;
  const recoveryStartedAt = Date.now();
  while (assistantRequestStates.get(chatId) === state && !state.completed && !assistantPageLeaving) {
    const params = new URLSearchParams({ chatId });
    if (state.requestId) params.set('requestId', state.requestId);
    else if (state.taskId) params.set('taskId', state.taskId);
    let response; let payload;
    const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      response = await fetch(`/api/assistant/tasks?${params}`, { cache: 'no-store', signal: controller.signal });
      if (response.status >= 500 || [408, 429].includes(response.status)) throw new Error('服务暂时无法连接');
      // A connection can fail after headers arrive, while the JSON body is being read.
      if (response.ok) payload = await response.json();
    } catch {
      state.status = '连接已断开，正在重新连接后台任务…';
      persistAssistantState();
      if (!assistantPageLeaving && assistantState.activeChatId === chatId) { byId('assistant-status').textContent = state.status; renderAssistantMessages(); }
      await new Promise(resolve => setTimeout(resolve, 1500)); continue;
    } finally { clearTimeout(timeout); }
    if (response.status === 404) throw new Error('当前服务尚不支持后台任务恢复，请重启本地服务后重试。');
    if (!response.ok) throw new Error(`任务恢复失败 (${response.status})`);
    const { task } = payload;
    if (!task) {
      if (Date.now() - recoveryStartedAt > 30_000) throw new Error('未找到后台任务，已保留收到的回复和执行记录。');
      state.status = '正在等待后台任务登记…';
    } else {
      state.taskId = task.id; state.background = true; state.projectId = task.projectId;
      syncAssistantFollowups(chatId, task);
      state.currentTurnId = task.currentTurnId; state.followupMode = task.followupMode;
      state.startedAt = task.turnStartedAt || task.startedAt; state.lastEventAt = task.lastActivityAt || task.startedAt;
      state.streamedText = task.text || ''; state.executionSteps = task.steps || [];
      state.executionTruncated = task.truncated === true; state.standingMemory = task.standingMemory || null;
      state.status = task.progress || '任务正在后台执行…';
      if (task.status === 'completed') return { ...task.result, taskId: task.id, executionTrace: task.executionTrace };
      if (task.status !== 'running') {
        state.terminalStatus = task.status;
        if (task.status === 'stopped') state.stopping = true;
        throw new Error(task.error || '后台任务已结束');
      }
      void pollAssistantInteractions(chatId);
    }
    persistAssistantState(); updateAssistantAttachmentControls(); renderAssistantConversations(); renderAssistantProjectContext();
    if (assistantState.activeChatId === chatId) { byId('assistant-status').textContent = state.status; renderAssistantMessages(); }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('任务恢复已结束');
}

async function recoverAssistantInterruptedMessage(chat) {
  if (assistantRequestStates.has(chat.id)) return;
  const message = chat.messages.at(-1);
  if (!message || message.role === 'user' || (!message.interrupted && !/^(?:Failed to fetch|network error)$/i.test(message.text.trim()))) return;
  try {
    const params = new URLSearchParams({ chatId: chat.id });
    if (message.requestId) params.set('requestId', message.requestId);
    else if (message.taskId) params.set('taskId', message.taskId);
    const response = await fetch(`/api/assistant/tasks?${params}`, { cache: 'no-store' });
    if (!response.ok) return;
    const { task } = await response.json();
    if (!task || task.status === 'interrupted' || task.status === 'stopped' || assistantRequestStates.has(chat.id) || chat.messages.at(-1) !== message) return;
    if (!message.taskId && !message.requestId) {
      const user = [...chat.messages].reverse().find(item => item.role === 'user');
      const userTime = Date.parse(user?.createdAt), errorTime = Date.parse(message.createdAt);
      if (!Number.isFinite(userTime) || !Number.isFinite(errorTime) || task.startedAt < userTime - 2000 || task.startedAt > errorTime + 60_000) return;
    }
    chat.messages.pop();
    assistantRequestStates.set(chat.id, { taskId: task.id, requestId: task.requestId, background: true, recovering: true,
      projectId: task.projectId, startedAt: task.startedAt, lastEventAt: task.lastActivityAt, streamedText: task.text || '',
      status: '正在同步后台任务状态…', executionSteps: task.steps || [], interactions: [], progressSteps: [], progressSequence: 0, replacedMessage: message });
    persistAssistantState(); renderAssistantConversations(); renderAssistantProjectContext(); updateAssistantAttachmentControls();
    if (assistantState.activeChatId === chat.id) renderAssistantMessages();
    await executeAssistantRequest(chat, () => waitForAssistantBackgroundResult(chat.id));
  } catch {}
}

function showAssistantAgentLabel({ agentLabel, agent, model }) {
  const label = byId('assistant-agent-label');
  const modelName = model || (agent === 'api' ? '' : 'CLI 默认模型');
  label.textContent = label.title = [agentLabel || agent, modelName].filter(Boolean).join(' · ');
}

async function refreshAssistantAgentLabel() {
  try {
    const data = await request('/api/assistant/runtime');
    document.querySelector('.app-shell').classList.toggle('agent-configured', data.agentConfigured === true);
    showAssistantAgentLabel(data);
  } catch (error) {
    const label = byId('assistant-agent-label');
    label.textContent = label.title = `读取配置失败：${error.message}`;
  }
}

async function submitAssistantFollowup(chat, state, text, attachments) {
  if (!state.taskId || state.stopping || state.submittingFollowup) return;
  const signature = JSON.stringify([state.taskId, text, attachments.map(item => item.id)]);
  const previous = chat.followupSubmission;
  const id = previous?.signature === signature ? previous.id : newAssistantChatId();
  chat.followupSubmission = { id, signature };
  state.submittingFollowup = true; persistAssistantState(); updateAssistantAttachmentControls();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 40_000);
  try {
    const data = await request(`/api/assistant/tasks/${encodeURIComponent(state.taskId)}/followups`, {
      method: 'POST', signal: controller.signal,
      body: JSON.stringify({ chatId: chat.id, requestId: id, text, attachmentIds: attachments.map(item => item.id) }),
    });
    mergeAssistantFollowup(chat, data.followup, state.taskId);
    if (data.task) syncAssistantFollowups(chat.id, data.task);
    delete chat.followupSubmission;
    chat.updatedAt = new Date().toISOString();
    if (chat.draft.trim() === text) chat.draft = '';
    if (assistantState.activeChatId === chat.id) {
      if (byId('assistant-input').value.trim() === text) byId('assistant-input').value = '';
      const ids = new Set(attachments.map(item => item.id));
      assistantPendingAttachments = assistantPendingAttachments.filter(item => !ids.has(item.id));
      renderPendingAssistantAttachments();
      byId('assistant-status').textContent = ({
        steered: '补充要求已提交当前任务，将在后续执行中处理。',
        completed: '补充内容已处理。', cancelled: '任务已结束，此条补充未继续执行。',
        'delivery-failed': '补充未确认送达，请核对当前任务结果；为避免重复执行，未自动重发。',
      })[data.followup.status] || '补充内容已保存，将在本轮完成后自动处理。';
    }
  } catch (error) {
    if (assistantState.activeChatId === chat.id) byId('assistant-status').textContent = `补充未确认送达：${error.message}。内容已保留，可重试发送。`;
  } finally {
    clearTimeout(timer); state.submittingFollowup = false;
    persistAssistantState(); updateAssistantAttachmentControls();
    if (assistantState.activeChatId === chat.id) renderAssistantMessages();
  }
}

byId('assistant-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = byId('assistant-input');
  const sendButton = byId('assistant-send');
  const status = byId('assistant-status');
  const text = input.value.trim();
  if (assistantUploadsInFlight) {
    status.textContent = '请等待附件上传完成。';
    return;
  }
  if ((!text && !assistantPendingAttachments.length) || sendButton.disabled) return;
  const chat = activeAssistantChat();
  const attachments = assistantPendingAttachments.map((attachment) => ({ ...attachment }));
  const running = assistantRequestStates.get(chat.id);
  if (window.assistantPlans?.running(chat.id)) {
    if (attachments.length) { status.textContent = '计划补充仅支持文字，请暂停计划后再发送附件。'; return; }
    await window.assistantPlans.supplement(text);
    return;
  }
  if (running) { await submitAssistantFollowup(chat, running, text, attachments); return; }
  const skillIds = [...chat.skillIds];
  if (!attachments.length && !skillIds.length) {
    const action = window.workbench?.parseOpenRequest?.(text);
    if (action) return window.workbench.openFromChat(chat, text, action);
  }
  if (byId('assistant-target-select').selectedOptions[0]?.disabled) {
    status.textContent = '请等待智能体加载完成，或重新选择可用的智能体。';
    return;
  }
  const acceptance = window.taskCenter?.acceptance(chat.projectId);
  if (acceptance && !confirm('本轮完成后将在项目目录运行以下验收命令，输出会写入对话。'+(acceptance.repair?'失败后允许智能体修复并重新验收一次。':'')+'\n\n'+acceptance.command))return;
  if(window.workbench?.needsPoint()){
    if(sendButton.dataset.checkpoint)return;
    sendButton.dataset.checkpoint='true';sendButton.disabled=true;
    try{await window.workbench.beforeRun();}
    catch(err){status.textContent=err.message;return;}
    finally{delete sendButton.dataset.checkpoint;updateAssistantAttachmentControls();}
    if(activeAssistantChat()!==chat || text!==input.value.trim() || assistantChatBusy(chat.id) || assistantUploadsInFlight ||
      JSON.stringify(attachments)!==JSON.stringify(assistantPendingAttachments))return;
  }
  chat.assistantTarget = byId('assistant-target-select').value || chat.assistantTarget || 'project';
  const requestId = newAssistantChatId();
  chat.messages.push({ id: `user:${requestId}`, role: 'user', requestId, text, attachments, projectId: chat.projectId, createdAt: new Date().toISOString() });
  if (chat.title === '新对话') chat.title = deriveAssistantChatTitle(text, attachments);
  chat.draft = '';
  chat.updatedAt = new Date().toISOString();
  const initialProgress = '正在处理任务…';
  assistantRequestStates.set(chat.id, {
    projectId: chat.projectId, requestId, acceptance,
    streamedText: '',
    status: initialProgress,
    progressSteps: [initialProgress],
    interactions: [],
    startedAt: Date.now(), lastEventAt: Date.now(), progressSequence: 0, executionSteps: [], traceOpen: false,
  });
  recordAssistantProgress(assistantRequestStates.get(chat.id), initialProgress);
  persistAssistantState();
  renderAssistantConversations();
  renderAssistantProjectContext();
  input.value = '';
  assistantPendingAttachments = [];
  renderPendingAssistantAttachments();
  byId('assistant-skill-panel').hidden = true;
  byId('assistant-skill-toggle').classList.remove('active');
  updateAssistantAttachmentControls();
  status.textContent = assistantRequestStates.get(chat.id).status;
  renderAssistantMessages(undefined, { followLatest: true });
  await executeAssistantRequest(chat, async () => {
    await assistantHistory.flush();
    return streamAssistantMessage(chat.id, text, attachments.map(attachment => attachment.id), skillIds, chat.projectId, chat.assistantTarget);
  });
});

async function executeAssistantRequest(chat, execute) {
  const input = byId('assistant-input');
  const status = byId('assistant-status');
  try {
    let result;
    try { result = await execute(); }
    catch (error) {
      if (assistantPageLeaving) return;
      const state = assistantRequestStates.get(chat.id);
      const connectionLost = error.name === 'AbortError' || /network|Failed to fetch|连接.*中断/i.test(error.message);
      if (!connectionLost || !state?.requestId || state.recovering) throw error;
      state.status = '连接已断开，正在恢复后台任务…';
      result = await waitForAssistantBackgroundResult(chat.id);
    }
    assistantRequestStates.get(chat.id).completed = true;
    const replaced = assistantRequestStates.get(chat.id).replacedMessage;
    if (replaced) chat.messages = chat.messages.filter(message => message !== replaced);
    saveAssistantTurn(chat, result, result.turnId);
    const original = chat.messages.findLast(m => m.role === 'user' && m.requestId === assistantRequestStates.get(chat.id)?.requestId);
    window.workbench?.reply(chat, result, original?.text);
    chat.updatedAt = new Date().toISOString();
    persistAssistantState();
    renderAssistantConversations();
    showAssistantAgentLabel(result);
    void refreshAssistantProjects();
    if (assistantState.activeChatId === chat.id) {
      status.textContent = result.knowledgeCandidate
        ? result.knowledgeCandidate.status === 'active' ? '此条约定已在本网站知识记忆中生效。' : '已整理一条知识记忆，请在回复下方确认适用范围。'
        : '';
    }
  } catch (error) {
    if (assistantPageLeaving) return;
    const state = assistantRequestStates.get(chat.id); if (state) state.completed = true;
    for (const message of chat.messages) if (message.taskId === state?.taskId && ['queued', 'running', 'steered'].includes(message.followupStatus)) message.followupStatus = 'cancelled';
    if (state?.replacedMessage) chat.messages = chat.messages.filter(message => message !== state.replacedMessage);
    const interrupted = !state?.terminalStatus && !state?.stopping && (error.name === 'AbortError' || /network|Failed to fetch|连接.*中断/i.test(error.message));
    chat.messages.push({ id: `error:${state?.taskId}:${state?.currentTurnId || state?.requestId}`, role: interrupted ? 'assistant' : 'error', projectId: state?.projectId ?? chat.projectId, taskId: state?.taskId, requestId: state?.requestId,
      text: interrupted && state?.streamedText ? state.streamedText : [state?.streamedText, error.message].filter(Boolean).join('\n\n'),
      interrupted, executionTrace: assistantTraceSnapshot(state, state?.stopping ? 'stopped' : interrupted ? 'disconnected' : 'failed'), standingMemory: state?.standingMemory || null, createdAt: new Date().toISOString() });
    chat.updatedAt = new Date().toISOString();
    persistAssistantState();
    renderAssistantConversations();
    if (assistantState.activeChatId === chat.id) status.textContent = '请求失败';
  } finally {
    if (assistantPageLeaving) return;
    assistantRequestStates.delete(chat.id);
    persistAssistantState();
    renderAssistantConversations();
    renderAssistantProjectContext();
    updateAssistantAttachmentControls();
    if (assistantState.activeChatId === chat.id) {
      renderAssistantMessages();
      input.focus();
    }
  }
}

byId('assistant-stop').addEventListener('click', async () => {
  const chat = activeAssistantChat();
  const state = assistantRequestStates.get(chat.id);
  if (!state?.taskId || state.stopping) return;
  state.stopping = true;
  recordAssistantProgress(state, '正在终止任务…');
  updateAssistantAttachmentControls();
  renderAssistantMessages();
  try {
    await request(`/api/assistant/tasks/${encodeURIComponent(state.taskId)}/stop`, {
      method: 'POST',
      body: JSON.stringify({ chatId: chat.id }),
    });
  } catch (error) {
    state.stopping = false;
    state.status = `终止失败：${error.message}`;
    updateAssistantAttachmentControls();
    renderAssistantMessages();
  }
});

byId('assistant-messages').addEventListener('scroll', event => {
  const list = event.currentTarget;
  if (list.clientHeight) assistantMessageViewport.followLatest = assistantMessagesNearBottom(list);
}, { passive: true });
if (window.ResizeObserver) {
  assistantMessageViewport.observer = new ResizeObserver(() => {
    const list = byId('assistant-messages');
    if (assistantMessageViewport.followLatest && list.clientHeight) list.scrollTop = list.scrollHeight;
  });
}

(() => {
  const handle = byId('assistant-input-resizer');
  const input = byId('assistant-input');
  const composer = byId('assistant-form');
  const pane = composer.parentElement;
  const storageKey = 'local-agent-assistant-input-height-v1';
  let height = 72;
  try { height = Number(localStorage.getItem(storageKey)) || height; } catch {}
  const maxHeight = () => Math.max(60, Math.min(520, window.innerHeight * 0.5,
    (pane.clientHeight || window.innerHeight) - byId('assistant-project-run-panel').offsetHeight - (composer.offsetHeight - input.offsetHeight) - 140));
  const setHeight = value => {
    height = Math.round(Math.max(60, Math.min(maxHeight(), value)));
    input.style.height = `${height}px`;
    handle.setAttribute('aria-valuemin', '60');
    handle.setAttribute('aria-valuemax', String(Math.round(maxHeight())));
    handle.setAttribute('aria-valuenow', String(height));
    handle.setAttribute('aria-valuetext', `${height} 像素`);
  };
  const persist = () => { try { localStorage.setItem(storageKey, String(height)); } catch {} };
  let drag = null;
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    drag = { id: event.pointerId, y: event.clientY, height: input.getBoundingClientRect().height };
    handle.setPointerCapture(event.pointerId); composer.classList.add('resizing');
  });
  handle.addEventListener('pointermove', event => {
    if (drag?.id === event.pointerId) setHeight(drag.height + drag.y - event.clientY);
  });
  const finish = event => {
    if (drag?.id !== event.pointerId) return;
    drag = null; composer.classList.remove('resizing'); persist();
  };
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) handle.addEventListener(type, finish);
  handle.addEventListener('keydown', event => {
    const next = { ArrowUp: height + 24, ArrowDown: height - 24, Home: 60, End: maxHeight() }[event.key];
    if (next === undefined) return;
    event.preventDefault(); setHeight(next); persist();
  });
  window.addEventListener('resize', () => setHeight(height));
  if (window.ResizeObserver) new ResizeObserver(() => { if (pane.clientHeight) setHeight(height); }).observe(pane);
  setHeight(height);
})();

byId('assistant-input').addEventListener('input', (event) => {
  activeAssistantChat().draft = event.currentTarget.value.slice(0, 8000);
  persistAssistantState();
});
byId('assistant-input').addEventListener('compositionstart', () => {
  assistantInputComposing = true;
});
byId('assistant-input').addEventListener('compositionend', () => {
  assistantInputComposing = false;
});
byId('assistant-input').addEventListener('keydown', (event) => {
  if (assistantInputComposing || event.isComposing || event.key === 'Process' || event.keyCode === 229) return;
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    byId('assistant-form').requestSubmit();
  }
});

byId('assistant-attach').addEventListener('click', () => byId('assistant-file-input').click());
byId('assistant-skill-toggle').addEventListener('click', async () => {
  const panel = byId('assistant-skill-panel');
  const opening = panel.hidden;
  if (opening) await refreshAssistantExtensions();
  panel.hidden = !opening;
  byId('assistant-skill-toggle').classList.toggle('active', opening);
});
byId('assistant-skill-close').addEventListener('click', () => {
  byId('assistant-skill-panel').hidden = true;
  byId('assistant-skill-toggle').classList.remove('active');
});
byId('assistant-file-input').addEventListener('change', (event) => {
  void uploadAssistantFiles(event.currentTarget.files || []);
  event.currentTarget.value = '';
});
byId('assistant-input').addEventListener('paste', (event) => {
  const files = assistantTransferFiles(event.clipboardData);
  if (!files.length) return;
  event.preventDefault();
  void uploadAssistantFiles(files);
});
byId('assistant-input').addEventListener('paste', (event) => {
  if (assistantTransferFiles(event.clipboardData).length) return;
  const text = event.clipboardData?.getData('text/plain') || '';
  const input = event.currentTarget;
  const maxLength = Number(input.maxLength) || 8000;
  if (!text || input.value.length + text.length <= maxLength) return;
  event.preventDefault();
  const file = new File([text], `pasted-content-${Date.now()}.txt`, { type: 'text/plain' });
  void uploadAssistantFiles([file]);
  byId('assistant-status').textContent = '粘贴内容超过输入上限，已转换为文本附件。';
});
const assistantComposer = byId('assistant-form');
assistantComposer.addEventListener('dragover', (event) => {
  if (![...(event.dataTransfer?.items || [])].some((item) => item.kind === 'file')
    && ![...(event.dataTransfer?.types || [])].includes('Files')) return;
  event.preventDefault();
  assistantComposer.classList.add('drag-active');
});
assistantComposer.addEventListener('dragleave', (event) => {
  if (!assistantComposer.contains(event.relatedTarget)) assistantComposer.classList.remove('drag-active');
});
assistantComposer.addEventListener('drop', (event) => {
  assistantComposer.classList.remove('drag-active');
  const files = assistantTransferFiles(event.dataTransfer);
  if (!files.length) return;
  event.preventDefault();
  void uploadAssistantFiles(files);
});

async function createNewAssistantChat(projectId = activeAssistantChat().projectId || '') {
  if (initialProjectContext) await initialProjectContext;
  if (assistantInteractionBlocked()) return;
  if (projectId && !assistantProjectById(projectId)) {
    byId('assistant-status').textContent = '项目列表中找不到该项目，请刷新后重试。';
    return;
  }
  const current = activeAssistantChat();
  current.draft = byId('assistant-input').value.slice(0, 8000);
  const reuse = current.projectId === projectId && isEmptyAssistantChat(current) && !window.assistantPlans?.has(current.id);
  if (!reuse && assistantState.chats.length >= MAX_ASSISTANT_CHATS) {
    byId('assistant-status').textContent = `最多保留 ${MAX_ASSISTANT_CHATS} 个会话，请先删除不需要的会话。`;
    return;
  }
  if (assistantCollapsedProjectIds.delete(projectId || UNASSIGNED_ASSISTANT_PROJECT_ID)) persistAssistantCollapsedProjects();
  if (reuse) {
    assistantProjectMenuId = '';
    current.assistantTarget = projectChatTarget(projectId);
    persistAssistantState();
    renderAssistantConversations();
    renderAssistantProjectContext();
    byId('assistant-input').focus();
  } else {
    const chat = newAssistantChat(projectId);
    assistantState.chats.unshift(chat);
    await activateAssistantChat(chat);
  }
  byId('assistant-conversation-list').querySelector('.assistant-conversation-row.active')?.scrollIntoView({ block: 'nearest' });
}

byId('assistant-new-chat').addEventListener('click', () => createNewAssistantChat());
const newChatProjects = byId('assistant-new-chat-projects');
newChatProjects.addEventListener('beforetoggle', event => {
  if (event.newState !== 'open') return;
  const anchor = newChatProjects.parentElement.getBoundingClientRect();
  newChatProjects.style.left = anchor.left + 'px';
  newChatProjects.style.top = anchor.bottom + 4 + 'px';
  newChatProjects.style.width = anchor.width + 'px';
  newChatProjects.style.maxHeight = Math.min(360, window.innerHeight - anchor.bottom - 12) + 'px';
  newChatProjects.replaceChildren();
  for (const option of byId('assistant-project-select').options) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = button.title = option.textContent;
    if (option.selected) button.setAttribute('aria-current', 'true');
    button.onclick = () => {
      newChatProjects.hidePopover();
      void createNewAssistantChat(option.value);
    };
    newChatProjects.append(button);
  }
});
const assistantSystemDialog = byId('assistant-system-dialog');
const assistantThemeSelect = byId('assistant-theme-select');
byId('assistant-exit-workbench').addEventListener('click', () => {
  const themeSelect = byId('theme-select');
  if (themeSelect && assistantThemeSelect) assistantThemeSelect.value = themeSelect.value;
  assistantSystemDialog.showModal();
});
byId('assistant-system-close').addEventListener('click', () => assistantSystemDialog.close());
assistantThemeSelect.addEventListener('change', event => {
  const themeSelect = byId('theme-select');
  if (!themeSelect) return;
  themeSelect.value = event.currentTarget.value;
  themeSelect.dispatchEvent(new Event('change', { bubbles: true }));
});
byId('assistant-check-update').addEventListener('click', event => {
  event.currentTarget.disabled = true;
  void refreshUpdateStatus(true, { background: false, notify: false }).finally(() => { event.currentTarget.disabled = false; });
});
byId('assistant-copy-update').addEventListener('click', async event => {
  if (!updateCommand) return;
  try {
    await navigator.clipboard.writeText(updateCommand);
    event.currentTarget.textContent = '已复制';
    window.setTimeout(() => { event.currentTarget.textContent = '复制升级命令'; }, 1200);
  } catch { byId('assistant-update-status').textContent = '复制失败，请手动复制升级命令'; }
});
byId('assistant-switch-layout').addEventListener('click', () => {
  assistantSystemDialog.close();
  assistantTools.close();
  window.location.hash = '#console';
});
const assistantTools = createAssistantToolDrawer();
attachAssistantToolDrawerResizer();
attachWorkbenchLayout();
if (!embeddedToolName) window.addEventListener('storage', event => {
  if (event.key !== RECENT_ASSISTANT_TOOLS_KEY) return;
  renderRecentAssistantTools();
  if (byId('assistant-command-palette').open && !byId('assistant-command-search').value) renderAssistantCommandList();
});
byId('assistant-task-panel-collapse').addEventListener('click', () => {
  assistantTaskPanelCollapsed = !assistantTaskPanelCollapsed;
  localStorage.setItem('assistant-task-panel-collapsed', assistantTaskPanelCollapsed ? '1' : '0');
  renderAssistantWorkbench();
});
byId('assistant-task-summary-button').addEventListener('click', () => {
  if (window.assistantPlans?.badge(activeAssistantChat().id)) window.assistantPlans.open();
  else renderAssistantTaskDetails();
});
byId('assistant-task-details-close').addEventListener('click', () => byId('assistant-task-details-dialog').close());
byId('assistant-workbench-project').addEventListener('click', () => {
  const project = assistantProjectById(activeAssistantChat().projectId);
  if (project) void openAssistantProjectDialog(project);
});
byId('assistant-project-git').addEventListener('click', () => void openAssistantToolDrawer('git'));
byId('assistant-project-preview').addEventListener('click', () => void openAssistantToolDrawer('preview'));
byId('workbench-terminal').addEventListener('click', () => void openAssistantToolDrawer('terminal'));
document.querySelectorAll('[data-assistant-tool-href]').forEach(button => {
  button.addEventListener('click', () => {
    const tool = button.dataset.assistantToolTool;
    if (tool) openAssistantToolDrawer(tool);
    else window.location.hash = button.dataset.assistantToolHref;
  });
});
function openAssistantCommandPalette() {
  const dialog = byId('assistant-command-palette');
  byId('assistant-command-search').value='';
  renderAssistantCommandList();
  byId('assistant-command-list').scrollTop = 0;
  window.taskCenter?.refreshCommands();
  dialog.showModal();
  const input = byId('assistant-command-search');
  input.value = ''; input.focus();
}
byId('assistant-command-search').addEventListener('input', event => renderAssistantCommandList(event.currentTarget.value));
byId('assistant-command-palette').addEventListener('keydown', event => {
  const options = [...document.querySelectorAll('#assistant-command-list .assistant-command-option')];
  if (!options.length) return;
  const currentIndex = options.indexOf(document.activeElement);
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const offset = event.key === 'ArrowDown' ? 1 : -1;
    options[(currentIndex + offset + options.length) % options.length].focus();
    return;
  }
  if (event.key === 'Enter') {
    if (document.activeElement !== byId('assistant-command-search') && currentIndex < 0) return;
    event.preventDefault();
    (currentIndex >= 0 ? options[currentIndex] : options[0]).click();
  }
});
function assistantPaletteShortcut(event) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.isComposing || event.key.toLowerCase() !== 'k') return;
  if (!document.querySelector('.main-content.assistant-mode') || document.querySelector('dialog[open]') ||
      event.currentTarget.querySelector('dialog[open]:not(.tc-standalone)')) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) openAssistantCommandPalette();
}
if (!embeddedToolName) document.addEventListener('keydown', assistantPaletteShortcut);
byId('assistant-project-add').addEventListener('click', () => openAssistantProjectDialog());
byId('assistant-project-pick-directory').addEventListener('click', () => void pickAssistantProjectDirectory());
byId('assistant-project-knowledge-mode').addEventListener('change', event => {
  byId('assistant-project-knowledge-options').hidden = event.currentTarget.value !== 'selected';
});
byId('assistant-target-select').addEventListener('change', async event => {
  const chat = activeAssistantChat();
  const nextTarget = event.currentTarget.value || 'project';
  const previousTarget = chat.assistantTarget || 'project';
  if (assistantChatBusy(chat.id)) { renderAssistantProjectContext(); return; }
  if (nextTarget === previousTarget) return;
  if (chat.messages.length) {
    const nextLabel = event.currentTarget.selectedOptions[0]?.textContent?.trim() || '通用助手';
    const confirmed = await window.siteDialog.confirm(
      `切换到“${nextLabel}”后，当前会话里的历史消息会保留，但新角色不会继承之前角色的内部执行会话，回复也会与之前的角色混排。切回原角色时会继续它自己的执行会话。`,
      { title: '切换智能体', confirmLabel: '切换' },
    );
    if (!confirmed) { renderAssistantProjectContext(); return; }
  }
  chat.assistantTarget = nextTarget;
  chat.updatedAt = new Date().toISOString(); persistAssistantState(); renderAssistantProjectContext();
});
byId('assistant-project-select').addEventListener('change', async (event) => {
  const chat = activeAssistantChat();
  const projectId = event.currentTarget.value;
  moveAssistantChat(chat, projectId);
  if (chat.projectId !== projectId) return;
  if (!chat.projectId) return;
  try {
    await request(`/api/assistant/projects/${encodeURIComponent(chat.projectId)}/use`, { method: 'POST' });
    await refreshAssistantProjects();
  } catch (error) {
    byId('assistant-status').textContent = `项目选择失败：${error.message}`;
  }
});
byId('assistant-project-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = byId('assistant-project-id').value;
  const name = byId('assistant-project-name').value.trim();
  const runConfigs = projectRunner.readEditor();
  const repositories = [...assistantProjectRepositoryPaths];
  const directory = repositories[0] || '';
  const knowledgeMode = byId('assistant-project-knowledge-mode').value;
  const knowledgeBaseIds = knowledgeMode === 'all' ? null : knowledgeMode === 'none' ? []
    : [...byId('assistant-project-knowledge-options').querySelectorAll('input:checked')].map(input => input.value);
  const message = byId('assistant-project-message');
  const submit = event.currentTarget.querySelector('button[type="submit"]');
  if (!repositories.length) {
    message.textContent = '请至少添加一个代码仓库目录。';
    byId('assistant-project-pick-directory').focus();
    return;
  }
  message.textContent = '正在校验仓库目录…';
  submit.disabled = true;
  try {
    const data = await request(id ? `/api/assistant/projects/${encodeURIComponent(id)}` : '/api/assistant/projects', {
      method: id ? 'PATCH' : 'POST',
      body: JSON.stringify({ name, directory, repositories: repositories.map((repoPath) => ({ path: repoPath })), memoryProjectId: byId('assistant-project-memory').value, knowledgeBaseIds, runConfigs,
        defaultAssistantTarget: byId('assistant-project-default-target').value }),
    });
    const isNew = !id;
    closeAssistantProjectDialog();
    await refreshAssistantProjects();
    if (window.loadDevelopmentKnowledge) void window.loadDevelopmentKnowledge({ refreshProjects: true });
    if (isNew) await createNewAssistantChat(data.project.id);
  } catch (error) {
    message.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});
byId('assistant-project-dialog-close').addEventListener('click', closeAssistantProjectDialog);
byId('assistant-file-preview-close').addEventListener('click', () => byId('assistant-file-preview-dialog').close());
byId('assistant-project-cancel').addEventListener('click', closeAssistantProjectDialog);
byId('assistant-conversation-collapse').addEventListener('click', () => {
  assistantConversationPanelCollapsed = !assistantConversationPanelCollapsed;
  try { localStorage.setItem(ASSISTANT_PANEL_COLLAPSED_KEY, String(assistantConversationPanelCollapsed)); } catch {}
  assistantConversationMenuChatId = '';
  assistantProjectMenuId = '';
  assistantRenamingChatId = '';
  renderAssistantConversationPanel();
  renderAssistantConversations();
});
document.addEventListener('click', (event) => {
  if ((!assistantConversationMenuChatId && !assistantProjectMenuId)
    || event.target.closest('.assistant-conversation-actions')
    || event.target.closest('.assistant-project-group-header')) return;
  assistantConversationMenuChatId = '';
  assistantProjectMenuId = '';
  renderAssistantConversations();
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || (!assistantConversationMenuChatId && !assistantProjectMenuId)) return;
  assistantConversationMenuChatId = '';
  assistantProjectMenuId = '';
  renderAssistantConversations();
});
byId('assistant-conversation-list').addEventListener('scroll', () => {
  if (!assistantConversationMenuChatId && !assistantProjectMenuId) return;
  assistantConversationMenuChatId = '';
  assistantProjectMenuId = '';
  renderAssistantConversations();
});
function showAssistantHistoryError(message) {
  const status = byId('assistant-status');
  const retry = byId('assistant-history-retry');
  retry.hidden = !message;
  retry.textContent = assistantHistory?.ready ? '重试保存' : '重试加载';
  if (message || status.textContent.startsWith('聊天记录')) status.textContent = message;
}

function restoreAssistantPendingState(chat) {
  const pending = chat.pendingResponse;
  if (!pending || assistantRequestStates.has(chat.id)) return;
  assistantRequestStates.set(chat.id, { requestId: pending.requestId || '', taskId: pending.taskId || '', background: true,
    currentTurnId: pending.currentTurnId, followupMode: pending.followupMode, projectId: pending.projectId ?? chat.projectId,
    streamedText: pending.text || '', startedAt: pending.startedAt || Date.now(), lastEventAt: Date.now(),
    status: '正在恢复后台任务…', recovering: true, executionSteps: pending.executionTrace?.steps || [],
    interactions: [], progressSteps: [], progressSequence: 0, traceOpen: false });
}

function resumeAssistantHistoryTasks(chat) {
  const state = assistantRequestStates.get(chat.id);
  if (state?.recovering && !state.historyRecoveryStarted) {
    state.historyRecoveryStarted = true;
    void executeAssistantRequest(chat, () => waitForAssistantBackgroundResult(chat.id));
  } else if (!state && chat._historyLoaded) void recoverAssistantInterruptedMessage(chat);
}

assistantHistory = new window.AssistantHistoryClient({ state: assistantState, normalizeChat: normalizeAssistantChat,
  error: showAssistantHistoryError,
  saved: cacheAssistantState,
  changed() {
    assistantRequestStates.clear();
    for (const chat of assistantState.chats) restoreAssistantPendingState(chat);
    byId('assistant-input').value = activeAssistantChat().draft;
    persistAssistantState(); renderAssistantConversations(); renderAssistantProjectContext();
    renderPendingAssistantAttachments(); renderAssistantSkillOptions(); renderAssistantMessages(); updateAssistantAttachmentControls();
    for (const chat of assistantState.chats) resumeAssistantHistoryTasks(chat);
  },
});
byId('assistant-history-retry').addEventListener('click', async () => {
  const button = byId('assistant-history-retry'); button.disabled = true;
  try {
    if (!assistantHistory.ready) await assistantHistory.initialize();
    else {
      if (activeAssistantChat()._historyLoaded === false) {
        await assistantHistory.load(activeAssistantChat()); renderAssistantMessages(); updateAssistantAttachmentControls();
      }
      await assistantHistory.flush();
    }
  } catch (error) { showAssistantHistoryError(`聊天记录操作失败：${error.message}`); }
  finally { button.disabled = false; }
});
if (!embeddedToolName) {
  renderAssistantConversationPanel();
  renderAssistantConversations();
  renderAssistantProjectContext();
  renderPendingAssistantAttachments();
  renderAssistantSkillOptions();
  renderAssistantMessages();
  void refreshAssistantExtensions();
  initialProjectContext = Promise.allSettled([assistantHistory.initialize(), refreshAssistantProjects()])
    .finally(() => { initialProjectContext = null; });
}

function renderConversations(conversations) {
  const nextState = JSON.stringify(conversations.map((item) => [item.conversation, item.expiresAt]));
  if (nextState === renderedConversationIds) return;
  renderedConversationIds = nextState;
  const select = byId('conversation-select');
  const selected = select.value;
  select.replaceChildren();
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = conversations.length ? '选择目标会话' : '暂无有效会话';
  select.append(placeholder);
  for (const item of conversations) {
    const option = document.createElement('option');
    option.value = item.conversation;
    const type = item.conversationType === '1' ? '单聊' : '群聊';
    const senderName = item.sender || '未知用户';
    const senderId = item.senderStaffId ? `（工号：${item.senderStaffId}）` : '';
    const sender = ` · ${senderName}${senderId}`;
    option.textContent = `${type}${sender} · 有效至 ${new Date(item.expiresAt).toLocaleTimeString()}`;
    select.append(option);
  }
  if (conversations.some((item) => item.conversation === selected)) select.value = selected;
  byId('send-test').disabled = !select.disabled && conversations.length === 0;
}

function renderDevices(devices) {
  const nextState = JSON.stringify(devices.map((device) => [device.id, device.staffId, device.name, device.enabled, device.online, device.lastSeenAt]));
  if (nextState === renderedDeviceState) return;
  renderedDeviceState = nextState;
  const list = byId('device-list');
  list.replaceChildren();
  if (!devices.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-automation';
    empty.textContent = '还没有执行设备连接。执行器启动后会自动登记到这里。';
    list.append(empty);
    return;
  }
  for (const device of devices) {
    const row = document.createElement('article');
    row.className = 'device-row';
    const identity = document.createElement('div');
    identity.className = 'device-identity';
    const name = document.createElement('strong');
    name.textContent = device.name;
    const detail = document.createElement('span');
    detail.textContent = `工号 ${device.staffId} · 设备 ${device.id.slice(0, 8)} · 最近连接 ${new Date(device.lastSeenAt).toLocaleString()}`;
    identity.append(name, detail);
    const state = document.createElement('span');
    state.className = `device-state ${device.online ? 'online' : 'offline'}`;
    state.textContent = device.online ? '在线' : '离线';
    const button = document.createElement('button');
    button.className = device.enabled ? 'secondary-button' : 'primary-button';
    button.type = 'button';
    button.dataset.deviceId = device.id;
    button.dataset.enabled = String(!device.enabled);
    button.textContent = device.enabled ? '停用' : '启用';
    row.append(identity, state, button);
    list.append(row);
  }
}

async function refresh() {
  try {
    const [status, data, conversationData] = await Promise.all([
      request('/api/status'),
      request('/api/messages'),
      request('/api/conversations'),
    ]);
    latestStatus = status;
    byId('assistant-capture-entry')?.toggleAttribute('data-capturing', Boolean(status.proxyCaptureActive));
    byId('assistant-capture-entry')?.toggleAttribute('data-mocking', Boolean(status.mockServiceActive));
    const connectionText = status.connected ? '已连接'
      : status.connecting ? '正在连接'
        : status.manuallyDisconnected ? '已断开'
          : status.error ? '连接异常'
            : status.configured ? '未连接' : '尚未配置';
    renderConnectionStatus(status.connected);
    byId('connection-label').textContent = status.configured
      ? connectionText
      : '尚未配置';
    byId('client-id-label').textContent = status.configured
      ? `Client ID：${status.clientId}`
      : '配置 Client ID 后启动连接';
    setIndicator('connection-indicator', status.configured ? (status.connected ? 'online' : 'warning') : 'idle');
    byId('listen-label').textContent = status.connected ? '正在监听' : (status.configured ? '等待连接' : '等待配置');
    setIndicator('listen-indicator', status.connected ? 'online' : (status.configured ? 'warning' : 'idle'));
    byId('message-count').innerHTML = `${status.messageCount} <small>条消息</small>`;
    document.querySelector('.app-shell').dataset.mode = status.mode || 'worker';
    byId('runtime-role-label').textContent = status.mode === 'central' ? '中央服务' : '执行器服务';
    document.querySelector('.app-shell').dataset.connectionMode = status.connectionMode || (status.mode === 'worker' ? 'central' : 'direct');
    byId('device-management').hidden = status.mode !== 'central';
    byId('agent-config').hidden = false;
    byId('connection-mode-section').hidden = status.mode !== 'worker';
    byId('worker-status').hidden = status.mode !== 'worker' || status.connectionMode !== 'central';
    byId('worker-config').hidden = status.mode !== 'worker' || status.connectionMode !== 'central';
    byId('connection-mode-section').querySelectorAll('[data-connection-mode]').forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.connectionMode === status.connectionMode));
    });
    if (status.mode === 'worker') {
      if (!byId('worker-central-url').matches(':focus')) byId('worker-central-url').value = status.worker?.centralUrl || '';
      if (!byId('worker-staff-id').matches(':focus')) byId('worker-staff-id').value = status.worker?.staffId || '';
      if (!byId('worker-name').matches(':focus')) byId('worker-name').value = status.worker?.name || '';
    }
    byId('direct-access-field').hidden = status.mode !== 'worker' || status.connectionMode !== 'direct';
    if (!directAccessDirty && !byId('direct-access-mode').matches(':focus')) {
      byId('direct-access-mode').value = status.worker?.directAccessMode || 'staff';
    }
    updateDirectAccessFields();
    if (!directAccessDirty && !byId('direct-staff-id').matches(':focus')) {
      byId('direct-staff-id').value = status.worker?.directStaffId || '';
    }
    if (status.connectionMode === 'direct' && status.mode === 'worker') {
      if (!credentialsDirty && !byId('client-id').matches(':focus')) byId('client-id').value = status.clientId || '';
      byId('connection-label').textContent = status.configured
        ? connectionText
        : '尚未配置';
      byId('client-id-label').textContent = status.configured
        ? `Client ID：${status.clientId}`
        : '配置 Client ID 和 Client Secret 后启动直连';
      setIndicator('connection-indicator', status.configured ? (status.connected ? 'online' : 'warning') : 'idle');
      byId('listen-label').textContent = status.connected ? '正在监听'
        : status.connecting ? '正在连接'
          : status.manuallyDisconnected ? '已断开' : (status.configured ? '等待连接' : '等待配置');
      setIndicator('listen-indicator', status.connected ? 'online' : (status.configured ? 'warning' : 'idle'));
      document.querySelector('.page-heading h1').textContent = '配置中心';
      document.querySelector('.page-heading .subheading').textContent = '管理机器人直连、消息回复与本机智能体能力。';
      byId('worker-status-label').textContent = status.connected ? '机器人直连已建立' : '等待机器人直连';
      byId('worker-status-detail').textContent = status.error || '消息由本机直接接收和处理。';
    } else if (status.mode === 'worker') {
      document.querySelector('.status-grid .status-panel:first-child .panel-label').textContent = '中央服务';
      document.querySelector('.status-grid .status-panel:nth-child(2) .panel-label').textContent = '任务接收';
      byId('connection-label').textContent = status.connected ? '中央服务已连接' : '正在连接中央服务';
      byId('client-id-label').textContent = `${status.worker?.name || '执行器'} · 工号：${status.worker?.staffId || ''}`;
      setIndicator('connection-indicator', status.connected ? 'online' : 'warning');
      byId('listen-label').textContent = status.connected ? '待命接收任务' : '连接中';
      setIndicator('listen-indicator', status.connected ? 'online' : 'warning');
      byId('worker-status-label').textContent = status.connected ? '已连接中央服务' : '无法连接中央服务';
      byId('worker-status-detail').textContent = status.error || `${status.worker?.centralUrl || ''} · 工号 ${status.worker?.staffId || ''}`;
      setIndicator('worker-indicator', status.connected ? 'online' : (status.error ? 'error' : 'warning'));
      document.querySelector('.page-heading h1').textContent = '配置中心';
      document.querySelector('.page-heading .subheading').textContent = '管理中央服务连接与当前电脑上的智能体能力。';
      byId('client-id-label').textContent = `${status.worker?.name || '执行器'} · 工号：${status.worker?.staffId || ''}`;
    } else {
      if (!credentialsDirty && !byId('client-id').matches(':focus')) byId('client-id').value = status.clientId || '';
      document.querySelector('.status-grid .status-panel:first-child .panel-label').textContent = '钉钉应用';
      document.querySelector('.status-grid .status-panel:nth-child(2) .panel-label').textContent = '消息监听';
      document.querySelector('.page-heading h1').textContent = '配置中心';
      document.querySelector('.page-heading .subheading').textContent = status.mode === 'central'
        ? '管理中央机器人连接、消息回复与服务端智能体能力。'
        : '管理机器人连接、消息回复与本机智能体能力。';
    }
    const disconnectButton = byId('disconnect-credentials');
    const clearCredentialsButton = byId('clear-credentials');
    const directConnection = status.mode !== 'worker' || status.connectionMode === 'direct';
    disconnectButton.hidden = !directConnection || !status.configured;
    disconnectButton.disabled = !status.connected && !status.connecting;
    clearCredentialsButton.hidden = !directConnection || !status.configured;
    if (directConnection && !credentialsDirty) {
      const credentialMessage = byId('credential-message');
      if (status.connected) {
        credentialMessage.textContent = '钉钉 Stream 已连接。';
        credentialMessage.className = 'form-message success';
      } else if (status.connecting) {
        credentialMessage.textContent = '正在连接钉钉 Stream…';
        credentialMessage.className = 'form-message';
      } else if (status.manuallyDisconnected) {
        credentialMessage.textContent = '连接已断开，凭证仍保存在本机。';
        credentialMessage.className = 'form-message';
      } else if (status.configured && status.error) {
        credentialMessage.textContent = status.error;
        credentialMessage.className = 'form-message error-text';
      } else if (!status.configured) {
        credentialMessage.textContent = '';
        credentialMessage.className = 'form-message';
      }
    }
    if (status.error && status.configured) {
      if (status.mode !== 'worker' || status.connectionMode === 'direct') {
        byId('connection-label').textContent = '连接异常';
        byId('client-id-label').textContent = status.error;
        setIndicator('connection-indicator', 'error');
      }
    }
    renderTaskStatus(status.activeTaskCount);
    renderMessages(data.messages);
    renderConversations(conversationData.conversations);
    if (status.mode === 'central') {
      const deviceData = await request('/api/devices');
      renderDevices(deviceData.devices);
    }
  } catch (error) {
    byId('connection-label').textContent = '本地服务不可用';
    byId('client-id-label').textContent = error.message;
    renderConnectionStatus(false);
    setIndicator('connection-indicator', 'error');
  }
}

credentialForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = byId('save-credentials');
  const message = byId('credential-message');
  button.disabled = true;
  message.textContent = '正在保存并建立连接…';
  message.className = 'form-message';
  try {
    const data = await request('/api/credentials', {
      method: 'POST',
      body: JSON.stringify({
        clientId: byId('client-id').value,
        clientSecret: byId('client-secret').value,
        staffId: byId('direct-staff-id').value,
        directAccessMode: byId('direct-access-mode').value,
      }),
    });
    credentialsDirty = false;
    directAccessDirty = false;
    byId('client-secret').value = '';
    byId('secret-hint').textContent = '凭证已保存在本机；页面不会回显 Secret。';
    message.textContent = data.connected ? '保存成功，Stream 已连接。' : '已保存，正在连接钉钉 Stream…';
    message.classList.add('success');
    await refresh();
  } catch (error) {
    message.textContent = error.message;
    message.classList.add('error-text');
  } finally {
    button.disabled = false;
  }
});

function updateDirectAccessFields() {
  const isDirectWorker = latestStatus?.mode === 'worker' && latestStatus?.connectionMode === 'direct';
  const specifiedStaff = byId('direct-access-mode').value !== 'all';
  byId('direct-staff-field').hidden = !isDirectWorker || !specifiedStaff;
  byId('direct-staff-id').required = isDirectWorker && specifiedStaff;
  byId('direct-staff-id').disabled = !isDirectWorker || !specifiedStaff;
}

byId('direct-access-mode').addEventListener('change', () => {
  directAccessDirty = true;
  updateDirectAccessFields();
});
byId('direct-staff-id').addEventListener('input', () => { directAccessDirty = true; });
byId('client-id').addEventListener('input', () => { credentialsDirty = true; });
byId('client-secret').addEventListener('input', () => { credentialsDirty = true; });

byId('disconnect-credentials').addEventListener('click', async () => {
  const button = byId('disconnect-credentials');
  const message = byId('credential-message');
  button.disabled = true;
  message.textContent = '正在断开钉钉 Stream…';
  message.className = 'form-message';
  try {
    await request('/api/credentials/disconnect', { method: 'POST', body: '{}' });
    await refresh();
  } catch (error) {
    message.textContent = error.message;
    message.className = 'form-message error-text';
    button.disabled = false;
  }
});

byId('clear-credentials').addEventListener('click', async () => {
  if (!(await window.siteDialog.confirm('清空后会删除本机保存的 Client ID 和 Client Secret，并断开机器人连接。此操作不会删除其他配置。确定继续吗？', {
    title: '清空机器人凭据', confirmLabel: '清空凭据', danger: true, tone: 'warning',
  }))) return;
  const button = byId('clear-credentials');
  const message = byId('credential-message');
  button.disabled = true;
  message.textContent = '正在清空凭据并断开连接…';
  message.className = 'form-message';
  try {
    await request('/api/credentials/clear', { method: 'POST', body: '{}' });
    credentialsDirty = false;
    byId('client-id').value = '';
    byId('client-secret').value = '';
    byId('secret-hint').textContent = '凭证保存在本机；清空后需要重新填写才能连接。';
    await refresh();
    message.textContent = '凭据已清空，机器人已断开。';
    message.className = 'form-message success';
  } catch (error) {
    message.textContent = error.message;
    message.className = 'form-message error-text';
  } finally {
    button.disabled = false;
  }
});

byId('open-data-directory').addEventListener('click', async () => {
  const button = byId('open-data-directory');
  button.disabled = true;
  setDataBackupMessage('正在打开系统文件浏览器…');
  try {
    await request('/api/storage-paths/open', { method: 'POST', body: '{}' });
    setDataBackupMessage('已在系统文件浏览器中打开项目存储目录。', 'success');
  } catch (error) {
    setDataBackupMessage(error.message, 'error-text');
  } finally {
    button.disabled = false;
  }
});

byId('simulate-test').addEventListener('click', async () => {
  const button = byId('simulate-test');
  const message = byId('test-message');
  const text = byId('test-text').value.trim();
  if (!text) {
    message.textContent = '请输入测试消息';
    message.className = 'form-message error-text';
    return;
  }
  button.disabled = true;
  message.textContent = '本地模拟中…';
  message.className = 'form-message';
  try {
    await request('/api/test-message', {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
    message.textContent = '测试消息已进入本地处理流程。';
    message.classList.add('success');
    await refresh();
  } catch (error) {
    message.textContent = error.message;
    message.classList.add('error-text');
  } finally {
    button.disabled = false;
  }
});

byId('test-target-type').onchange = event => {
  const recent = event.target.value==='recent';
  const select=byId('conversation-select'), input=byId('test-target-id');
  select.disabled=select.parentElement.hidden=!recent;
  input.disabled=input.parentElement.hidden=recent;
  input.required=!recent;
  input.value='';
  input.placeholder=event.target.value==='group'?'openConversationId':'当前企业的 userId';
  byId('send-test').disabled=recent && select.options.length<2;
};
testForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = byId('send-test');
  const message = byId('test-message');
  button.disabled = true;
  message.textContent = '发送中…';
  message.className = 'form-message';
  try {
    const type=byId('test-target-type').value;
    const value=byId('test-target-id').value.trim();
    const target=type==='recent'?null:{type,value,robotCode:byId('client-id').value.trim()};
    if(target && !target.robotCode)throw Error('请先配置本机机器人。');
    await request('/api/send-message', {
      method: 'POST',
      body: JSON.stringify({
        conversation: target ? '' : byId('conversation-select').value,
        target,
        text: byId('test-text').value,
        markdown: byId('test-markdown').checked,
      }),
    });
    byId('test-text').value = '';
    message.textContent = '消息已发送到钉钉会话。';
    message.classList.add('success');
    await refresh();
  } catch (error) {
    message.textContent = error.message;
    message.classList.add('error-text');
  } finally {
    button.disabled = false;
  }
});

byId('refresh-button').addEventListener('click', async () => {
  await refresh();
});
byId('clear-messages').addEventListener('click', async () => {
  if (!(await window.siteDialog.confirm('确定清除当前服务最近 1000 条消息记录吗？正在执行的任务不会中断。', {
    title: '清空消息记录', confirmLabel: '确认清空', danger: true, tone: 'danger',
  }))) return;
  const button = byId('clear-messages');
  button.disabled = true;
  try {
    await request('/api/messages', { method: 'DELETE' });
    renderedMessageIds = '';
    await refresh();
  } catch (error) {
    await window.siteDialog.alert(error.message, { title: '清空失败', tone: 'danger' });
  } finally {
    button.disabled = false;
  }
});
byId('check-update-button').addEventListener('click', () => refreshUpdateStatus(true, { notify: true, repeatPrompt: true }));
byId('copy-update-command').addEventListener('click', async () => {
  if (!updateCommand) return;
  try {
    await navigator.clipboard.writeText(updateCommand);
    byId('copy-update-command').textContent = '已复制';
    window.setTimeout(() => { byId('copy-update-command').textContent = '复制升级命令'; }, 1800);
  } catch {
    await window.siteDialog.prompt('浏览器未允许自动复制，请手动复制以下命令。', updateCommand, {
      title: '复制升级命令', inputLabel: '升级命令', confirmLabel: '关闭', readOnly: true,
    });
  }
});
byId('refresh-devices').addEventListener('click', refresh);
byId('device-list').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-device-id]');
  if (!button) return;
  button.disabled = true;
  try {
    await request(`/api/devices/${encodeURIComponent(button.dataset.deviceId)}/enabled`, {
      method: 'POST',
      body: JSON.stringify({ enabled: button.dataset.enabled === 'true' }),
    });
    await refresh();
  } catch (error) {
    button.disabled = false;
    await window.siteDialog.alert(error.message, { title: '操作失败', tone: 'danger' });
  }
});
byId('worker-config-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = byId('save-worker-config');
  const message = byId('worker-config-message');
  button.disabled = true;
  message.textContent = '正在保存并连接…';
  message.className = 'form-message';
  try {
    await request('/api/worker/config', {
      method: 'POST',
      body: JSON.stringify({
        centralUrl: byId('worker-central-url').value,
        staffId: byId('worker-staff-id').value,
        name: byId('worker-name').value,
      }),
    });
    message.textContent = '配置已保存，正在连接中央服务。';
    message.classList.add('success');
    await refresh();
  } catch (error) {
    message.textContent = error.message;
    message.classList.add('error-text');
  } finally {
    button.disabled = false;
  }
});
byId('connection-mode-section').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-connection-mode]');
  if (!button || button.getAttribute('aria-pressed') === 'true') return;
  button.disabled = true;
  try {
    await request('/api/worker/mode', {
      method: 'POST',
      body: JSON.stringify({ connectionMode: button.dataset.connectionMode }),
    });
    await refresh();
  } catch (error) {
    await window.siteDialog.alert(error.message, { title: '切换失败', tone: 'danger' });
  } finally {
    button.disabled = false;
  }
});

function setDataBackupMessage(text, state = '') {
  const message = byId('data-backup-message');
  message.textContent = text;
  message.className = `form-message data-backup-message${state ? ` ${state}` : ''}`;
}

const ENCRYPTED_BACKUP_FORMAT = 'local-agent-assistant-encrypted-backup';
const BACKUP_KDF_ITERATIONS = 310000;
const MAX_BACKUP_BYTES = 64 * 1024 * 1024;

function backupBytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function backupBase64ToBytes(value) {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('加密备份格式无效');
  }
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function deriveBackupKey(password, salt) {
  const passwordKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: BACKUP_KDF_ITERATIONS, hash: 'SHA-256' }, passwordKey,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function encryptBackup(backup, password) {
  if (!globalThis.crypto?.subtle) throw new Error('当前浏览器不支持安全加密，无法导出加密备份');
  const plaintext = new TextEncoder().encode(JSON.stringify(backup));
  if (plaintext.length > MAX_BACKUP_BYTES) throw new Error('完整备份超过 64 MB 上限，请先清理不再需要的附件');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const createdAt = backup.createdAt || new Date().toISOString();
  const key = await deriveBackupKey(password, salt);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv,
    additionalData: new TextEncoder().encode(createdAt) }, key, plaintext));
  return {
    format: ENCRYPTED_BACKUP_FORMAT,
    version: 1,
    createdAt,
    cipher: 'AES-256-GCM',
    kdf: 'PBKDF2-SHA-256',
    iterations: BACKUP_KDF_ITERATIONS,
    salt: backupBytesToBase64(salt),
    iv: backupBytesToBase64(iv),
    ciphertext: backupBytesToBase64(ciphertext),
  };
}

async function decryptBackup(envelope, password) {
  if (!globalThis.crypto?.subtle) throw new Error('当前浏览器不支持安全解密，无法导入此备份');
  if (envelope.version !== 1 || envelope.cipher !== 'AES-256-GCM' || envelope.kdf !== 'PBKDF2-SHA-256'
    || envelope.iterations !== BACKUP_KDF_ITERATIONS) throw new Error('加密备份版本或加密方式不受支持');
  if (backupBase64ToBytes(envelope.salt).length !== 16 || backupBase64ToBytes(envelope.iv).length !== 12) throw new Error('加密备份参数无效');
  let plaintext;
  try {
    const salt = backupBase64ToBytes(envelope.salt);
    const iv = backupBase64ToBytes(envelope.iv);
    const ciphertext = backupBase64ToBytes(envelope.ciphertext);
    if (!ciphertext.length || ciphertext.length > MAX_BACKUP_BYTES + 16) throw new Error('加密备份大小无效');
    const key = await deriveBackupKey(password, salt);
    plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv,
      ...(envelope.createdAt === undefined ? {} : { additionalData: new TextEncoder().encode(envelope.createdAt) }) }, key, ciphertext);
  } catch {
    throw new Error('密码错误或加密备份已损坏');
  }
  if (plaintext.byteLength > MAX_BACKUP_BYTES) throw new Error('解密后的备份超过 64 MB 上限');
  try { return JSON.parse(new TextDecoder().decode(plaintext)); }
  catch { throw new Error('解密后的备份不是有效 JSON'); }
}

async function requestBackupPasswordForExport() {
  const password = await window.siteDialog.prompt('请为本次导出设置密码。此密码只用于加密这一个备份，应用不会保存密码；导入时需再次输入。文件会保存加密参数用于校验，但不会保存密码本身。', '', {
    title: '设置本次导出密码', inputLabel: '本次备份密码', inputType: 'password', confirmLabel: '下一步',
  });
  if (password === null) return null;
  if (password.length < 1 || password.length > 256) {
    await window.siteDialog.alert('备份密码长度需为 1 到 256 个字符。', { title: '密码长度无效', tone: 'warning' });
    return null;
  }
  const confirmation = await window.siteDialog.prompt('再次输入本次导出密码以确认。', '', {
    title: '确认本次导出密码', inputLabel: '再次输入密码', inputType: 'password', confirmLabel: '开始导出',
  });
  if (confirmation === null) return null;
  if (confirmation !== password) {
    await window.siteDialog.alert('两次输入的密码不一致，请重新导出。', { title: '密码不一致', tone: 'warning' });
    return null;
  }
  return password;
}

function formatBackupCreatedAt(backup, filename) {
  let timestamp = typeof backup.createdAt === 'string' ? backup.createdAt : '';
  if (!timestamp) {
    const match = filename.match(/backup-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/);
    if (match) timestamp = `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`;
  }
  const date = timestamp ? new Date(timestamp) : null;
  return date && Number.isFinite(date.getTime())
    ? date.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
    : '未记录';
}

async function requestBackupPasswordForImport(backupTime, onSubmit) {
  return window.siteDialog.prompt(`备份时间：${backupTime}\n\n输入该备份导出时设置的密码。密码只用于本次解密，不会发送给服务端；匹配成功后才能导入，遗忘后无法恢复。`, '', {
    title: '解密备份', inputLabel: '备份密码', inputType: 'password', confirmLabel: '解密并导入',
    submitBusyLabel: '正在解密并导入…',
    onSubmit: async password => {
      if (password.length < 1 || password.length > 256) throw new Error('备份密码长度需为 1 到 256 个字符。');
      await onSubmit(password);
    },
  });
}

function collectBrowserBackupStorage() {
  return {
    [ASSISTANT_STORAGE_KEY]: JSON.stringify({ activeChatId: assistantState.activeChatId, sqliteCache: true,
      chats: assistantState.chats.map(chat => ({ id: chat.id, ...assistantHistory.metadata(chat), messages: [] })) }),
    [ASSISTANT_PANEL_COLLAPSED_KEY]: String(assistantConversationPanelCollapsed),
    [ASSISTANT_PROJECTS_COLLAPSED_KEY]: JSON.stringify([...assistantCollapsedProjectIds]),
  };
}

function restoreBrowserBackupStorage(storage) {
  if (!storage || typeof storage !== 'object') return;
  for (const key of [ASSISTANT_STORAGE_KEY, ASSISTANT_PANEL_COLLAPSED_KEY, ASSISTANT_PROJECTS_COLLAPSED_KEY]) {
    if (typeof storage[key] === 'string') localStorage.setItem(key, storage[key]);
    else localStorage.removeItem(key);
  }
}

async function checksumBackupPayload(payload) {
  if (!globalThis.crypto?.subtle) throw new Error('当前浏览器不支持生成安全备份校验值');
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
}

async function exportDataBackup() {
  const button = byId('export-data-backup');
  button.disabled = true;
  setDataBackupMessage('等待设置备份密码…');
  try {
    const password = await requestBackupPasswordForExport();
    if (password === null) return false;
    setDataBackupMessage('正在生成并加密完整备份…');
    await assistantHistory.flush();
    const response = await fetch('/api/data-backup/export', { headers: { accept: 'application/json' } });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `导出失败 (${response.status})`);
    }
    const disposition = response.headers.get('content-disposition') || '';
    const filename = disposition.match(/filename="([^"]+)"/i)?.[1] || `local-agent-assistant-backup-${Date.now()}.localagentbackup.json`;
    const backup = await response.json();
    const { checksum: _checksum, ...serverPayload } = backup;
    const payload = { ...serverPayload, browserStorage: collectBrowserBackupStorage() };
    const completeBackup = { ...payload, checksum: await checksumBackupPayload(payload) };
    const encryptedBackup = await encryptBackup(completeBackup, password);
    const url = URL.createObjectURL(new Blob([`${JSON.stringify(encryptedBackup)}\n`], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename.replace(/\.localagentbackup\.json$/i, '.encrypted.localagentbackup.json');
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setDataBackupMessage('加密备份已导出。恢复时需要输入密码，请妥善保管。', 'success');
    return true;
  } catch (error) {
    setDataBackupMessage(error.message, 'error-text');
    return false;
  } finally {
    button.disabled = false;
  }
}
byId('export-data-backup').addEventListener('click', () => void exportDataBackup());

byId('import-data-backup').addEventListener('click', async () => {
  if (!(await window.siteDialog.confirm('接下来请选择需要还原的备份文件。加密备份还需输入导出时设置的密码；还原成功后将覆盖当前本地数据。', {
    title: '导入还原', confirmLabel: '选择备份文件', tone: 'default',
  }))) return;
  byId('data-backup-file').click();
});
byId('data-backup-file').addEventListener('change', async (event) => {
  const input = event.currentTarget;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (file.size > Math.ceil(MAX_BACKUP_BYTES * 4 / 3) + 1024 * 1024) {
    setDataBackupMessage('备份文件超过加密备份大小上限。', 'error-text');
    return;
  }
  const backupBeforeRestore = false;
  const importButton = byId('import-data-backup');
  const exportButton = byId('export-data-backup');
  importButton.disabled = true;
  exportButton.disabled = true;
  setDataBackupMessage(backupBeforeRestore ? '正在校验文件并备份当前本地数据…' : '正在校验文件并还原本地数据…');
  try {
    const selectedBackup = JSON.parse(await file.text());
    const restoreBackup = async backup => {
      const response = await fetch('/api/data-backup/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          backup,
          currentBrowserStorage: collectBrowserBackupStorage(),
          backupBeforeRestore,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `导入失败 (${response.status})`);
      assistantHistory.ready = false;
      clearTimeout(assistantHistory.timer);
      restoreBrowserBackupStorage(data.browserStorage);
      return data;
    };
    let data;
    if (selectedBackup?.format === ENCRYPTED_BACKUP_FORMAT) {
      const password = await requestBackupPasswordForImport(formatBackupCreatedAt(selectedBackup, file.name), async password => {
        setDataBackupMessage('正在解密并校验备份…');
        const decryptedBackup = await decryptBackup(selectedBackup, password);
        data = await restoreBackup(decryptedBackup);
      });
      if (password === null) {
        setDataBackupMessage('已取消导入。');
        importButton.disabled = false;
        exportButton.disabled = false;
        return;
      }
    } else data = await restoreBackup(selectedBackup);
    setDataBackupMessage(
      data.backupFilename
        ? `还原成功。导入前数据已备份为 ${data.backupFilename}，页面即将刷新。`
        : '还原成功，页面即将刷新。',
      'success',
    );
    window.setTimeout(() => window.location.reload(), 1500);
  } catch (error) {
    setDataBackupMessage(error.message, 'error-text');
    importButton.disabled = false;
    exportButton.disabled = false;
  }
});

const narrowLibrary = window.matchMedia('(max-width: 760px)');
for (const [selector, toolbar, name] of [
  ['.markdown-layout', '.markdown-toolbar-actions', '文档列表'],
  ['.network-layout', '.network-editor-heading', '请求列表'],
  ['.file-browser-workspace', '.file-browser-viewer-actions', '目录列表'],
]) {
  const layout = document.querySelector(selector);
  const sidebar = layout.querySelector(':scope > aside');
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'library-toggle';
  toggle.textContent = name;
  sidebar.id ||= selector.slice(1) + '-library';
  toggle.setAttribute('aria-controls', sidebar.id);
  layout.querySelector(toolbar).prepend(toggle);
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'library-dismiss';
  dismiss.textContent = '×';
  dismiss.setAttribute('aria-label', '关闭' + name);
  dismiss.onclick = () => { setCollapsed(true); toggle.focus(); };
  sidebar.firstElementChild.append(dismiss);
  const key = 'library-collapsed-' + sidebar.id;
  function setCollapsed(collapsed) {
    layout.classList.toggle('library-collapsed', collapsed);
    toggle.title = (collapsed ? '展开' : '收起') + name;
    toggle.setAttribute('aria-label', toggle.title);
    toggle.setAttribute('aria-expanded', String(!collapsed));
  }
  const reset = () => setCollapsed(narrowLibrary.matches || localStorage.getItem(key) === '1');
  reset();
  narrowLibrary.addEventListener('change', reset);
  toggle.onclick = () => {
    const collapsed = !layout.classList.contains('library-collapsed');
    setCollapsed(collapsed);
    if (!narrowLibrary.matches) localStorage.setItem(key, collapsed ? '1' : '0');
    else if (!collapsed) sidebar.querySelector('button:enabled, select, input')?.focus();
  };
  document.addEventListener('pointerdown', event => {
    if (narrowLibrary.matches && !sidebar.contains(event.target) && !toggle.contains(event.target)
      && !event.target.closest('dialog, .file-browser-entry-menu')) setCollapsed(true);
  });
  layout.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.defaultPrevented && narrowLibrary.matches && !layout.classList.contains('library-collapsed')) {
      setCollapsed(true);
      toggle.focus();
    }
  });
  sidebar.addEventListener('click', event => {
    if (narrowLibrary.matches && event.target.closest('.markdown-document-open, #markdown-new, .network-saved-request > button:first-child, #network-new-request, .file-browser-entry[data-kind="file"]')) {
      setCollapsed(true);
      toggle.focus();
    }
  });
  if (selector === '.file-browser-workspace') {
    layout.addEventListener('directory-opened', () => { if (narrowLibrary.matches) setCollapsed(false); });
  }
}

function updateMainTab() {
  const terminal = window.location.hash === '#terminal';
  const json = window.location.hash === '#json';
  const markdown = window.location.hash === '#markdown';
  const qrcode = window.location.hash === '#qrcode';
  const timestamp = window.location.hash === '#timestamp';
  const androidLogcat = window.location.hash === '#android-logcat';
  const proxyCapture = window.location.hash === '#proxy-capture';
  const androidMirroring = window.location.hash === '#android-mirroring';
  const fileBrowser = window.location.hash === '#file-browser';
  const logs = window.location.hash === '#logs';
  const automation = window.location.hash === '#automation';
  const assistant = window.location.hash === '#assistant';
  const navigation = window.location.hash === '#navigation';
  const favorites = window.location.hash === '#favorites';
  const experiences = window.location.hash === '#experiences';
  const network = window.location.hash === '#network';
  const developmentKnowledge = window.location.hash === '#development-knowledge';
  const assistantAgents = window.location.hash === '#assistant-agents';
  const mainContent = document.querySelector('.main-content');
  document.querySelector('.app-shell')?.classList.toggle('assistant-workbench-mode', assistant);
  mainContent.classList.toggle('terminal-mode', terminal);
  mainContent.classList.toggle('json-mode', json);
  mainContent.classList.toggle('markdown-mode', markdown);
  mainContent.classList.toggle('qrcode-mode', qrcode);
  mainContent.classList.toggle('timestamp-mode', timestamp);
  mainContent.classList.toggle('android-logcat-mode', androidLogcat);
  mainContent.classList.toggle('proxy-capture-mode', proxyCapture);
  mainContent.classList.toggle('android-mirroring-mode', androidMirroring);
  mainContent.classList.toggle('file-browser-mode', fileBrowser);
  mainContent.classList.toggle('logs-mode', logs);
  mainContent.classList.toggle('automation-mode', automation);
  mainContent.classList.toggle('assistant-mode', assistant);
  mainContent.classList.toggle('navigation-mode', navigation);
  mainContent.classList.toggle('favorites-mode', favorites);
  mainContent.classList.toggle('experiences-mode', experiences);
  mainContent.classList.toggle('network-mode', network);
  mainContent.classList.toggle('development-knowledge-mode', developmentKnowledge);
  mainContent.classList.toggle('assistant-agents-mode', assistantAgents);
  const targetHash = [
    [terminal, '#terminal'], [json, '#json'], [markdown, '#markdown'],
    [qrcode, '#qrcode'], [timestamp, '#timestamp'], [androidLogcat, '#android-logcat'], [androidMirroring, '#android-mirroring'], [fileBrowser, '#file-browser'], [logs, '#logs'], [automation, '#automation'],
    [assistant, '#assistant'], [navigation, '#navigation'], [favorites, '#favorites'],
    [experiences, '#experiences'], [network, '#network'], [proxyCapture, '#proxy-capture'],
    [developmentKnowledge, '#development-knowledge'],
    [assistantAgents, '#assistant-agents'],
  ].find(([active]) => active)?.[1] || '#console';
  if (!embeddedToolName && targetHash !== '#assistant') recordRecentAssistantTool(targetHash.slice(1));
  document.querySelectorAll('.nav-subitem').forEach((item) => {
    const active = item.hash === targetHash;
    item.classList.toggle('active', active);
  });
  document.querySelectorAll('.nav-group').forEach((group) => {
    const active = Boolean(group.querySelector('.nav-subitem.active'));
    const groupToggle = group.querySelector('.nav-group-toggle');
    groupToggle.classList.toggle('active', active);
    if (active) {
      groupToggle.setAttribute('aria-expanded', 'true');
      document.getElementById(groupToggle.getAttribute('aria-controls')).hidden = false;
    }
  });
  if (automation && window.refreshAutomation) window.refreshAutomation();
  if (network && window.loadNetworkData) void window.loadNetworkData();
  if (navigation && window.loadNavigationLinks) void window.loadNavigationLinks();
  if (favorites && window.loadSmartFavorites) void window.loadSmartFavorites();
  if (experiences && window.loadSmartExperiences) void window.loadSmartExperiences();
  if (developmentKnowledge && window.loadDevelopmentKnowledge) void window.loadDevelopmentKnowledge({ refreshProjects: true });
  if (assistantAgents && window.loadAssistantAgents) void window.loadAssistantAgents();
  if (assistant) {
    if (window.loadAssistantTargets) void window.loadAssistantTargets();
    renderAssistantMessages();
    void refreshAssistantAgentLabel();
    void refreshAssistantExtensions();
    void refreshAssistantProjects();
  }
  document.documentElement.classList.remove('assistant-preload', 'app-preload');
}
const toolboxNav = document.getElementById('smart-toolbox-nav-group').parentElement;
const toolboxGroupIds = [];
const toolboxOrderKey = 'local-agent-assistant-toolbox-order-v1';
const templateGroup = byId('smart-toolbox-nav-group');
const navLinks = new Map([...toolboxNav.querySelectorAll('.nav-subitem')].map(item => [item.hash, item]));
for (const [group, commands] of ASSISTANT_TOOL_GROUPS) {
  if (group === '助手管理') continue;
  const links = commands.map(item => navLinks.get(item.href)).filter(Boolean);
  if (!links.length) continue;
  const container = templateGroup.cloneNode(true);
  container.id = 'nav-' + commands[0].tool;
  const submenu = container.querySelector('.nav-submenu');
  submenu.id = container.id + '-submenu';
  submenu.replaceChildren(...links);
  for (const link of links) appendAssistantCommandBadge(link, assistantCommandByTool.get(link.hash.slice(1)));
  const toggle = container.querySelector('button');
  toggle.setAttribute('aria-controls', submenu.id);
  toggle.children[1].textContent = group;
  toolboxNav.append(container);
  toolboxGroupIds.push(container.id);
}
templateGroup.remove();
byId('toolbox-nav-group').remove();
try {
  const saved = JSON.parse(localStorage.getItem(toolboxOrderKey) || '[]');
  if (Array.isArray(saved) && saved.length === toolboxGroupIds.length && saved.every(id => toolboxGroupIds.includes(id))) {
    for (const id of saved) toolboxNav.append(byId(id));
  }
} catch {}
for (const id of toolboxGroupIds) {
  const group = document.getElementById(id);
  const toggle = group?.querySelector('.nav-group-toggle');
  const submenu = document.getElementById(toggle?.getAttribute('aria-controls'));
  if (!toggle || !submenu) continue;
  toggle.setAttribute('aria-expanded', 'true');
  submenu.hidden = false;
  toggle.draggable = true;
  toggle.title = '拖拽排序工具箱';
  toggle.addEventListener('dragstart', (event) => {
    event.dataTransfer?.setData('application/x-local-agent-assistant-toolbox', id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
  });
  group.addEventListener('dragover', (event) => {
    if (event.dataTransfer?.types.includes('application/x-local-agent-assistant-toolbox')) event.preventDefault();
  });
  group.addEventListener('drop', (event) => {
    const sourceId = event.dataTransfer?.getData('application/x-local-agent-assistant-toolbox');
    if (!toolboxGroupIds.includes(sourceId) || sourceId === id) return;
    event.preventDefault();
    const source = document.getElementById(sourceId);
    const sourceIndex = [...toolboxNav.children].indexOf(source);
    const targetIndex = [...toolboxNav.children].indexOf(group);
    if (sourceIndex < targetIndex) toolboxNav.insertBefore(source, group.nextSibling);
    else toolboxNav.insertBefore(source, group);
    const order = toolboxGroupIds.slice().sort((left, right) =>
      [...toolboxNav.children].indexOf(document.getElementById(left)) - [...toolboxNav.children].indexOf(document.getElementById(right)));
    localStorage.setItem(toolboxOrderKey, JSON.stringify(order));
  });
}
const agentSection = document.getElementById('agent-settings');
const robotSection = document.getElementById('robot-settings');
const configNav = document.querySelector('.config-area-nav');
if (agentSection && robotSection) robotSection.before(agentSection);
if (configNav) {
  const links = [...configNav.querySelectorAll('a')];
  const agentLink = links.find((link) => link.hash === '#agent-settings');
  const robotLink = links.find((link) => link.hash === '#robot-settings');
  if (agentLink && robotLink) configNav.insertBefore(agentLink, robotLink);
  const sectionNumbers = { 'agent-settings': '01', 'robot-settings': '02' };
  for (const [id, number] of Object.entries(sectionNumbers)) {
    const section = document.getElementById(id);
    const index = section?.querySelector('.configuration-zone-index');
    if (index) index.textContent = number;
    const link = configNav.querySelector(`a[href="#${id}"]`);
    if (link) link.querySelector('.config-area-nav-index').textContent = number;
  }
}
for (const toggle of document.querySelectorAll('.nav-group-toggle')) {
  toggle.addEventListener('click', () => {
    const expanded = toggle.getAttribute('aria-expanded') === 'true';
    toggle.setAttribute('aria-expanded', String(!expanded));
    document.getElementById(toggle.getAttribute('aria-controls')).hidden = expanded;
  });
}
byId('sidebar-toggle').addEventListener('click', (event) => {
  const button = event.currentTarget;
  const collapsed = document.querySelector('.app-shell').classList.toggle('sidebar-collapsed');
  button.textContent = collapsed ? '›' : '‹';
  button.title = collapsed ? '展开侧边栏' : '收起侧边栏';
  button.setAttribute('aria-label', button.title);
  button.setAttribute('aria-expanded', String(!collapsed));
});
window.addEventListener('hashchange', updateMainTab);
updateMainTab();
byId('client-secret').addEventListener('focus', () => {
  byId('client-secret').placeholder = '留空则保留当前已保存的 Secret';
});

if (!embeddedToolName && window.EventSource) {
  const taskEvents = new EventSource('/api/task-status');
  taskEvents.addEventListener('robot-chat', async event => {
    if (!assistantHistory.ready) return;
    try {
      const { chatId } = JSON.parse(event.data);
      const page = await assistantHistory.api('/api/assistant/history/' + encodeURIComponent(chatId));
      let chat = assistantState.chats.find(item => item.id === chatId);
      if (!chat) {
        chat = normalizeAssistantChat({ ...page.chat, messages: [] });
        if (!chat) return;
        chat._historyLoaded = false;
        chat.messageCount = page.messageCount;
        assistantState.chats.unshift(chat);
        assistantHistory.remember(chat);
      } else if (chat._historyLoaded) {
        assistantHistory.mergePlanMessages(chat, page.messages);
      }
      if (page.chat.pendingResponse && !assistantRequestStates.has(chatId)) {
        chat.pendingResponse = page.chat.pendingResponse;
        restoreAssistantPendingState(chat);
        if (chat._historyLoaded) resumeAssistantHistoryTasks(chat);
      }
      renderAssistantConversations();
      if (assistantState.activeChatId === chatId) {
        renderAssistantMessages();
        updateAssistantAttachmentControls();
      }
      await window.assistantPlans?.refresh(chatId, true);
    } catch (error) { console.warn('机器人会话同步失败', error.message); }
  });
  taskEvents.addEventListener('task-status', (event) => {
    try {
      renderTaskStatus(JSON.parse(event.data).activeTaskCount);
    } catch {}
  });
}

function scheduleInitialUpdateCheck() {
  const check = () => void refreshUpdateStatus(true, { background: true, notify: true });
  if (window.requestIdleCallback) window.requestIdleCallback(check, { timeout: 2000 });
  else window.setTimeout(check, 0);
}
if (!embeddedToolName || embeddedToolName === 'console') {
  refresh();
  window.setInterval(() => { if (!window.frameElement?.hidden) void refresh(); }, 2500);
}
if (!embeddedToolName) {
  if (document.readyState === 'complete') scheduleInitialUpdateCheck();
  else window.addEventListener('load', scheduleInitialUpdateCheck, { once: true });
  window.setInterval(() => refreshUpdateStatus(true, { background: true, notify: true }), 6 * 60 * 60 * 1000);
}

window.addEventListener('themechange', () => {
  const diagrams = [...document.querySelectorAll('[data-mermaid-source]')];
  for (const diagram of diagrams) diagram.textContent = diagram.dataset.mermaidSource;
  void renderAssistantMermaidNodes(diagrams);
});
