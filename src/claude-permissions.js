'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

// Each turn starts another CLI process. Only explicit session grants survive
// that boundary. Never restore them from saved interaction history.
const grants = new WeakMap();
function hasClaudePermissions(store, chatId) {
  return grants.get(store)?.has(chatId) || false;
}
function clearClaudePermissions(store, chatId) {
  grants.get(store)?.delete(chatId);
}
function remember(store, chatId, key) {
  if (!grants.has(store)) grants.set(store, new Map());
  const chats = grants.get(store);
  if (!chats.has(chatId)) chats.set(chatId, new Set());
  chats.get(chatId).add(key);
}

function fileRule(tool, input, root, projectDirectory) {
  const file = input.file_path;
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) return;
  // Do not probe UNC paths, device paths or alternate streams before approval.
  if (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(file) || file.slice(2).includes(':'))) return;
  const parent = fs.realpathSync(path.dirname(file));
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) return;
  const target = path.join(parent, path.basename(file));
  const relative = path.relative(root, target);
  const inProject = projectDirectory && fs.realpathSync(projectDirectory) === root && root !== path.parse(root).root
    && path.relative(projectDirectory, file) === relative
    && !path.isAbsolute(relative) && !relative.split(path.sep).some(part => part.startsWith('.') || part === 'assistant-attachments');
  if (inProject && !/\.(pem|key|p12|pfx|keystore)$/i.test(target)) {
    return { match: ['directory', parent], description: `允许 ${tool} 操作同目录下的普通文件，不含子目录` };
  }
  return { match: ['file', target], description: `仅允许 ${tool} 操作这个文件` };
}

function sessionRule(request, cwd, scope, projectDirectory) {
  if (!scope) return;
  const { tool_name: tool, input } = request;
  try {
    const root = fs.realpathSync(cwd);
    let rule;
    if (tool === 'Bash' && typeof input.command === 'string' && input.command.trim() && !input.dangerouslyDisableSandbox) {
      // Never interpret a shell prefix as permission for a different command.
      const args = Object.keys(input).filter(k => k !== 'description').sort().map(k => [k, input[k]]);
      rule = { match: args, description: '仅允许完全相同的 Bash 命令和执行参数' };
    } else if (['Read', 'Write', 'Edit', 'MultiEdit'].includes(tool)) {
      rule = fileRule(tool, input, root, projectDirectory);
    }
    if (!rule) return;
    const key = createHash('sha256').update(JSON.stringify([scope, cwd, root, tool, rule.match])).digest('hex');
    return { key, description: rule.description };
  } catch {
    // An unresolved path still needs a one-time decision.
    return;
  }
}

function createClaudePermissions({ store, taskId, chatId, cwd, scope, projectDirectory, send, onError }) {
  const pending = new Map();
  const deny = message => ({ behavior: 'deny', message });
  function respond(requestId, response) {
    send({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  }
  function cancel(requestId) {
    const item = pending.get(requestId);
    if (!item) return;
    pending.delete(requestId);
    clearInterval(item.timer);
    store.respondAssistantInteraction(item.id, chatId, {}, 'rejected');
  }
  function close() {
    for (const id of pending.keys()) cancel(id);
  }
  function consume(event) {
    const requestId = event?.request_id;
    if (event?.type === 'control_cancel_request') return cancel(requestId);
    if (event?.type !== 'control_request' || !requestId || pending.has(requestId)) return;
    const request = event.request;
    const input = request?.input;
    if (request?.subtype !== 'can_use_tool' || !request.tool_name || !input || typeof input !== 'object' || Array.isArray(input)) {
      return respond(requestId, deny('工作台不支持此类请求，请停止该操作。'));
    }
    const message = `工作目录：${cwd}\n工具：${request.tool_name}\n参数：${JSON.stringify(input, null, 2)}`;
    if (message.length > 16000) return respond(requestId, deny('参数过长，无法完整展示授权内容。请缩小操作范围。'));
    const rule = sessionRule(request, cwd, scope, projectDirectory);
    const allow = { behavior: 'allow', updatedInput: input };
    if (rule && grants.get(store)?.get(chatId)?.has(rule.key)) return respond(requestId, allow);
    const expires = Date.now() + 60 * 60 * 1000;
    const { id } = store.createAssistantInteraction({
      taskId, chatId, type: 'claude-permission', title: 'Claude Code 请求操作权限', message,
      options: [
        { id: 'allow', label: '仅允许本次', tone: 'primary' },
        ...(rule ? [{ id: 'allow-session', label: '本会话允许', description: rule.description }] : []),
        { id: 'deny', label: '拒绝' },
      ],
      expiresAt: new Date(expires).toISOString(),
    });
    const timer = setInterval(() => {
      try {
        const item = store.getAssistantInteraction(id);
        if (item?.status === 'pending' && Date.now() < expires) return;
        if (item?.status === 'pending') cancel(requestId);
        else {
          clearInterval(timer);
          pending.delete(requestId);
        }
        const valid = item?.status === 'answered' && item.chatId === chatId && item.taskId === taskId && Date.now() < expires;
        const session = valid && rule && item.response.choiceId === 'allow-session';
        if (session) remember(store, chatId, rule.key);
        respond(requestId, session || (valid && item.response.choiceId === 'allow') ? allow
          : deny('本次操作未获授权，已停止。请说明受阻原因，不要声称操作仍在运行或等待弹窗。'));
      } catch (error) { onError(error); }
    }, 250);
    pending.set(requestId, { id, timer });
  }
  return { consume, close };
}

module.exports = { createClaudePermissions, hasClaudePermissions, clearClaudePermissions };
