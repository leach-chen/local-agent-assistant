'use strict';

const { createApp: createRuntimeApp } = require('../../src/server');

function createApp(options = {}) {
  const mode = options.mode || 'worker';
  const workerConfig = options.workerConfig || (mode === 'worker' ? {
    deviceId: 'test-device-id',
    centralUrl: '',
    staffId: '',
    directStaffId: '',
    directAccessMode: 'all',
    name: 'Test Worker',
    connectionMode: 'direct',
  } : undefined);
  return createRuntimeApp({ ...options, mode, workerConfig });
}

module.exports = { createApp };
