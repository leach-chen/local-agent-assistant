'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');

const DINGTALK_HOSTS = new Set(['oapi.dingtalk.com', 'api.dingtalk.com']);
const API_ROOT = 'https://api.dingtalk.com';
const OAPI_ROOT = 'https://oapi.dingtalk.com';
const MAX_AI_CARD_CONTENT_BYTES = 1024;

function isAiCardErrorResult(value) {
  return /^(?:本机执行失败：|中央服务执行失败：|执行超时：|未派发：|未执行：|本机执行功能尚未启用。)/.test(String(value || ''));
}

function truncateUtf8(value, maxBytes = MAX_AI_CARD_CONTENT_BYTES) {
  const source = String(value || '');
  if (Buffer.byteLength(source) <= maxBytes) return { content: source, truncated: false };
  const suffix = '\n\n> 回答内容较长，完整结果将另行发送。';
  const available = Math.max(0, maxBytes - Buffer.byteLength(suffix));
  let content = '';
  let size = 0;
  for (const character of source) {
    const bytes = Buffer.byteLength(character);
    if (size + bytes > available) break;
    content += character;
    size += bytes;
  }
  return { content: `${content}${suffix}`, truncated: true };
}

class DingTalkResponder {
  constructor({ fetchImpl = globalThis.fetch, timeoutMs = 10000, getCredentials = () => ({}), sessions } = {}) {
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.getCredentials = getCredentials;
    this.sessions = sessions;
    this.accessToken = '';
    this.accessTokenClientId = '';
    this.accessTokenExpiresAt = 0;
  }

  async reply(sessionWebhook, content) {
    return this.send(sessionWebhook, {
      msgtype: 'text',
      text: { content },
    });
  }

  async replyMarkdown(sessionWebhook, content, title = '机器人执行结果') {
    return this.send(sessionWebhook, {
      msgtype: 'markdown',
      markdown: { title, text: content },
    });
  }

  async createAiCard(context, { templateId, contentKey = 'content', initialContent = '正在处理中，请稍候…' } = {}) {
    const cardTemplateId = String(templateId || '').trim();
    const key = String(contentKey || '').trim();
    if (!cardTemplateId) throw new Error('AI 卡片模板 ID 未配置');
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key)) throw new Error('AI 卡片内容变量名无效');
    const conversationType = String(context?.conversationType || '');
    const conversation = String(context?.conversation || '').trim();
    const senderStaffId = String(context?.senderStaffId || '').trim();
    if (conversationType === '2' && !conversation) throw new Error('群聊 AI 卡片缺少会话 ID');
    if (conversationType === '1' && !senderStaffId) throw new Error('单聊 AI 卡片缺少用户工号');
    if (!['1', '2'].includes(conversationType)) throw new Error('当前消息类型不支持 AI 卡片');

    const { accessToken, clientId } = await this.getAccessToken();
    const robotCode = String(context?.robotCode || clientId).trim();
    const outTrackId = randomUUID();
    const group = conversationType === '2';
    const body = {
      cardTemplateId,
      outTrackId,
      callbackType: 'STREAM',
      userIdType: 1,
      imGroupOpenSpaceModel: { supportForward: false },
      imRobotOpenSpaceModel: { supportForward: false },
      cardData: { cardParamMap: { [key]: String(initialContent || '正在处理中，请稍候…') } },
      openSpaceId: group
        ? `dtv1.card//IM_GROUP.${conversation}`
        : `dtv1.card//IM_ROBOT.${senderStaffId}`,
      ...(group
        ? { imGroupOpenDeliverModel: { robotCode } }
        : { imRobotOpenDeliverModel: { spaceType: 'IM_ROBOT', robotCode } }),
    };
    const response = await this.fetch(`${API_ROOT}/v1.0/card/instances/createAndDeliver`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-acs-dingtalk-access-token': accessToken,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const result = await this.readResponse(response, '创建并投放钉钉 AI 卡片');
    const deliveryFailures = result.result?.deliverResults?.filter((item) => item?.success !== true) || [];
    if (deliveryFailures.length) {
      const detail = deliveryFailures.map((item) => {
        const reason = item?.errorMsg || item?.errorMessage || item?.errorCode || item?.message || '未知投放错误';
        return `${item?.spaceType || '未知场域'}${item?.spaceId ? `(${item.spaceId})` : ''}：${reason}`;
      }).join('；');
      throw new Error(`创建并投放钉钉 AI 卡片失败：${detail}`);
    }
    return { outTrackId, contentKey: key };
  }

  async updateAiCard(card, content, { isFinalize = true, isError = false } = {}) {
    const outTrackId = String(card?.outTrackId || '').trim();
    const key = String(card?.contentKey || 'content').trim();
    if (!outTrackId) throw new Error('AI 卡片缺少 outTrackId');
    const fallback = isError ? '执行失败，未返回具体原因，请查看工作台执行记录。' : '执行完成，没有返回内容。';
    const normalized = truncateUtf8(isFinalize && !String(content ?? '').trim() ? fallback : content);
    const { accessToken } = await this.getAccessToken();
    const response = await this.fetch(`${API_ROOT}/v1.0/card/streaming`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-acs-dingtalk-access-token': accessToken,
      },
      body: JSON.stringify({
        outTrackId,
        guid: randomUUID(),
        key,
        content: normalized.content,
        isFull: true,
        isFinalize: isFinalize === true,
        // DingTalk can hide the body in its streaming error state. A failed
        // task still has a valid final answer to display on the card.
        isError: !isFinalize && isError === true,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    await this.readResponse(response, '更新钉钉 AI 卡片');
    return normalized;
  }

  async getAccessToken() {
    const credentials = await this.getCredentials();
    const clientId = String(credentials?.clientId || '').trim();
    const clientSecret = String(credentials?.clientSecret || '').trim();
    if (!clientId || !clientSecret) throw new Error('调用钉钉 OpenAPI 需要配置 Client ID 和 Client Secret');
    if (this.accessToken && this.accessTokenClientId === clientId && this.accessTokenExpiresAt > Date.now() + 60_000) {
      return { accessToken: this.accessToken, clientId };
    }
    const response = await this.fetch(`${API_ROOT}/v1.0/oauth2/accessToken`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const result = await this.readResponse(response, '获取钉钉访问令牌');
    if (typeof result.accessToken !== 'string' || !result.accessToken) throw new Error('钉钉访问令牌响应无效');
    this.accessToken = result.accessToken;
    this.accessTokenClientId = clientId;
    this.accessTokenExpiresAt = Date.now() + Math.max(60, Number(result.expireIn) || 7200) * 1000;
    return { accessToken: this.accessToken, clientId };
  }

  async uploadImage(image, accessToken) {
    const bytes = image.bytes || fs.readFileSync(image.path);
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('待发送图片为空');
    const form = new FormData();
    form.append('media', new Blob([bytes], { type: image.mimeType }), image.filename);
    const endpoint = `${OAPI_ROOT}/media/upload?access_token=${encodeURIComponent(accessToken)}&type=image`;
    const response = await this.fetch(endpoint, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(Math.max(this.timeoutMs, 30_000)),
    });
    const result = await this.readResponse(response, '上传钉钉图片');
    const mediaId = result.media_id || result.mediaId;
    if (typeof mediaId !== 'string' || !mediaId) throw new Error('钉钉图片上传响应缺少 mediaId');
    return mediaId;
  }

  async replyImages(context, images) {
    if (!Array.isArray(images) || !images.length) return [];
    const conversationType = String(context?.conversationType || '');
    const conversation = String(context?.conversation || '').trim();
    const senderStaffId = String(context?.senderStaffId || '').trim();
    if (conversationType === '2' && !conversation) throw new Error('群聊图片回复缺少会话 ID');
    if (conversationType === '1' && !senderStaffId) throw new Error('单聊图片回复缺少用户工号');
    if (!['1', '2'].includes(conversationType)) throw new Error('无法识别图片回复的钉钉会话类型');

    const { accessToken, clientId } = await this.getAccessToken();
    const robotCode = String(context?.robotCode || clientId).trim();
    const sent = [];
    for (const image of images) {
      const mediaId = await this.uploadImage(image, accessToken);
      const body = {
        robotCode,
        msgKey: 'sampleImageMsg',
        msgParam: JSON.stringify({ photoURL: mediaId }),
        ...(conversationType === '2' ? { openConversationId: conversation } : { userIds: [senderStaffId] }),
      };
      const endpoint = conversationType === '2'
        ? `${API_ROOT}/v1.0/robot/groupMessages/send`
        : `${API_ROOT}/v1.0/robot/oToMessages/batchSend`;
      const response = await this.fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-acs-dingtalk-access-token': accessToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      await this.readResponse(response, '发送钉钉图片');
      sent.push({ filename: image.filename, mediaId });
    }
    return sent;
  }

  async notifyDevelopment(context, content, title, markdown=true) {
    const type = String(context?.conversationType || '');
    if (!['1', '2'].includes(type) || (type === '1' ? !context.senderStaffId : !context.conversation)) {
      throw new Error('机器人通知缺少接收人或群 ID');
    }
    const { accessToken, clientId } = await this.getAccessToken();
    if (context.robotCode && context.robotCode !== clientId) throw new Error('机器人身份已变更，通知未发送');
    if (context.at) return require('./dingtalk-groups').sendMention({...context,robotCode:clientId}, title, content);
    try {
      return await this.sendDevelopmentNotice(context, content, type, clientId, accessToken, title, markdown);
    } catch (error) {
      // The active reply URL is short-lived and stays in memory on the receiving host.
      if (title) throw error;
      const webhook = this.sessions?.developmentWebhook?.(context);
      if (!webhook) throw error;
      return this.replyMarkdown(webhook, content, '开发任务进度');
    }
  }

  async sendDevelopmentNotice(context, content, type, clientId, accessToken, title = '开发任务进度', markdown=true) {
    const response = await this.fetch(`${API_ROOT}/v1.0/robot/${type === '2' ? 'groupMessages/send' : 'oToMessages/batchSend'}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': accessToken },
      body: JSON.stringify({ robotCode: clientId, msgKey: markdown?'sampleMarkdown':'sampleText',
        msgParam: JSON.stringify(markdown?{ title, text: String(content).slice(0, 8000) }:{content:String(content)}),
        ...(type === '2' ? { openConversationId: context.conversation } : { userIds: [context.senderStaffId] }) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const result = await this.readResponse(response, '发送'+title);
    if (type === '1' && (result.invalidStaffIdList?.length || result.flowControlledStaffIdList?.length)) {
      throw new Error(title+'未送达，请检查机器人可见范围或钉钉限流状态');
    }
    return result;
  }

  async readResponse(response, action) {
    let result;
    try { result = await response.json(); }
    catch { throw new Error(`${action}接口返回无效响应 (HTTP ${response.status})`); }
    const errorCode = result.errcode ?? result.code;
    if (!response.ok || (errorCode !== undefined && errorCode !== 0 && errorCode !== '0')) {
      const detail = result.errmsg || result.message || result.error || `HTTP ${response.status}`;
      throw new Error(`${action}失败：${detail}${errorCode !== undefined ? ` (code=${errorCode})` : ''}`);
    }
    return result;
  }

  async send(sessionWebhook, payload) {
    if (typeof sessionWebhook !== 'string' || !sessionWebhook) {
      throw new Error('钉钉消息未提供会话回复地址');
    }
    if (typeof this.fetch !== 'function') {
      throw new Error('当前 Node.js 环境不支持 fetch');
    }

    let endpoint;
    try {
      endpoint = new URL(sessionWebhook);
    } catch {
      throw new Error('钉钉会话回复地址无效');
    }
    const safeEndpoint = endpoint.protocol === 'https:'
      && DINGTALK_HOSTS.has(endpoint.hostname)
      && (!endpoint.port || endpoint.port === '443')
      && !endpoint.username
      && !endpoint.password
      && endpoint.pathname.startsWith('/');
    if (!safeEndpoint) {
      throw new Error(`钉钉会话回复地址不符合安全校验（${endpoint.hostname}${endpoint.pathname}）`);
    }

    const response = await this.fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error(`钉钉回复接口返回无效响应 (HTTP ${response.status})`);
    }
    if (!response.ok || result.errcode !== 0) {
      const detail = typeof result.errmsg === 'string' ? result.errmsg : `HTTP ${response.status}`;
      throw new Error(`钉钉回复失败：${detail}`);
    }
    return result;
  }
}

module.exports = { DingTalkResponder, truncateUtf8, isAiCardErrorResult, MAX_AI_CARD_CONTENT_BYTES };
