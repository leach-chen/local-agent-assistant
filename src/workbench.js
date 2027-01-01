'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { Checkpoints, checked, readText, ignored } = require('./workbench-git');

const { readIssue, writeIssue } = require('./workbench-issues');
const assetTypes = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ico: 'image/x-icon',
  ttf: 'font/ttf',
};
function ensure(ok, error) {
  if (!ok) throw new Error(error);
}
function inspector() {
  let enabled = false;
  addEventListener('message', (e) => {
    if (e.source === parent && e.data?.type === 'pick') enabled = !!e.data.active;
  });
  addEventListener(
    'click',
    (e) => {
      if (!enabled) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      enabled = false;
      const el = e.target,
        r = el.getBoundingClientRect();
      const selector =
        el.tagName.toLowerCase() +
        (el.id ? '#' + el.id : '') +
        Array.from(el.classList)
          .map((s) => '.' + s)
          .join('');
      parent.postMessage(
        {
          type: 'element',
          text:
            selector +
            ' · ' +
            Math.round(r.width) +
            '×' +
            Math.round(r.height) +
            '\n' +
            el.outerHTML.slice(0, 3000),
        },
        '*'
      );
    },
    true
  );
}
class Workbench {
  constructor(store, history, plans, generatePlan) {
    this.generatePlan = generatePlan;
    this.generating = new Set();
    this.store = store;
    this.history = history;
    this.plans = plans;
    this.git = new Checkpoints(store.paths.tmp);
    this.servers = new Map();
  }
  close() {
    for (const item of this.servers.values()) item.close();
  }
  async preview(root, name) {
    ensure(/\.html?$/i.test(name), '请选择 HTML 文件');
    await checked(root, name);
    const key = randomUUID(),
      token = '/' + key + '/';
    const server = http.createServer(async (req, res) => {
      try {
        const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
        ensure(req.method === 'GET' && req.headers.host === host && pathname.startsWith(token), '无效预览请求');
        const rel = pathname.slice(token.length);
        const type = assetTypes[path.extname(rel).slice(1).toLowerCase()];
        ensure(type, '不支持的资源');
        const file = await checked(root, rel);
        ensure((await fs.stat(file)).size < 20 * 1024 * 1024, '资源过大');
        let data = await fs.readFile(file);
        if (type.startsWith('text/html')) {
          const script = '<script>(' + inspector.toString() + ')()</script>';
          data = data.toString().replace(/^(?:\s*<!doctype[^>]*>)?/i, (match) => match + script);
        }
        res.writeHead(200, {
          'content-type': type,
          'access-control-allow-origin': 'null',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
          'content-security-policy':
            "sandbox allow-scripts allow-forms allow-same-origin; default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'none'; form-action 'self'; object-src 'none'; base-uri 'none'",
        });
        res.end(data);
      } catch {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok));
    const host = '127.0.0.1:' + server.address().port;
    const close = () => {
      clearTimeout(timer);
      server.close();
      this.servers.delete(key);
    };
    const timer = setTimeout(close, 2 * 3600 * 1000);
    timer.unref();
    if (this.servers.size >= 12) this.servers.values().next().value.close();
    this.servers.set(key, { close });
    return { key, url: 'http://' + host + token + name.split('/').map(encodeURIComponent).join('/') };
  }
  async startIssue(project, body) {
    const projectId = project.id,
      profile = this.history.profile,
      db = this.store.db;
    const get = () => readIssue(db, profile, projectId, body.id);
    const issue = get();
    ensure(issue && issue.updated === body.updated, '需求已更新，请刷新后重试');
    ensure(
      !issue.acceptedAt && (!issue.run || ['completed', 'stopped'].includes(issue.run.status)),
      '请先处理已有开发计划'
    );
    ensure(!this.generating.has(issue.id), '正在拆分需求，请勿重复启动');
    ensure(issue.chats.length < 30, '关联会话已满，请先移除不需要的会话');
    const feedback = String(body.feedback || '').trim();
    if (issue.run?.status === 'completed') ensure(feedback, '请填写未通过的原因');
    // Robot-created issues use the beginning of the full request as their title.
    const goal = [
      !issue.detail?.startsWith(issue.title) && issue.title,
      issue.detail,
      issue.links && '参考资料\n' + issue.links,
      feedback && '验收未通过，请保留已完成的工作并修复以下问题\n' + feedback,
      feedback &&
        issue.run?.summaries
          .map((s) => s.title + ' · ' + s.summary)
          .join('\n')
          .slice(-2000),
    ]
      .filter(Boolean)
      .join('\n\n');
    ensure(goal.length <= 8000, '需求、链接和反馈合计超过 8000 字，请精简后再启动');
    const config = body.verifyName
      ? require('./workbench-verify').verificationConfig(this.store, projectId, body.verifyName)
      : null;
    this.generating.add(issue.id);
    try {
      const draft = await this.generatePlan({ projectId }, [], { goal });
      const chatId = randomUUID();
      if (body.checkpointRepo != null && !body.reviewFirst) {
        const roots = project.repositories?.length ? project.repositories.map((r) => r.path) : [project.directory];
        ensure(Number.isInteger(body.checkpointRepo) && roots[body.checkpointRepo], '仓库不存在');
        await this.git.capture(await fs.realpath(roots[body.checkpointRepo]), chatId, '');
      }
      const { chat, plan } = db.transaction(() => {
        ensure(get()?.updated === issue.updated, '需求已更新，请刷新后重试');
        const current = this.store.getAssistantProject(projectId);
        ensure(
          current &&
            current.directory === project.directory &&
            JSON.stringify(current.repositories) === JSON.stringify(project.repositories) &&
            current.defaultAssistantTarget === project.defaultAssistantTarget,
          '项目配置已更改，请重新启动'
        );
        if (config) {
          ensure(
            JSON.stringify(config) ===
              JSON.stringify(require('./workbench-verify').verificationConfig(this.store, projectId, config.name)),
            '验收命令已更改，请重新启动'
          );
          draft.steps.at(-1).verifyName = config.name;
        }
        const chat = this.history.saveChat(chatId, {
          projectId,
          title: (feedback ? '返工 · ' : '需求 · ') + issue.title,
          assistantTarget: current.defaultAssistantTarget || 'project',
        });
        const plan = this.plans.change(chatId, { action: 'save', ...draft });
        plan.issueId = issue.id;
        issue.chats.push(chatId);
        issue.run = { chatId, planId: plan.id };
        issue.feedback = feedback;
        writeIssue(db, profile, projectId, issue);
        this.plans.save(plan);
        return { chat, plan };
      })();
      if (!body.reviewFirst) this.plans.change(chatId, { action: 'run', revision: plan.revision });
      return { chat, items: this.board(projectId, { action: 'issues' }).items };
    } finally {
      this.generating.delete(issue.id);
    }
  }
  board(projectId, body) {
    const db = this.store.db;
    const args = [this.history.profile, projectId];
    const list = () =>
      db
        .prepare('SELECT value FROM workbench_issues WHERE profile=? AND project_id=? ORDER BY updated DESC')
        .all(...args)
        .map((row) => JSON.parse(row.value));
    if (body.action === 'issues') {
      if (body.countOnly === true) {
        return db
          .prepare("SELECT count(*) AS openCount FROM workbench_issues WHERE profile=? AND project_id=? AND json_extract(value, '$.state') != '已完成'")
          .get(...args);
      }
      if (Array.isArray(body.known)) {
        const revisions = db
          .prepare(
            'SELECT id, updated FROM workbench_issues WHERE profile=? AND project_id=? ORDER BY updated DESC'
          )
          .all(...args);
        if (
          revisions.length === body.known.length &&
          revisions.every(
            ({ id, updated }, index) => id === body.known[index]?.[0] && updated === body.known[index]?.[1]
          )
        )
          return { unchanged: true };
      }
      return { items: list() };
    }
    const old = body.id && readIssue(db, this.history.profile, projectId, body.id);
    let itemId = body.id;
    ensure(!body.id || (old && old.updated === body.updated), '任务已更新，请重新打开');
    if (body.action === 'acceptIssue') {
      ensure(old?.run?.status === 'completed' && old.state === '待验收' && !old.acceptedAt, '请先完成开发计划');
      old.acceptedAt = Date.now();
      old.state = '已完成';
      old.updated = Math.max(old.acceptedAt, old.updated + 1);
      writeIssue(db, this.history.profile, projectId, old);
      return { items: list() };
    }
    if (body.action === 'removeIssue') {
      ensure(!old?.run || ['stopped', 'completed'].includes(old.run.status), '请先终止或完成关联计划');
      ensure(old, '任务不存在');
      db.prepare('DELETE FROM workbench_issues WHERE profile=? AND project_id=? AND id=?').run(...args, body.id);
    } else {
      const chats = [...new Set(body.chats || [])];
      ensure(
        chats.length <= 30 &&
          chats.every((id) => {
            const row = this.history.row(id);
            return row && !row.deleted_at && JSON.parse(row.value).projectId === projectId;
          }),
        '只能关联同项目会话'
      );
      if (old?.acceptedAt) ensure(body.state === '已完成', '需求已经验收');
      if (old?.run) {
        ensure(chats.includes(old.run.chatId), '请保留开发计划的关联会话');
        ensure(body.state === old.state, '该需求由开发计划更新状态，请在详情中验收');
        ensure(
          body.title.trim() === old.title && body.detail.trim() === old.detail && body.links.trim() === old.links,
          '开发中的需求请在计划中补充要求'
        );
      }
      const item = {
        ...old,
        id: old?.id || randomUUID(),
        chats,
        updated: Math.max(Date.now(), (old?.updated || 0) + 1),
        state: body.state,
      };
      ensure(['待处理', '开发中', '待验收', '已完成'].includes(item.state), '任务状态无效');
      for (const key of ['title', 'detail', 'tests', 'delivery', 'links']) {
        item[key] = String(body[key] || '').trim();
        ensure(item[key].length <= (key === 'title' ? 100 : 12000), '任务内容过长');
      }
      ensure(item.title, '请输入标题');
      itemId = item.id;
      writeIssue(db, this.history.profile, projectId, item);
    }
    return { items: list(), itemId };
  }
  async handle(body) {
    const { action, projectId, repo = 0 } = body;
    const project = projectId ? this.store.getAssistantProject(projectId) : null;
    ensure(!projectId || project, '项目不存在');
    const term = String(body.query || '').slice(0, 120);
    if (action === 'search') {
      const messages = term
        ? this.store.db
            .prepare(
              "SELECT chat_id AS id,substr(json_extract(value,'$.text'),1,100) AS label FROM assistant_chat_messages WHERE profile=? AND instr(lower(json_extract(value,'$.text')),lower(?))>0 ORDER BY sequence DESC LIMIT 30"
            )
            .all(this.history.profile, term)
        : [];
      return {
        messages,
        documents: this.store.searchMarkdownDocuments(term).slice(0, 50),
        memories: this.store
          .listAssistantDevelopmentKnowledge({ projectId: project?.memoryProjectId || '', query: term })
          .filter((i) => i.status === 'active')
          .slice(0, 50),
        issues: project
          ? this.board(projectId, { action: 'issues' })
              .items.filter((i) =>
                (i.title + i.detail + i.links + i.delivery + i.tests).toLowerCase().includes(term.toLowerCase())
              )
              .slice(0, 30)
          : [],
      };
    }
    if (action === 'document') return { text: this.store.getMarkdownDocument(body.id)?.content || '' };
    if (action === 'chat')
      return {
        text: this.history
          .page(body.id, null, 30)
          .messages.map((m) => m.role + ' · ' + m.text)
          .join('\n\n')
          .slice(-60000),
      };
    if (action === 'closePreview') {
      this.servers.get(body.key)?.close();
      return {};
    }
    ensure(project, '请先选择项目');
    if (action === 'startIssue') return this.startIssue(project, body);
    if (['issues', 'saveIssue', 'removeIssue', 'acceptIssue'].includes(action))
      return this.store.db.transaction(() => this.board(projectId, body))();
    const roots = project.repositories?.length ? project.repositories.map((r) => r.path) : [project.directory];
    ensure(Number.isInteger(repo) && roots[repo], '仓库不存在');
    const root = await fs.realpath(roots[repo]);
    if (action === 'files') {
      const folder = body.folder ? await checked(root, body.folder) : root;
      const files = (await fs.readdir(folder, { withFileTypes: true }))
        .filter(
          (f) =>
            (f.isDirectory() || f.isFile()) &&
            !ignored.test(f.name) &&
            !f.name.startsWith('.') &&
            f.name.toLowerCase().includes(term.toLowerCase())
        )
        .map((f) => ({ name: f.name, dir: f.isDirectory() }))
        .sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name));
      return { files: files.slice(0, 500), total: files.length };
    }
    if (action === 'file') return { text: await readText(root, body.name) };
    if (action === 'preview') return this.preview(root, body.name);
    if (action === 'checkpoint') {
      const row = this.history.row(body.chatId);
      ensure(row && !row.deleted_at && JSON.parse(row.value).projectId === project.id, '请选择当前项目的对话');
      body.planId = this.plans.get(body.chatId)?.id || '';
    }
    return this.git.handle(root, body);
  }
}
module.exports = { Workbench };
