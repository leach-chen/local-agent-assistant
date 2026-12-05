'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { temporaryEnvironment } = require('./app-paths');

async function readLatestVersion(packageName, execFileImpl = execFile) {
  if (!/^(@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+$/.test(packageName)) {
    throw new Error('npm 包名称无效');
  }
  const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const { stdout } = await promisify(execFileImpl)(npmCommand, ['view', `${packageName}@latest`, 'version', '--json', '--registry=https://registry.npmjs.org/'], {
    timeout: 10000,
    maxBuffer: 16 * 1024,
    windowsHide: true,
    env: temporaryEnvironment(),
    ...(process.platform === 'win32' ? { shell: true } : {}),
  });
  const value = String(stdout).trim();
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function parseVersion(version) {
  const match = String(version).match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    core: match.slice(1, 4).map(BigInt),
    prerelease: match[4] ? match[4].split('.') : null,
  };
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] > b.core[index] ? 1 : -1;
  }
  if (!a.prerelease && !b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    if (a.prerelease[index] === undefined) return -1;
    if (b.prerelease[index] === undefined) return 1;
    if (a.prerelease[index] === b.prerelease[index]) continue;
    const aNumeric = /^\d+$/.test(a.prerelease[index]);
    const bNumeric = /^\d+$/.test(b.prerelease[index]);
    if (aNumeric && bNumeric) return Number(a.prerelease[index]) > Number(b.prerelease[index]) ? 1 : -1;
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return a.prerelease[index] > b.prerelease[index] ? 1 : -1;
  }
  return 0;
}

class UpdateChecker {
  constructor({ name, version, readVersion = readLatestVersion }) {
    this.name = name;
    this.version = version;
    this.readVersion = readVersion;
    this.checkedAt = '';
    this.result = { state: 'idle', currentVersion: version, latestVersion: '', updateAvailable: false };
    this.lastCheckAt = 0;
    this.inFlight = null;
  }

  async check({ force = false } = {}) {
    if (this.inFlight) return this.inFlight;
    if (this.lastCheckAt && Date.now() - this.lastCheckAt < 30_000) return this.result;
    if (!force && Date.now() - this.lastCheckAt < 6 * 60 * 60 * 1000) return this.result;
    this.inFlight = this.performCheck();
    try {
      return await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  async performCheck() {
    const checkedAt = new Date().toISOString();
    try {
      const latestVersion = await this.readVersion(this.name);
      this.lastCheckAt = Date.now();
      this.checkedAt = checkedAt;
      const comparison = compareVersions(latestVersion, this.version);
      if (comparison === null) throw new Error('npm registry returned an invalid package version');
      this.result = {
        state: 'ready',
        currentVersion: this.version,
        latestVersion,
        updateAvailable: comparison > 0,
        checkedAt,
      };
      return this.result;
    } catch (error) {
      this.lastCheckAt = Date.now();
      this.checkedAt = checkedAt;
      this.result = {
        state: /E404|404 Not Found|404 \(Not Found\)/i.test(String(error.stderr || error.message)) ? 'unpublished' : 'error',
        currentVersion: this.version,
        latestVersion: '',
        updateAvailable: false,
        checkedAt,
        ...(error.name === 'TimeoutError' || error.killed ? { error: '连接 npm 仓库超时' } : { error: error.message }),
      };
      return this.result;
    }
  }
}

module.exports = { UpdateChecker, compareVersions, parseVersion, readLatestVersion };
