'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { appPaths, ensureAppDirectories, temporaryEnvironment } = require('../src/app-paths');
const { ConfigStore } = require('../src/config-store');
const { WorkerConfigStore } = require('../src/worker-config-store');
const { ExecutionStore } = require('../src/execution-store');
const { AssistantAttachmentStore } = require('../src/assistant-attachments');
const { DingTalkMediaStore } = require('../src/dingtalk-media');
const { LocalDirectoryService } = require('../src/local-directories');
const { createClaudeEnvironment } = require('../src/agent-runner');
const { playwrightServerConfig, browserCache, browserStatus } = require('../src/playwright-mcp');
const { installRuntimeLogs } = require('../src/runtime-logs');
const { createApp } = require('./helpers/create-app');

function fixture(t, close = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-paths-'));
  t.after(async () => { await close(); fs.rmSync(root, { recursive: true, force: true }); }); return root;
}

test('Windows, macOS and Linux keep the existing user root with one consistent internal layout', () => {
  for (const [platform, home, root] of [
    ['win32', 'C:\\Users\\测试用户', 'C:\\Users\\测试用户\\.local-agent-assistant'],
    ['darwin', '/Users/test user', '/Users/test user/.local-agent-assistant'],
    ['linux', '/home/test', '/home/test/.local-agent-assistant'],
  ]) {
    const paths = appPaths(undefined, { platform, home, env: {} }); const api = platform === 'win32' ? path.win32 : path.posix;
    assert.equal(paths.root, root);
    for (const name of ['config', 'data', 'runtime', 'cache', 'tmp', 'logs', 'backups']) assert.equal(paths[name], api.join(root, name));
    assert.equal(appPaths('~/custom', { platform, home, env: { LOCAL_AGENT_ASSISTANT_HOME: 'ignored' } }).root, api.join(home, 'custom'));
    assert.equal(appPaths(undefined, { platform, home, env: { LOCAL_AGENT_ASSISTANT_HOME: api.join(home, 'custom') } }).root, api.join(home, 'custom'));
  }
});

test('configuration, database and managed files stay under their planned folders without reading the former layout', t => {
  let database;
  const root = fixture(t, () => database?.close()); const paths = ensureAppDirectories(root);
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ clientId: 'old-id', clientSecret: 'old-secret' }));
  const config = new ConfigStore(root); assert.equal(config.read().clientId, '');
  config.write({ clientId: 'new-id', clientSecret: 'test' });
  const worker = new WorkerConfigStore(root); worker.write({ name: 'test' });
  database = new ExecutionStore(root);
  const attachments = new AssistantAttachmentStore(root); const media = new DingTalkMediaStore(root); const directories = new LocalDirectoryService(root);
  assert.equal(config.file, path.join(paths.config, 'config.json')); assert.equal(worker.file, path.join(paths.config, 'worker.json'));
  assert.equal(database.file, path.join(paths.data, 'execution.sqlite')); assert.equal(directories.file, path.join(paths.config, 'local-directories.json'));
  assert.equal(attachments.directory, path.join(paths.data, 'assistant-attachments')); assert.equal(media.directory, path.join(paths.data, 'message-media'));
  assert.ok(fs.readFileSync(path.join(root, 'config.json'), 'utf8').includes('old-id'));
});

test('child tools share the app temporary and cache folders while preserving external user credentials', t => {
  const root = fixture(t); const env = temporaryEnvironment(root, { HOME: 'original-home', CODEX_HOME: 'original-codex' });
  const paths = appPaths(root); assert.equal(env.TMPDIR, paths.tmp); assert.equal(env.TMP, paths.tmp); assert.equal(env.TEMP, paths.tmp);
  assert.equal(env.HOME, 'original-home'); assert.equal(env.CODEX_HOME, 'original-codex'); assert.equal(env.npm_config_cache, path.join(paths.cache, 'npm'));
  const config = playwrightServerConfig({ directory: root });
  assert.equal(config.env.PLAYWRIGHT_BROWSERS_PATH, browserCache(root)); assert.equal(config.env.TMPDIR, paths.tmp);
  assert.ok(config.args.includes(path.join(paths.data, 'browser-output')));
  const mcpPackage = path.dirname(require.resolve('@playwright/mcp/package.json'));
  const playwrightRoot = path.dirname(require.resolve('playwright/package.json', { paths: [mcpPackage] }));
  const registered = require(playwrightRoot).chromium.executablePath();
  const coreRoot = path.dirname(require.resolve('playwright-core/package.json', { paths: [playwrightRoot] }));
  const { registryDirectory } = require(path.join(coreRoot, 'lib', 'server', 'registry', 'index.js'));
  const cachedExecutable = path.join(browserCache(root), path.relative(registryDirectory, registered));
  fs.mkdirSync(path.dirname(cachedExecutable), { recursive: true }); fs.writeFileSync(cachedExecutable, 'fixture');
  assert.equal(browserStatus({ directory: root }).executablePath, cachedExecutable);
  const source = path.join(root, 'external-claude'); fs.mkdirSync(source); fs.writeFileSync(path.join(source, '.credentials.json'), 'user-auth'); fs.writeFileSync(source + '.json', '{}');
  const isolated = path.join(paths.runtime, 'claude'); const claudeEnv = createClaudeEnvironment(isolated, { CLAUDE_CONFIG_DIR: source });
  assert.equal(claudeEnv.CLAUDE_CONFIG_DIR, isolated); assert.equal(fs.readFileSync(path.join(isolated, '.credentials.json'), 'utf8'), 'user-auth');
  assert.equal(fs.readFileSync(isolated + '.json', 'utf8'), '{}'); assert.equal(fs.readFileSync(path.join(source, '.credentials.json'), 'utf8'), 'user-auth');
});

test('service logs are bounded, rotate inside logs and preserve console output', t => {
  const root = fixture(t); const paths = ensureAppDirectories(root); const file = path.join(paths.logs, 'worker.log');
  fs.writeFileSync(file, Buffer.alloc(5 * 1024 * 1024 + 1, 'x'));
  const old = console.info; let echoed = ''; console.info = (...args) => { echoed = args.join(' '); };
  const restore = installRuntimeLogs(root, 'worker');
  try { console.info('started token=SECRET'); } finally { restore(); console.info = old; }
  assert.equal(echoed, 'started token=SECRET'); assert.ok(fs.existsSync(file + '.1')); const content = fs.readFileSync(file, 'utf8');
  assert.match(content, /started/); assert.ok(!content.includes('SECRET'));
});

test('storage directory is visible through the service and --data-dir is advertised', async t => {
  let app;
  const root = fixture(t, async () => { if (!app) return; app.terminal.close(); app.workerBroker?.close(); await app.workerClient?.stop(); app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve)); app.automation.close(); });
  app = createApp({ store: new ConfigStore(root), listener: { client: null } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const result = await (await fetch(`http://127.0.0.1:${app.server.address().port}/api/storage-paths`)).json(); assert.deepEqual(result.paths, appPaths(root));
  const help = require('node:child_process').execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), '--help'], { encoding: 'utf8' });
  assert.match(help, /--data-dir ROOT/); assert.match(help, /config, data, runtime, cache, tmp, logs, backups/);
});
