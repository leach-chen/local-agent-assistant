'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { agentSearchDirectories, findAgentCommand } = require('../src/agent-discovery');
const { listAgents, defaultAvailableAgent } = require('../src/agent-runner');
const { createApp } = require('./helpers/create-app');
const { ConfigStore } = require('../src/config-store');

function virtualFiles(paths, insensitive = false) {
  const normalize = value => insensitive ? value.toLowerCase() : value;
  const files = new Set(paths.map(normalize));
  return { files,
    readFileSync(file) { if (!files.has(normalize(file))) throw new Error('missing'); return 'SET "_prog=node"\n"%_prog%" "%dp0%\\node_modules\\codex\\bin.js" %*\n'; },
    statSync(file) { if (!files.has(normalize(file))) throw new Error('missing'); return { isFile: () => true }; }, accessSync(file) { if (!files.has(normalize(file))) throw new Error('missing'); } };
}

test('default available agent prefers an installed tool', () => {
  const fsImpl = virtualFiles(['/usr/local/bin/codex']);
  const options = { env: { PATH: '/usr/local/bin' }, platform: 'darwin', home: '/Users/dev', executable: '/usr/local/bin/node', fsImpl };
  assert.equal(defaultAvailableAgent(options), 'codex');
  fsImpl.files.clear();
  assert.equal(defaultAvailableAgent(options), '');
});

test('Windows detection prefers PATH and falls back to npm and native CLI directories without executing commands', () => {
  const env = { PATH: '"C:\\Tools";C:\\Tools', PATHEXT: '.EXE;.CMD;.BAT', APPDATA: 'C:\\Users\\Dev\\AppData\\Roaming' };
  const fsImpl = virtualFiles(['C:\\Tools\\codex.exe', 'C:\\Users\\Dev\\AppData\\Roaming\\npm\\codex.cmd', 'C:\\Users\\Dev\\AppData\\Roaming\\npm\\node_modules\\codex\\bin.js', 'C:\\Users\\Dev\\.local\\bin\\claude.exe'], true);
  const options = { env, platform: 'win32', home: 'C:\\Users\\Dev', executable: 'C:\\Node\\node.exe', fsImpl };
  assert.equal(findAgentCommand('codex', options), 'C:\\Tools\\codex.EXE');
  fsImpl.files.delete('c:\\tools\\codex.exe');
  assert.equal(findAgentCommand('codex', options), 'C:\\Users\\Dev\\AppData\\Roaming\\npm\\codex.CMD');
  assert.equal(findAgentCommand('claude', options), 'C:\\Users\\Dev\\.local\\bin\\claude.EXE');
  assert.equal(findAgentCommand('tddc', options), '');
  assert.equal(agentSearchDirectories(options).filter(directory => directory.toLowerCase() === 'c:\\tools').length, 1);
});

test('macOS GUI services find Homebrew and user-installed tools even when their PATH is minimal', () => {
  const fsImpl = virtualFiles(['/opt/homebrew/bin/opencode', '/Users/dev/.local/bin/claude']);
  const options = { env: { PATH: '/usr/bin:/bin' }, platform: 'darwin', home: '/Users/dev', executable: '/Applications/App/node', fsImpl };
  let agents = listAgents(options);
  assert.deepEqual(agents.filter(agent => agent.available).map(agent => agent.id), ['claude', 'opencode']);
  assert.equal(agents.find(agent => agent.id === 'opencode').commandPath, '/opt/homebrew/bin/opencode');
  fsImpl.files.add('/Users/dev/.opencode/bin/codex');
  agents = listAgents(options); assert.equal(agents.find(agent => agent.id === 'codex').available, true, 'a rescan reflects newly installed files');
});

test('Windows Store Codex is discovered from registered installations when the service PATH is stale', () => {
  const key = 'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
  const packages = ['OpenAI.Codex_26.9.1.0_x64__test', 'OpenAI.Codex_26.12.1.0_x64__test', 'OpenAI.CodexPrimaryRuntime.v26_test'];
  const roots = packages.map(name => `C:\\Program Files\\WindowsApps\\${name}`);
  const fsImpl = virtualFiles(roots.slice(0, 2).map(root => `${root}\\app\\resources\\codex.exe`), true);
  const queries = [];
  const options = { env: { PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' }, platform: 'win32', home: 'C:\\Users\\Dev', executable: 'C:\\Node\\node.exe', fsImpl,
    execFileSyncImpl(command, args, settings) {
      queries.push(args); assert.equal(command, 'C:\\Windows\\System32\\reg.exe'); assert.equal(settings.windowsHide, true);
      if (args.includes('/k')) return packages.map(name => `${key}\\${name}`).join('\r\n');
      const index = packages.findIndex(name => args[1].endsWith(name));
      return `    PackageRootFolder    REG_SZ    ${roots[index]}\r\n`;
    } };
  assert.equal(findAgentCommand('codex', options), `${roots[1]}\\app\\resources\\codex.EXE`);
  assert.equal(queries.length, 3, 'runtime packages are excluded');
  const preferred = 'C:\\Windows\\System32\\codex.exe'; fsImpl.files.add(preferred.toLowerCase()); queries.length = 0;
  assert.equal(findAgentCommand('codex', options), preferred.replace(/\.exe$/, '.EXE'));
  assert.equal(queries.length, 0, 'a PATH installation takes precedence');
  fsImpl.files.clear();
  assert.equal(findAgentCommand('codex', options), '', 'a stale registration is not reported as an executable');
  assert.equal(findAgentCommand('codex', { ...options, execFileSyncImpl() { throw new Error('registry unavailable'); } }), '');
});

test('macOS detects the CLI bundled with Codex desktop when no standalone CLI is installed', () => {
  const fsImpl = virtualFiles(['/Applications/Codex.app/Contents/Resources/codex']);
  const options = { env: { PATH: '/usr/bin:/bin' }, platform: 'darwin', home: '/Users/dev', executable: '/usr/local/bin/node', fsImpl };
  assert.equal(findAgentCommand('codex', options), '/Applications/Codex.app/Contents/Resources/codex');
  fsImpl.files.clear(); fsImpl.files.add('/Users/dev/Applications/Codex.app/Contents/Resources/codex');
  assert.equal(findAgentCommand('codex', options), '/Users/dev/Applications/Codex.app/Contents/Resources/codex');
});

const executable = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(file => fs.existsSync(file));
test('agent picker lists detected tools, preserves draft settings on rescan and selects an available fallback', { skip: !executable, timeout: 60000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-detection-ui-'));
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} }, agentRunner: async () => ({ output: 'ok' }) });
  app.automation.saveSettings({ agent: 'codex' });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve)); const base = `http://127.0.0.1:${app.server.address().port}`;
  const detected = await (await fetch(base + '/api/automation/agents')).json();
  assert.equal(detected.agents.length, 4); assert.ok(Date.parse(detected.detectedAt));
  assert.ok(detected.agents.every(agent => typeof agent.available === 'boolean' && typeof agent.commandPath === 'string'));
  const { chromium } = require('playwright-core'); const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => { await browser.close(); app.terminal.close(); app.workerBroker?.close(); await app.workerClient?.stop(); app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const page = await browser.newPage({ viewport: { width: 1450, height: 1000 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
  let agents = [{ id: 'codex', label: 'Codex', available: true, commandPath: '/test/codex' }, { id: 'claude', label: 'Claude Code', available: false, commandPath: '' }, { id: 'tddc', label: 'TDDC', available: false, commandPath: '' }];
  await page.route('**/api/automation', async route => { const response = await route.fetch(); const body = await response.json(); await route.fulfill({ response, json: { ...body, agents } }); });
  await page.route('**/api/automation/agents', route => route.fulfill({ json: { agents, detectedAt: new Date().toISOString() } }));
  await page.goto(base + '/#agent-settings'); const select = page.locator('#agent-select');
  await page.waitForFunction(() => document.querySelector('#agent-select').value === 'codex');
  await page.waitForFunction(() => document.querySelector('.app-shell').classList.contains('agent-configured'));
  assert.equal(await select.locator('option').count(), 1);
  await page.locator('#agent-model-select').selectOption('__custom__'); await page.locator('#agent-model-custom').fill('draft-model');
  agents = agents.map(agent => agent.id === 'claude' ? { ...agent, available: true, commandPath: '/test/claude' } : agent);
  await page.locator('#detect-agents').click(); await page.waitForFunction(() => document.querySelector('#agent-select').options.length === 2);
  assert.equal(await select.inputValue(), 'codex'); assert.equal(await page.locator('#agent-model-custom').inputValue(), 'draft-model'); assert.equal(await page.locator('#save-agent-config').isEnabled(), true);
  agents = agents.map(agent => agent.id === 'codex' ? { ...agent, available: false, commandPath: '' } : agent);
  await page.locator('#detect-agents').click(); await page.waitForFunction(() => document.querySelector('#agent-select').value === 'claude');
  assert.equal(await select.locator('option[value="codex"]').count(), 0);
  assert.match(await page.locator('#agent-availability').textContent(), /支持的工具类型：Codex、Claude Code、OpenCode、TDDC/);
  assert.match(await page.locator('#agent-availability').textContent(), /当前配置的Codex未检测到/);
  assert.equal(await select.locator('option[value="tddc"]').count(), 0);
  assert.equal(app.automation.getSettings().model, '', 'detection does not save or replace draft configuration');
  assert.deepEqual(errors, []);
});
