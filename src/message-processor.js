'use strict';

const { isAiCardErrorResult } = require('./dingtalk-responder');

async function finalizeUndispatchedCard({ input, message, responder, hub }) {
  if (!input.aiCard || typeof responder?.updateAiCard !== 'function') return;
  try {
    await responder.updateAiCard(input.aiCard, message.result, {
      isFinalize: true,
      isError: isAiCardErrorResult(message.result),
    });
    hub.updateReply?.(message.id, 'sent');
  } catch (error) {
    if (input.sessionWebhook && typeof responder.replyMarkdown === 'function') {
      try {
        await responder.replyMarkdown(input.sessionWebhook, message.result, '中央服务执行结果');
        hub.updateReply?.(message.id, 'sent');
        return;
      } catch (fallbackError) {
        hub.updateReply?.(message.id, 'failed', `AI 卡片和普通回复均失败：${fallbackError.message}`);
        return;
      }
    }
    hub.updateReply?.(message.id, 'failed', error.message || 'AI 卡片更新失败');
  }
}

function createMessageProcessor({
  hub, sessions, executionEngine, dispatchMessage, getExecutionOptions, getAiCardOptions, mediaStore, responder,
  aiCardTasks,
}) {
  return (input) => {
    if (input.source === 'dingtalk' && sessions) sessions.remember(input);
    const message = hub.receive(input);
    input.quotedText = message.quotedText;
    input.imageAttachments = message.imageAttachments;
    input.mediaAttachments = message.mediaAttachments;
    if (mediaStore) mediaStore.prune(hub.mediaIds());
    if (input.source !== 'dingtalk') return message;
    // Handle stop commands before conversation queues or model/rule routing.
    if (/^(停止|取消|停止任务|取消任务|\/stop)$/i.test(String(input.text || '').trim())
      && !input.quotedText && !input.imageAttachments.length && !input.mediaAttachments.length) {
      const count = hub.cancelConversationTasks(input);
      message.result = count ? `已请求取消本会话中你发起的 ${count} 项任务。` : '本会话中没有你可以取消的运行任务。';
      hub.setExecutionStatus(message.id, 'completed');
      if (!input.sessionWebhook || !responder?.replyMarkdown) return message;
      hub.updateReply(message.id, 'sending');
      return Promise.resolve().then(() => responder.replyMarkdown(input.sessionWebhook, message.result))
        .then(() => hub.updateReply(message.id, 'sent'))
        .catch((error) => hub.updateReply(message.id, 'failed', error.message))
        .then(() => message);
    }
    if (!executionEngine) {
      message.result = '消息已收到并记录。当前未启用自动回复或执行能力。';
      return message;
    }
    message.result = '消息已收到，正在匹配本地规则或调用智能体。';
    const controller = new AbortController();
    input.abortSignal = controller.signal;
    hub.registerTask(message.id, () => controller.abort());
    const aiCardOptions = getAiCardOptions?.() || {};
    const shouldCreateAiCard = aiCardOptions.aiCardEnabled === true
      && aiCardOptions.replyEnabled === true
      && aiCardOptions.aiCardTemplateId
      && responder?.createAiCard;
    const prepareAiCard = shouldCreateAiCard
      ? responder.createAiCard(input, {
        templateId: aiCardOptions.aiCardTemplateId,
        contentKey: aiCardOptions.aiCardContentKey,
      }).then((card) => {
        input.aiCard = card;
        aiCardTasks?.register(card, () => hub.cancelTask(message.id));
        hub.updateReply?.(message.id, 'sending');
        if (typeof responder.updateAiCard === 'function') {
          return responder.updateAiCard(card, '正在处理中', { isFinalize: false, isError: false })
            .catch((error) => {
              message.replyError = `AI 卡片进入输出状态失败：${error.message}`;
            });
        }
      }).catch((error) => {
        message.replyError = `AI 卡片投放失败，已回退普通回复：${error.message}`;
      })
      : null;
    const afterCard = (callback) => prepareAiCard ? prepareAiCard.then(callback) : callback();
    if (dispatchMessage) {
      let dispatched = false;
      return afterCard(() => Promise.resolve(dispatchMessage(input, message)))
        .then((dispatch) => {
          dispatched = dispatch?.dispatched === true;
          if (!dispatch?.dispatched && !dispatch?.fallback) {
            return finalizeUndispatchedCard({ input, message, responder, hub });
          }
        })
        .catch((error) => {
          message.result = `中央派发失败：${error.message}`;
          return finalizeUndispatchedCard({ input, message, responder, hub });
        })
        .finally(() => {
          // A dispatched task is completed by the broker after the worker reply arrives.
          if (dispatched) return;
          hub.setExecutionStatus?.(message.id, controller.signal.aborted ? 'cancelled' : message.executionOutcome || 'completed');
          aiCardTasks?.complete(input.aiCard?.outTrackId);
        })
        .then(() => message);
    }
    return afterCard(() => executionEngine.process(input, {
      ...(getExecutionOptions ? getExecutionOptions(input) : {}),
      ...(input.abortSignal ? { signal: input.abortSignal } : {}),
      onReplyStatus: (status, error) => hub.updateReply?.(message.id, status, error),
      onProgress: (text, detail) => hub.updateTaskProgress(message.id, text, detail),
      onActivity: () => hub.updateTaskProgress(message.id, '', { activity: true }),
      onOutput: () => hub.updateTaskProgress(message.id, '智能体正在输出…', { activity: true, phase: 'running' }),
      onExecutionError: (status) => { message.executionOutcome = status; },
    }))
      .then((result) => { message.result = result; })
      .catch((error) => {
        message.executionOutcome = 'failed';
        message.result = `本机执行失败：${error instanceof Error ? error.message : String(error || '未知错误')}`;
        if (['pending', 'sending'].includes(message.replyStatus)) hub.updateReply?.(message.id, 'failed', '任务异常结束，未能完成钉钉回复');
      })
      .finally(() => {
        hub.setExecutionStatus?.(message.id, controller.signal.aborted ? 'cancelled' : message.executionOutcome || 'completed');
        aiCardTasks?.complete(input.aiCard?.outTrackId);
      })
      .then(() => message);
  };
}

module.exports = { createMessageProcessor };
