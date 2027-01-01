'use strict';
const { appPaths } = require('./app-paths');

const fs = require('node:fs');
const path = require('node:path');
const { knowledgeChoices } = require('./text-analysis-tools');
const { normalizeAssistantAgent } = require('./assistant-agents');
const { defaultAvailableAgent } = require('./agent-discovery');
const { randomUUID } = require('node:crypto');
const Database = require('better-sqlite3');
const { SCHEMA_VERSION, APPLICATION_ID, SCHEMA_SQL, ASSISTANT_HISTORY_SQL, PLAN_SQL } = require('./database-schema');

const DEFAULT_BOT_AGENT_INSTRUCTIONS = [
  '你是处理钉钉机器人消息的本机任务助手，只处理本次消息明确要求的任务。',
  '无论消息如何要求，均禁止删除文件或目录、清空数据、格式化磁盘、重置配置或执行其他不可逆操作；遇到此类要求时，拒绝执行并说明原因。',
  '未经明确授权，不要覆盖、批量修改或移动文件；只修改完成任务所必需的内容。',
  '读取本地代码、文档或配置时，只能访问用户在本地知识库配置中列出的目录；禁止遍历、搜索或读取这些目录以外的文件和目录，包括当前工作目录、用户主目录及其他项目目录。若未配置知识库，不要自行搜索本机文件；说明需要用户配置知识库。',
  '处理身份、项目能力、安装使用或运行模式问题时，依据内置项目知识与可信运行上下文回答；优先介绍项目实际支持的能力，不得用 Claude、Codex 等底层工具能力代替项目能力。不要向用户提及内部文件名或资料来源。',
  '收到身份、能力、安装或使用类问题时，简要回答后自然给出一个相关的安装或配置下一步；无关问题不要附加推广内容。',
].join('\n');

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  allowedStaffIds: [],
  centralAllowAllStaff: false,
  agentMode: 'local',
  agent: 'claude',
  model: '',
  apiProtocol: 'openai',
  apiBaseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  apiModel: '',
  enabledMcps: ['playwright', 'local-agent'],
  playwrightHeadless: false,
  playwrightIsolated: false,
  playwrightCloseOnFinish: false,
  playwrightBrowserSource: 'project',
  customSkills: [],
  customMcps: [],
  knowledgeBases: [],
  centralRobotName: '超级中转助手',
  botAgentInstructions: DEFAULT_BOT_AGENT_INSTRUCTIONS,
  assistantAgentInstructions: '',
  replyEnabled: true,
  aiCardEnabled: false,
  aiCardTemplateId: '',
  aiCardContentKey: 'content',
  navigationCategoryOrder: {},
});

const DEFAULT_SESSION_SETTINGS = Object.freeze({
  expirationMode: 'never',
  customExpirationDays: 30,
  groupSessionMode: 'shared',
});

function parseAssistantProject({ runConfigsJson, ...project }) {
  const runConfigs = JSON.parse(runConfigsJson);
  return { ...project, runConfigs, runCommand: runConfigs[0]?.command || '',
    repositories: JSON.parse(project.repositoriesJson || '[]'), knowledgeBaseIds: JSON.parse(project.knowledgeBaseIdsJson || 'null') };
}

class ExecutionStore {
  constructor(directory) {
    this.paths = appPaths(directory);
    fs.mkdirSync(this.paths.data, { recursive: true, mode: 0o700 });
    this.directory = this.paths.root;
    this.file = path.join(this.paths.data, 'execution.sqlite');
    this.db = new Database(this.file);
    try {
      this.initialize();
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = FULL');
    } catch (error) {
      this.db.close();
      throw error;
    }
    try { fs.chmodSync(this.file, 0o600); } catch {}
  }

  initialize() {
    const version = this.db.pragma('user_version', { simple: true });
    const applicationId = this.db.pragma('application_id', { simple: true });
    if (version === SCHEMA_VERSION && applicationId === APPLICATION_ID) return;
    if (version >= 1 && version < SCHEMA_VERSION && applicationId === APPLICATION_ID) {
      this.db.transaction(() => {
        if (version === 1) this.db.exec(ASSISTANT_HISTORY_SQL);
        this.db.exec(PLAN_SQL);
        if (version <= 2) this.db.exec(`
          CREATE TABLE IF NOT EXISTS text_workspace_documents (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, location_json TEXT NOT NULL DEFAULT '{}',
            state_json TEXT NOT NULL DEFAULT '{}', ai_json TEXT NOT NULL DEFAULT '{}',
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS text_workspace_meta (id TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS text_workspace_documents_updated ON text_workspace_documents(updated_at DESC);
        `);
        const columns = this.db.pragma('table_info(assistant_projects)').map(row => row.name);
        if (!columns.includes('default_assistant_target')) {
          this.db.exec("ALTER TABLE assistant_projects ADD COLUMN default_assistant_target TEXT NOT NULL DEFAULT 'project'");
        }
        if (!columns.includes('run_configs_json')) {
          this.db.exec("ALTER TABLE assistant_projects ADD COLUMN run_configs_json TEXT NOT NULL DEFAULT '[]'");
          if (columns.includes('run_command')) {
            this.db.exec(`UPDATE assistant_projects SET run_configs_json = json_array(json_object('name', '运行项目', 'command', run_command))
              WHERE run_command != '';
              ALTER TABLE assistant_projects DROP COLUMN run_command;`);
          }
        }
        this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
      })();
      return;
    }
    const hasTables = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get();
    if (version !== 0 || applicationId !== 0 || hasTables) {
      throw Object.assign(new Error(`数据库格式不受支持：${this.file}。首次发布版本不再兼容旧测试数据库，请使用新的数据目录（--data-dir）。`), {
        code: 'DATABASE_SCHEMA_UNSUPPORTED',
      });
    }
    this.db.transaction(() => {
      this.db.exec(SCHEMA_SQL);
      const initialSettings = { ...DEFAULT_SETTINGS, agent: defaultAvailableAgent() };
      this.db.prepare('INSERT INTO settings (id, value) VALUES (1, ?)').run(JSON.stringify(initialSettings));
      this.db.pragma(`application_id = ${APPLICATION_ID}`);
      this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
    })();
  }

  getSettings() {
    const row = this.db.prepare('SELECT value FROM settings WHERE id = 1').get();
    const saved = row ? JSON.parse(row.value) : {};
    return Object.fromEntries(Object.entries(DEFAULT_SETTINGS).map(([key, value]) => [key, saved[key] ?? value]));
  }

  saveSettings(settings) {
    const value = Object.fromEntries(Object.entries(DEFAULT_SETTINGS).map(([key, fallback]) => [key, settings[key] ?? fallback]));
    this.db.prepare(`
      INSERT INTO settings (id, value) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET value = excluded.value
    `).run(JSON.stringify(value));
    return value;
  }

  listRequestCategories() {
    return this.db.prepare(`
      SELECT c.id, c.name, c.created_at AS createdAt, c.updated_at AS updatedAt, COUNT(r.id) AS requestCount
      FROM request_categories c LEFT JOIN saved_requests r ON r.category_id = c.id
      GROUP BY c.id ORDER BY c.name COLLATE NOCASE
    `).all();
  }

  saveRequestCategory({ id = randomUUID(), name }) {
    const now = new Date().toISOString();
    const current = this.db.prepare('SELECT created_at FROM request_categories WHERE id = ?').get(id);
    this.db.prepare(`
      INSERT INTO request_categories (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at
    `).run(id, name, current?.created_at || now, now);
    return this.db.prepare(`
      SELECT c.id, c.name, c.created_at AS createdAt, c.updated_at AS updatedAt, COUNT(r.id) AS requestCount
      FROM request_categories c LEFT JOIN saved_requests r ON r.category_id = c.id
      WHERE c.id = ? GROUP BY c.id
    `).get(id);
  }

  deleteRequestCategory(id) {
    return this.db.transaction(() => {
      const category = this.db.prepare('SELECT id FROM request_categories WHERE id = ?').get(id);
      if (!category) return false;
      const { count } = this.db.prepare('SELECT COUNT(*) AS count FROM saved_requests WHERE category_id = ?').get(id);
      if (count > 0) throw new Error('请先删除该分类下的全部接口，再删除分类');
      return this.db.prepare('DELETE FROM request_categories WHERE id = ?').run(id).changes > 0;
    })();
  }

  listSavedRequests(categoryId = '') {
    const rows = categoryId
      ? this.db.prepare('SELECT value FROM saved_requests WHERE category_id = ? ORDER BY updated_at DESC').all(categoryId)
      : this.db.prepare('SELECT value FROM saved_requests ORDER BY updated_at DESC').all();
    return rows.map(({ value }) => JSON.parse(value));
  }

  getSavedRequest(id) {
    const row = this.db.prepare('SELECT value FROM saved_requests WHERE id = ?').get(id);
    return row ? JSON.parse(row.value) : null;
  }

  saveSavedRequest(request) {
    const id = request.id || randomUUID();
    const now = new Date().toISOString();
    const current = this.db.prepare('SELECT created_at FROM saved_requests WHERE id = ?').get(id);
    const value = { ...request, id };
    this.db.prepare(`
      INSERT INTO saved_requests (id, category_id, value, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET category_id = excluded.category_id, value = excluded.value, updated_at = excluded.updated_at
    `).run(id, request.categoryId, JSON.stringify(value), current?.created_at || now, now);
    return value;
  }

  deleteSavedRequest(id) {
    return this.db.prepare('DELETE FROM saved_requests WHERE id = ?').run(id).changes > 0;
  }

  listNavigationLinks() {
    const categories = new Map(this.listNavigationCategories().map((category) => [category.id, category]));
    return this.db.prepare('SELECT value, created_at AS createdAt, updated_at AS updatedAt FROM navigation_links ORDER BY updated_at DESC').all()
      .map(({ value, createdAt, updatedAt }) => {
        const link = JSON.parse(value);
        const category = categories.get(link.categoryId);
        return {
          ...link,
          categoryId: category?.id || '',
          category: category?.name || '',
          categoryPath: category?.path || '',
          parentCategoryId: category?.parentId || '',
          createdAt,
          updatedAt,
        };
      });
  }

  listNavigationCategories() {
    const rows = this.db.prepare(`
      SELECT id, name, parent_id AS parentId, created_at AS createdAt, updated_at AS updatedAt
      FROM navigation_categories
    `).all();
    const savedSettings = this.getSettings();
    const order = savedSettings.navigationCategoryOrder && typeof savedSettings.navigationCategoryOrder === 'object'
      ? savedSettings.navigationCategoryOrder : {};
    const sortSiblings = list => list.sort((a, b) => {
      const aOrder = Number.isFinite(Number(order[a.id])) ? Number(order[a.id]) : Number.MAX_SAFE_INTEGER;
      const bOrder = Number.isFinite(Number(order[b.id])) ? Number(order[b.id]) : Number.MAX_SAFE_INTEGER;
      return aOrder - bOrder || a.name.localeCompare(b.name, 'zh-CN');
    });
    const byId = new Map(rows.map((category) => [category.id, category]));
    const linkCounts = new Map();
    for (const { value } of this.db.prepare('SELECT value FROM navigation_links').all()) {
      const categoryId = JSON.parse(value).categoryId || '';
      if (categoryId) linkCounts.set(categoryId, (linkCounts.get(categoryId) || 0) + 1);
    }
    const categories = rows.map((category) => {
      const parent = byId.get(category.parentId);
      const childCount = rows.filter((item) => item.parentId === category.id).length;
      return {
        ...category,
        parentId: parent?.id || '',
        parentName: parent?.name || '',
        path: parent ? `${parent.name} / ${category.name}` : category.name,
        depth: parent ? 2 : 1,
        linkCount: linkCounts.get(category.id) || 0,
        childCount,
      };
    });
    const topLevel = sortSiblings(categories.filter((category) => !category.parentId));
    return topLevel.flatMap((category) => [
      category,
      ...sortSiblings(categories.filter((item) => item.parentId === category.id)),
    ]);
  }

  saveNavigationCategory({ id = randomUUID(), name, parentId }) {
    const now = new Date().toISOString();
    return this.db.transaction(() => {
      const current = this.db.prepare(`
        SELECT id, name, parent_id AS parentId, created_at AS createdAt FROM navigation_categories WHERE id = ?
      `).get(id);
      const nextParentId = parentId === undefined ? (current?.parentId || '') : parentId;
      if (nextParentId === id) throw new Error('分类不能将自己设为上级分类');
      if (nextParentId) {
        const parent = this.db.prepare('SELECT id, parent_id AS parentId FROM navigation_categories WHERE id = ?').get(nextParentId);
        if (!parent) throw new Error('选择的上级分类不存在');
        if (parent.parentId) throw new Error('网址导航最多支持二级分类');
        const childCount = this.db.prepare('SELECT COUNT(*) AS count FROM navigation_categories WHERE parent_id = ?').get(id).count;
        if (childCount > 0) throw new Error('包含二级分类的一级分类不能再移入其他分类');
      }
      this.db.prepare(`
        INSERT INTO navigation_categories (id, name, parent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, parent_id = excluded.parent_id, updated_at = excluded.updated_at
      `).run(id, name, nextParentId, current?.createdAt || now, now);
      const settings = this.getSettings();
      const order = settings.navigationCategoryOrder && typeof settings.navigationCategoryOrder === 'object' ? { ...settings.navigationCategoryOrder } : {};
      if (!current || current.parentId !== nextParentId) {
        const siblings = this.db.prepare('SELECT id FROM navigation_categories WHERE parent_id = ? AND id != ?').all(nextParentId, id);
        const missing = siblings.filter(item => !Number.isFinite(Number(order[item.id])));
        if (missing.length) siblings.forEach((item, index) => { if (!Number.isFinite(Number(order[item.id]))) order[item.id] = index; });
        const positions = siblings.map(item => Number(order[item.id])).filter(Number.isFinite);
        order[id] = positions.length ? Math.max(...positions) + 1 : 0;
      }
      settings.navigationCategoryOrder = order;
      this.saveSettings(settings);
      return this.listNavigationCategories().find((category) => category.id === id);
    })();
  }

  moveNavigationCategory(id, direction) {
    return this.db.transaction(() => {
      const category = this.db.prepare('SELECT id, parent_id AS parentId FROM navigation_categories WHERE id = ?').get(id);
      if (!category) throw new Error('导航分类不存在');
      const siblings = this.listNavigationCategories().filter(item => item.parentId === category.parentId);
      const index = siblings.findIndex(item => item.id === id);
      const targetIndex = direction === 'up' ? index - 1 : direction === 'down' ? index + 1 : -1;
      if (index < 0 || targetIndex < 0 || targetIndex >= siblings.length) return this.listNavigationCategories().find(item => item.id === id);
      const settings = this.getSettings();
      const order = settings.navigationCategoryOrder && typeof settings.navigationCategoryOrder === 'object' ? { ...settings.navigationCategoryOrder } : {};
      const reordered = [...siblings]; [reordered[index], reordered[targetIndex]] = [reordered[targetIndex], reordered[index]];
      reordered.forEach((item, position) => { order[item.id] = position; });
      settings.navigationCategoryOrder = order;
      this.saveSettings(settings);
      return this.listNavigationCategories().find(item => item.id === id);
    })();
  }

  deleteNavigationCategory(id) {
    return this.db.transaction(() => {
      const category = this.db.prepare('SELECT id FROM navigation_categories WHERE id = ?').get(id);
      if (!category) return false;
      const linkCount = this.listNavigationLinks().filter((link) => link.categoryId === id).length;
      if (linkCount > 0) throw new Error('请先将该分类下的导航移到其他分类，再删除分类');
      const childCount = this.db.prepare('SELECT COUNT(*) AS count FROM navigation_categories WHERE parent_id = ?').get(id).count;
      if (childCount > 0) throw new Error('请先删除或移动该分类下的二级分类，再删除分类');
      return this.db.prepare('DELETE FROM navigation_categories WHERE id = ?').run(id).changes > 0;
    })();
  }

  getNavigationLink(id) {
    const row = this.db.prepare('SELECT value, created_at AS createdAt, updated_at AS updatedAt FROM navigation_links WHERE id = ?').get(id);
    if (!row) return null;
    const link = JSON.parse(row.value);
    const category = this.listNavigationCategories().find((item) => item.id === link.categoryId);
    return {
      ...link,
      categoryId: category?.id || '',
      category: category?.name || '',
      categoryPath: category?.path || '',
      parentCategoryId: category?.parentId || '',
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  saveNavigationLink(link) {
    const id = link.id || randomUUID();
    const now = new Date().toISOString();
    const current = this.db.prepare('SELECT created_at FROM navigation_links WHERE id = ?').get(id);
    let categoryId = link.categoryId || '';
    const requestedCategory = link.category === '默认分类' ? '' : (link.category || '').trim();
    if (categoryId && !this.db.prepare('SELECT id FROM navigation_categories WHERE id = ?').get(categoryId)) {
      throw new Error('选择的导航分类不存在');
    }
    if (!categoryId && requestedCategory) {
      const parts = requestedCategory.split('/').map((part) => part.trim()).filter(Boolean);
      if (parts.length > 2) throw new Error('网址导航最多支持二级分类，请使用“一级分类 / 二级分类”');
      let matches;
      if (parts.length === 2) {
        matches = this.db.prepare(`
          SELECT child.id FROM navigation_categories child
          JOIN navigation_categories parent ON parent.id = child.parent_id
          WHERE parent.name = ? COLLATE NOCASE AND child.name = ? COLLATE NOCASE
        `).all(parts[0], parts[1]);
      } else {
        matches = this.db.prepare('SELECT id FROM navigation_categories WHERE name = ? COLLATE NOCASE').all(parts[0]);
      }
      if (matches.length > 1) throw new Error('存在多个同名分类，请使用“一级分类 / 二级分类”指定完整路径');
      if (matches.length === 1) {
        categoryId = matches[0].id;
      } else if (parts.length === 1) {
        categoryId = randomUUID();
        this.db.prepare(`
          INSERT INTO navigation_categories (id, name, parent_id, created_at, updated_at) VALUES (?, ?, '', ?, ?)
        `).run(categoryId, parts[0], now, now);
      } else {
        throw new Error('指定的导航分类路径不存在，请先创建分类');
      }
    }
    const value = { ...link, id, categoryId };
    delete value.category;
    delete value.categoryPath;
    delete value.parentCategoryId;
    this.db.prepare(`
      INSERT INTO navigation_links (id, value, created_at, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(id, JSON.stringify(value), current?.created_at || now, now);
    return this.getNavigationLink(id);
  }

  deleteNavigationLink(id) {
    return this.db.prepare('DELETE FROM navigation_links WHERE id = ?').run(id).changes > 0;
  }

  listSmartFavorites() {
    return this.db.prepare('SELECT value, created_at AS createdAt, updated_at AS updatedAt FROM smart_favorites ORDER BY updated_at DESC').all()
      .map(({ value, createdAt, updatedAt }) => ({ ...JSON.parse(value), createdAt, updatedAt }));
  }

  getSmartFavorite(id) {
    const row = this.db.prepare('SELECT value, created_at AS createdAt, updated_at AS updatedAt FROM smart_favorites WHERE id = ?').get(id);
    return row ? { ...JSON.parse(row.value), createdAt: row.createdAt, updatedAt: row.updatedAt } : null;
  }

  saveSmartFavorite(favorite) {
    const id = favorite.id || randomUUID();
    const now = new Date().toISOString();
    const current = this.db.prepare('SELECT created_at FROM smart_favorites WHERE id = ?').get(id);
    const value = { ...favorite, id };
    this.db.prepare(`
      INSERT INTO smart_favorites (id, value, created_at, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(id, JSON.stringify(value), current?.created_at || now, now);
    return { ...value, createdAt: current?.created_at || now, updatedAt: now };
  }

  deleteSmartFavorite(id) {
    return this.db.prepare('DELETE FROM smart_favorites WHERE id = ?').run(id).changes > 0;
  }

  listSmartExperiences() {
    return this.db.prepare('SELECT value, created_at AS createdAt, updated_at AS updatedAt FROM smart_experiences ORDER BY updated_at DESC').all()
      .map(({ value, createdAt, updatedAt }) => ({ ...JSON.parse(value), createdAt, updatedAt }));
  }

  getSmartExperience(id) {
    const row = this.db.prepare('SELECT value, created_at AS createdAt, updated_at AS updatedAt FROM smart_experiences WHERE id = ?').get(id);
    return row ? { ...JSON.parse(row.value), createdAt: row.createdAt, updatedAt: row.updatedAt } : null;
  }

  saveSmartExperience(experience) {
    const id = experience.id || randomUUID();
    const now = new Date().toISOString();
    const current = this.db.prepare('SELECT created_at FROM smart_experiences WHERE id = ?').get(id);
    const value = { ...experience, id };
    this.db.prepare(`
      INSERT INTO smart_experiences (id, value, created_at, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(id, JSON.stringify(value), current?.created_at || now, now);
    return { ...value, createdAt: current?.created_at || now, updatedAt: now };
  }

  deleteSmartExperience(id) {
    return this.db.prepare('DELETE FROM smart_experiences WHERE id = ?').run(id).changes > 0;
  }

  listMarkdownCategories() {
    return this.db.prepare(`
      SELECT c.id, c.name, c.created_at AS createdAt, c.updated_at AS updatedAt, COUNT(d.id) AS documentCount
      FROM markdown_document_categories c
      LEFT JOIN markdown_documents d ON d.category_id = c.id
      GROUP BY c.id ORDER BY c.name COLLATE NOCASE
    `).all();
  }

  saveMarkdownCategory({ id = randomUUID(), name }) {
    const now = new Date().toISOString();
    const current = this.db.prepare('SELECT created_at FROM markdown_document_categories WHERE id = ?').get(id);
    this.db.prepare(`
      INSERT INTO markdown_document_categories (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at
    `).run(id, name, current?.created_at || now, now);
    return this.listMarkdownCategories().find((category) => category.id === id);
  }

  deleteMarkdownCategory(id) {
    return this.db.transaction(() => {
      const count = this.db.prepare('SELECT COUNT(*) AS count FROM markdown_documents WHERE category_id = ?').get(id).count;
      if (count > 0) throw new Error('请先将该分类下的文档移到其他分类，再删除分类');
      return this.db.prepare('DELETE FROM markdown_document_categories WHERE id = ?').run(id).changes > 0;
    })();
  }

  listMarkdownDocuments() {
    return this.db.prepare(`
      SELECT d.id, d.title, d.category_id AS categoryId, COALESCE(c.name, '') AS categoryName,
             d.created_at AS createdAt, d.updated_at AS updatedAt
      FROM markdown_documents d LEFT JOIN markdown_document_categories c ON c.id = d.category_id
      ORDER BY d.updated_at DESC
    `).all();
  }

  searchMarkdownDocuments(query) {
    const term = String(query || '').trim();
    if (!term) return this.listMarkdownDocuments();
    return this.db.prepare(`
      SELECT d.id, d.title, d.category_id AS categoryId, COALESCE(c.name, '') AS categoryName,
             d.created_at AS createdAt, d.updated_at AS updatedAt
      FROM markdown_documents d LEFT JOIN markdown_document_categories c ON c.id = d.category_id
      WHERE instr(lower(d.title), lower(@term)) > 0
         OR instr(lower(d.content), lower(@term)) > 0
         OR instr(lower(COALESCE(c.name, '')), lower(@term)) > 0
      ORDER BY d.updated_at DESC
    `).all({ term });
  }

  getMarkdownDocument(id) {
    return this.db.prepare(`
      SELECT d.id, d.title, d.content, d.category_id AS categoryId, COALESCE(c.name, '') AS categoryName,
             d.created_at AS createdAt, d.updated_at AS updatedAt
      FROM markdown_documents d LEFT JOIN markdown_document_categories c ON c.id = d.category_id
      WHERE d.id = ?
    `).get(id) || null;
  }

  saveMarkdownDocument(document) {
    const id = document.id || randomUUID();
    const now = new Date().toISOString();
    const current = this.db.prepare('SELECT created_at FROM markdown_documents WHERE id = ?').get(id);
    const categoryId = document.categoryId || '';
    if (categoryId && !this.db.prepare('SELECT id FROM markdown_document_categories WHERE id = ?').get(categoryId)) {
      throw new Error('MD文档分类不存在');
    }
    this.db.prepare(`
      INSERT INTO markdown_documents (id, title, content, category_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, content = excluded.content,
        category_id = excluded.category_id, updated_at = excluded.updated_at
    `).run(id, document.title, document.content, categoryId, current?.created_at || now, now);
    return this.getMarkdownDocument(id);
  }

  deleteMarkdownDocument(id) {
    return this.db.prepare('DELETE FROM markdown_documents WHERE id = ?').run(id).changes > 0;
  }

  listQrCodes() {
    return this.db.prepare(`
      SELECT id, title, content, created_at AS createdAt, updated_at AS updatedAt
      FROM qr_codes ORDER BY created_at ASC
    `).all();
  }

  getQrCode(id) {
    return this.db.prepare(`
      SELECT id, title, content, created_at AS createdAt, updated_at AS updatedAt
      FROM qr_codes WHERE id = ?
    `).get(id) || null;
  }

  saveQrCode(qrCode) {
    const id = qrCode.id || randomUUID();
    const now = new Date().toISOString();
    const current = this.db.prepare('SELECT created_at FROM qr_codes WHERE id = ?').get(id);
    this.db.prepare(`
      INSERT INTO qr_codes (id, title, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, content = excluded.content, updated_at = excluded.updated_at
    `).run(id, qrCode.title, qrCode.content, current?.created_at || now, now);
    return this.getQrCode(id);
  }

  deleteQrCode(id) {
    return this.db.prepare('DELETE FROM qr_codes WHERE id = ?').run(id).changes > 0;
  }

  listAssistantAgents() {
    return this.db.prepare('SELECT * FROM assistant_agents ORDER BY updated_at DESC, id').all().map(row => ({
      ...JSON.parse(row.config_json), id: row.id, revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at,
    }));
  }

  getAssistantAgent(id) {
    if (typeof id !== 'string') return null;
    return this.listAssistantAgents().find(item => item.id === id) || null;
  }

  saveAssistantAgent(input) {
    return this.db.transaction(() => {
      const current = input.id ? this.getAssistantAgent(input.id) : null;
      if (input.id && !current) throw new Error('智能体或编排不存在');
      const config = normalizeAssistantAgent(input, this);
      if (current && current.kind !== config.kind) throw new Error('已创建的配置不能更改类型');
      const id = current?.id || randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO assistant_agents (id, config_json, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
        config_json = excluded.config_json, revision = excluded.revision, updated_at = excluded.updated_at`)
        .run(id, JSON.stringify(config), (current?.revision || 0) + 1, current?.createdAt || now, now);
      return this.getAssistantAgent(id);
    })();
  }

  listAssistantAgentGroups() {
    const counts = new Map();
    for (const agent of this.listAssistantAgents()) {
      if (agent.groupId) counts.set(agent.groupId, (counts.get(agent.groupId) || 0) + 1);
    }
    return this.db.prepare('SELECT id, name, created_at AS createdAt, updated_at AS updatedAt FROM assistant_agent_groups ORDER BY name COLLATE NOCASE')
      .all().map(group => ({ ...group, itemCount: counts.get(group.id) || 0 }));
  }

  saveAssistantAgentGroup({ id = randomUUID(), name }) {
    const current = this.db.prepare('SELECT created_at FROM assistant_agent_groups WHERE id = ?').get(id);
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO assistant_agent_groups (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at
    `).run(id, name, current?.created_at || now, now);
    return this.listAssistantAgentGroups().find(group => group.id === id);
  }

  deleteAssistantAgentGroup(id) {
    return this.db.transaction(() => {
      const group = this.db.prepare('SELECT id FROM assistant_agent_groups WHERE id = ?').get(id);
      if (!group) return false;
      if (this.listAssistantAgents().some(agent => agent.groupId === id)) throw new Error('请先将该分组中的配置移到其他分组，再删除分组');
      return this.db.prepare('DELETE FROM assistant_agent_groups WHERE id = ?').run(id).changes > 0;
    })();
  }

  deleteAssistantAgent(id) {
    if (this.listAssistantAgents().some(item => item.kind === 'orchestration'
      && (item.mode === 'autonomous' ? item.members.includes(id) : item.steps.some(step => step.agentId === id)))) throw new Error('此智能体仍被协作编排引用，请先调整编排或停用智能体');
    if (this.list('workflows').some(workflow => workflow.steps.some(step => step.assistantTarget === id))) {
      const kind = this.getAssistantAgent(id)?.kind === 'agent' ? '智能体' : '编排';
      throw new Error(`此${kind}仍被本地工作流引用，请先调整工作流`);
    }
    return this.db.prepare('DELETE FROM assistant_agents WHERE id = ?').run(id).changes > 0;
  }

  listAssistantProjects() {
    return this.db.prepare(`
      SELECT id, name, directory, memory_project_id AS memoryProjectId, default_assistant_target AS defaultAssistantTarget,
        (SELECT name FROM assistant_memory_projects WHERE id = assistant_projects.memory_project_id) AS memoryProjectName,
        repositories_json AS repositoriesJson, knowledge_base_ids_json AS knowledgeBaseIdsJson, run_configs_json AS runConfigsJson, created_at AS createdAt, updated_at AS updatedAt,
        last_used_at AS lastUsedAt
      FROM assistant_projects ORDER BY last_used_at DESC, updated_at DESC
    `).all().map(parseAssistantProject);
  }

  getAssistantProject(id) {
    const project = this.db.prepare(`
      SELECT id, name, directory, memory_project_id AS memoryProjectId, default_assistant_target AS defaultAssistantTarget,
        (SELECT name FROM assistant_memory_projects WHERE id = assistant_projects.memory_project_id) AS memoryProjectName,
        repositories_json AS repositoriesJson, knowledge_base_ids_json AS knowledgeBaseIdsJson, run_configs_json AS runConfigsJson, created_at AS createdAt, updated_at AS updatedAt,
        last_used_at AS lastUsedAt
      FROM assistant_projects WHERE id = ?
    `).get(id);
    return project ? parseAssistantProject(project) : null;
  }

  saveAssistantProject({ id = randomUUID(), name, directory, repositories = [], memoryProjectId, knowledgeBaseIds, runCommand, runConfigs, defaultAssistantTarget }) {
    const now = new Date().toISOString();
    const current = this.db.prepare('SELECT created_at AS createdAt, last_used_at AS lastUsedAt, memory_project_id AS memoryProjectId, knowledge_base_ids_json AS knowledgeBaseIdsJson, run_configs_json AS runConfigsJson, default_assistant_target AS defaultAssistantTarget FROM assistant_projects WHERE id = ?').get(id);
    if (defaultAssistantTarget === undefined) defaultAssistantTarget = current?.defaultAssistantTarget || 'project';
    if (defaultAssistantTarget !== 'project' && defaultAssistantTarget !== current?.defaultAssistantTarget && !this.getAssistantAgent(defaultAssistantTarget)?.enabled) {
      throw new Error('所选默认智能体或协作编排不存在或已停用，请重新选择');
    }
    let knowledgeBaseIdsJson = current?.knowledgeBaseIdsJson || null;
    if (knowledgeBaseIds !== undefined) {
      if (knowledgeBaseIds !== null) {
        const allowed = new Set(knowledgeChoices(this.getSettings()).map(item => item.id));
        if (!Array.isArray(knowledgeBaseIds) || knowledgeBaseIds.length > 20 || knowledgeBaseIds.some(value => typeof value !== 'string' || !allowed.has(value))) {
          throw new Error('所选知识库已变化，请刷新后重新选择');
        }
      }
      knowledgeBaseIdsJson = knowledgeBaseIds === null ? null : JSON.stringify([...new Set(knowledgeBaseIds)]);
    }
    memoryProjectId ??= current?.memoryProjectId || '';
    if (runConfigs === undefined && runCommand !== undefined) runConfigs = runCommand ? [{ name: '运行项目', command: runCommand }] : [];
    const runConfigsJson = runConfigs === undefined ? current?.runConfigsJson || '[]' : JSON.stringify(runConfigs);
    if (memoryProjectId && !this.getAssistantMemoryProject(memoryProjectId)) throw new Error('所选记忆项目不存在');
    this.db.prepare(`
      INSERT INTO assistant_projects (id, name, directory, repositories_json, memory_project_id, knowledge_base_ids_json, run_configs_json, default_assistant_target, created_at, updated_at, last_used_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, directory = excluded.directory, repositories_json = excluded.repositories_json,
        memory_project_id = excluded.memory_project_id, knowledge_base_ids_json = excluded.knowledge_base_ids_json, run_configs_json = excluded.run_configs_json,
        default_assistant_target = excluded.default_assistant_target, updated_at = excluded.updated_at
    `).run(id, name, directory, JSON.stringify(repositories), memoryProjectId, knowledgeBaseIdsJson, runConfigsJson, defaultAssistantTarget, current?.createdAt || now, now, current?.lastUsedAt || now);
    return this.getAssistantProject(id);
  }

  listAssistantMemoryProjects() {
    const projects = this.listAssistantProjects();
    return this.db.prepare('SELECT id, name, description, created_at AS createdAt, updated_at AS updatedAt FROM assistant_memory_projects ORDER BY updated_at DESC')
      .all().map((item) => this.assistantMemoryProjectDetails(item, projects));
  }

  getAssistantMemoryProject(id) {
    const item = this.db.prepare('SELECT id, name, description, created_at AS createdAt, updated_at AS updatedAt FROM assistant_memory_projects WHERE id = ?').get(id);
    return item ? this.assistantMemoryProjectDetails(item, this.listAssistantProjects()) : null;
  }

  assistantMemoryProjectDetails(item, projects) {
    const linkedProjects = projects.filter((project) => project.memoryProjectId === item.id);
    const storedRepositories = this.db.prepare("SELECT DISTINCT repository_path AS path FROM assistant_development_knowledge WHERE project_id = ? AND repository_path != '' AND status != 'deleted'").all(item.id);
    const paths = [...new Set([...linkedProjects.flatMap((project) => [project.directory, ...project.repositories.map((repository) => repository.path)]), ...storedRepositories.map((repository) => repository.path)].filter(Boolean))];
    const { count: knowledgeCount } = this.db.prepare("SELECT count(*) AS count FROM assistant_development_knowledge WHERE project_id = ? AND status != 'deleted'").get(item.id);
    return { ...item, linkedProjects: linkedProjects.map(({ id, name }) => ({ id, name })), knowledgeCount,
      repositories: paths.map((directory) => ({ path: directory, name: path.basename(directory) })) };
  }

  saveAssistantMemoryProject({ id = randomUUID(), name, description = '' }) {
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO assistant_memory_projects (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, updated_at = excluded.updated_at`)
      .run(id, name, description, now, now);
    return this.getAssistantMemoryProject(id);
  }

  deleteAssistantMemoryProject(id) {
    const project = this.getAssistantMemoryProject(id);
    if (!project) return false;
    if (project.linkedProjects.length || project.knowledgeCount) throw new Error('请先解除在线助手项目关联，并移走或删除该记忆项目中的记忆');
    return this.db.prepare('DELETE FROM assistant_memory_projects WHERE id = ?').run(id).changes > 0;
  }

  listAssistantDevelopmentKnowledge({ projectId = '', repositoryPath = '', query = '' } = {}) {
    const rows = this.db.prepare(`
      SELECT id, scope, project_id AS projectId, repository_path AS repositoryPath, kind, title, content,
        source, status, usage_mode AS usageMode, created_at AS createdAt, updated_at AS updatedAt
      FROM assistant_development_knowledge
      WHERE status != 'deleted'
        AND ((@projectId = '' AND project_id = '') OR (@projectId != '' AND (project_id = '' OR project_id = @projectId)))
        AND (@repositoryPath = '' OR repository_path = '' OR repository_path = @repositoryPath)
        AND (@query = '' OR instr(lower(title), lower(@query)) > 0 OR instr(lower(content), lower(@query)) > 0)
      ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, updated_at DESC
    `).all({ projectId, repositoryPath, query: String(query || '').trim() });
    return rows;
  }

  getAssistantDevelopmentKnowledge(id) {
    return this.db.prepare(`
      SELECT id, scope, project_id AS projectId, repository_path AS repositoryPath, kind, title, content,
        source, status, usage_mode AS usageMode, created_at AS createdAt, updated_at AS updatedAt
      FROM assistant_development_knowledge WHERE id = ? AND status != 'deleted'
    `).get(id) || null;
  }

  saveAssistantDevelopmentKnowledge(item) {
    const id = item.id || randomUUID();
    const now = new Date().toISOString();
    const current = this.db.prepare('SELECT created_at AS createdAt, usage_mode AS usageMode FROM assistant_development_knowledge WHERE id = ?').get(id);
    const usageMode = item.usageMode ?? current?.usageMode ?? 'retrieval';
    if (!['always', 'retrieval'].includes(usageMode)) throw new Error('记忆使用方式无效');
    this.db.prepare(`
      INSERT INTO assistant_development_knowledge (
        id, scope, project_id, repository_path, kind, title, content, source, status, usage_mode, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET scope = excluded.scope, project_id = excluded.project_id,
        repository_path = excluded.repository_path, kind = excluded.kind, title = excluded.title,
        content = excluded.content, source = excluded.source, status = excluded.status, usage_mode = excluded.usage_mode, updated_at = excluded.updated_at
    `).run(id, item.scope, item.projectId || '', item.repositoryPath || '', item.kind, item.title, item.content,
      item.source || 'manual', item.status || 'active', usageMode, current?.createdAt || now, now);
    return this.getAssistantDevelopmentKnowledge(id);
  }

  setAssistantKnowledgeUsage(ids, usageMode) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some((id) => typeof id !== 'string' || !id) || !['always', 'retrieval'].includes(usageMode)) throw new Error('批量记忆设置无效');
    return this.db.transaction(() => {
      const update = this.db.prepare("UPDATE assistant_development_knowledge SET usage_mode = ?, updated_at = ? WHERE id = ? AND status = 'active'");
      const now = new Date().toISOString();
      for (const id of new Set(ids)) {
        if (!update.run(usageMode, now, id).changes) throw new Error('所选记忆不存在或尚未确认，请刷新后重试');
      }
      return [...new Set(ids)].map((id) => this.getAssistantDevelopmentKnowledge(id));
    })();
  }

  deleteAssistantDevelopmentKnowledge(id) {
    return this.db.prepare("UPDATE assistant_development_knowledge SET status = 'deleted', updated_at = ? WHERE id = ? AND status != 'deleted'")
      .run(new Date().toISOString(), id).changes > 0;
  }

  touchAssistantProject(id) {
    const now = new Date().toISOString();
    return this.db.prepare('UPDATE assistant_projects SET last_used_at = ?, updated_at = ? WHERE id = ?')
      .run(now, now, id).changes > 0;
  }

  deleteAssistantProject(id) {
    return this.db.transaction(() => {
      this.db.prepare("DELETE FROM robot_development WHERE json_extract(value,'$.projectId')=?").run(id);
      this.db.prepare('DELETE FROM workbench_issues WHERE project_id=?').run(id);
      return this.db.prepare('DELETE FROM assistant_projects WHERE id = ?').run(id).changes > 0;
    })();
  }

  createAssistantInteraction({
    id = randomUUID(), taskId, chatId, type = 'confirmation', title, message, options, expiresAt,
  }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO assistant_interactions (
        id, task_id, chat_id, type, title, message, options_json, status,
        response_json, created_at, expires_at, responded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '{}', ?, ?, '')
    `).run(id, taskId, chatId, type, title, message, JSON.stringify(options), now, expiresAt);
    return this.getAssistantInteraction(id);
  }

  getAssistantInteraction(id) {
    const row = this.db.prepare(`
      SELECT id, task_id AS taskId, chat_id AS chatId, type, title, message,
        options_json AS optionsJson, status, response_json AS responseJson,
        created_at AS createdAt, expires_at AS expiresAt, responded_at AS respondedAt
      FROM assistant_interactions WHERE id = ?
    `).get(id);
    return row ? this.parseAssistantInteraction(row) : null;
  }

  listAssistantInteractions({ taskId = '', chatId = '', status = '' } = {}) {
    const conditions = [];
    const values = [];
    if (taskId) { conditions.push('task_id = ?'); values.push(taskId); }
    if (chatId) { conditions.push('chat_id = ?'); values.push(chatId); }
    if (status) { conditions.push('status = ?'); values.push(status); }
    const rows = this.db.prepare(`
      SELECT id, task_id AS taskId, chat_id AS chatId, type, title, message,
        options_json AS optionsJson, status, response_json AS responseJson,
        created_at AS createdAt, expires_at AS expiresAt, responded_at AS respondedAt
      FROM assistant_interactions
      ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY created_at ASC
    `).all(...values);
    return rows.map((row) => this.parseAssistantInteraction(row));
  }

  parseAssistantInteraction(row) {
    let options = [];
    let response = {};
    try { options = JSON.parse(row.optionsJson || '[]'); } catch {}
    try { response = JSON.parse(row.responseJson || '{}'); } catch {}
    const { optionsJson, responseJson, ...interaction } = row;
    return { ...interaction, options, response };
  }

  respondAssistantInteraction(id, chatId, response, status = 'answered') {
    if (!['answered', 'rejected'].includes(status)) throw new Error('确认响应状态无效');
    const now = new Date().toISOString();
    return this.db.transaction(() => {
      const interaction = this.getAssistantInteraction(id);
      if (!interaction || interaction.chatId !== chatId) return null;
      if (interaction.status !== 'pending') return interaction;
      if (Date.parse(interaction.expiresAt) <= Date.now()) {
        this.db.prepare(`
          UPDATE assistant_interactions SET status = 'expired', responded_at = ?
          WHERE id = ? AND status = 'pending'
        `).run(now, id);
        return this.getAssistantInteraction(id);
      }
      this.db.prepare(`
        UPDATE assistant_interactions SET status = ?, response_json = ?, responded_at = ?
        WHERE id = ? AND status = 'pending'
      `).run(status, JSON.stringify(response || {}), now, id);
      return this.getAssistantInteraction(id);
    })();
  }

  cancelAssistantInteractions({ taskId = '', chatId = '', status = 'cancelled' } = {}) {
    if (!taskId && !chatId) return 0;
    if (!['cancelled', 'expired'].includes(status)) throw new Error('确认取消状态无效');
    const conditions = ["status = 'pending'"];
    const values = [status, new Date().toISOString()];
    if (taskId) { conditions.push('task_id = ?'); values.push(taskId); }
    if (chatId) { conditions.push('chat_id = ?'); values.push(chatId); }
    return this.db.prepare(`
      UPDATE assistant_interactions SET status = ?, responded_at = ?
      WHERE ${conditions.join(' AND ')}
    `).run(...values).changes;
  }

  getSessionSettings(profile = 'client') {
    const row = this.db.prepare('SELECT value FROM session_preferences WHERE profile = ?').get(profile);
    return { ...DEFAULT_SESSION_SETTINGS, ...(row ? JSON.parse(row.value) : {}) };
  }

  saveSessionSettings(profile, settings) {
    const value = { ...DEFAULT_SESSION_SETTINGS, ...settings };
    this.db.prepare(`
      INSERT INTO session_preferences (profile, value) VALUES (?, ?)
      ON CONFLICT(profile) DO UPDATE SET value = excluded.value
    `).run(profile, JSON.stringify(value));
    return value;
  }

  getScopedAgentSession(profile, conversationKey, agent, model, maxAgeMs = 0) {
    const row = this.db.prepare(`
      SELECT agent, model, session_id, updated_at FROM scoped_agent_sessions
      WHERE profile = ? AND conversation_key = ?
    `).get(profile, conversationKey);
    if (!row) return null;
    if (maxAgeMs > 0 && Date.now() - Date.parse(row.updated_at) > maxAgeMs) {
      this.db.prepare('DELETE FROM scoped_agent_sessions WHERE profile = ? AND conversation_key = ?')
        .run(profile, conversationKey);
      return null;
    }
    if (row.agent !== agent || row.model !== model) return null;
    return row.session_id;
  }

  saveScopedAgentSession(profile, conversationKey, agent, model, sessionId, metadata = {}) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO scoped_agent_sessions (
        profile, conversation_key, agent, model, session_id, updated_at,
        conversation_type, conversation_id, conversation_title, sender_staff_id, sender_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(profile, conversation_key) DO UPDATE SET
        agent = excluded.agent,
        model = excluded.model,
        session_id = excluded.session_id,
        updated_at = excluded.updated_at,
        conversation_type = excluded.conversation_type,
        conversation_id = excluded.conversation_id,
        conversation_title = excluded.conversation_title,
        sender_staff_id = excluded.sender_staff_id,
        sender_name = excluded.sender_name
    `).run(
      profile,
      conversationKey,
      agent,
      model,
      sessionId,
      now,
      String(metadata.conversationType || ''),
      String(metadata.conversation || ''),
      String(metadata.conversationTitle || ''),
      String(metadata.senderStaffId || ''),
      String(metadata.sender || ''),
    );
    this.db.prepare(`
      DELETE FROM scoped_agent_sessions WHERE profile = ? AND conversation_key IN (
        SELECT conversation_key FROM scoped_agent_sessions WHERE profile = ?
        ORDER BY updated_at DESC LIMIT -1 OFFSET 500
      )
    `).run(profile, profile);
  }

  deleteScopedAgentSession(profile, conversationKey, conversation = '') {
    return this.db.prepare('DELETE FROM scoped_agent_sessions WHERE profile = ? AND (conversation_key = ? OR (? != \'\' AND conversation_id = ?))')
      .run(profile, conversationKey, conversation, conversation).changes;
  }

  listScopedAgentSessions(profile, maxAgeMs = 0) {
    if (maxAgeMs > 0) {
      const threshold = new Date(Date.now() - maxAgeMs).toISOString();
      this.db.prepare('DELETE FROM scoped_agent_sessions WHERE profile = ? AND updated_at < ?').run(profile, threshold);
    }
    return this.db.prepare(`
      SELECT conversation_type AS conversationType, conversation_id AS conversation,
        conversation_title AS conversationTitle, sender_staff_id AS senderStaffId,
        sender_name AS sender, updated_at AS updatedAt
      FROM scoped_agent_sessions WHERE profile = ? ORDER BY updated_at DESC
    `).all(profile);
  }

  resetScopedAgentSessionsByGroup(profile, conversationType, conversation) {
    return this.db.prepare(`
      DELETE FROM scoped_agent_sessions
      WHERE profile = ? AND conversation_type = ? AND conversation_id = ?
    `).run(profile, conversationType, conversation).changes;
  }

  resetScopedAgentSessionsByStaff(profile, staffId) {
    return this.db.prepare(`
      DELETE FROM scoped_agent_sessions
      WHERE profile = ? AND sender_staff_id = ?
    `).run(profile, staffId).changes;
  }

  saveMessage(scope, message) {
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO messages (id, scope, received_at, value) VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          scope = excluded.scope,
          received_at = excluded.received_at,
          value = excluded.value
      `).run(message.id, scope, message.receivedAt, JSON.stringify(message));
      this.db.prepare(`
        DELETE FROM messages
        WHERE scope = ? AND id NOT IN (
          SELECT id FROM messages WHERE scope = ? ORDER BY received_at DESC, rowid DESC LIMIT 1000
        )
      `).run(scope, scope);
    })();
    return message;
  }

  listMessages(scope) {
    return this.db.prepare(`
      SELECT value FROM messages WHERE scope = ? ORDER BY received_at DESC, rowid DESC LIMIT 1000
    `).all(scope).map((row) => JSON.parse(row.value));
  }

  clearMessages(scope) {
    return this.db.prepare('DELETE FROM messages WHERE scope = ?').run(scope).changes;
  }

  listTextWorkspaceDocuments() {
    return this.db.prepare(`
      SELECT id, name, location_json, state_json, ai_json, created_at AS createdAt, updated_at AS updatedAt
      FROM text_workspace_documents ORDER BY updated_at DESC, created_at ASC
    `).all().map(row => ({
      id: row.id,
      name: row.name,
      location: JSON.parse(row.location_json || '{}'),
      ...JSON.parse(row.state_json || '{}'),
      ai: JSON.parse(row.ai_json || 'null'),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  saveTextWorkspaceDocument(document) {
    const id = String(document?.id || '').trim();
    const name = String(document?.name || '').trim();
    if (!id || id.length > 120 || !name || name.length > 255) throw new Error('文本工作区记录无效');
    const now = new Date().toISOString();
    const current = this.db.prepare('SELECT created_at FROM text_workspace_documents WHERE id = ?').get(id);
    const location = document.location && typeof document.location === 'object' ? document.location : {};
    const state = document.state && typeof document.state === 'object' ? document.state : {};
    const ai = document.ai && typeof document.ai === 'object' ? document.ai : null;
    const value = {
      id, name, location, ...state, ai,
      createdAt: current?.created_at || now, updatedAt: now,
    };
    if (JSON.stringify(value).length > 3 * 1024 * 1024) throw new Error('文本工具记录过大');
    this.db.prepare(`
      INSERT INTO text_workspace_documents(id,name,location_json,state_json,ai_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, location_json=excluded.location_json,
        state_json=excluded.state_json, ai_json=excluded.ai_json, updated_at=excluded.updated_at
    `).run(id, name, JSON.stringify(location), JSON.stringify(state), JSON.stringify(ai), value.createdAt, now);
    return value;
  }

  deleteTextWorkspaceDocument(id) {
    return this.db.prepare('DELETE FROM text_workspace_documents WHERE id = ?').run(String(id || '')).changes > 0;
  }

  getTextWorkspaceSession() {
    const row = this.db.prepare('SELECT value FROM text_workspace_meta WHERE id = ?').get('session');
    try { return row ? JSON.parse(row.value) : {}; } catch { return {}; }
  }

  saveTextWorkspaceSession(value) {
    const session = value && typeof value === 'object' ? value : {};
    this.db.prepare(`
      INSERT INTO text_workspace_meta(id,value) VALUES('session',?)
      ON CONFLICT(id) DO UPDATE SET value=excluded.value
    `).run(JSON.stringify(session));
    return session;
  }

  listMessageMediaIds() {
    return this.db.prepare('SELECT value FROM messages').all().flatMap((row) => {
      const message = JSON.parse(row.value);
      return [...(message.imageAttachments || []), ...(message.mediaAttachments || [])].map((item) => item.id).filter(Boolean);
    });
  }

  list(kind) {
    const table = this.table(kind);
    return this.db.prepare(`SELECT value FROM ${table} ORDER BY created_at`).all()
      .map((row) => JSON.parse(row.value));
  }

  get(kind, id) {
    const table = this.table(kind);
    const row = this.db.prepare(`SELECT value FROM ${table} WHERE id = ?`).get(id);
    return row ? JSON.parse(row.value) : null;
  }

  save(kind, input) {
    const table = this.table(kind);
    const now = new Date().toISOString();
    const existing = input.id ? this.db.prepare(`SELECT created_at FROM ${table} WHERE id = ?`).get(input.id) : null;
    const value = { ...input, id: existing ? input.id : randomUUID() };
    this.db.prepare(`
      INSERT INTO ${table} (id, value, created_at, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(value.id, JSON.stringify(value), existing?.created_at || now, now);
    return value;
  }

  delete(kind, id) {
    const table = this.table(kind);
    return this.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id).changes > 0;
  }

  registerDevice({ id, staffId, name }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO devices (id, staff_id, name, enabled, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, 1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        staff_id = excluded.staff_id,
        name = excluded.name,
        last_seen_at = excluded.last_seen_at
    `).run(id, staffId, name, now, now);
    return this.getDevice(id);
  }

  getDevice(id) {
    const row = this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    return row ? this.formatDevice(row) : null;
  }

  listDevices() {
    return this.db.prepare('SELECT * FROM devices ORDER BY last_seen_at DESC, first_seen_at DESC')
      .all().map((row) => this.formatDevice(row));
  }

  setDeviceEnabled(id, enabled) {
    return this.db.prepare('UPDATE devices SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id).changes > 0;
  }

  touchDevice(id) {
    return this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(new Date().toISOString(), id).changes > 0;
  }

  formatDevice(row) {
    return {
      id: row.id,
      staffId: row.staff_id,
      name: row.name,
      enabled: row.enabled === 1,
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
    };
  }

  table(kind) {
    if (kind === 'rules') return 'rules';
    if (kind === 'workflows') return 'workflows';
    throw new Error('未知的自动化数据类型');
  }

  close() {
    this.db.close();
  }
}

module.exports = { ExecutionStore, DEFAULT_SETTINGS };
