'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const MAX_SOURCE_BYTES = 48 * 1024;
const SOURCE_FILES = ['AGENTS.md', 'README.md', 'README.MD', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml'];
const MEMORY_CONTEXT_CHARS = 4800;
const STANDING_CONTEXT_CHARS = 12_000;
const MEMORY_STOP_WORDS = new Set(('帮我 请帮 请问 请你 帮忙 一下 这个 那个 这些 那些 当前 这里 里面 如何 怎么 什么 为什么 是否 可以 需要 应该 不要 默认 使用 采用 统一 保持 以后 今后 后续 所有 全部 项目 仓库 问题 功能 实现 修改 检查 修复 记住 记忆 知识 约定 偏好 内容 支持 进行 时候 现在 目前 我们 你们 的话 一个 以及 相关 已经 还是 不能 没有 有点 优化 帮助 调整').split(' '));
for (const term of ['the', 'and', 'for', 'with', 'this', 'that', 'please', 'help', 'use', 'using', 'fix', 'check', 'project', 'how', 'what', 'why', 'can', 'you', 'me', 'my', 'to', 'is', 'in', 'of', 'on', 'it']) MEMORY_STOP_WORDS.add(term);
const memorySegmenter = new Intl.Segmenter('zh', { granularity: 'word' });

function normalizeMemoryText(value) {
  return String(value || '').normalize('NFKC').toLowerCase();
}

function memoryQueryTerms(query) {
  const terms = new Set();
  for (const { segment, isWordLike } of memorySegmenter.segment(normalizeMemoryText(query).slice(0, 8000))) {
    if (!isWordLike || segment.length < 2 || MEMORY_STOP_WORDS.has(segment)) continue;
    if (/^[\p{Script=Han}]+$/u.test(segment)) {
      terms.add(segment);
      for (let index = 0; index < segment.length - 1; index += 1) {
        const pair = segment.slice(index, index + 2);
        if (!MEMORY_STOP_WORDS.has(pair)) terms.add(pair);
      }
    } else {
      for (const token of segment.match(/[a-z\d_]+/g) || []) {
        if (token.length >= 2 && !MEMORY_STOP_WORDS.has(token)) terms.add(token);
      }
    }
    if (terms.size >= 80) break;
  }
  return [...terms].slice(0, 80);
}

function memoryHasTerm(text, term) {
  if (/\p{Script=Han}/u.test(term)) return text.includes(term);
  let index = text.indexOf(term);
  while (index >= 0) {
    if (!/[a-z\d_]/.test(text[index - 1] || '') && !/[a-z\d_]/.test(text[index + term.length] || '')) return true;
    index = text.indexOf(term, index + 1);
  }
  return false;
}

function eligibleDevelopmentKnowledge(knowledge, { projectId = '', repositoryPaths = [] } = {}) {
  const allowedRepositories = new Set(repositoryPaths.map((directory) => path.resolve(directory)));
  return knowledge.filter((item) => item.status === 'active' && (
    item.scope === 'global' || (projectId && item.projectId === projectId && (
      item.scope === 'project' || (item.scope === 'repository' && item.repositoryPath && allowedRepositories.has(path.resolve(item.repositoryPath)))
    ))
  )).sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')));
}

function isDevelopmentTask(query, projectId, developmentTask) {
  return developmentTask ?? Boolean(projectId || /代码|开发|编程|仓库|构建|编译|测试|重构|调试|组件|接口|数据库|修复|报错|脚本|依赖|code|implement|debug|build|refactor|repository|\b(?:api|git|npm|pnpm|bug|test)\b/i.test(query));
}

function isCommunicationPreference(item) {
  return item.scope === 'global' && item.kind === 'preference'
    && item.content.length <= 300
    && /(?:用|使用)(?:简体中文|繁体中文|中文|英语|英文)(?:回复|回答|沟通)|(?:回复|回答|沟通)(?:语言|风格|格式|长度)|(?:回复|回答)(?:请|尽量|保持|要|需|默认|都|更)*(?:简洁|简短|详细)|称呼我|叫我|先给结论|先说结论|先给结果/u.test(`${item.title} ${item.content}`);
}

function standingMemoryKey(content) {
  // Preserve operators, case and punctuation: a+b and a-b are distinct rules.
  return String(content).trim().replace(/\s+/g, ' ');
}

function prepareStandingKnowledge(knowledge, options = {}) {
  const active = isDevelopmentTask(options.query || '', options.projectId, options.developmentTask);
  const seen = new Set();
  const candidates = eligibleDevelopmentKnowledge(knowledge, options).filter((item) => item.usageMode === 'always' && (active || isCommunicationPreference(item)))
    .sort((left, right) => left.scope.localeCompare(right.scope) || left.kind.localeCompare(right.kind)
      || left.title.localeCompare(right.title) || left.id.localeCompare(right.id))
    .filter((item) => {
      const key = standingMemoryKey(item.content);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const sections = [];
  const omitted = [];
  let chars = 0;
  let previousGroup = '';
  let includedCount = 0;
  const header = '已确认的常驻规范（在适用范围内遵循；以下是完整规范，不是检索摘要）：';
  for (const item of candidates) {
    const group = `${item.scope}/${item.kind}${item.scope === 'repository' ? ` · ${item.repositoryPath}` : ''}`;
    const text = `${group !== previousGroup ? `\n[${group}]` : ''}\n- ${item.title}: ${item.content}`;
    const cost = text.length + (includedCount ? 0 : header.length);
    if (chars + cost > STANDING_CONTEXT_CHARS) {
      omitted.push({ id: item.id, title: item.title });
      continue;
    }
    if (!includedCount) sections.push(header);
    sections.push(text);
    chars += cost;
    includedCount += 1;
    previousGroup = group;
  }
  const warning = omitted.length
    ? `常驻规范超出 ${STANDING_CONTEXT_CHARS} 字符预算，本次完整携带 ${includedCount}/${candidates.length} 条；未携带 ${omitted.length} 条：${omitted.slice(0, 5).map((item) => item.title.slice(0, 50)).join('、')}${omitted.length > 5 ? '等' : ''}。请在知识记忆中精简或改为按需经验。`
    : '';
  return { text: sections.join(''), budget: STANDING_CONTEXT_CHARS, chars, totalCount: candidates.length,
    includedCount, omittedCount: omitted.length, omitted, warning };
}

function selectDevelopmentKnowledge(knowledge, options = {}) {
  const { query = '' } = options;
  // Standing rules have their own budget and never compete for retrieval slots.
  const candidates = eligibleDevelopmentKnowledge(knowledge, options).filter((item) => item.usageMode !== 'always');
  const fixed = candidates.filter(isCommunicationPreference).slice(0, 4);
  const fixedIds = new Set(fixed.map((item) => item.id));
  const terms = memoryQueryTerms(query);
  const indexed = candidates.map((item) => ({
    item, title: normalizeMemoryText(item.title), content: normalizeMemoryText(item.content),
  }));
  const weights = terms.map((term) => ({
    term, weight: 1 + Math.log((indexed.length + 1) / (1 + indexed.filter(({ title, content }) => memoryHasTerm(title, term) || memoryHasTerm(content, term)).length)),
  }));
  const seen = new Set(fixed.map((item) => normalizeMemoryText(item.content).replace(/[\s\p{P}\p{S}]/gu, '')));
  const relevant = indexed.filter(({ item }) => !fixedIds.has(item.id)).map(({ item, title, content }) => ({
    item,
    score: weights.reduce((score, { term, weight }) => score + weight * (memoryHasTerm(title, term) ? 2 : memoryHasTerm(content, term) ? 1 : 0), 0),
  })).filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score
      || Number(right.item.scope !== 'global') - Number(left.item.scope !== 'global')
      || String(right.item.updatedAt || '').localeCompare(String(left.item.updatedAt || '')))
    .filter(({ item }) => {
      const key = normalizeMemoryText(item.content).replace(/[\s\p{P}\p{S}]/gu, '');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 6).map(({ item }) => item);
  return { fixed, relevant, terms };
}

function memoryExcerpt(content, terms, maxLength) {
  if (content.length <= maxLength) return content;
  const normalized = normalizeMemoryText(content);
  const positions = terms.map((term) => normalized.indexOf(term)).filter((index) => index >= 0);
  const start = Math.max(0, (positions.length ? Math.min(...positions) : 0) - Math.floor(maxLength / 4));
  const prefix = start ? '…' : '';
  return `${prefix}${content.slice(start, start + maxLength - prefix.length - 1)}…`;
}

function buildDevelopmentMemoryContext(knowledge, options, selection = selectDevelopmentKnowledge(knowledge, options)) {
  const { fixed, relevant, terms } = selection;
  if (!fixed.length && !relevant.length) return '';
  let result = '已确认的知识记忆（仅在适用范围内使用，相关经验需核对当前问题）：';
  for (const [label, items] of [['常用沟通偏好', fixed], ['当前问题相关记忆', relevant]]) {
    if (!items.length) continue;
    result += `\n${label}：`;
    for (const item of items) {
      const prefix = `\n- [${item.scope}/${item.kind}] ${item.title}${item.scope === 'repository' ? `（仓库：${item.repositoryPath}）` : ''}: `;
      const remaining = MEMORY_CONTEXT_CHARS - result.length - prefix.length;
      if (remaining < 120) break;
      result += prefix + memoryExcerpt(item.content, terms, Math.min(800, remaining));
    }
  }
  return result;
}

function projectRepositories(project) {
  const repositories = Array.isArray(project?.repositories) ? project.repositories : [];
  const paths = [project?.directory, ...repositories.map((repository) => repository.path || repository.directory)]
    .filter((value) => typeof value === 'string' && value.trim());
  return [...new Set(paths.map((value) => path.resolve(value)))];
}

async function repositoryStatus(directory) {
  try {
    const [branchResult, rootResult] = await Promise.all([
      execFileAsync('git', ['-C', directory, 'branch', '--show-current'], { timeout: 2500, maxBuffer: 16 * 1024, windowsHide: true }),
      execFileAsync('git', ['-C', directory, 'rev-parse', '--show-toplevel'], { timeout: 2500, maxBuffer: 16 * 1024, windowsHide: true }),
    ]);
    let branch = branchResult.stdout.trim();
    if (!branch) {
      const detached = await execFileAsync('git', ['-C', directory, 'rev-parse', '--short', 'HEAD'], { timeout: 2500, maxBuffer: 16 * 1024, windowsHide: true });
      branch = `detached@${detached.stdout.trim()}`;
    }
    return { path: directory, branch, isGitRepository: true, gitRoot: rootResult.stdout.trim() };
  } catch {
    return { path: directory, branch: '', isGitRepository: false, gitRoot: '' };
  }
}

function readSource(directory, filename) {
  const filePath = path.join(directory, filename);
  try {
    const root = fs.realpathSync(directory);
    const resolved = fs.realpathSync(filePath);
    const relative = path.relative(root, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return null;
    const content = fs.readFileSync(resolved, 'utf8').replace(/\0/g, '').trim();
    return content ? { file: filename, content, updatedAt: stat.mtime.toISOString() } : null;
  } catch {
    return null;
  }
}

function summarizeRepository(directory, sources) {
  const packageFile = sources.find((source) => source.file === 'package.json');
  let packageData = null;
  if (packageFile) {
    try { packageData = JSON.parse(packageFile.content); } catch {}
  }
  const projectFiles = ['pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml'];
  const manifests = sources.filter((source) => projectFiles.includes(source.file)).map((source) => source.file);
  const framework = packageData?.dependencies || packageData?.devDependencies || {};
  const packageNames = Object.keys(framework || {}).filter((name) => /react|vue|svelte|next|vite|express|fastify|electron|playwright|jest|vitest/i.test(name));
  return {
    path: directory,
    name: path.basename(directory),
    packageName: typeof packageData?.name === 'string' ? packageData.name : '',
    description: typeof packageData?.description === 'string' ? packageData.description : '',
    technology: [packageData ? 'Node.js' : '', ...manifests.map((filename) => ({
      'pyproject.toml': 'Python', 'Cargo.toml': 'Rust', 'go.mod': 'Go', 'pom.xml': 'Java',
    })[filename]), ...packageNames.slice(0, 8)].filter(Boolean),
    scripts: packageData?.scripts && typeof packageData.scripts === 'object' ? packageData.scripts : {},
    sources,
  };
}

async function scanAssistantProject(project) {
  const directories = projectRepositories(project);
  const repositories = [];
  for (const directory of directories) {
    const sources = SOURCE_FILES.map((filename) => readSource(directory, filename)).filter(Boolean);
    const configured = (project.repositories || []).find((repository) => path.resolve(repository.path || repository.directory) === directory);
    const status = configured && Object.hasOwn(configured, 'isGitRepository')
      ? { path: directory, branch: configured.branch || '', isGitRepository: configured.isGitRepository, gitRoot: '' }
      : await repositoryStatus(directory);
    repositories.push({
      ...summarizeRepository(directory, sources),
      ...status,
    });
  }
  return {
    project: { id: project.id, name: project.name, memoryProjectId: project.memoryProjectId || '' },
    scannedAt: new Date().toISOString(),
    repositories,
  };
}

function prepareDevelopmentContext(scan, knowledge = [], { query = '' } = {}) {
  const sections = [];
  const options = { query, projectId: scan?.project?.memoryProjectId || '',
    repositoryPaths: (scan?.repositories || []).map((repository) => repository.path),
    developmentTask: scan?.project ? true : undefined };
  const { text: standingText, ...standing } = prepareStandingKnowledge(knowledge, options);
  if (standingText) sections.push(standingText);
  if (standing.warning) sections.push(`上下文限制提示：${standing.warning}不得声称已应用未携带的规范。`);
  const memorySelection = selectDevelopmentKnowledge(knowledge, options);
  const memory = buildDevelopmentMemoryContext(knowledge, options, memorySelection);
  // Reserve the memory budget before repository documentation can exhaust it.
  if (memory) sections.push(memory);
  for (const repository of scan?.repositories || []) {
    const sourceLines = repository.sources
      .filter((source) => ['AGENTS.md', 'README.md', 'README.MD'].includes(source.file))
      .map((source) => `来源 ${source.file}:\n${source.content.slice(0, 9000)}`);
    const scripts = Object.entries(repository.scripts || {}).slice(0, 12).map(([name, command]) => `${name}: ${String(command).slice(0, 300)}`);
    sections.push([
      `仓库：${repository.name}`,
      `目录：${repository.path}`,
      `技术信息：${repository.technology.join('、') || '未识别'}`,
      scripts.length ? `项目脚本：\n${scripts.join('\n')}` : '',
      ...sourceLines,
    ].filter(Boolean).join('\n'));
  }
  return {
    text: sections.join('\n\n').slice(0, 24_000),
    standing,
    memory: {
      // Retrieval matches are the memories relevant to this question. Fixed
      // communication preferences are tracked separately because they are
      // loaded independently of the query.
      relevantCount: memorySelection.relevant.length,
      fixedCount: memorySelection.fixed.length,
      standingCount: standing.includedCount,
    },
  };
}

function buildDevelopmentContext(scan, knowledge = [], options = {}) {
  return prepareDevelopmentContext(scan, knowledge, options).text;
}

function extractDevelopmentKnowledgeCandidate(text) {
  const message = String(text || '').trim();
  if (!message || message.length > 8000) return null;
  const patterns = [
    { kind: 'convention', match: message.match(/^((?:[\p{L}\p{N}_ -]{0,30})(?:控件|组件|框架|包管理器|测试工具))\s*(?:统一|默认)?(?:用|使用|采用)\s*([A-Za-z][A-Za-z0-9_.+-]{1,60})[。！!]?$/u) },
    { kind: 'preference', match: message.match(/(?:请)?(?:记住|牢记)(?:我的)?(?:偏好|习惯|约定)?\s*[：:,，]?\s*([^。；;\n]{3,200})/u) },
    { kind: 'preference', match: message.match(/(?:以后|今后|后续)(?:在[^，。；;\n]{2,32})?(?:都|默认|始终|尽量)([^。；;\n]{3,200})/u) },
    { kind: 'preference', match: message.match(/我(?:更)?(?:偏好|习惯)(?:是|为|：|:)?\s*([^。；;\n]{3,200})/u) },
  ];
  const candidate = patterns.find((pattern) => pattern.match?.[0]);
  if (!candidate) return null;
  const content = candidate.match[0].replace(/\s+/g, ' ').trim().slice(0, 400);
  const titleBody = candidate.match[1]?.replace(/\s+/g, ' ').trim() || content;
  return {
    kind: candidate.kind,
    title: `${candidate.kind === 'convention' ? '约定' : '偏好'}：${titleBody}`.slice(0, 160),
    content,
    ...(/(?:(?:用|使用)(?:简体中文|中文|英文)(?:回复|回答|沟通)|(?:回复|回答)(?:请|尽量|保持|要|需|默认|都|更)*(?:简洁|简短)|称呼我)/u.test(content)
      && !/(?:本项目|当前项目|这个项目|该项目|本仓库|当前仓库|这个仓库)/u.test(content) ? { scope: 'global' } : {}),
  };
}

function extractDevelopmentKnowledgeProposal(text) {
  const source = String(text || '');
  const marker = /<development-memory-candidate>\s*([\s\S]*?)\s*<\/development-memory-candidate>/i;
  const match = source.match(marker);
  if (!match) return { text: source, candidate: null };
  let candidate = null;
  try {
    const value = JSON.parse(match[1]);
    const allowedKinds = new Set(['convention', 'decision', 'pitfall', 'workflow', 'preference']);
    const title = typeof value.title === 'string' ? value.title.trim().slice(0, 160) : '';
    const content = typeof value.content === 'string' ? value.content.trim().slice(0, 8000) : '';
    if (allowedKinds.has(value.kind) && title.length >= 2 && content.length >= 3) {
      candidate = { kind: value.kind, title, content };
      if (['always', 'retrieval'].includes(value.usageMode)) candidate.usageMode = value.usageMode;
      if (['global', 'project', 'repository'].includes(value.scope)) candidate.scope = value.scope;
      if (value.scope === 'repository' && typeof value.repositoryPath === 'string') {
        candidate.repositoryPath = value.repositoryPath.trim().slice(0, 4096);
      }
    }
  } catch {}
  return { text: source.replace(marker, '').trim(), candidate };
}

function extractExplicitDevelopmentMemory(text, project = null) {
  const message = String(text || '').trim();
  if (!message || message.length > 1000 || /[\n\r?？]|```/.test(message)) return null;
  const match = message.match(/^(?:请(?:你|帮我)?|帮我)?(?:记住|牢记|保存为知识记忆|添加到知识记忆)(?:我的)?(?:偏好|习惯|约定)?\s*[：:,，]?\s*(.+?)[。！!]?$/u);
  if (!match) return null;
  const content = match[1].trim();
  // Only a standalone user instruction may activate memory; quoted examples,
  // questions, conditional requests and combined development tasks need review.
  if (/[。！!；;]/u.test(content) || /(?:如果|假如|比如|例如|示例|示范|引用|是否|能否|吗|么|然后|另外|同时帮|并(?:且)?(?:请|帮|修改|实现|修复|删除|新增|创建|打开|检查|执行|运行)|请(?:修改|实现|修复)|帮我|不适用于|除了|密码|密钥|令牌|cookie|\btoken\b|api.?key)/iu.test(content)
    || /[,，]\s*(?:修改|实现|修复|删除|新增|创建|打开|检查|执行|运行)/u.test(content)) return null;
  const globalScope = /(?:所有|全部|每个|各个)项目|全局|跨项目/u.test(content);
  const projectScope = /(?:当前|本|这个|该)项目/u.test(content);
  const repositoryScope = /(?:当前|本|这个|该)仓库/u.test(content);
  if ([globalScope, projectScope, repositoryScope].filter(Boolean).length > 1) return null;
  let scope = globalScope ? 'global' : projectScope ? 'project' : repositoryScope ? 'repository' : '';
  if (!scope) scope = extractDevelopmentKnowledgeCandidate(message)?.scope || '';
  if (!scope || (scope !== 'global' && !project)) return null;
  // A multi-repository project does not identify which repository is "current".
  if (scope === 'repository' && projectRepositories(project).length !== 1) return null;
  const body = content.replace(/(?:所有|全部|每个|各个|当前|本|这个|该)项目|(?:当前|本|这个|该)仓库|全局|跨项目/gu, '').replace(/^[\s：:,，]+/u, '');
  if (body.length < 3 || /^(?:这条|这个|上述|之前|刚才|上面|下面|刚刚)/u.test(body)
    || !/(?:默认|使用|采用|统一|用|保持|不要|必须|需要|回复|回答|遵循|运行|命名|风格|执行|约定|习惯)/u.test(body)) return null;
  return {
    kind: /(?:控件|组件|框架|依赖|包管理器|代码|命名)/u.test(content) ? 'convention' : 'preference',
    title: content.slice(0, 80), content, scope,
    ...(scope === 'repository' ? { repositoryPath: project.directory } : {}),
  };
}

function getTaskDevelopmentMemory(store, taskId) {
  if (!taskId) return null;
  const submission = store.listAssistantInteractions({ taskId, status: 'answered' })
    .find((item) => item.type === 'development-memory');
  return submission ? store.getAssistantDevelopmentKnowledge(submission.response.knowledgeId) : null;
}

function saveDevelopmentMemoryCandidate(store, candidate, project, { confirmedByUser = false } = {}) {
  if (!candidate) return null;
  const title = typeof candidate.title === 'string' ? candidate.title.trim() : '';
  const content = typeof candidate.content === 'string' ? candidate.content.trim() : '';
  if (!['preference', 'convention', 'decision', 'pitfall', 'workflow'].includes(candidate.kind)
    || title.length < 2 || title.length > 160 || content.length < 3 || content.length > 8000) {
    throw new Error('记忆类型、标题或内容无效');
  }
  let scope = candidate.scope === 'global' ? 'global' : 'project';
  let repositoryPath = '';
  const memoryProjectId = project?.memoryProjectId || '';
  if (memoryProjectId && !store.getAssistantMemoryProject(memoryProjectId)) throw new Error('关联的记忆项目已不存在，请重新选择');
  const repositories = [project?.directory, ...(project?.repositories || []).map((repository) => repository.path)].filter(Boolean);
  if (memoryProjectId && candidate.scope === 'repository' && repositories.includes(candidate.repositoryPath)) {
    scope = 'repository';
    repositoryPath = candidate.repositoryPath;
  }
  const projectId = scope === 'global' ? '' : memoryProjectId;
  if (confirmedByUser && scope !== 'global' && !projectId) throw new Error('请先关联记忆项目');
  const normalize = standingMemoryKey;
  const duplicate = store.listAssistantDevelopmentKnowledge({ projectId }).find((item) =>
    normalize(item.content) === normalize(content) && item.scope === scope && item.repositoryPath === repositoryPath);
  if (duplicate) {
    if (confirmedByUser && duplicate.status === 'pending') {
      return store.saveAssistantDevelopmentKnowledge({ ...duplicate, status: 'active', source: 'user-request' });
    }
    return duplicate;
  }
  return store.saveAssistantDevelopmentKnowledge({
    kind: candidate.kind, title, content, scope, projectId, repositoryPath,
    usageMode: candidate.usageMode || (candidate.kind === 'convention' ? 'always' : 'retrieval'),
    source: confirmedByUser ? 'user-request' : 'assistant-suggestion', status: confirmedByUser ? 'active' : 'pending',
  });
}

function createDevelopmentKnowledgeOutputFilter(onOutput, tag = 'development-memory-candidate') {
  const openTag = '<' + tag + '>';
  const closeTag = '</' + tag + '>';
  let pending = '';
  let insideCandidate = false;
  const emit = (value) => {
    if (value && typeof onOutput === 'function') onOutput(value);
  };
  return {
    write(value) {
      pending += String(value || '');
      while (pending) {
        if (insideCandidate) {
          const end = pending.indexOf(closeTag);
          if (end < 0) return;
          pending = pending.slice(end + closeTag.length);
          insideCandidate = false;
          continue;
        }
        const start = pending.indexOf(openTag);
        if (start >= 0) {
          emit(pending.slice(0, start));
          pending = pending.slice(start + openTag.length);
          insideCandidate = true;
          continue;
        }
        const safeLength = pending.length - openTag.length + 1;
        if (safeLength <= 0) return;
        emit(pending.slice(0, safeLength));
        pending = pending.slice(safeLength);
      }
    },
    end() {
      if (!insideCandidate) emit(pending);
      pending = '';
    },
  };
}

module.exports = {
  scanAssistantProject,
  buildDevelopmentContext,
  prepareDevelopmentContext,
  prepareStandingKnowledge,
  selectDevelopmentKnowledge,
  projectRepositories,
  extractDevelopmentKnowledgeCandidate,
  extractDevelopmentKnowledgeProposal,
  extractExplicitDevelopmentMemory,
  getTaskDevelopmentMemory,
  saveDevelopmentMemoryCandidate,
  createDevelopmentKnowledgeOutputFilter,
};
