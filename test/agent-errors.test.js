'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readAgentEvents } = require('../src/agent-runner');
const { agentErrorMessage, explainAgentError } = require('../src/agent-errors');

test('OpenCode structured provider failures retain their reason even when no assistant text or stderr is present', () => {
  const result = readAgentEvents(JSON.stringify({ type: 'error', sessionID: 'ses-test', error: { name: 'UnknownError', data: { message: 'This model is not available in your country' } } }));
  assert.equal(result.sessionId, 'ses-test'); assert.equal(result.toolFailure, true);
  assert.equal(result.error, 'This model is not available in your country');
  assert.match(explainAgentError(result.error), /所在地区不可用/);
});

test('nested error messages are extracted without copying request headers or credentials', () => {
  const error = { data: { message: JSON.stringify({ name: 'APICallError', message: 'Provider rejected the request', headers: { authorization: 'Bearer private-key' }, requestBody: { prompt: 'private-document' } }) } };
  assert.equal(agentErrorMessage(error), 'Provider rejected the request');
  const masked = agentErrorMessage('Unauthorized: api_key="private-key" Bearer secret-token');
  assert.doesNotMatch(masked, /private-key|secret-token/);
  assert.equal(agentErrorMessage({ name: 'ModelNotFoundError' }), 'ModelNotFoundError');
});

test('provider failures take priority over partial text, while recovered errors and handled tool errors do not discard successful answers', () => {
  const text = { type: 'text', part: { type: 'text', text: '正在处理' } };
  const error = { type: 'error', error: { message: 'provider unavailable' } };
  assert.equal(readAgentEvents([text, error].map(JSON.stringify).join('\n')).error, 'provider unavailable');
  const recovered = readAgentEvents([error, { type: 'item.completed', item: { type: 'agent_message', text: '重试后成功' } }].map(JSON.stringify).join('\n'));
  assert.equal(recovered.error, undefined); assert.equal(recovered.output, '重试后成功');
  const handled = readAgentEvents([{ type: 'tool_use', part: { state: { status: 'error', error: 'read failed' } } }, text].map(JSON.stringify).join('\n'));
  assert.equal(handled.error, undefined); assert.equal(handled.output, '正在处理');
});
