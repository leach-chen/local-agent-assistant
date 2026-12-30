'use strict';

const { createApp } = require('./server');
const { shutdownAgentProcesses } = require('./agent-runner');
const { browserMcpManager } = require('./browser-mcp-service');
const { warmSystemWindows, closeSystemWindows } = require('./windows-native-helper');
const { ConfigStore } = require('./config-store');
const { installRuntimeLogs } = require('./runtime-logs');

async function start({ mode = 'worker', host = mode === 'central' ? '0.0.0.0' : '127.0.0.1', port = mode === 'central' ? 3218 : 3210, store, workerConfig } = {}) {
  store ||= new ConfigStore(undefined, { profile: mode === 'central' ? 'central' : 'client' });
  const restoreConsole = installRuntimeLogs(store.directory, mode);
  const app = createApp({ mode, ...(store ? { store } : {}), ...(workerConfig ? { workerConfig } : {}) });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(port, host, resolve);
  });

  const address = app.server.address();
  const displayHost = address.address.includes(':') ? `[${address.address}]` : address.address;
  console.info(`沉浸式AI工作台已启动：http://${displayHost}:${address.port}`);
  console.info(`项目数据目录：${store.directory}`);
  void warmSystemWindows().catch((error) => console.warn(`[本机窗口] ${error.message}`));
  if (mode === 'worker') {
    if (app.connectionMode === 'central' && app.workerClient) {
      console.info(`Worker ${workerConfig?.name || app.workerClient.config.name} is assigned to staff ID ${workerConfig?.staffId || app.workerClient.config.staffId}.`);
      void app.workerClient.start();
    } else if (app.connectionMode === 'direct'
      && (app.workerConfig?.directAccessMode === 'all' || app.workerConfig?.directStaffId)
      && app.store.read().clientId
      && app.store.read().clientSecret) {
      console.info('Saved DingTalk credentials found; connecting directly to DingTalk Stream.');
    } else {
      console.info(app.connectionMode === 'direct'
        ? 'Configure Client ID, Client Secret, and a message response scope in the worker web console.'
        : 'Configure the central service URL and staff ID in the worker web console.');
    }
  } else {
    console.info('Configure the DingTalk Client ID and Client Secret in the web console.');
  }

  const savedCredentials = mode === 'worker' && app.connectionMode !== 'direct' ? null : app.store.read();
  const directWorkerReady = mode !== 'worker'
    || app.connectionMode !== 'direct'
    || app.workerConfig?.directAccessMode === 'all'
    || Boolean(app.workerConfig?.directStaffId);
  if (savedCredentials?.clientId && savedCredentials?.clientSecret && directWorkerReady) {
    void app.stream.start(savedCredentials).catch((error) => {
      console.error(`Unable to connect to DingTalk Stream: ${error.message}`);
    });
    console.info('Saved DingTalk credentials found; connecting Stream listener.');
  }

  const shutdown = async () => {
    app.taskCenter.close();
    app.robotDevelopment?.close();
    closeSystemWindows();
    await shutdownAgentProcesses();
    await browserMcpManager.close();
    app.terminal.close();
    app.androidMirroringStream.close();
    app.androidLogcat.close();
    await app.workerClient?.stop();
    app.workerBroker?.close();
    await app.stream.stop();
    app.automation.close();
    await new Promise((resolve) => app.server.close(resolve));
    restoreConsole();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return app;
}

module.exports = { start };
