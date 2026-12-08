'use strict';

const REGISTRY_URL = 'https://registry.npmjs.org/';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 16 * 1024;

async function readLatestVersion(packageName, { fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  if (!/^(@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+$/.test(packageName)) {
    throw new Error('npm 包名称无效');
  }
  const url = `${REGISTRY_URL}${encodeURIComponent(packageName)}/latest`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    let retryable = true;
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'application/json', 'cache-control': 'no-cache' },
        redirect: 'error', signal: controller.signal,
      });
      if (!response.ok) {
        retryable = response.status >= 500;
        await response.body?.cancel();
        throw Object.assign(new Error(`npm 仓库返回 HTTP ${response.status}`), { status: response.status });
      }
      retryable = false;
      const reader = response.body?.getReader();
      if (!reader) throw new Error('npm 仓库返回了空响应');
      let size = 0;
      const chunks = [];
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_RESPONSE_BYTES) {
            await reader.cancel();
            throw new Error('npm 仓库版本信息过大');
          }
          chunks.push(Buffer.from(value));
        }
      } catch (error) {
        if (controller.signal.aborted || error instanceof TypeError) retryable = true;
        throw error;
      } finally { reader.releaseLock(); }
      let version;
      try { version = JSON.parse(Buffer.concat(chunks).toString('utf8')).version; }
      catch { throw new Error('npm 仓库返回了无效的版本信息'); }
      if (!parseVersion(version)) throw new Error('npm 仓库返回了无效的版本号');
      return version;
    } catch (error) {
      if (attempt === 0 && retryable) continue;
      if (controller.signal.aborted || error.name === 'TimeoutError' || /TIMEOUT/.test(error.cause?.code || '')) {
        throw Object.assign(new Error('连接 npm 仓库超时，请稍后重试或检查网络连接'), { code: 'UPDATE_TIMEOUT' });
      }
      if (error instanceof TypeError) throw new Error('无法连接 npm 仓库，请检查网络或代理设置');
      throw error;
    } finally { clearTimeout(timer); }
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
  constructor({ name, version, readVersion = readLatestVersion, now = () => Date.now() }) {
    this.name = name;
    this.version = version;
    this.readVersion = readVersion;
    this.now = now;
    this.checkedAt = '';
    this.result = { state: 'idle', currentVersion: version, latestVersion: '', updateAvailable: false };
    this.lastCheckAt = 0;
    this.inFlight = null;
  }

  async check({ force = false } = {}) {
    if (this.inFlight) return this.inFlight;
    const cacheMs = this.result.state === 'ready' ? 6 * 60 * 60 * 1000 : 30_000;
    if (!force && this.lastCheckAt && this.now() - this.lastCheckAt < cacheMs) return this.result;
    this.inFlight = this.performCheck();
    try {
      return await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  async performCheck() {
    const checkedAt = new Date(this.now()).toISOString();
    try {
      const latestVersion = await this.readVersion(this.name);
      this.lastCheckAt = this.now();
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
      this.lastCheckAt = this.now();
      this.checkedAt = checkedAt;
      this.result = {
        state: error.status === 404 || /E404|404 Not Found|404 \(Not Found\)/i.test(String(error.message)) ? 'unpublished' : 'error',
        currentVersion: this.version,
        latestVersion: '',
        updateAvailable: false,
        checkedAt,
        error: error.message,
      };
      return this.result;
    }
  }
}

module.exports = { UpdateChecker, compareVersions, parseVersion, readLatestVersion };
