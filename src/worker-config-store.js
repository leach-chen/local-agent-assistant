'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { appPaths } = require('./app-paths');

function connectionModeFor(config) {
  if (config.connectionMode === 'direct' || config.connectionMode === 'central') return config.connectionMode;
  return config.centralUrl || config.staffId ? 'central' : 'direct';
}

class WorkerConfigStore {
  constructor(directory) {
    this.paths = appPaths(directory);
    this.directory = this.paths.root;
    this.file = path.join(this.paths.config, 'worker.json');
    fs.mkdirSync(this.paths.config, { recursive: true, mode: 0o700 });
  }

  read() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return {
        deviceId: typeof saved.deviceId === 'string' && saved.deviceId ? saved.deviceId : randomUUID(),
        centralUrl: typeof saved.centralUrl === 'string' ? saved.centralUrl : '',
        staffId: typeof saved.staffId === 'string' ? saved.staffId : '',
        directStaffId: typeof saved.directStaffId === 'string' ? saved.directStaffId : (typeof saved.staffId === 'string' ? saved.staffId : ''),
        directAccessMode: saved.directAccessMode === 'all' ? 'all' : 'staff',
        name: typeof saved.name === 'string' && saved.name ? saved.name : os.hostname(),
        connectionMode: connectionModeFor(saved),
      };
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`无法读取执行器配置：${error.message}`);
      return { deviceId: randomUUID(), centralUrl: '', staffId: '', directStaffId: '', directAccessMode: 'staff', name: os.hostname(), connectionMode: 'direct' };
    }
  }

  write(config) {
    fs.mkdirSync(this.paths.config, { recursive: true, mode: 0o700 });
    const value = {
      deviceId: config.deviceId || randomUUID(),
      centralUrl: config.centralUrl || '',
      staffId: config.staffId || '',
      directStaffId: Object.hasOwn(config, 'directStaffId') ? (config.directStaffId || '') : (config.staffId || ''),
      directAccessMode: config.directAccessMode === 'all' ? 'all' : 'staff',
      name: config.name || os.hostname(),
      connectionMode: connectionModeFor(config),
    };
    const temporaryFile = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporaryFile, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporaryFile, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch {}
    return value;
  }
}

module.exports = { WorkerConfigStore };
