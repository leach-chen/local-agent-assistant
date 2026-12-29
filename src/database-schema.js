'use strict';

const SCHEMA_VERSION = 9;
const PLAN_SQL = `CREATE TABLE IF NOT EXISTS robot_development (
  profile TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY (profile, id)
);
CREATE TABLE IF NOT EXISTS workbench_issues (
  profile TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, updated INTEGER NOT NULL,
  PRIMARY KEY(profile,project_id,id)
);
CREATE TABLE IF NOT EXISTS assistant_plans (
  profile TEXT NOT NULL, chat_id TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY (profile, chat_id)
);`;
const APPLICATION_ID = 0x4c414131; // LAA1: first public database format.

const ASSISTANT_HISTORY_SQL = `
CREATE TABLE assistant_chats (
  profile TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
  updated_at TEXT NOT NULL, deleted_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (profile, id)
);
CREATE TABLE assistant_chat_messages (
  sequence INTEGER PRIMARY KEY,
  profile TEXT NOT NULL, chat_id TEXT NOT NULL, id TEXT NOT NULL,
  position REAL NOT NULL, value TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
  server_owned INTEGER NOT NULL DEFAULT 0,
  UNIQUE (profile, chat_id, id)
);
CREATE INDEX assistant_chat_messages_page ON assistant_chat_messages(profile, chat_id, position, sequence);
CREATE INDEX assistant_chats_recent ON assistant_chats(profile, deleted_at, updated_at DESC);
`;

const SCHEMA_SQL = `
CREATE TABLE assistant_agent_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE assistant_agents (
  id TEXT PRIMARY KEY, config_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE assistant_development_knowledge (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  repository_path TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  usage_mode TEXT NOT NULL DEFAULT 'retrieval'
);

CREATE TABLE assistant_interactions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  options_json TEXT NOT NULL,
  status TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  responded_at TEXT NOT NULL
);

CREATE TABLE assistant_memory_projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE assistant_projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE, directory TEXT NOT NULL COLLATE NOCASE,
  repositories_json TEXT NOT NULL DEFAULT '[]', memory_project_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_used_at TEXT NOT NULL,
  knowledge_base_ids_json TEXT DEFAULT NULL, run_configs_json TEXT NOT NULL DEFAULT '[]',
  default_assistant_target TEXT NOT NULL DEFAULT 'project'
);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  staff_id TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE markdown_document_categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE markdown_documents (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  category_id TEXT NOT NULL DEFAULT ''
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  received_at TEXT NOT NULL,
  value TEXT NOT NULL
);

CREATE TABLE navigation_categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE,
  parent_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE navigation_links (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE qr_codes (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE request_categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE rules (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE saved_requests (
  id TEXT PRIMARY KEY,
  category_id TEXT NOT NULL,
  value TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (category_id) REFERENCES request_categories(id) ON DELETE CASCADE
);

CREATE TABLE scoped_agent_sessions (
  profile TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  agent TEXT NOT NULL,
  model TEXT NOT NULL,
  session_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  conversation_type TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL DEFAULT '',
  sender_staff_id TEXT NOT NULL DEFAULT '',
  sender_name TEXT NOT NULL DEFAULT '',
  conversation_title TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (profile, conversation_key)
);

CREATE TABLE text_workspace_documents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  location_json TEXT NOT NULL DEFAULT '{}',
  state_json TEXT NOT NULL DEFAULT '{}',
  ai_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE text_workspace_meta (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE session_preferences (
  profile TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value TEXT NOT NULL
);

CREATE TABLE smart_experiences (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE smart_favorites (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE workflows (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX assistant_development_knowledge_scope
  ON assistant_development_knowledge(scope, project_id, repository_path, status, updated_at DESC);

CREATE INDEX assistant_interactions_chat
  ON assistant_interactions(chat_id, status, created_at);

CREATE INDEX assistant_interactions_task
  ON assistant_interactions(task_id, status, created_at);

CREATE INDEX assistant_projects_memory ON assistant_projects(memory_project_id);

CREATE INDEX assistant_projects_recent ON assistant_projects(last_used_at DESC, updated_at DESC);

CREATE INDEX markdown_documents_category ON markdown_documents(category_id, updated_at DESC);

CREATE INDEX markdown_documents_updated ON markdown_documents(updated_at DESC);

CREATE INDEX messages_scope_received_at ON messages(scope, received_at DESC);

CREATE INDEX navigation_categories_parent
  ON navigation_categories(parent_id, name COLLATE NOCASE);

CREATE UNIQUE INDEX navigation_categories_parent_name
  ON navigation_categories(parent_id, name COLLATE NOCASE);

CREATE INDEX navigation_links_updated ON navigation_links(updated_at DESC);

CREATE INDEX qr_codes_created ON qr_codes(created_at ASC);

CREATE INDEX saved_requests_category ON saved_requests(category_id, updated_at DESC);

CREATE INDEX scoped_agent_sessions_group
  ON scoped_agent_sessions(profile, conversation_type, conversation_id);

CREATE INDEX scoped_agent_sessions_updated_at
  ON scoped_agent_sessions(profile, updated_at DESC);

CREATE INDEX text_workspace_documents_updated
  ON text_workspace_documents(updated_at DESC);

CREATE INDEX smart_experiences_updated ON smart_experiences(updated_at DESC);

CREATE INDEX smart_favorites_updated ON smart_favorites(updated_at DESC);
`;

module.exports = { SCHEMA_VERSION, APPLICATION_ID, SCHEMA_SQL: SCHEMA_SQL + ASSISTANT_HISTORY_SQL + PLAN_SQL, ASSISTANT_HISTORY_SQL, PLAN_SQL };
