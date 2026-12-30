'use strict';

const path = require('node:path');

const LOCAL_ACTIONS = Object.freeze({
  'system.info': { name: '本机环境信息' },
  'system.resources': {name:'CPU 与内存概况'},
  'android.devices': {name:'Android 设备列表'},
  'git.log': {name:'最近 10 条提交',requiresDirectory:true},
  'git.diff': {name:'Git 改动统计',requiresDirectory:true},
  'git.status': { name: '项目 Git 概况', requiresDirectory: true },
});

function normalizeLocalAction(candidate) {
  const capability = typeof candidate?.capability === 'string' ? candidate.capability : '';
  const definition = LOCAL_ACTIONS[capability];
  if (!Object.hasOwn(LOCAL_ACTIONS,capability)) throw new Error('请选择有效的内置本地能力');
  if (!definition.requiresDirectory) return { capability };

  const directory = typeof candidate.directory === 'string' ? candidate.directory.trim() : '';
  if (!directory || directory.length > 2048 || directory.includes('\0') || !path.isAbsolute(directory)) {
    throw new Error('Git 概况需要填写有效的绝对仓库目录');
  }
  return { capability, directory: path.resolve(directory) };
}

module.exports = { LOCAL_ACTIONS, normalizeLocalAction };
