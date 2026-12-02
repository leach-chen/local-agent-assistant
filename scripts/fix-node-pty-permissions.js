'use strict';

const fs = require('node:fs');
const path = require('node:path');

if (process.platform !== 'win32') {
  const packageRoot = path.dirname(require.resolve('node-pty/package.json'));
  const helperCandidates = [
    path.join(packageRoot, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'),
    path.join(packageRoot, 'build', 'Release', 'spawn-helper'),
  ];

  for (const helper of helperCandidates) {
    try {
      const stats = fs.statSync(helper);
      if (stats.isFile()) fs.chmodSync(helper, stats.mode | 0o111);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}
