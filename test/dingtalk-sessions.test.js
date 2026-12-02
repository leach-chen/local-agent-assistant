'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DingTalkSessions } = require('../src/dingtalk-sessions');

test('DingTalk sessions retain group and direct-message webhooks without exposing them', () => {
  let now = 1_800_000_000_000;
  const sessions = new DingTalkSessions({ now: () => now++ });
  const webhook = 'https://oapi.dingtalk.com/robot/send?access_token=private';

  assert.equal(sessions.remember({
    conversation: 'direct-1',
    conversationType: '1',
    sessionWebhook: webhook,
    sessionWebhookExpiredTime: now + 60_000,
    sender: 'Alice',
    senderStaffId: 'staff-alice',
  }), true);
  assert.equal(sessions.remember({
    conversation: 'group-1',
    conversationType: '2',
    sessionWebhook: webhook,
    sessionWebhookExpiredTime: now + 120_000,
    sender: 'Bob',
  }), true);
  assert.equal(sessions.getWebhook('direct-1'), webhook);
  assert.equal(sessions.list()[0].conversation, 'group-1');
  assert.equal(sessions.list()[1].senderStaffId, 'staff-alice');
  assert.equal(JSON.stringify(sessions.list()).includes('private'), false);
});

test('DingTalk sessions expire and reject unknown conversation types', () => {
  let now = 1_800_000_000_000;
  const sessions = new DingTalkSessions({ now: () => now });
  const options = {
    sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=private',
    sessionWebhookExpiredTime: now + 1000,
  };
  assert.equal(sessions.remember({ ...options, conversation: 'other', conversationType: '3' }), false);
  assert.equal(sessions.remember({ ...options, conversation: 'dm', conversationType: '1' }), true);
  now += 1001;
  assert.deepEqual(sessions.list(), []);
  assert.equal(sessions.getWebhook('dm'), null);
});
