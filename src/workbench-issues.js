'use strict';

function readIssue(db, profile, projectId, id) {
  const row = db
    .prepare('SELECT value FROM workbench_issues WHERE profile=? AND project_id=? AND id=?')
    .get(profile, projectId, id);
  return row && JSON.parse(row.value);
}

function writeIssue(db, profile, projectId, item) {
  db.prepare('INSERT OR REPLACE INTO workbench_issues(profile,project_id,id,value,updated) VALUES(?,?,?,?,?)').run(
    profile,
    projectId,
    item.id,
    JSON.stringify(item),
    item.updated
  );
}

// Keep the runner's evidence separate from hand-written delivery notes.
// Only the plan explicitly started by this card drives its lifecycle.
function syncIssue(db, profile, plan) {
  if (!plan.issueId) return;
  const item = readIssue(db, profile, plan.projectId, plan.issueId);
  if (!item || item.run?.planId !== plan.id || item.run.chatId !== plan.chatId || item.acceptedAt) return;
  const finished = plan.steps.filter((step) => step.status === 'completed');
  const pending = plan.steps.find((step) => step.status !== 'completed');
  const files = [...new Set(plan.attempts.flatMap((a) => a.changedFiles || []))];
  const checks = plan.attempts
    .filter((a) => a.evidence)
    .map((a) => ({
      title: a.title,
      name: a.evidence.name,
      code: a.evidence.code,
      output: a.evidence.output.slice(-600),
    }));
  item.run = {
    planId: plan.id,
    chatId: plan.chatId,
    status: plan.status,
    done: finished.length,
    total: plan.steps.length,
    current: pending?.title || '',
    notice: plan.notice || '',
    files: files.slice(0, 150),
    fileCount: files.length,
    checks: checks.slice(-20),
    checkCount: checks.length,
    summaries: plan.steps
      .filter((step) => step.summary)
      .map((step) => ({ title: step.title, summary: step.summary.slice(0, 450) })),
  };
  item.state = plan.status === 'completed' ? '待验收' : plan.status === 'draft' ? '待处理' : '开发中';
  item.updated = Math.max(Date.now(), item.updated + 1);
  writeIssue(db, profile, plan.projectId, item);
}

function changedFiles(entries) {
  const files = new Set();
  for (const entry of entries) {
    if (entry.status === 'failed') continue;
    for (const file of entry.files || []) {
      if (file.action !== 'read' && typeof file.path === 'string' && file.path)
        files.add(file.path.slice(0, 1024));
    }
    if (!entry.files?.length && entry.kind === 'file') {
      const match = String(entry.title).match(/(?:更新|修改|新增|删除)文件[：:]\s*(.+?)(?:\s*·.*)?$/);
      if (match) files.add(match[1]);
    }
  }
  return [...files].slice(0, 150);
}

function detachIssueChat(db, profile, chatId) {
  const rows = db
    .prepare(
      "SELECT project_id,value FROM workbench_issues WHERE profile=? AND EXISTS (SELECT 1 FROM json_each(workbench_issues.value,'$.chats') AS c WHERE c.value=?)"
    )
    .all(profile, chatId);
  for (const row of rows) {
    const item = JSON.parse(row.value);
    item.chats = item.chats.filter((id) => id !== chatId);
    if (item.run?.chatId === chatId) {
      delete item.run;
      if (!item.acceptedAt) item.state = '待处理';
    }
    item.updated = Math.max(Date.now(), item.updated + 1);
    writeIssue(db, profile, row.project_id, item);
  }
}

module.exports = { readIssue, writeIssue, syncIssue, changedFiles, detachIssueChat };
