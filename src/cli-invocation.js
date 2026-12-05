'use strict';

const fs = require('node:fs');
const path = require('node:path');

// npm installs .cmd launchers on Windows. Resolve their Node script or native
// executable and pass argument arrays directly, without cmd.exe interpolation.
function resolveCliInvocation(command, args = [], { platform = process.platform, node = process.execPath, fsImpl = fs } = {}) {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(command)) return { command, args };
  const source = fsImpl.readFileSync(command, 'utf8');
  const match = source.match(/"%_prog%"\s+"%dp0%[\\/]([^"\r\n]+)"\s+%\*/i);
  const native = source.match(/"%dp0%[\\/]([^"\r\n]+\.(?:exe|com))"\s+%\*/i);
  if ((!match || !/SET\s+"?_prog=node"?(?:\s|$)/im.test(source)) && !native) {
    throw new Error(`无法识别 ${path.win32.basename(command)} 的启动入口，请重新安装该智能体工具`);
  }
  const entry = path.win32.resolve(path.win32.dirname(command), (native || match)[1]);
  try { if (!fsImpl.statSync(entry).isFile()) throw new Error(); }
  catch { throw new Error(`${path.win32.basename(command)} 指向的安装文件不存在，请重新安装该智能体工具`); }
  if (native) return { command: entry, args };
  const adjacentNode = path.win32.join(path.win32.dirname(command), 'node.exe');
  let runtime = node;
  try { if (fsImpl.statSync(adjacentNode).isFile()) runtime = adjacentNode; } catch {}
  return { command: runtime, args: [entry, ...args] };
}

module.exports = { resolveCliInvocation };
