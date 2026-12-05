'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { appPaths } = require('./app-paths');

const DEFAULT_CONFIG = Object.freeze({ clientId: '', clientSecret: '' });

class ConfigStore {
  constructor(directory, { profile = 'default' } = {}) {
    if (!['default', 'central', 'client'].includes(profile)) throw new Error('配置存储类型无效');
    this.paths = appPaths(directory);
    this.directory = this.paths.root;
    this.profile = profile;
    this.file = path.join(this.paths.config, profile === 'default' ? 'config.json' : `config.${profile}.json`);
    this.legacyFile = profile === 'default' ? '' : path.join(this.paths.config, 'config.json');
  }

  read() {
    try {
      const source = fs.existsSync(this.file) ? this.file : this.legacyFile || this.file;
      const parsed = JSON.parse(fs.readFileSync(source, 'utf8'));
      return {
        clientId: typeof parsed.clientId === 'string' ? parsed.clientId : '',
        clientSecret: typeof parsed.clientSecret === 'string' ? parsed.clientSecret : '',
      };
    } catch (error) {
      if (error.code === 'ENOENT') return { ...DEFAULT_CONFIG };
      throw new Error(`Cannot read config at ${this.file}: ${error.message}`);
    }
  }

  write(config) {
    fs.mkdirSync(this.paths.config, { recursive: true, mode: 0o700 });
    const temporaryFile = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporaryFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporaryFile, this.file);
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {}
    return this.read();
  }
}

module.exports = { ConfigStore };
