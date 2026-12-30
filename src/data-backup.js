'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { appPaths, ensureAppDirectories } = require('./app-paths');

const BACKUP_FORMAT = 'local-agent-assistant-data-backup';
const BACKUP_VERSION = 1;
const MAX_BACKUP_BYTES = 64 * 1024 * 1024;
const MANAGED_FILES = new Set(['config/config.json', 'config/config.central.json', 'config/config.client.json', 'config/worker.json', 'config/local-directories.json']);
const MANAGED_DIRECTORIES = new Set(['data/assistant-attachments', 'data/message-media', 'data/assistant-generated-files']);
const BROWSER_STORAGE_KEYS = new Set([
  'local-agent-assistant-chats-v2',
  'local-agent-assistant-conversations-collapsed-v1',
  'local-agent-assistant-projects-collapsed-v1',
]);

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function encodeDatabaseValue(value) {
  if (Buffer.isBuffer(value)) return { $binary: value.toString('base64') };
  return value;
}

function decodeDatabaseValue(value) {
  if (value && typeof value === 'object' && Object.keys(value).length === 1 && typeof value.$binary === 'string') {
    return Buffer.from(value.$binary, 'base64');
  }
  return value;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function decodeBase64(value, label) {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error(`${label} 的 Base64 数据无效`);
  }
  return Buffer.from(value, 'base64');
}

function validateDatabaseValue(value, table, column) {
  if (value === null || typeof value === 'string' || typeof value === 'number') return;
  if (isPlainObject(value) && Object.keys(value).length === 1 && typeof value.$binary === 'string') {
    decodeBase64(value.$binary, `备份数据 ${table}.${column}`);
    return;
  }
  throw new Error(`备份数据值无效：${table}.${column}`);
}

function databaseTables(store) {
  return store.db.prepare(`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    ORDER BY name
  `).all().map((row) => row.name);
}

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function exportDatabase(store) {
  return {
    schemaVersion: store.db.pragma('user_version', { simple: true }),
    tables: databaseTables(store).map((name) => ({
      name,
      rows: store.db.prepare(`SELECT * FROM ${quoteIdentifier(name)}`).all()
        .map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, encodeDatabaseValue(value)]))),
    })),
  };
}

function walkManagedDirectory(root, relativeDirectory, result) {
  const absoluteDirectory = path.join(root, relativeDirectory);
  if (!fs.existsSync(absoluteDirectory)) return;
  for (const entry of fs.readdirSync(absoluteDirectory, { withFileTypes: true })) {
    const relativePath = path.posix.join(relativeDirectory.split(path.sep).join(path.posix.sep), entry.name);
    const absolutePath = path.join(root, ...relativePath.split('/'));
    if (entry.isDirectory()) walkManagedDirectory(root, relativePath, result);
    else if (entry.isFile()) {
      const data = fs.readFileSync(absolutePath);
      result.push({ path: relativePath, size: data.length, sha256: sha256(data), data: data.toString('base64') });
    }
  }
}

function exportFiles(directory) {
  const result = [];
  for (const filename of MANAGED_FILES) {
    const absolutePath = path.join(directory, filename);
    if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) continue;
    const data = fs.readFileSync(absolutePath);
    result.push({ path: filename, size: data.length, sha256: sha256(data), data: data.toString('base64') });
  }
  for (const relativeDirectory of MANAGED_DIRECTORIES) walkManagedDirectory(directory, relativeDirectory, result);
  return result.sort((left, right) => left.path.localeCompare(right.path));
}

function normalizeBrowserStorage(value) {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new Error('浏览器本地数据格式无效');
  const result = {};
  let size = 0;
  for (const [key, item] of Object.entries(value)) {
    if (!BROWSER_STORAGE_KEYS.has(key) || typeof item !== 'string') throw new Error('浏览器本地数据包含无效项目');
    size += Buffer.byteLength(item);
    if (size > 16 * 1024 * 1024) throw new Error('浏览器本地数据超过 16 MB');
    result[key] = item;
  }
  return result;
}

function createDataBackup({ store, directory, appVersion = '', mode = '', browserStorage, now = new Date() }) {
  const payload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: now.toISOString(),
    appVersion,
    mode,
    ...(browserStorage === undefined ? {} : { browserStorage: normalizeBrowserStorage(browserStorage) }),
    database: exportDatabase(store),
    files: exportFiles(directory),
  };
  const backup = { ...payload, checksum: sha256(JSON.stringify(payload)) };
  const buffer = Buffer.from(`${JSON.stringify(backup)}\n`);
  if (buffer.length > MAX_BACKUP_BYTES) throw new Error('备份数据超过 64 MB，请先清理不再需要的附件');
  return buffer;
}

function validManagedPath(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.includes('\0') || relativePath.includes('\\')) return false;
  const normalized = path.posix.normalize(relativePath);
  if (normalized !== relativePath || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) return false;
  return MANAGED_FILES.has(normalized) || [...MANAGED_DIRECTORIES].some(root => normalized.startsWith(`${root}/`));
}

function parseDataBackup(buffer, store) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_BACKUP_BYTES) throw new Error('备份文件为空或超过 64 MB');
  let backup;
  try { backup = JSON.parse(buffer.toString('utf8')); } catch { throw new Error('备份文件不是有效的 JSON'); }
  if (!backup || backup.format !== BACKUP_FORMAT || backup.version !== BACKUP_VERSION) throw new Error('备份文件格式或版本不受支持');
  const { checksum, ...payload } = backup;
  if (typeof checksum !== 'string' || checksum !== sha256(JSON.stringify(payload))) throw new Error('备份文件校验失败，文件可能已损坏或被修改');
  if (backup.browserStorage !== undefined) backup.browserStorage = normalizeBrowserStorage(backup.browserStorage);
  const currentSchemaVersion = store.db.pragma('user_version', { simple: true });
  const database = backup.database;
  if (currentSchemaVersion === 9 && [1, 2, 3, 4, 5, 6, 7, 8].includes(database?.schemaVersion) && Array.isArray(database.tables)) {
    const addTable = name => {
      if (!database.tables.some(table => table?.name === name)) database.tables.push({ name, rows: [] });
    };
    if (database.schemaVersion === 1) ['assistant_chats', 'assistant_chat_messages'].forEach(addTable);
    addTable('assistant_plans');
    addTable('workbench_issues');
    addTable('robot_development');
    if (database.schemaVersion <= 2) ['text_workspace_documents', 'text_workspace_meta'].forEach(addTable);
    const projects = database.tables.find(table => table?.name === 'assistant_projects');
    if (Array.isArray(projects?.rows)) for (const row of projects.rows) {
      if (!isPlainObject(row)) continue;
      if (database.schemaVersion < 6) row.default_assistant_target = 'project';
      if (!Object.hasOwn(row, 'run_command')) continue;
      if (typeof row.run_command !== 'string') throw new Error('备份中的运行命令无效');
      row.run_configs_json = JSON.stringify(row.run_command ? [{ name: '运行项目', command: row.run_command }] : []);
      delete row.run_command;
    }
    database.schemaVersion = currentSchemaVersion;
  }
  if (!backup.database || backup.database.schemaVersion !== currentSchemaVersion || !Array.isArray(backup.database.tables)) {
    throw new Error(`备份数据库版本不兼容，当前需要版本 ${currentSchemaVersion}`);
  }
  const currentTables = new Set(databaseTables(store));
  // Older installations have no Mock rules. Restoring one clears later rules.
  if (currentTables.has('mock_rules') && !backup.database.tables.some(table => table?.name === 'mock_rules')) {
    backup.database.tables.push({ name: 'mock_rules', rows: [] });
  }
  const currentColumns = new Map([...currentTables].map((table) => [
    table,
    new Set(store.db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all().map((column) => column.name)),
  ]));
  const backupTables = new Set();
  for (const table of backup.database.tables) {
    if (!table || typeof table.name !== 'string' || !currentTables.has(table.name) || backupTables.has(table.name) || !Array.isArray(table.rows)) {
      throw new Error('备份数据库表结构无效');
    }
    const allowedColumns = currentColumns.get(table.name);
    for (const row of table.rows) {
      if (!isPlainObject(row)) throw new Error(`备份数据行无效：${table.name}`);
      const columns = Object.keys(row);
      if (!columns.length || columns.some((column) => !allowedColumns.has(column))) {
        throw new Error(`备份数据列无效：${table.name}`);
      }
      for (const column of columns) validateDatabaseValue(row[column], table.name, column);
      if (table.name === 'mock_rules') require('./mock-rules').normalizeRule(JSON.parse(row.value));
    }
    backupTables.add(table.name);
  }
  if (backupTables.size !== currentTables.size) throw new Error('备份数据库内容不完整');
  if (!Array.isArray(backup.files) || backup.files.length > 5000) throw new Error('备份文件列表无效');
  const seenPaths = new Set();
  let decodedFileBytes = 0;
  for (const file of backup.files) {
    if (!file || !validManagedPath(file.path) || seenPaths.has(file.path) || typeof file.data !== 'string'
      || !Number.isSafeInteger(file.size) || file.size < 0 || typeof file.sha256 !== 'string') {
      throw new Error('备份中包含无效文件记录');
    }
    const data = decodeBase64(file.data, `备份文件 ${file.path}`);
    decodedFileBytes += data.length;
    if (decodedFileBytes > MAX_BACKUP_BYTES) throw new Error('备份内文件总大小超过 64 MB');
    if (data.length !== file.size || sha256(data) !== file.sha256) throw new Error(`备份文件校验失败：${file.path}`);
    seenPaths.add(file.path);
  }
  const { checksum: previousChecksum, ...normalizedPayload } = backup;
  backup.checksum = sha256(JSON.stringify(normalizedPayload));
  return backup;
}

function restoreDatabase(store, database) {
  const tableColumns = new Map(databaseTables(store).map((table) => [
    table,
    new Set(store.db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all().map((column) => column.name)),
  ]));
  const restore = store.db.transaction(() => {
    for (const table of database.tables) store.db.prepare(`DELETE FROM ${quoteIdentifier(table.name)}`).run();
    for (const table of database.tables) {
      const allowedColumns = tableColumns.get(table.name);
      for (const row of table.rows) {
        const columns = Object.keys(row);
        if (columns.some((column) => !allowedColumns.has(column))) throw new Error(`备份数据列无效：${table.name}`);
        const placeholders = columns.map(() => '?').join(', ');
        store.db.prepare(`INSERT INTO ${quoteIdentifier(table.name)} (${columns.map(quoteIdentifier).join(', ')}) VALUES (${placeholders})`)
          .run(...columns.map((column) => decodeDatabaseValue(row[column])));
      }
    }
  });
  restore();
}

function restoreFiles(directory, files) {
  const paths = ensureAppDirectories(directory);
  const staging = fs.mkdtempSync(path.join(paths.tmp, 'restore-'));
  try {
    for (const file of files) {
      const target = path.join(staging, ...file.path.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, Buffer.from(file.data, 'base64'), { mode: 0o600 });
    }
    for (const filename of MANAGED_FILES) {
      const target = path.join(directory, filename);
      const staged = path.join(staging, filename);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      if (fs.existsSync(staged)) fs.renameSync(staged, target);
      else if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    }
    for (const name of MANAGED_DIRECTORIES) {
      const target = path.join(directory, name);
      const staged = path.join(staging, name);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
      if (fs.existsSync(staged)) fs.renameSync(staged, target);
      else fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function saveAutomaticBackup(directory, buffer, now = new Date()) {
  const backupDirectory = appPaths(directory).backups;
  fs.mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });
  const stamp = now.toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const filename = `before-restore-${stamp}-${randomUUID().slice(0, 8)}.localagentbackup.json`;
  const temporary = path.join(backupDirectory, `.${filename}.tmp`);
  const target = path.join(backupDirectory, filename);
  fs.writeFileSync(temporary, buffer, { mode: 0o600 });
  fs.renameSync(temporary, target);
  return { filename, path: target };
}

function restoreDataBackup({ store, directory, backup, safetyBackup }) {
  try {
    restoreDatabase(store, backup.database);
    restoreFiles(directory, backup.files);
  } catch (error) {
    try {
      restoreDatabase(store, safetyBackup.database);
      restoreFiles(directory, safetyBackup.files);
    } catch (rollbackError) {
      throw new Error(`导入失败，自动回滚也失败：${error.message}；${rollbackError.message}`);
    }
    throw error;
  }
}

module.exports = {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  MAX_BACKUP_BYTES,
  createDataBackup,
  parseDataBackup,
  restoreDataBackup,
  saveAutomaticBackup,
  normalizeBrowserStorage,
};
