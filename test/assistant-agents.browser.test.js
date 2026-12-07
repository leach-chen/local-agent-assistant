'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const executable = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(fs.existsSync);

test('assistant roles are managed separately, selected in chat and run as an ordered orchestration', { skip: !executable, timeout: 60000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-agents-ui-'));
  const projectDirectory = path.join(directory, 'project'); fs.mkdirSync(projectDirectory);
  const calls = [];
  const app = createApp({ store: new ConfigStore(path.join(directory, 'state')),
    listener: { client: null, async start() {}, async stop() {} },
    agentRunner: async options => {
      calls.push(options);
      if (options.prompt.includes('协作调度协议')) {
        const team = app.automation.listAssistantAgents().find(item => item.name === '自主协作流程');
        const turn = Number(options.prompt.match(/成员调用次数：(\d+)/)?.[1] || 0);
        const decision = turn === 0 ? { action: 'delegate', agentId: team.members[0], task: '实现开发', reason: '先实现需求' }
          : turn === 1 ? { action: 'delegate', agentId: team.members[1], task: '测试验证', reason: '验证实现' }
            : turn === 2 ? { action: 'delegate', agentId: team.members[0], task: '按测试反馈修复', reason: '测试需要返工' }
              : { action: 'complete', summary: '协作处理完成' };
        return { output: JSON.stringify(decision), sessionId: '' };
      }
      const output = `交付 ${calls.length}`; options.onOutput?.(output); return { output, sessionId: '' };
    },
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => {
    await browser.close(); app.terminal.close(); await app.workerClient?.stop();
    app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve)); app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  let fullAutomationLoads = 0;
  let targetListLoads = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/automation') fullAutomationLoads += 1; });
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/assistant/targets') targetListLoads += 1; });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  await page.route(url => new URL(url).pathname === '/api/assistant/agents', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch(); const payload = await response.json();
    payload.resources.engines = ['codex', 'opencode'];
    return route.fulfill({ response, json: payload });
  });
  await page.route(url => new URL(url).pathname === '/api/automation/models', route => route.fulfill({ json: { models: ['openai/gpt-4.1-mini'] } }));
  await page.route(url => new URL(url).pathname === '/api/assistant/agents/draft', async route => {
    const { kind } = route.request().postDataJSON();
    return route.fulfill({ json: { draft: ['instructions', 'orchestration-instructions'].includes(kind)
      ? { instructions: '先检查需求，再实现并验证。' }
      : { name: 'AI 生成角色', description: '处理用户描述的开发任务', instructions: '先梳理需求，再修改代码并运行相关验证。' } } });
  });
  await page.goto(`${base}/#assistant-agents`);
  assert.equal(fullAutomationLoads, 0, 'assistant pages avoid loading the full automation configuration');
  assert.equal(await page.locator('.assistant-agent-description-field > span').textContent(), '简介');
  assert.match(await page.locator('#assistant-agent-description').getAttribute('placeholder'), /不影响执行行为/);
  assert.match(await page.locator('#assistant-role-instructions').getAttribute('placeholder'), /流程、规则、边界和交付要求/);
  const createEntryLayout = await page.locator('#assistant-agent-add').evaluate(button => ({
    text: button.textContent.trim(),
    buttonTop: button.getBoundingClientRect().top,
    searchBottom: document.querySelector('#assistant-agent-search').getBoundingClientRect().bottom,
  }));
  assert.equal(createEntryLayout.text, '＋新建智能体');
  assert.ok(createEntryLayout.buttonTop >= createEntryLayout.searchBottom);
  await page.locator('#assistant-agent-group-manage').click();
  await page.locator('#assistant-agent-group-name').fill('研发');
  await page.locator('#assistant-agent-group-submit').click();
  await page.locator('#assistant-agent-group-list .markdown-category-row').filter({ hasText: '研发' }).waitFor();
  const agentGroup = app.automation.listAssistantAgentGroups().find(group => group.name === '研发');
  assert.ok(agentGroup);
  await page.locator('#assistant-agent-group-close').click();
  await page.locator('#assistant-agent-group-filter').selectOption(agentGroup.id);
  assert.equal(await page.locator('#assistant-agent-templates').count(), 0);
  assert.match(await page.locator('#assistant-agent-detail').textContent(), /从空白配置开始/);
  await page.locator('#assistant-agent-add').click();
  assert.equal(await page.locator('#assistant-agent-name').inputValue(), '');
  assert.equal(await page.locator('#assistant-agent-model-field').isHidden(), true);
  assert.deepEqual(await page.locator('#assistant-role-engine option').evaluateAll(options => options.map(option => option.value)), ['inherit', 'codex', 'opencode']);
  await page.locator('#assistant-role-engine').selectOption('opencode');
  await page.waitForFunction(() => [...document.querySelector('#assistant-role-model-select').options].some(option => option.value === 'openai/gpt-4.1-mini'));
  assert.equal(await page.locator('#assistant-agent-model-field').isHidden(), false);
  await page.locator('#assistant-role-model-select').selectOption('__custom__');
  await page.locator('#assistant-role-model-custom').fill('custom-model-id');
  assert.equal(await page.locator('#assistant-agent-model-custom-field').isHidden(), false);
  await page.locator('#assistant-agent-ai-draft').click();
  assert.equal(await page.locator('#site-dialog-input').evaluate(input => input.tagName), 'TEXTAREA');
  assert.ok((await page.locator('#site-dialog-input').boundingBox()).height >= 159);
  await page.locator('#site-dialog-input').fill('创建一个负责开发需求的智能体');
  await page.locator('#site-dialog-actions .primary').click();
  await page.waitForFunction(() => document.querySelector('#assistant-agent-name').value === 'AI 生成角色');
  assert.equal(await page.locator('#assistant-agent-name').inputValue(), 'AI 生成角色');
  await page.locator('#assistant-agent-ai-instructions').click();
  assert.equal(await page.locator('#site-dialog-input').evaluate(input => input.tagName), 'TEXTAREA');
  await page.locator('#site-dialog-input').fill('重视测试验证');
  await page.locator('#site-dialog-actions .primary').click();
  await page.waitForFunction(() => document.querySelector('#assistant-role-instructions').value === '先检查需求，再实现并验证。');
  assert.equal(await page.locator('#assistant-role-instructions').inputValue(), '先检查需求，再实现并验证。');
  await page.locator('#assistant-agent-name').fill('功能开发');
  await page.locator('#assistant-agent-description').fill('**简介：** 需求开发');
  await page.locator('#assistant-agent-group').selectOption(agentGroup.id);
  await page.locator('#assistant-role-instructions').fill('## 实现要求\n\n- **修改** 需求代码\n- 运行 `node --test`');
  await page.locator('#assistant-agent-form button[type="submit"]').click();
  await page.locator('#assistant-agent-dialog').waitFor({ state: 'hidden' });
  const developer = app.automation.listAssistantAgents().find(item => item.name === '功能开发');
  assert.ok(developer); assert.equal(developer.kind, 'agent');
  assert.equal(developer.engine, 'opencode'); assert.equal(developer.model, 'custom-model-id');
  assert.equal(developer.groupId, agentGroup.id);
  assert.equal(await page.locator('#assistant-agent-knowledge-mode').count(), 0);
  assert.equal(await page.locator('.assistant-agent-summary strong').textContent(), '简介：');
  assert.equal(await page.locator('.assistant-agent-instructions-preview h2').textContent(), '实现要求');
  assert.equal(await page.locator('.assistant-agent-instructions-preview li').count(), 2);
  assert.equal(await page.locator('.assistant-agent-instructions-preview code').textContent(), 'node --test');
  assert.equal(await page.locator('.assistant-agent-resource-group').count(), 2);
  assert.equal(await page.locator('.assistant-agent-resource-group').filter({ hasText: '本地知识库' }).count(), 0);
  await page.locator('#assistant-agent-group-manage').click();
  const groupRow = page.locator('#assistant-agent-group-list .markdown-category-row').filter({ hasText: '研发' });
  await groupRow.getByRole('button', { name: '重命名' }).click();
  await page.locator('#assistant-agent-group-name').fill('研发团队');
  await page.locator('#assistant-agent-group-submit').click();
  await page.locator('#assistant-agent-group-list .markdown-category-row').filter({ hasText: '研发团队' }).waitFor();
  assert.equal(app.automation.listAssistantAgentGroups().find(group => group.id === agentGroup.id).name, '研发团队');
  await page.locator('#assistant-agent-group-close').click();
  await page.locator('#assistant-agent-group-filter').selectOption(agentGroup.id);
  await page.locator('#assistant-agent-group-manage').click();
  assert.equal(await page.locator('#assistant-agent-group-list .markdown-category-row button.markdown-category-remove').isDisabled(), true);
  await page.locator('#assistant-agent-group-close').click();
  const developerRow = page.locator('.assistant-agent-list-row').filter({ hasText: '功能开发' });
  const visualLayout = await developerRow.evaluate(row => {
    const rowBox = row.getBoundingClientRect();
    const moreBox = row.querySelector('.assistant-agent-more summary').getBoundingClientRect();
    const workspace = document.querySelector('.assistant-agents-workspace');
    const detail = document.querySelector('#assistant-agent-detail');
    return {
      selected: row.classList.contains('selected'),
      rowBackground: getComputedStyle(row).backgroundColor,
      moreWithinRow: moreBox.left >= rowBox.left && moreBox.right <= rowBox.right,
      detailBackground: getComputedStyle(detail).backgroundColor,
      workspaceBackground: getComputedStyle(workspace).backgroundColor,
      sectionHeadingBackground: getComputedStyle(detail.querySelector('.assistant-agent-info-section h3')).backgroundColor,
    };
  });
  assert.equal(visualLayout.selected, true);
  assert.notEqual(visualLayout.rowBackground, 'rgba(0, 0, 0, 0)');
  assert.equal(visualLayout.moreWithinRow, true);
  assert.equal(visualLayout.detailBackground, visualLayout.workspaceBackground);
  assert.notEqual(visualLayout.sectionHeadingBackground, 'rgba(0, 0, 0, 0)');
  await developerRow.locator('.assistant-agent-more summary').click();
  await developerRow.getByRole('menuitem', { name: '编辑' }).click();
  await page.locator('#assistant-agent-dialog').waitFor({ state: 'visible' });
  await page.locator('#assistant-agent-cancel').click();
  await page.locator('#assistant-agent-dialog').waitFor({ state: 'hidden' });
  await developerRow.locator('.assistant-agent-more summary').click();
  await developerRow.getByRole('menuitem', { name: '停用' }).click();
  await page.locator('#assistant-agent-notice').filter({ hasText: '功能开发已停用' }).waitFor();
  await developerRow.locator('.assistant-agent-more summary').click();
  await developerRow.getByRole('menuitem', { name: '启用' }).click();
  await page.locator('#assistant-agent-notice').filter({ hasText: '功能开发已启用' }).waitFor();
  await page.locator('[data-assistant-agent-kind="orchestration"]').click();
  assert.equal(await page.locator('#assistant-agent-add').textContent(), '＋新建协作编排');
  await page.locator('#assistant-agent-add').click();
  assert.equal(await page.locator('#assistant-agent-kind').inputValue(), 'orchestration');
  await page.locator('#assistant-agent-name').fill('开发后审查');
  await page.locator('#assistant-agent-description').fill('先实现需求，再做代码审查');
  await page.locator('#assistant-orchestration-add-step').click();
  const first = page.locator('.assistant-agent-step').first();
  await first.locator('select').selectOption(developer.id); await first.locator('textarea').fill('实现用户要求的改动');
  await page.locator('#assistant-orchestration-add-step').click();
  const second = page.locator('.assistant-agent-step').nth(1);
  await second.locator('select').selectOption(developer.id); await second.locator('textarea').fill('复核上一步改动并报告问题');
  await page.locator('#assistant-agent-form button[type="submit"]').click();
  await page.locator('#assistant-agent-dialog').waitFor({ state: 'hidden' });
  const orchestration = app.automation.listAssistantAgents().find(item => item.name === '开发后审查');
  assert.equal(orchestration.steps.length, 2);
  assert.match(await page.locator('#assistant-agent-detail').textContent(), /开始.*完成/s);
  const fixedFlowLayout = await page.locator('.assistant-agent-flow').evaluate(flow => ({ width: flow.getBoundingClientRect().width, nodes: flow.querySelectorAll('.assistant-agent-flow-node').length, connectors: flow.querySelectorAll('.assistant-agent-flow-connector').length }));
  assert.ok(fixedFlowLayout.width < 650); assert.equal(fixedFlowLayout.nodes, 2); assert.equal(fixedFlowLayout.connectors, 3);
  const projectResponse = await fetch(`${base}/api/assistant/projects`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '角色项目', directory: projectDirectory }) });
  assert.equal(projectResponse.status, 200);
  const createdProject = (await projectResponse.json()).project;
  await page.goto(`${base}/#assistant`);
  await page.waitForFunction(id => [...document.querySelector('#assistant-target-select').options].some(option => option.value === id), developer.id);
  assert.ok(await page.locator('#assistant-target-select option').evaluateAll((options, id) => options.some(option => option.value === id), developer.id));
  await page.locator('#assistant-project-select').selectOption(createdProject.id);
  assert.equal(await page.locator('#assistant-target-select').locator('option').first().textContent(), '通用助手');
  assert.ok(await page.locator('#assistant-target-select option').evaluateAll((options, id) => options.some(option => option.value === id), orchestration.id));
  await page.locator('#assistant-target-select').selectOption(orchestration.id);
  await page.locator('#assistant-input').fill('增加订单状态筛选'); await page.locator('#assistant-send').click();
  await page.waitForFunction(() => document.querySelector('#assistant-messages').textContent.includes('交付 1') && document.querySelector('#assistant-messages').textContent.includes('交付 2'));
  assert.equal(calls.length, 2);
  assert.match(calls[1].prompt, /交付 1/);
  assert.match(calls[1].prompt, /复核上一步改动/);
  await page.waitForFunction(() => !document.querySelector('#assistant-target-select').disabled);
  assert.equal(await page.locator('#assistant-target-select').isEnabled(), true);
  await page.evaluate(() => {
    window.__assistantConfirmations = [];
    window.__assistantConfirmResults = [false, true];
    window.siteDialog.confirm = async message => {
      window.__assistantConfirmations.push(message);
      await new Promise(resolve => setTimeout(resolve, 20));
      return window.__assistantConfirmResults.shift();
    };
  });
  await page.locator('#assistant-target-select').selectOption(developer.id);
  await page.waitForFunction(() => window.__assistantConfirmations.length === 1 && window.__assistantConfirmResults.length === 1);
  await page.waitForFunction(id => document.querySelector('#assistant-target-select').value === id, orchestration.id);
  assert.match(await page.evaluate(() => window.__assistantConfirmations[0]), /不会继承之前角色的内部执行会话/);
  await page.locator('#assistant-target-select').selectOption(developer.id);
  await page.waitForFunction(() => window.__assistantConfirmations.length === 2 && window.__assistantConfirmResults.length === 0);
  await page.waitForFunction(id => document.querySelector('#assistant-target-select').value === id, developer.id);
  assert.equal(await page.locator('#assistant-target-select').isEnabled(), true);
  const selectedConversation = page.locator('.assistant-conversation-row.active').first();
  const selectedConversationColors = await selectedConversation.evaluate(row => ({
    row: getComputedStyle(row).backgroundColor,
    item: getComputedStyle(row.querySelector('.assistant-conversation-open')).backgroundColor,
  }));
  assert.notEqual(selectedConversationColors.row, 'rgba(0, 0, 0, 0)');
  assert.equal(selectedConversationColors.item, 'rgba(0, 0, 0, 0)');
  assert.ok(await page.locator('.assistant-project-group-header.active').count());
  await page.goto(`${base}/#automation`);
  await page.locator('#automation-tab-workflows').click();
  await page.locator('#new-workflow').click();
  await page.locator('#workflow-name').fill('调用开发审查');
  const workflowStep = page.locator('.workflow-step').first();
  await workflowStep.locator('.workflow-step-type').selectOption('assistant');
  await page.waitForFunction(() => [...document.querySelector('.workflow-step-assistant-target').options].some(option => option.value));
  await workflowStep.locator('.workflow-step-assistant-target').selectOption(orchestration.id);
  await workflowStep.locator('.workflow-step-prompt').fill('为这次需求执行开发和审查');
  await page.locator('#workflow-form button[type="submit"]').click();
  await page.locator('#workflow-dialog').waitFor({ state: 'hidden' });
  const savedWorkflow = app.automation.list('workflows').find(item => item.name === '调用开发审查');
  assert.equal(savedWorkflow.steps[0].assistantTarget, orchestration.id);
  assert.equal(savedWorkflow.steps[0].prompt, '为这次需求执行开发和审查');
  await page.locator('.workflow-row').filter({ hasText: '调用开发审查' }).locator('button[title="编辑 调用开发审查"]').click();
  await page.locator('.workflow-step-prompt').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.workflow-step-prompt').inputValue(), '为这次需求执行开发和审查');
  await page.locator('.workflow-step-prompt').fill('按本次需求完成实现并审查');
  await page.locator('#workflow-form button[type="submit"]').click();
  await page.locator('#workflow-dialog').waitFor({ state: 'hidden' });
  assert.equal(app.automation.list('workflows').find(item => item.id === savedWorkflow.id).steps[0].prompt, '按本次需求完成实现并审查');
  assert.match(await page.locator('.workflow-row').filter({ hasText: '调用开发审查' }).textContent(), /协作编排：开发后审查/);

  const testerResponse = await fetch(`${base}/api/assistant/agents`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '功能测试', description: '验证需求和修复结果', kind: 'agent', engine: 'inherit', instructions: '运行相关测试并报告结果。', toolIds: null, skillIds: [] }) });
  assert.equal(testerResponse.status, 200); const tester = (await testerResponse.json()).agent;
  await page.goto(`${base}/#assistant-agents`);
  await page.locator('[data-assistant-agent-kind="orchestration"]').click();
  await page.locator('#assistant-agent-add').click();
  await page.waitForFunction(() => document.querySelectorAll('#assistant-team-members input').length >= 2);
  await page.locator('#assistant-agent-name').fill('自主协作流程');
  await page.locator('#assistant-agent-description').fill('按需求进展安排成员并处理返工');
  await page.locator('#assistant-orchestration-mode').selectOption('autonomous');
  await page.locator('#assistant-team-instructions').fill('完成开发并通过测试验证');
  await page.locator('#assistant-team-members input').evaluateAll((inputs, ids) => inputs.forEach(input => { input.checked = ids.includes(input.value); }), [developer.id, tester.id]);
  await page.locator('#assistant-team-ai-instructions').click();
  assert.equal(await page.locator('#site-dialog-title').textContent(), 'AI 生成协作目标与要求');
  assert.equal(await page.locator('#site-dialog-input').evaluate(input => input.tagName), 'TEXTAREA');
  await page.locator('#site-dialog-input').fill('先开发，再测试\n有问题时交回开发修复');
  const requirementsRequest = page.waitForRequest(request => request.url().endsWith('/api/assistant/agents/draft'));
  await page.locator('#site-dialog-actions .primary').click();
  const requirements = (await requirementsRequest).postDataJSON();
  assert.equal(requirements.kind, 'orchestration-instructions');
  assert.ok(requirements.prompt.includes(developer.name) && requirements.prompt.includes(tester.name));
  assert.match(requirements.prompt, /先开发，再测试\n有问题时交回开发修复/);
  await page.waitForFunction(() => document.querySelector('#assistant-team-instructions').value === '先检查需求，再实现并验证。');
  assert.equal(await page.locator('#assistant-agent-name').inputValue(), '自主协作流程');
  assert.equal(await page.locator('#assistant-team-members input:checked').count(), 2);
  await page.locator('#assistant-agent-form button[type="submit"]').click();
  await page.locator('#assistant-agent-dialog').waitFor({ state: 'hidden' });
  const autonomousTeam = app.automation.listAssistantAgents().find(item => item.name === '自主协作流程');
  assert.equal(autonomousTeam.mode, 'autonomous');
  assert.match(await page.locator('#assistant-agent-detail').textContent(), /协作协调者.*参与角色/s);
  fullAutomationLoads = 0;
  targetListLoads = 0;
  await page.goto(`${base}/#assistant`);
  await page.locator('#assistant-new-chat').click();
  await page.waitForFunction(id => [...document.querySelector('#assistant-target-select').options].some(option => option.value === id), autonomousTeam.id);
  assert.ok(targetListLoads > 0);
  assert.equal(fullAutomationLoads, 0, 'online assistant does not fetch the CLI-scanning automation endpoint');
  await page.locator('#assistant-target-select').selectOption(autonomousTeam.id);
  await page.locator('#assistant-input').fill('完成一个需要开发和测试的需求'); await page.locator('#assistant-send').click();
  await page.waitForFunction(() => document.querySelector('#assistant-messages').textContent.includes('协作处理完成'));
  const autonomousWorkerCalls = calls.filter(call => call.prompt.includes('协调者交办给你的本轮任务：'));
  assert.deepEqual(autonomousWorkerCalls.map(call => call.prompt.match(/协调者交办给你的本轮任务：\n([^\n]+)/)?.[1]), ['实现开发', '测试验证', '按测试反馈修复']);
  await page.goto(`${base}/#assistant-agents`);
  await page.locator('[data-assistant-agent-kind="orchestration"]').click();
  await page.locator('.assistant-agent-card').filter({ hasText: '自主协作流程' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileLayout = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth, detail: document.querySelector('#assistant-agent-detail').textContent }));
  assert.equal(mobileLayout.scrollWidth, mobileLayout.width);
  assert.match(mobileLayout.detail, /参与角色/);
  const removableResponse = await fetch(`${base}/api/assistant/agents`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '待删除配置', description: '菜单删除验证', kind: 'agent', engine: 'inherit', instructions: '测试删除操作。', toolIds: null, skillIds: [] }) });
  assert.equal(removableResponse.status, 200);
  await page.reload();
  const removableRow = page.locator('.assistant-agent-list-row').filter({ hasText: '待删除配置' });
  await removableRow.locator('.assistant-agent-more summary').click();
  await removableRow.getByRole('menuitem', { name: '删除' }).click();
  await removableRow.waitFor({ state: 'detached' });
  assert.ok(!app.automation.listAssistantAgents().some(agent => agent.name === '待删除配置'));
  assert.deepEqual(errors, []);
});
