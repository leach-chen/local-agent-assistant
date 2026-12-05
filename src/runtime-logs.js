'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { format } = require('node:util');
const { ensureAppDirectories } = require('./app-paths');

function installRuntimeLogs(directory, mode) {
  const paths = ensureAppDirectories(directory);
  const filename = path.join(paths.logs, `${mode}.log`);
  const original = new Map();
  let size = 0;
  try { size = fs.statSync(filename).size; } catch {}
  for (const level of ['info', 'warn', 'error', 'log', 'debug']) {
    const previous = console[level];
    const wrapped = (...args) => {
      previous.apply(console, args);
      try {
        if (size > 5 * 1024 * 1024) {
          fs.rmSync(`${filename}.1`, { force: true }); fs.renameSync(filename, `${filename}.1`); size = 0;
        }
        const message = format(...args).slice(0, 16000).replace(/(?:Bearer\s+|(?:password|clientSecret|apiKey|token)\s*[=:]\s*)[^\s,;]+/ig, '[已隐藏]');
        const row = `${new Date().toISOString()} [${level}] ${message}\n`;
        fs.appendFileSync(filename, row, { mode: 0o600 }); size += Buffer.byteLength(row);
      } catch { /* Keep the service and original console available if disk logging fails. */ }
    };
    original.set(level, { previous, wrapped }); console[level] = wrapped;
  }
  return () => { for (const [level, { previous, wrapped }] of original) if (console[level] === wrapped) console[level] = previous; };
}

module.exports = { installRuntimeLogs };
