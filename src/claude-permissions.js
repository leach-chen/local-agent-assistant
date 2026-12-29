'use strict';

// Claude's stream-json protocol keeps the same process alive while the
// workbench asks about this exact tool call. Never persist permission rules.
function createClaudePermissions({ store, taskId, chatId, cwd, send, onError }) {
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
    const expires = Date.now() + 60 * 60 * 1000;
    const { id } = store.createAssistantInteraction({
      taskId, chatId, type: 'claude-permission', title: 'Claude Code 请求操作权限', message,
      options: [{ id: 'allow', label: '仅允许本次', tone: 'primary' }, { id: 'deny', label: '拒绝' }],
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
        const allowed = item?.status === 'answered' && item.chatId === chatId && item.taskId === taskId
          && item.response.choiceId === 'allow' && Date.now() < expires;
        respond(requestId, allowed ? { behavior: 'allow', updatedInput: input }
          : deny('本次操作未获授权，已停止。请说明受阻原因，不要声称操作仍在运行或等待弹窗。'));
      } catch (error) { onError(error); }
    }, 250);
    pending.set(requestId, { id, timer });
  }
  return { consume, close };
}

module.exports = { createClaudePermissions };
