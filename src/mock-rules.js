'use strict';

const { randomUUID } = require('node:crypto');
const methods = ['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'];

const mockPrompt = '只生成一个接口的 Mock 草稿，用虚构测试数据。格式 {"method":"GET","url":"/api/users","match":"path","scenarios":[{"name":"成功","status":200,"delay":0,"body":{"items":[]}}]}。body 是 JSON 值，delay 是 0–30000 毫秒，status 为 200–599，场景名称唯一，最多 12 个。独立服务使用 / 开头的路径。只有明确要求代理拦截时使用完整 http:// 地址，不能拦截 HTTPS。path 忽略查询参数，exact 包含查询参数。';

function normalizeRule(input) {
  const method = String(input?.method || '').toUpperCase();
  const address = String(input?.url || '').trim();
  if (!methods.includes(method)) throw Error('请选择有效的请求方式');
  const local = /^\/(?!\/)/.test(address);
  if ((!local && !/^http:\/\//i.test(address)) || /[\\#\s]/.test(address) || address.length > 2048)
    throw Error('独立服务请填写 / 开头的路径，代理规则请填写完整 HTTP 地址');
  const url = new URL(address, 'http://mock.test');
  if (url.username || url.password) throw Error('地址中不能包含账号或密码');
  const match = input.match || 'path';
  if (!['path','exact'].includes(match)) throw Error('匹配方式无效');
  const target = (local ? '' : url.origin) + url.pathname + (match === 'exact' ? url.search : '');
  if (target.startsWith('//') || target.length > 2048) throw Error('请检查接口地址和长度');
  if (!Array.isArray(input.scenarios) || !input.scenarios.length || input.scenarios.length > 12)
    throw Error('每个接口需要 1 到 12 个响应场景');
  const names = new Set();
  const scenarios = input.scenarios.map(s => {
    const name = String(s?.name || '').trim();
    const status = s?.status ?? 200, delay = s?.delay ?? 0;
    if (!name || name.length > 60 || names.has(name)) throw Error('每个场景需要不同的名称，最多 60 个字符');
    names.add(name);
    if (!Number.isInteger(status) || status < 200 || status > 599) throw Error('状态码需为 200 到 599 的整数');
    if (!Number.isInteger(delay) || delay < 0 || delay > 30000) throw Error('延迟需为 0 到 30000 毫秒的整数');
    if (!Object.hasOwn(s, 'body')) throw Error('请为每个场景提供 JSON 响应');
    return { name, status, delay, body: s.body };
  });
  const active = input.active ?? 0;
  if (!Number.isInteger(active) || !scenarios[active]) throw Error('请选择有效的场景');
  if (Buffer.byteLength(JSON.stringify(scenarios)) > 256 * 1024) throw Error('一个接口的全部场景最多 256 KB');
  return { method, url: target, match, scenarios, active };
}

class MockRules {
  constructor(db, profile) {
    db.exec('CREATE TABLE IF NOT EXISTS mock_rules(profile TEXT, id TEXT, value TEXT, PRIMARY KEY(profile,id))');
    this.saveRow = db.prepare('INSERT OR REPLACE INTO mock_rules(profile,id,value) VALUES(?,?,?)');
    this.removeRow = db.prepare('DELETE FROM mock_rules WHERE profile=? AND id=?');
    this.profile = profile;
    this.readRows = db.prepare('SELECT id,value FROM mock_rules WHERE profile=? ORDER BY rowid');
    this.reload();
  }
  reload() {
    this.rules = new Map();
    for (const { id, value } of this.readRows.all(this.profile)) {
      const saved = JSON.parse(value);
      this.rules.set(id, { ...normalizeRule(saved), id, enabled: saved.enabled === true });
    }
  }
  list() {
    return [...this.rules.values()].reverse().map(({ scenarios, ...rule }) =>
      ({ ...rule, scenarios: scenarios.map(({ name, status, delay }) => ({ name, status, delay })) }));
  }
  get(id) {
    const rule = this.rules.get(id);
    if (!rule) throw Error('规则已删除，请刷新后重试');
    return rule;
  }
  save(input) {
    const id = input.id ? this.get(input.id).id : randomUUID();
    const rule = { ...normalizeRule(input), id, enabled: input.enabled === true };
    if (!input.id && this.rules.size >= 200) throw Error('最多 200 条规则');
    for (const other of this.rules.values()) {
      if (id !== other.id && rule.method === other.method && rule.match === other.match && rule.url === other.url)
        throw Error('该接口已有相同规则，请编辑原规则并添加场景');
    }
    this.saveRow.run(this.profile, id, JSON.stringify(rule));
    this.rules.delete(id);
    this.rules.set(id, rule);
    return rule;
  }
  remove(id) {
    this.removeRow.run(this.profile, this.get(id).id);
    this.rules.delete(id);
  }
  match(method, url, standalone) {
    const target = (standalone ? '' : url.origin) + url.pathname;
    let fallback;
    for (const r of this.rules.values()) {
      if (!r.enabled || r.method !== method) continue;
      if (r.match === 'exact' && r.url === target + url.search) return r.scenarios[r.active];
      if (r.match === 'path' && r.url === target) fallback = r.scenarios[r.active];
    }
    return fallback;
  }
}

module.exports = { MockRules, mockPrompt, normalizeRule };
