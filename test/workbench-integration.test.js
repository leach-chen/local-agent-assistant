'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { createApp } = require('./helpers/create-app');
const { ConfigStore } = require('../src/config-store');
const { AssistantHistory } = require('../src/assistant-history');
const { chromium } = require('playwright-core');
const executablePath = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(fs.existsSync);
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-int-')),
    root = path.join(dir, 'project');
  fs.mkdirSync(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true });
  git('init', '-q');
  fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><button>预览测试</button>');
  git('add', 'index.html');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'initial');
  const prompts = [];
  const app = createApp({
    store: new ConfigStore(dir),
    updateChecker: { check: async () => ({}) },
    agentRunner: async (opts) => {
      if (opts.prompt.includes('普通会话进度测试')) {
        const output = '已经实现登录功能。\n<issue-progress>待验收</issue-progress>';
        if (!opts.prompt.includes('只读讨论')) {
          opts.onProgress?.('更新文件：login.js', { step: { id: 'edit', title: '更新文件：login.js', kind: 'file', status: 'completed' } });
        }
        opts.onOutput?.(output.slice(0, 15));
        opts.onOutput?.(output.slice(15));
        return { output };
      }
      if (opts.prompt.includes('测试模拟订单接口')) {
        const mock = { method: 'GET', url: '/api/orders', match:'path', scenarios: [
          { name:'成功', body:{ orders: [] } }, { name:'异常', status:503, delay:10, body:{ error:'unavailable' } },
        ] };
        if (opts.readOnly) {
          assert.deepEqual(opts.enabledMcps, []);
          return { output: JSON.stringify(mock) };
        }
        return { output:'请核对订单接口。\nWORKBENCH_TOOLS: ' + JSON.stringify({ tools:['proxy-capture'], mock }) };
      }
      if (opts.systemPrompt?.includes('只读开发计划助手')) {
        return {
          output: JSON.stringify({
            title: '开发测试',
            steps: [{ title: '编码' }, { title: '验证', verifyName: '检查' }],
          }),
        };
      }
      if (opts.prompt.includes('接口预填测试')) return {output:'准备请求。\nWORKBENCH_TOOLS: {"tools":["network"],"network":{"method":"POST","url":"https://example.org/v1","params":{"id":6},"body":{"a":1}}}'};
      if (opts.prompt.includes('二维码联动测试'))
        return {
          output: '为你准备二维码。\nWORKBENCH_TOOLS: {"tools":["qrcode"],"text":"https://example.org/test"}',
        };
      opts.onProgress?.('更新文件：src/test.js', {
        step: {
          kind: 'file',
          id: 'test-change',
          title: '更新文件：src/test.js',
          status: 'completed',
          files: [{ path: 'src/test.js', action: 'update' }],
        },
      });
      prompts.push(opts.prompt);
      if (prompts.length === 3) fs.writeFileSync(path.join(root, 'flag'), 'ok');
      return { output: '完成检查\nPLAN_RESULT: passed' };
    },
  });
  app.automation.saveSettings({ agent: 'codex', enabled: false, enabledMcps: [] });
  const history = new AssistantHistory(app.automation.db, 'client'),
    id = randomUUID();
  const project = app.automation.saveAssistantProject({
    name: '测试工程',
    directory: root,
    runConfigs: [
      { name: '预览', type: 'static', command: 'index.html' },
      {
        name: '检查',
        command: "node -e \"if(!require('fs').existsSync('flag')){console.log('missing file'); process.exit(1)}\"",
      },
    ],
  });
  const projectId = project.id;
  history.saveChat(id, { title: '示例会话', projectId });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  t.after(async () => {
    app.terminal.close();
    app.server.closeAllConnections();
    await new Promise((resolve) => app.server.close(resolve));
    app.automation.close();
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  async function post(action, params = {}, code = 200, route = '/api/workbench') {
    const res = await fetch(base + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, projectId, chatId: id, ...params }),
    });
    const data = await res.json();
    assert.equal(res.status, code, JSON.stringify(data).slice(0, 250));
    return data;
  }
  return { root, projectId, base, history, id, prompts, post, app };
}
test('static login works inside project preview and in a new tab', { skip: !executablePath, timeout: 60000 }, async t => {
  const { base, root } = await fixture(t);
  fs.writeFileSync(path.join(root, 'index.html'), `<!doctype html>
    <form action="welcome.html">
      <input id="user" required><input id="password" type="password" required>
      <button>Log in</button>
    </form>
    <script>
      document.querySelector('form').onsubmit = event => {
        event.preventDefault();
        if (document.querySelector('#password').value !== 'example') return;
        localStorage.setItem('user', document.querySelector('#user').value);
        sessionStorage.setItem('loggedIn', 'yes');
        location.href = './welcome.html';
      };
    </script>`);
  fs.writeFileSync(path.join(root, 'welcome.html'), `<!doctype html><h1></h1>
    <script>if (sessionStorage.getItem('loggedIn') === 'yes') document.querySelector('h1').textContent = localStorage.getItem('user');</script>
    <form action="./next.html"><button>Next</button></form>`);
  fs.writeFileSync(path.join(root, 'next.html'), '<!doctype html><h1>Complete</h1>');
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.context().on('weberror', event => errors.push(event.error().message));
    await page.goto(base);
    await page.waitForFunction(() => window.workbench && assistantHistory.ready && assistantProjectsLoaded);
    await page.locator('#assistant-project-run-button').click();
    const pane = page.frameLocator('iframe[data-tool=preview]');
    const embedded = pane.frameLocator('iframe');
    await embedded.locator('#user').waitFor();
    const opened = page.context().waitForEvent('page');
    await pane.getByRole('button', { name: '新标签页' }).click();
    const tab = await opened;
    tab.setDefaultTimeout(10000);
    for (const [view, name] of [[embedded, 'embedded'], [tab, 'standalone']]) {
      await view.locator('#user').fill(name);
      await view.locator('#password').fill('example');
      await view.getByText('Log in').click();
      assert.deepEqual(errors, []);
      await view.getByRole('heading', { name }).waitFor();
      await view.getByText('Next').click();
      await view.getByRole('heading', { name: 'Complete' }).waitFor();
    }
    assert.deepEqual(errors, []);
    assert.equal(await page.evaluate(() => localStorage.getItem('user')), null);
  } finally { await browser.close(); }
});

test('ordinary chat updates only an unambiguous linked issue and never performs acceptance', async t => {
  const { post, id, history, projectId } = await fixture(t);
  const chat = text => post('chat', { text }, 200, '/api/assistant/chat');
  const state = async title => (await post('issues')).items.find(item => item.title === title).state;
  const add = title => post('saveIssue', { title, state: '待处理', chats: [id] });
  await add('登录功能');
  await chat('普通会话进度测试 只读讨论');
  assert.equal(await state('登录功能'), '待处理');
  assert.match((await chat('把当前需求标记为开发中')).text, /已更新为「开发中」/);
  await add('头像上传');
  assert.match((await chat('把当前需求标记为待验收')).text, /多条需求/);
  await chat('普通会话进度测试');
  assert.equal(await state('登录功能'), '开发中');
  assert.equal(await state('头像上传'), '待处理');
  const reply = await chat('普通会话进度测试 实现登录功能');
  assert.doesNotMatch(reply.text, /issue-progress/);
  assert.match(reply.text, /已更新为「待验收」/);
  assert.equal(await state('登录功能'), '待验收');
  assert.match((await chat('把「登录功能」标记为已完成')).text, /确认验收/);
  assert.equal(await state('登录功能'), '待验收');
  await chat('把「头像上传」标记为开发中');
  assert.equal(await state('头像上传'), '开发中');
  const { chatIssueContext } = require('../src/workbench-issues');
  const pending = chatIssueContext(history, projectId, id, '继续头像上传');
  const avatar = (await post('issues')).items.find(i => i.title === '头像上传');
  await post('saveIssue', { ...avatar, chats: [] });
  assert.match(pending.update('待验收'), /已变更/);
  assert.equal(await state('头像上传'), '开发中');
});

test('ordinary chat refreshes an open board and leaves acceptance to the user', { skip: !executablePath, timeout: 40000 }, async t => {
  const { base, post, id } = await fixture(t);
  await post('saveIssue', { title: '登录功能', state: '待处理', chats: [id] });
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
  page.setDefaultTimeout(8000);
  await page.goto(base);
  await page.click('#assistant-project-issues');
  const board = page.frameLocator('iframe[data-tool=issues]');
  await board.getByText('登录功能').waitFor();
  await page.fill('#assistant-input', '普通会话进度测试 实现登录功能');
  await page.press('#assistant-input', 'Enter');
  await board.locator('.board section').filter({ hasText: '待验收' }).getByText('登录功能').click();
  assert.doesNotMatch(await page.locator('#assistant-messages').innerText(), /issue-progress/);
  await board.getByText('验收通过', { exact: true }).click();
  await page.locator('#site-dialog-actions').getByText('确认', { exact: true }).click();
  await board.locator('.board section').filter({ hasText: '已完成' }).getByText('登录功能').waitFor();
  assert.ok(await page.locator('#assistant-issue-count').isHidden());
});

test('project references, board version conflicts, static isolation and checkpoint protection', async (t) => {
  const { root, post, id, history } = await fixture(t);
  history.saveMessage(id, { role: 'user', text: '参考页面' });
  assert.equal((await post('search', { query: '参考' })).messages[0].id, id);
  const issue = (await post('saveIssue', { state: '开发中', title: '需求1', chats: [id] })).items[0];
  await post('saveIssue', { ...issue, updated: 0 }, 400);
  assert.equal((await post('issues')).items.length, 1);
  assert.equal((await post('removeIssue', issue)).items.length, 0);
  await post('file', { name: '../index.html' }, 400);
  const { url } = await post('preview', { name: 'index.html' });
  assert.equal((await fetch(new URL('/index.html', url))).status, 404);
  assert.match(await (await fetch(url)).text(), /预览测试/);
  const name = 'index.html',
    file = path.join(root, name);
  fs.writeFileSync(file, '已有手动改动');
  fs.writeFileSync(path.join(root, '.env.test'), 'sensitive-placeholder');
  execFileSync('git', ['add', '-f', '.env.test'], { cwd: root, windowsHide: true });
  const point = await post('checkpoint');
  assert.equal(point.count, 1);
  const diff = (await post('diff')).diff;
  assert.doesNotMatch(diff, /sensitive-placeholder/);
  assert.match(diff, /已有手动改动/);
  fs.writeFileSync(file, '另一版');
  assert.equal((await post('git')).files[0].name, name);
  assert.match((await post('diff', { name })).diff, /另一版/);
  const comparison = await post('compare', { id: point.id, name });
  assert.match(comparison.diff, /已有手动改动/);
  fs.writeFileSync(file, '最新手动改动');
  await post('restore', { id: point.id, name, expected: comparison.expected }, 400);
  assert.equal(fs.readFileSync(file, 'utf8'), '最新手动改动');
  const { expected } = await post('compare', { id: point.id, name });
  await post('restore', { id: point.id, name, expected });
  assert.equal(fs.readFileSync(file, 'utf8'), '已有手动改动');
});
test('real verification failure returns to earlier step and retests before completion', async (t) => {
  const { base, id, post, prompts } = await fixture(t);
  const route = '/api/assistant/plans/' + id;
  const { plan } = await post(
    'save',
    { title: '回归', goal: '测试', steps: [{ title: '实现' }, { title: '测试', verifyName: '检查', rework: 1 }] },
    200,
    route
  );
  await post('run', { revision: plan.revision }, 200, route);
  let p;
  for (let i = 0; i < 150; i++) {
    p = (await (await fetch(base + route)).json()).plan;
    if (p.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(p.status, 'completed', JSON.stringify(p).slice(-1000));
  assert.equal(prompts.length, 4);
  assert.match(prompts[2], /missing file/);
  assert.equal(p.attempts[1].returnTo, 1);
  assert.equal(p.attempts[3].evidence.code, 0);
});
test(
  'workbench creates cards, restores projects, references files and inspects preview',
  { skip: !executablePath, timeout: 100000 },
  async (t) => {
    const { base, app, id, history, root, post } = await fixture(t);
    const other = app.automation.saveAssistantProject({ name: '另一个工程', directory: path.dirname(root) });
    const otherId = randomUUID();
    history.saveChat(otherId, { title: '其他会话', projectId: other.id, updatedAt: '2020-01-01' });
    const browser = await chromium.launch({ executablePath, headless: true });
    const p = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    const errors = [];
    p.on('pageerror', (e) => {
      errors.push(e.message);
      t.diagnostic(e.stack);
    });
    p.setDefaultTimeout(12000);
    try {
      await p.goto(base);
      await p.waitForFunction(() => window.workbench && assistantHistory.ready && assistantProjectsLoaded);
      await p.locator('#assistant-input').pressSequentially('@');
      await p
        .locator('.wb-context')
        .getByText(/文件与目录/)
        .first()
        .click();
      await p.locator('.wb-context').getByText('index.html', { exact: true }).first().click();
      await p.waitForFunction(() => assistantPendingAttachments.length === 1);
      assert.equal(history.page(id).messages.length, 0);
      await p.locator('#assistant-pending-attachments button').first().click();
      await p.waitForFunction(() => !assistantPendingAttachments.length);
      const boardButton = p.locator('.workbench-actions #assistant-project-issues');
      const count = boardButton.locator('#assistant-issue-count');
      await boardButton.click();
      assert.ok(await count.isHidden());
      const issues = p.frameLocator('iframe[data-tool=issues]');
      await issues.getByText('＋ 新建需求').click();
      await issues.getByPlaceholder('需求标题').fill('登录功能');
      await issues.getByText('保存需求').click();
      await issues.getByText('登录功能').waitFor();
      assert.equal(await count.textContent(), '1');
      assert.deepEqual(await post('issues', { countOnly: true }), { openCount: 1 });
      await p.evaluate(() => assistantTools.open('git', 'add'));
      const gitPane = p.frameLocator('iframe[data-tool=git]');
      await gitPane.getByText('最近提交').waitFor();
      await gitPane.getByRole('checkbox', { name: '发送前保存' }).check();
      for (const panel of [issues, gitPane]) {
        assert.ok(await panel.locator('main').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      }
      if (process.env.WB_SCREENSHOT) await p.screenshot({ path: path.join(os.tmpdir(), 'wb-layout.png') });
      await p.evaluate((id) => activateAssistantChat(assistantState.chats.find((c) => c.id === id)), otherId);
      assert.equal(await p.locator('#assistant-tool-drawer').isHidden(), true);
      await p.locator('#assistant-project-issues[title*="0 条未完成"]').waitFor();
      assert.ok(await count.isHidden());
      await p.evaluate((id) => activateAssistantChat(assistantState.chats.find((c) => c.id === id)), id);
      await issues.getByText('登录功能').waitFor();
      await count.filter({ hasText: '1' }).waitFor();
      await p.reload();
      await issues.getByText('登录功能').waitFor();
      const assertHeaderRight = async () => {
        const header = await p.locator('.assistant-page-header').boundingBox();
        assert.equal(header.x + header.width, p.viewportSize().width);
      };
      await p.evaluate(() => assistantTools.close());
      await assertHeaderRight();
      await p.reload();
      await p.locator('#assistant-tool-restore').waitFor();
      await assertHeaderRight();
      await p.evaluate((id) => activateAssistantChat(assistantState.chats.find((c) => c.id === id)), otherId);
      await assertHeaderRight();
      await p.evaluate((id) => activateAssistantChat(assistantState.chats.find((c) => c.id === id)), id);
      await assertHeaderRight();
      await p.locator('#assistant-project-run-button').click();
      const preview = p.frameLocator('iframe[data-tool=preview]');
      const demo = preview.frameLocator('iframe').getByText('预览测试');
      await demo.waitFor();
      await preview.getByText('选元素').click();
      await demo.click();
      await p.waitForFunction(() => assistantPendingAttachments.length === 1);
      assert.equal(await p.locator('#assistant-input').inputValue(), '请调整选中的页面元素，');
      await p.locator('#assistant-pending-attachments button').first().click();
      await p.waitForFunction(() => !assistantPendingAttachments.length);
      await p.locator('#assistant-input').fill('二维码联动测试');
      await p.locator('#assistant-send').click();
      await p.locator('#site-dialog-actions').getByText('打开', { exact: true }).click();
      assert.equal((await post('git')).points.length, 1);
      const qr = p.frameLocator('iframe[data-tool=qrcode]');
      await qr.locator('.qr-preview img:visible').waitFor();
      assert.equal(await qr.locator('.qr-content').first().inputValue(), 'https://example.org/test');
      await p.locator('#assistant-tool-drawer .assistant-tool-drawer-actions .wb-share').click();
      await p.waitForFunction(() => assistantPendingAttachments.length === 1);
      await p.keyboard.press('Control+k');
      await p.locator('#assistant-command-search').fill('登录功能');
      await p.locator('#assistant-command-list').getByText('需求 · 登录功能').click();
      await issues.getByText('保存需求').waitFor();
      assert.deepEqual(errors, []);
    } catch (e) {
      await p.screenshot({ path: path.join(os.tmpdir(), 'wb-failure.png') });
      throw e;
    } finally {
      await browser.close();
    }
  }
);

test('combined configs launch in project directory and return both outputs', async (t) => {
  const { app, root, projectId, base } = await fixture(t);
  app.automation.saveAssistantProject({
    directory: root,
    id: projectId,
    name: '组合',
    runConfigs: [
      { name: '联调', command: 'node -e "console.log(210)"\nnode -e "console.log(300)"', type: 'group' },
    ],
  });
  const url = base + '/api/assistant/projects/' + projectId + '/run';
  const response = await fetch(url, {
    method: 'POST',
    body: JSON.stringify({ name: '联调' }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(response.status, 200);
  for (let i = 0; i < 100; i++) {
    const result = await (await fetch(url + '/status')).json();
    if (result.running) {
      await new Promise((r) => setTimeout(r, 100));
      continue;
    }
    assert.equal(result.status, 'completed');
    assert.match(result.output.join(''), /\] 210/);
    assert.match(result.output.join(''), /\] 300/);
    return;
  }
  assert.fail('运行超时');
});

test('board launches a dedicated plan, records evidence, rejects stale runs and waits for human acceptance', async (t) => {
  const { post, history, id, base, root, prompts, projectId } = await fixture(t);
  const issue = (await post('saveIssue', { title: '表单', detail: '显示字段', state: '待处理', chats: [id] }))
    .items[0];
  const launch = await post('startIssue', {
    id: issue.id,
    updated: issue.updated,
    reviewFirst: true,
    verifyName: '检查',
  });
  const chat = launch.chat;
  assert.notEqual(chat.id, id);
  assert.equal(chat.projectId, projectId);
  assert.equal(prompts.length, 0);
  const route = '/api/assistant/plans/' + chat.id;
  const plan = (await (await fetch(base + route)).json()).plan;
  assert.equal(plan.issueId, issue.id);
  assert.equal(plan.steps[1].verify.name, '检查');
  await post('startIssue', { id: issue.id, updated: launch.items[0].updated }, 400);
  await post('acceptIssue', launch.items[0], 400);
  await post('run', { revision: plan.revision }, 200, route);
  async function completed() {
    for (let i = 0; i < 120; i++) {
      const item = (await post('issues')).items[0];
      if (item.state === '待验收') return item;
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    assert.fail(JSON.stringify((await post('issues')).items[0]).slice(-900));
  }
  const ready = await completed();
  assert.equal(ready.run.done, 2);
  assert.deepEqual(ready.run.files, ['src/test.js']);
  assert.equal(ready.run.checks.at(-1).code, 0);
  await post('saveIssue', { ...ready, state: '已完成' }, 400);
  await post('startIssue', { id: ready.id, updated: ready.updated, feedback: '缺少提示' });
  const again = await completed();
  assert.ok(prompts.at(-1).includes('缺少提示'));
  assert.equal(again.run.checkCount, 0);
  assert.equal(again.chats.length, 3);
  const accepted = (await post('acceptIssue', again)).items[0];
  assert.equal(accepted.state, '已完成');
  await post('startIssue', { id: accepted.id, updated: accepted.updated }, 400);
  const { createProjectMcpRuntime, projectMcpServerConfig } = require('../src/project-mcp');
  const config = projectMcpServerConfig({ developmentMemory: { projectId } });
  assert.equal(config.args.at(-1), projectId);
  const runtime = createProjectMcpRuntime({
    directory: path.dirname(root),
    profile: 'client',
    boardProjectId: projectId,
  });
  try {
    assert.equal(runtime.callTool('local_agent_list_issues')[0].id, issue.id);
    assert.equal(runtime.callTool('local_agent_get_issue', { id: issue.id }).state, '已完成');
    assert.throws(() => runtime.callTool('local_agent_get_issue', { id: 'other' }));
  } finally {
    runtime.store.close();
  }
  history.remove(again.run.chatId);
  assert.equal((await post('issues')).items[0].chats.length, 2);
});

test(
  'board UI starts a new chat and requires final acceptance',
  { skip: !executablePath, timeout: 60000 },
  async (t) => {
    const { base, id, post } = await fixture(t);
    const browser = await chromium.launch({ executablePath, headless: true });
    const p = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    const errors = [];
    p.on('pageerror', (e) => {
      errors.push(e.message);
      t.diagnostic(e.stack);
    });
    p.setDefaultTimeout(10000);
    try {
      await p.goto(base);
      await p.waitForFunction(() => window.workbench && assistantHistory.ready && assistantProjectsLoaded);
      await p.locator('#assistant-all-tools').getByText('需求看板', { exact: true }).click();
      const board = p.frameLocator('iframe[data-tool=issues]');
      await board.getByText('＋ 新建需求').click();
      await board.getByPlaceholder('需求标题').fill('自动开发');
      await board.getByText('启动 AI 开发').click();
      await p.locator('#site-dialog-actions').getByText('确认', { exact: true }).click();
      await board.getByText('自动开发', { exact: true }).click();
      await board.getByText('验收通过', { exact: true }).waitFor();
      assert.equal(await p.locator('#assistant-issue-count').textContent(), '1');
      assert.notEqual(await p.evaluate(() => activeAssistantChat().id), id);
      if (process.env.WB_SCREENSHOT) await p.screenshot({ path: path.join(os.tmpdir(), 'wb-issue-preview.png') });
      await board.getByText('验收通过', { exact: true }).click();
      await p.locator('#site-dialog-actions').getByText('确认', { exact: true }).click();
      await board.getByText(/已验收 · 2\/2/).waitFor();
      assert.ok(await p.locator('#assistant-issue-count').isHidden());
      assert.deepEqual(await post('issues', { countOnly: true }), { openCount: 0 });
      assert.equal((await post('issues')).items[0].state, '已完成');
      assert.deepEqual(errors, []);
    } catch (e) {
      t.diagnostic(
        await p
          .frameLocator('iframe[data-tool=issues]')
          .locator('body')
          .innerText()
          .catch(() => '')
      );
      throw e;
    } finally {
      await browser.close();
    }
  }
);

test('Mock AI drafts from chat and tool require saving, serve selected scenarios and stop', {
  skip: !executablePath, timeout: 60000,
}, async t => {
  const { base, post } = await fixture(t);
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width:1366, height:768 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  await page.waitForFunction(() => window.workbench && assistantHistory.ready && assistantProjectsLoaded);
  await page.locator('#assistant-input').fill('测试模拟订单接口');
  await page.locator('#assistant-send').click();
  const modal = page.locator('#site-dialog');
  await modal.getByText(/预览 Mock 草稿/).waitFor();
  await modal.getByRole('button', { name:'打开', exact:true }).click();
  const frame = page.frameLocator('iframe[data-tool="proxy-capture"]');
  const el = name => frame.locator('#pc-' + name);
  await el('editor').waitFor();
  assert.equal(await el('target').inputValue(), '/api/orders');
  await el('close').click();
  await el('ai').click();
  await el('prompt').fill('测试模拟订单接口');
  await el('generate').click();
  await el('save').waitFor();
  assert.equal((await post('rules', {}, 200, '/api/proxy-capture')).rules.length, 0);
  assert.equal(await el('scenario').locator('option').count(), 2);
  await el('save').click();
  await el('rules').getByText('编辑').waitFor();
  const server = require('node:net').createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  await el('mock-port').fill(String(port));
  await el('serve').click();
  await el('serve').filter({ hasText: '停止服务' }).waitFor();
  const target = 'http://127.0.0.1:' + port + '/api/orders';
  assert.deepEqual(await (await fetch(target)).json(), {orders:[]});
  const selected = page.waitForResponse(res => res.url().endsWith('/api/proxy-capture') && res.request().postDataJSON()?.action === 'select');
  await el('rules').locator('select').selectOption('1');
  await selected;
  assert.equal((await fetch(target)).status, 503);
  await el('serve').click();
  await el('serve').filter({ hasText: '启动服务' }).waitFor();
  await el('records-tab').click();
  await frame.locator('.pc-row.mocked').first().click();
  await el('from-record').click();
  await el('editor').waitFor();
  assert.match(await el('body').inputValue(), /unavailable/);
  assert.deepEqual(errors, []);
});

test('explicit tool requests confirm locally, use only supplied QR content and preserve ordinary chat', {
  skip: !executablePath, timeout: 60000,
}, async t => {
  const { base, prompts, id, history } = await fixture(t);
  const browser = await chromium.launch({ executablePath, headless: true });
  const p = await browser.newPage();
  const errors = [];
  p.on('pageerror', err => errors.push(err.message));
  p.setDefaultTimeout(8000);
  const input = p.locator('#assistant-input');
  const send = async text => {
    await input.fill(text);
    await p.locator('#assistant-send').click();
  };
  const modal = p.locator('#site-dialog');
  const confirm = modal.getByRole('button', { name: '打开', exact: true });
  const request = '帮我打开工作台的二维码生成工具。';
  try {
    await p.goto(base);
    await p.waitForFunction(() => window.workbench && assistantHistory.ready && assistantProjectsLoaded);
    await send(request);
    await confirm.waitFor({ timeout: 3000 });
    assert.equal(await modal.locator('#site-dialog-message').textContent(), '打开二维码生成？');
    await modal.getByRole('button', { name: '取消', exact: true }).click();
    assert.ok(await p.locator('#assistant-tool-drawer').isHidden());
    assert.equal(await input.inputValue(), request);
    await send(request);
    await confirm.click();
    const qr = p.frameLocator('iframe[data-tool=qrcode]');
    await qr.locator('.qr-content').first().waitFor();
    assert.equal(await qr.locator('.qr-content').first().inputValue(), '');
    await p.locator('#assistant-tool-close').click();
    await send('帮我同时打开手机投屏和 Android 日志，分屏显示。');
    await confirm.waitFor();
    assert.equal(await modal.locator('#site-dialog-message').textContent(), '打开手机投屏、Android日志？');
    await modal.getByRole('button', {name:'取消',exact:true}).click();
    await send('帮我打开二维码工具，生成 https://example.org/abc?a=1&b=2 的二维码。');
    await confirm.waitFor();
    assert.match(await modal.locator('#site-dialog-message').textContent(), /https:\/\/example.org\/abc\?a=1&b=2$/);
    await confirm.click();
    await qr.locator('.qr-preview img:visible').waitFor();
    assert.equal(await qr.locator('.qr-content').first().inputValue(), 'https://example.org/abc?a=1&b=2');
    await p.locator('#assistant-tool-close').click();
    await p.waitForFunction(() => !document.getElementById('assistant-input').value);
    await p.evaluate(() => assistantHistory.flush());
    assert.equal(history.page(id).messages.length, 4);
    assert.equal(prompts.length, 0);
    await send('帮我打开二维码工具的代码，检查一下为什么没有弹窗');
    await p.waitForFunction(() => !assistantRequestStates.size);
    assert.equal(prompts.length, 1);
    assert.ok(await modal.isHidden());
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('workbench confirms network drafts, pairs Android panes, forwards keyboard and reviews filtered logs',{
  skip:!executablePath,timeout:110000,
},async t=>{
  const {base,prompts}=await fixture(t);
  const browser=await chromium.launch({executablePath,headless:true});
  const p=await browser.newPage({viewport:{width:1440,height:900}});
  p.setDefaultTimeout(14000);
  const errors=[];p.on('pageerror',e=>{errors.push(e.message);t.diagnostic(e.stack);});
  const sent=[];
  try{
    await p.route('**/api/android-*/devices',route=>route.fulfill({json:{devices:['first','second'].map(serial=>({serial,state:'device',label:serial}))}}));
    await p.route('**/api/android-logcat/packages*',route=>route.fulfill({json:{packages:['com.example.app']}}));
    await p.addInitScript(()=>{
      window.VideoDecoder=class{
        constructor(opts){this.output=opts.output;}
        configure(){}
        decode(){
          const f=document.createElement('canvas');
          f.displayWidth=f.width=300; f.displayHeight=f.height=500; f.close=()=>{};
          this.output(f);
        }
      };
      window.EncodedVideoChunk=class{};
    });
    await p.routeWebSocket('**/android-mirroring',ws=>ws.onMessage(raw=>{
      const msg=JSON.parse(raw);sent.push(msg);
      if(msg.type==='start'){
        ws.send(Buffer.from('800000000000000000000008000000016742001e','hex'));
        ws.send(Buffer.from('4000000000000123000000050000000165','hex'));
      }
    }));
    await p.routeWebSocket('**/android-logcat',ws=>ws.onMessage(raw=>{
      sent.push(JSON.parse(raw));
      ws.send(JSON.stringify({type:'started'}));
      ws.send(JSON.stringify({type:'lines',lines:['01-01 00:00:01.000 123 456 I Example: ignored','01-01 00:00:02.000 123 456 E Example: crash']}));
    }));
    await p.goto(base); await p.waitForFunction(()=>window.workbench&&assistantHistory.ready&&assistantProjectsLoaded);
    for(const width of [1440,1280,1512]){
      await p.setViewportSize({width,height:900});
      const pane=await p.locator('.assistant-chat-pane').boundingBox();
      const box=await p.locator('#assistant-form').boundingBox();
      assert.ok(box.x-pane.x>=14 && pane.width-box.width>=28,JSON.stringify({width,pane,box}));
    }
    const send=async text=>{
      await p.locator('#assistant-input').fill(text);
      await p.locator('#assistant-send').click();
    };
    const action=label=>p.locator('#site-dialog-actions').getByText(label,{exact:true}).click();
    await send('接口预填测试');
    await action('打开');
    const net=p.frameLocator('iframe[data-tool="network"]');
    await net.locator('#network-url').waitFor();
    assert.equal(await net.locator('#network-url').inputValue(),'https://example.org/v1');
    assert.equal(await net.locator('#network-method').inputValue(),'POST');
    assert.equal(JSON.parse(await net.locator('#network-params').inputValue()).id,6);
    await p.locator('#assistant-tool-close').click();
    await send('帮我打开手机投屏，同时采集 com.example.app 的日志，只显示 Error 级别，分析崩溃原因。');
    await action('second · second');
    await action('打开');
    const mirror=p.frameLocator('iframe[data-tool="android-mirroring"]');
    const screen=mirror.locator('#android-mirroring-screen');
    const notice=mirror.locator('#android-mirroring-notice');
    await screen.or(notice.filter({hasText: /.+/})).first().waitFor();
    assert.ok(await screen.isVisible(),await notice.textContent());
    await p.locator('#site-dialog-title').getByText('分析 Android 日志',{exact:true}).waitFor();
    assert.match(await p.locator('#site-dialog-message').textContent(),/crash/);
    assert.doesNotMatch(await p.locator('#site-dialog-message').textContent(),/ignored/);
    await action('取消');
    await screen.click();
    await p.keyboard.type('aB1');
    await p.keyboard.press('Backspace');
    await p.keyboard.press('Delete');
    await p.keyboard.insertText('中文');
    await p.keyboard.press('Escape');
    await p.keyboard.type('z');
    await p.waitForTimeout(100);
    assert.ok(sent.some(m=>m.serial==='second'&&m.packageName==='com.example.app'),JSON.stringify(sent));
    assert.ok(sent.some(m=>m.serial==='second'&&!m.packageName));
    assert.equal(sent.filter(m=>m.type==='text').map(m=>m.text).join(''),'aB1');
    assert.deepEqual(sent.filter(m=>m.type==='key').map(m=>m.action),['Backspace','Delete']);
    assert.ok(sent.some(m=>m.type==='paste'&&m.text==='中文'));
    await p.locator('#assistant-tool-close').click();
    await send('采集 com.example.app 的日志，只显示 Error 级别，分析崩溃原因');
    await action('second · second');
    await action('打开');
    await action('发送分析');
    await p.waitForFunction(()=>assistantState.chats.some(c=>c.messages.some(m=>m.role==='user'&&m.attachments?.length)));
    await p.waitForFunction(()=>!assistantRequestStates.size);
    assert.ok(prompts.some(text=>text.includes('Android 日志分析')));
    assert.deepEqual(errors,[]);
  }catch(e){
    t.diagnostic(JSON.stringify(sent).slice(-600));
    t.diagnostic(await p.locator('#assistant-status').innerText());
    t.diagnostic((await p.locator('#site-dialog-message').textContent()).slice(-350));
    throw e;
  }finally{await browser.close();}
});
