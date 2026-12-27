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
      if (opts.systemPrompt?.includes('只读开发计划助手')) {
        return {
          output: JSON.stringify({
            title: '开发测试',
            steps: [{ title: '编码' }, { title: '验证', verifyName: '检查' }],
          }),
        };
      }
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
    fs.rmSync(dir, { recursive: true, force: true });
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
      await p.locator('#assistant-all-tools').getByText('需求看板', { exact: true }).click();
      const issues = p.frameLocator('iframe[data-tool=issues]');
      await issues.getByText('＋ 新建需求').click();
      await issues.getByPlaceholder('需求标题').fill('登录功能');
      await issues.getByText('保存需求').click();
      await issues.getByText('登录功能').waitFor();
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
      await p.evaluate((id) => activateAssistantChat(assistantState.chats.find((c) => c.id === id)), id);
      await issues.getByText('登录功能').waitFor();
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
      assert.notEqual(await p.evaluate(() => activeAssistantChat().id), id);
      if (process.env.WB_SCREENSHOT) await p.screenshot({ path: path.join(os.tmpdir(), 'wb-issue-preview.png') });
      await board.getByText('验收通过', { exact: true }).click();
      await p.locator('#site-dialog-actions').getByText('确认', { exact: true }).click();
      await board.getByText(/已验收 · 2\/2/).waitFor();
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
