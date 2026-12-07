'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  normalizeCustomMcps,
  normalizeCustomSkills,
  publicCustomMcps,
  loadSelectedSkillInstructions,
} = require('../src/agent-extensions');

test('custom Skill configuration validates local SKILL.md files and loads selected instructions', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-skill-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const skillFile = path.join(directory, 'SKILL.md');
  fs.writeFileSync(skillFile, '# Release Skill\n\nAlways run the focused tests.\n');
  const skills = normalizeCustomSkills([{
    id: 'skill_release_01', name: '发布检查', description: '检查发布内容', path: directory,
  }]);
  assert.equal(skills[0].path, fs.realpathSync(skillFile));
  const instructions = loadSelectedSkillInstructions(skills, ['skill_release_01']);
  assert.match(instructions, /发布检查/);
  assert.match(instructions, /Always run the focused tests/);
  assert.throws(() => loadSelectedSkillInstructions(skills, ['missing_skill']), /已被删除/);
  assert.throws(() => normalizeCustomSkills([{ name: '无效', path: path.join(directory, 'missing') }]), /不存在/);
});

test('custom MCP configuration validates stdio settings and redacts environment values', () => {
  const initial = normalizeCustomMcps([{
    id: 'custom_search', name: '搜索服务', command: 'node', args: ['server.js'],
    env: { API_KEY: 'secret-value' }, enabled: true,
  }]);
  assert.equal(initial[0].env.API_KEY, 'secret-value');
  assert.deepEqual(publicCustomMcps(initial)[0].env, { API_KEY: '' });
  const updated = normalizeCustomMcps([{
    id: 'custom_search', name: '搜索服务', command: 'node', args: ['server.js'],
    env: { API_KEY: '' }, enabled: true,
  }], initial);
  assert.equal(updated[0].env.API_KEY, 'secret-value');
  assert.throws(() => normalizeCustomMcps([{
    id: 'playwright', name: '冲突', command: 'node', args: [], env: {}, enabled: true,
  }], [], new Set(['playwright'])), /无效或重复/);
});

test('custom MCP configuration validates remote transports and preserves redacted headers', () => {
  const initial = normalizeCustomMcps([{
    id: 'remote_search', name: '远程搜索', type: 'http', url: 'https://mcp.example.test/mcp',
    headers: { Authorization: 'Bearer secret-value', 'x-tenant': 'team-a' }, enabled: true,
  }]);
  assert.equal(initial[0].type, 'http');
  assert.equal(initial[0].url, 'https://mcp.example.test/mcp');
  assert.deepEqual(publicCustomMcps(initial)[0].headers, { Authorization: '', 'x-tenant': '' });
  assert.deepEqual(publicCustomMcps(initial)[0].headerConfiguredKeys, ['Authorization', 'x-tenant']);

  const updated = normalizeCustomMcps([{
    id: 'remote_search', name: '远程搜索', type: 'sse', url: 'https://mcp.example.test/sse',
    headers: { authorization: '', 'x-tenant': '' }, enabled: true,
  }], initial);
  assert.equal(updated[0].headers.authorization, 'Bearer secret-value');
  assert.equal(updated[0].headers['x-tenant'], 'team-a');
  assert.throws(() => normalizeCustomMcps([{
    id: 'bad_remote', name: '无效远程', type: 'http', url: 'file:///etc/passwd', headers: {}, enabled: true,
  }]), /HTTP\/HTTPS/);
  assert.throws(() => normalizeCustomMcps([{
    id: 'bad_header', name: '无效请求头', type: 'http', url: 'https://mcp.example.test',
    headers: { Host: 'attacker.test' }, enabled: true,
  }]), /不允许/);
});
