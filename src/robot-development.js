'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { changedFiles } = require('./workbench-issues');

const LABELS = {
  draft: '待开始',
  running: '执行中',
  pausing: '本步结束后暂停',
  paused: '已暂停',
  review: '等待确认',
  failed: '执行失败',
  stopped: '已终止',
  stopping: '正在终止',
  completed: '开发完成，等待验收',
  interrupted: '服务已重启，等待继续',
};
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const contextOf = (input) => ({
  robotCode: String(input.robotCode || ''),
  senderStaffId: String(input.senderStaffId || ''),
  conversation: String(input.conversation || ''),
  conversationType: String(input.conversationType || ''),
});
const routeKey = (input) => digest(contextOf(input));
const need = (value, message) => {
  if (!value) throw new Error(message);
  return value;
};
const TERMINAL = new Set(['completed', 'stopped', 'failed', 'interrupted']);

class RobotDevelopment {
  constructor({ store, history, plans, workbench, background, onChange, invoke, notify, allowed, now = Date.now }) {
    Object.assign(this, { store, history, plans, workbench, background, onChange, invoke, notify, allowed, now });
    this.profile = history.profile;
    this.queues = new Map();
    this.closed = false;
    this.polling = false;
    // Persisted routes contain no credentials or session webhooks.
    this.timer = setInterval(
      () =>
        void this.tick().catch((error) => {
          if (!this.closed) console.warn('机器人开发进度同步失败：' + error.message);
        }),
      2000
    );
    this.timer.unref?.();
  }

  read(id) {
    const row = this.store.db
      .prepare('SELECT value FROM robot_development WHERE profile=? AND id=?')
      .get(this.profile, id);
    return row ? JSON.parse(row.value) : null;
  }

  write(id, value) {
    this.store.db
      .prepare(
        'INSERT INTO robot_development(profile,id,value) VALUES(?,?,?) ON CONFLICT(profile,id) DO UPDATE SET value=excluded.value'
      )
      .run(this.profile, id, JSON.stringify(value));
  }

  remove(id) {
    this.store.db.prepare('DELETE FROM robot_development WHERE profile=? AND id=?').run(this.profile, id);
  }

  chat(id, projectId) {
    const row = id && this.history.row(id);
    if (!row || row.deleted_at) return null;
    const chat = JSON.parse(row.value);
    return chat.projectId === projectId && this.store.getAssistantProject(projectId) ? chat : null;
  }

  snapshot(chat) {
    const plan = this.plans.get(chat.id);
    const job = this.background.get(chat.id);
    const livePlan = plan && job?.status !== 'running' && !['completed', 'stopped'].includes(plan.status);
    const planIsLatest =
      plan && job?.status !== 'running' && (livePlan || !job || (plan.updatedAt || 0) >= (job.finishedAt || job.startedAt || 0));
    if (planIsLatest) {
      const step = plan.steps.find((s) => s.status !== 'completed');
      return {
        kind: 'plan',
        id: plan.id,
        status: plan.status,
        done: plan.steps.filter((s) => s.status === 'completed').length,
        total: plan.steps.length,
        current: step?.title || '',
        notice: plan.notice,
        plan,
        files: [...new Set(plan.attempts.flatMap((a) => a.changedFiles || []))],
        tests: plan.attempts
          .filter((a) => a.evidence)
          .map((a) => `${a.title} · ${a.evidence.name} · 退出码 ${a.evidence.code}`),
        text: plan.steps
          .filter((s) => s.summary)
          .map((s) => `${s.title}\n${s.summary}`)
          .join('\n\n')
          .slice(-3500),
      };
    }
    if (job)
      return {
        kind: 'chat',
        id: job.id,
        status: job.status,
        current: job.progress || '',
        notice: job.error || '',
        files: changedFiles(job.steps || []),
        tests: [],
        text: String(job.result?.text || job.text || '').slice(-3500),
      };
    const messages = this.history.page(chat.id, null, 10).messages;
    return {
      kind: 'chat',
      id: '',
      status: 'paused',
      files: [],
      tests: [],
      current: '',
      text:
        messages
          .filter((m) => m.role !== 'user')
          .at(-1)
          ?.text?.slice(-3500) || '',
    };
  }

  describe(chat, state = this.snapshot(chat), detail = false) {
    const project = this.store.getAssistantProject(chat.projectId);
    const review = state.status === 'review' && state.plan?.steps.find(step => step.status === 'review');
    const heading = `**${project?.name || '项目'} · ${chat.title}**`;
    if (review) {
      const number = state.plan.steps.indexOf(review) + 1;
      const after = state.plan.adjust || (state.plan.pauseAfterReview && number < state.total)
        ? '确认后计划保持暂停，回复“继续开发”可接续。'
        : number < state.total ? '确认后自动执行下一步。' : '这是最后一步，确认后进入最终验收。';
      return [
        heading,
        `**第 ${number}/${state.total} 步待验收 · ${review.title}**`,
        state.notice,
        '核对通过后回复“确认步骤”。' + after,
        '回复“查看详情”核对交付，未通过可在工作台重试本步。',
        review.criteria && '验收条件\n' + review.criteria.slice(0, detail ? 1500 : 200),
        review.summary && '本步结果\n' + review.summary.slice(0, detail ? 1200 : 400),
        detail && state.tests.length ? '命令验收\n' + state.tests.slice(-8).join('\n') : '',
        detail && state.files.length ? '改动文件\n' + state.files.slice(0, 30).join('\n') : '',
      ].filter(Boolean).join('\n\n').slice(0, 7200);
    }
    return [
      `**${project?.name || '项目'} · ${chat.title}**`,
      LABELS[state.status] || state.status,
      state.total
        ? `步骤 ${state.done}/${state.total}${state.current ? ' · ' + state.current : ''}`
        : state.current,
      state.notice,
      state.files.length
        ? `改动文件 ${state.files.length} 个${detail ? '\n' + state.files.slice(0, 30).join('\n') : ''}`
        : '',
      state.tests.length ? '命令验收\n' + state.tests.slice(-8).join('\n') : '',
      detail ? state.text : '',
      state.status === 'completed' ? '可回复“查看详情”“继续开发：修改要求”或“验收通过”。'
        : ['paused', 'failed', 'interrupted'].includes(state.status) ? '回复“查看详情”核对结果，或回复“继续开发”接续。'
          : '可回复“查看进度”“补充要求：内容”“暂停开发”。',
    ]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 7200);
  }

  bind(chat, session, input, options) {
    const old = this.read('task:' + chat.id);
    need(
      !old || old.owner === session.id || old.enabled === false,
      '此任务已由另一个机器人会话接续，请先在原会话关闭任务通知。'
    );
    const snap = this.snapshot(chat);
    this.write('task:' + chat.id, {
      owner: session.id,
      chatId: chat.id,
      projectId: chat.projectId,
      context: contextOf(input),
      relay: options.runtimeContext?.robotDevelopmentRelay || null,
      enabled: true,
      watching: true,
      baseline: this.eventKey(snap, []),
      lastStatus: snap.status,
      lastId: snap.id,
      execution: { kind: snap.kind, id: snap.id },
      lastSent: 0,
      readyAfter: this.now() + 1500,
      policy: {
        authorizedStaffId: options.authorizedStaffId || '',
        allowAnyStaff: options.allowAnyStaff === true,
        allowAllStaffIds: options.allowAllStaffIds === true,
      },
    });
    session.chatId = chat.id;
    session.projectId = chat.projectId;
    this.write('session:' + session.id, session);
  }

  eventKey(state, interactions) {
    return digest([
      state.id,
      state.status,
      state.done,
      state.plan?.attempts.length,
      interactions.map((i) => i.id),
    ]);
  }

  changePlanAndDescribe(chat, action, revision) {
    this.plans.change(chat.id, { action, revision });
    const state = this.snapshot(chat);
    const key = 'task:' + chat.id;
    const binding = this.read(key);
    // The command reply already reports this state. Pending tool prompts still
    // need their own notification, even if they appeared during startup.
    if (binding?.execution?.kind === state.kind && binding.execution.id === state.id) {
      binding.baseline = this.eventKey(state, []);
      binding.lastStatus = state.status;
      binding.lastId = state.id;
      if (TERMINAL.has(state.status)) binding.watching = false;
      this.write(key, binding);
    }
    return this.describe(chat, state, TERMINAL.has(state.status));
  }

  async handle(input, options = {}) {
    const key = routeKey(input);
    const previous = this.queues.get(key) || Promise.resolve();
    const task = previous.catch(() => {}).then(() => this.command(input, options, key));
    this.queues.set(key, task);
    try {
      const result = await task;
      if (result != null) {
        const session = this.read('session:' + key);
        if (session?.chatId) this.onChange?.(session.chatId);
      }
      return result;
    } finally {
      if (this.queues.get(key) === task) this.queues.delete(key);
    }
  }

  async command(input, options, key) {
    let text = String(input.text || '')
      .trim()
      .replace(/^(?:请)?帮我\s*/, '');
    const session = this.read('session:' + key) || { id: key };
    if (session.chatId)
      text =
        {
          继续: '继续开发',
          暂停: '暂停开发',
          查看当前进度: '查看进度',
          关闭通知: '关闭任务通知',
          开启通知: '开启任务通知',
        }[text] || text;
    const explicit =
      /^(?:项目列表|开发帮助|选择项目\s|切换项目\s|查看.+项目的开发任务|在.+项目[中里]\s*|开发任务|任务列表|接续任务\s|确认接续|开始开发|开发[：:]|新建开发[：:]|查看进度|当前进度|查看详情|继续开发|暂停开发|终止开发|补充要求[：:]|确认步骤|选择确认\s|验收通过|关闭任务通知|开启任务通知|当前项目)/.test(
        text
      );
    if (!explicit) return null;
    need(
      input.senderStaffId && input.conversation && ['1', '2'].includes(String(input.conversationType)),
      '此消息缺少发送人或会话信息，无法关联项目。'
    );
    if (
      (input.imageAttachments?.length || input.mediaAttachments?.length) &&
      !/^(?:开发[：:]|新建开发[：:]|在.+项目[中里])/.test(text)
    ) {
      return '机器人开发指令目前只接收文字，请先在工作台添加附件，再接续对应任务。';
    }
    need(!options.signal?.aborted, '操作已取消');
    const projects = this.store.listAssistantProjects();
    const saveSession = () => this.write('session:' + key, session);
    if (text === '开发帮助')
      return '项目列表 → 选择项目 1 → 开发：需求\n任务列表 → 接续任务 1 → 确认接续\n查看进度 / 查看详情 / 补充要求：内容 / 暂停开发 / 继续开发 / 终止开发\n确认步骤 / 选择确认 1 2 / 验收通过 / 关闭任务通知\n项目和任务列表的数字仅对应本次列表。';
    if (text === '项目列表') {
      session.projects = projects.map((p) => ({ id: p.id, name: p.name }));
      saveSession();
      return projects.length
        ? '已创建项目\n' +
            projects.map((p, i) => `${i + 1}. ${p.name}`).join('\n') +
            '\n回复“选择项目 1”，或“选择项目 项目名”。'
        : '还没有项目，请先在在线助手创建项目并关联仓库。';
    }
    const select = /^(?:选择|切换)项目\s+(.+)$/.exec(text);
    const direct = /^在(.+?)项目[中里]\s*(?:新建)?(?:开发|实现|完成)?[：:]?\s*([\s\S]+)$/.exec(text);
    const taskList = /^查看(.+?)项目的开发任务$/.exec(text);
    if (select || direct || taskList) {
      const name = (select?.[1] || direct?.[1] || taskList?.[1]).trim();
      let candidates;
      if (/^\d+$/.test(name) && select) {
        const chosen = session.projects?.[Number(name) - 1];
        candidates = projects.filter((p) => p.id === chosen?.id);
      } else candidates = projects.filter((p) => p.name === name || p.name === name + '项目');
      need(
        candidates.length === 1,
        candidates.length ? '项目名称重复，请先发送“项目列表”，再按序号选择。' : '未找到该项目，请发送“项目列表”。'
      );
      if (session.projectId !== candidates[0].id) {
        delete session.chatId;
        delete session.pending;
        delete session.tasks;
      }
      session.projectId = candidates[0].id;
      saveSession();
      if (direct) return this.create(session, input, options, direct[2]);
      if (select) return `已选择 ${candidates[0].name}。\n回复“开发：需求”创建任务，或“任务列表”接续已有会话。`;
    }
    const project = need(
      this.store.getAssistantProject(session.projectId || ''),
      '请先发送“项目列表”，再选择项目。'
    );
    if (text === '当前项目')
      return `当前项目：${project.name}${session.chatId ? '\n当前任务：' + (this.chat(session.chatId, project.id)?.title || '已删除或移动') : ''}`;
    if (text === '任务列表' || text === '开发任务' || taskList) {
      const chats = this.history
        .list()
        .filter((c) => c.projectId === project.id)
        .slice(0, 30);
      session.tasks = chats.map((c) => ({ id: c.id, title: c.title }));
      saveSession();
      return chats.length
        ? `${project.name} 的开发任务\n` +
            chats
              .map((c, i) => `${i + 1}. ${c.title} · ${LABELS[this.snapshot(c).status] || '待处理'}`)
              .join('\n') +
            '\n回复“接续任务 1”，确认后将向当前机器人会话发送进度。'
        : '该项目暂无会话。回复“开发：需求”创建任务。';
    }
    const take = /^接续任务\s+(.+)$/.exec(text);
    if (take) {
      const name = take[1].trim();
      const list = /^\d+$/.test(name)
        ? (session.tasks || []).filter((_, i) => i === Number(name) - 1)
        : this.history.list().filter((c) => c.projectId === project.id && c.title === name);
      need(list.length === 1, '任务不明确，请先发送“任务列表”，再按序号选择。');
      const chat = need(this.chat(list[0].id, project.id), '该任务已删除或移出项目，请重新选择。');
      session.pending = { chatId: chat.id, expiresAt: this.now() + 10 * 60 * 1000 };
      saveSession();
      return this.describe(chat) + '\n\n回复“确认接续”后，后续开发进度将发送到当前机器人会话。';
    }
    if (text === '确认接续') {
      const pending = session.pending;
      need(pending?.expiresAt > this.now(), '接续确认已过期，请重新发送“接续任务 序号”。');
      const chat = need(this.chat(pending.chatId, project.id), '该任务已删除或移出项目。');
      this.bind(chat, session, input, options);
      delete session.pending;
      saveSession();
      return '已接续，将向当前机器人会话通知关键进度。\n\n' + this.describe(chat);
    }
    const create = /^(?:新建开发|开发)[：:]\s*([\s\S]+)$/.exec(text);
    if (create) return this.create(session, input, options, create[1]);
    const chat = need(this.chat(session.chatId, project.id), '请先发送“任务列表”，选择任务并确认接续。');
    const binding = this.read('task:' + chat.id);
    need(binding?.owner === key, '任务尚未绑定当前机器人会话，请重新接续。');
    // A fresh message renews delivery context and authorization, without enabling muted notices.
    binding.context = contextOf(input);
    binding.relay = options.runtimeContext?.robotDevelopmentRelay || null;
    binding.policy = {
      authorizedStaffId: options.authorizedStaffId || '',
      allowAnyStaff: !!options.allowAnyStaff,
      allowAllStaffIds: !!options.allowAllStaffIds,
    };
    this.write('task:' + chat.id, binding);
    const state = this.snapshot(chat);
    if (text === '关闭任务通知' || text === '开启任务通知') {
      binding.enabled = text === '开启任务通知';
      binding.watching = binding.enabled;
      if (binding.enabled) binding.execution = {kind:state.kind,id:state.id};
      binding.baseline = this.eventKey(state, []);
      delete binding.retryAfter;
      delete binding.failedEvent;
      binding.failures = 0;
      binding.lastStatus = state.status;
      binding.lastId = state.id;
      this.write('task:' + chat.id, binding);
      return binding.enabled
        ? '已开启此任务在当前机器人会话的通知。' + (state.status === 'review' ? '\n\n' + this.describe(chat, state) : '')
        : '已关闭此任务通知，任务继续执行，仍可主动查询进度。';
    }
    if (['查看进度', '当前进度', '查看详情'].includes(text))
      return (
        this.confirmations(chat) +
        '\n\n' +
        this.describe(chat, state, text === '查看详情') +
        (binding.lastError ? '\n\n上次主动通知未送达：' + binding.lastError : '')
      );
    if (text === '验收通过') {
      need(state.status === 'completed', '请先完成当前任务。步骤确认请回复“确认步骤”。');
      if (state.plan?.issueId) {
        const issue = require('./workbench-issues').readIssue(
          this.store.db,
          this.profile,
          project.id,
          state.plan.issueId
        );
        need(issue, '需求卡片已删除。');
        need(issue.run?.planId === state.plan.id && issue.run?.chatId === chat.id, '该需求已在其他会话继续，请核对最新任务后再验收。');
        if (!issue.acceptedAt)
          this.workbench.board(project.id, { action: 'acceptIssue', id: issue.id, updated: issue.updated });
      }
      binding.acceptedAt = this.now();
      binding.enabled = false;
      this.write('task:' + chat.id, binding);
      return '已确认验收通过，关闭本次任务通知。后续可用“继续开发：要求”进行修改。';
    }
    const interaction = /^选择确认\s+(\d+)\s+(\d+)$/.exec(text);
    if (interaction) {
      const allowed = binding.interactions || [];
      const selected = allowed[Number(interaction[1]) - 1];
      const item = selected && this.store.getAssistantInteraction(selected.id);
      need(
        item?.status === 'pending' &&
          item.type !== 'claude-permission' &&
          item.chatId === chat.id &&
          item.taskId === this.taskId(chat) &&
          item.expiresAt === selected.expiresAt,
        '确认请求已变化，请先发送“查看进度”。'
      );
      const choice = item.options[Number(interaction[2]) - 1];
      need(choice, '选项序号无效，请发送“查看进度”。');
      await this.invoke('/api/assistant/interactions/' + item.id + '/respond', {
        chatId: chat.id,
        choiceId: choice.id,
      });
      return `已答复：${choice.label}。任务将依据你的选择继续。`;
    }
    if (state.kind === 'plan') {
      const plan = state.plan;
      const action =
        text === '暂停开发' ? 'pause' : text === '终止开发' ? 'stop' : text === '确认步骤' ? 'approve' : null;
      if (action) return this.changePlanAndDescribe(chat, action, plan.revision);
      const note = /^补充要求[：:]\s*([\s\S]+)$/.exec(text);
      const next = /^继续开发(?:[：:]\s*([\s\S]+))?$/.exec(text);
      if (note && !['completed', 'stopped'].includes(plan.status)) {
        this.plans.change(chat.id, { action: 'note', revision: plan.revision, text: note[1] });
        return '已记录补充要求，将在当前步骤结束后暂停。回复“继续开发”会重新拆分剩余工作，保留已完成步骤。';
      }
      if (next || note) {
        need(
          !this.plans.live.has(chat.id),
          '当前步骤仍在执行，请先回复“暂停开发”，完成后再继续。运行中可发“补充要求：内容”。'
        );
        return this.continuePlan(chat, session, input, options, next?.[1] || note?.[1] || '');
      }
    } else {
      if (text === '暂停开发' || text === '终止开发') {
        if (state.status === 'running')
          await this.invoke('/api/assistant/tasks/' + state.id + '/stop', { chatId: chat.id });
        return '已请求停止当前执行，已写入的文件保留。可用“继续开发：要求”接续。';
      }
      const message = /^(?:补充要求|继续开发)[：:]\s*([\s\S]+)$/.exec(text);
      if (message || text === '继续开发') {
        const content = message?.[1] || '请检查当前工作区，保留已完成内容，继续上次未完成的开发并验证。';
        if (state.status === 'running') {
          const result = await this.invoke('/api/assistant/tasks/' + state.id + '/followups', {
            chatId: chat.id,
            text: content,
            requestId: randomUUID(),
            attachmentIds: [],
          });
          return result.followup?.status === 'steered'
            ? '补充已提交当前任务，保留已有执行进度。'
            : '补充已排队，当前轮完成后继续处理。';
        }
        await this.invoke(
          '/api/assistant/chat',
          {
            chatId: chat.id,
            projectId: project.id,
            text: content,
            requestId: randomUUID(),
            assistantTarget: chat.assistantTarget,
          },
          true
        );
        this.bind(chat, session, input, options);
        return '已在原会话中接续开发，后续关键进度将回复到当前机器人会话。';
      }
    }
    return '可回复“查看进度”“补充要求：内容”“暂停开发”“继续开发”“终止开发”。';
  }

  async create(session, input, options, goal) {
    need(goal.trim() && goal.length <= 8000, '需求需为 1–8000 字。');
    need(
      !input.imageAttachments?.length && !input.mediaAttachments?.length,
      '请先用文字创建需求，附件可在工作台对应会话添加。'
    );
    const project = need(this.store.getAssistantProject(session.projectId), '项目已删除。');
    const result = this.workbench.board(project.id, {
      action: 'saveIssue',
      title: goal.slice(0, 100),
      detail: goal,
      state: '待处理',
      chats: [],
    });
    const issue = result.items.find((i) => i.id === result.itemId);
    try {
      const launch = await this.workbench.startIssue(project, {
        id: issue.id,
        updated: issue.updated,
        reviewFirst: true,
      });
      need(!options.signal?.aborted, '操作已取消，计划已保存但未开始执行。');
      need(this.allowed(contextOf(input), options), '授权配置已变化，计划未开始执行。');
      const chat = launch.chat;
      this.bind(chat, session, input, options);
      const plan = this.plans.get(chat.id);
      const progress = this.changePlanAndDescribe(chat, 'run', plan.revision);
      return '已创建需求卡片和开发会话，并开始执行。步骤验证通过后自动继续，需要人工验收时会通知你。\n\n' + progress;
    } catch (error) {
      return `需求已保存到 ${project.name} 的需求看板，但尚未启动：${error.message}`;
    }
  }

  async continuePlan(chat, session, input, options, text) {
    const plan = this.plans.get(chat.id);
    if (['running', 'pausing', 'stopping'].includes(plan.status)) throw new Error('请等待当前步骤结束。');
    if (plan.status === 'review') return '当前步骤等待你确认。回复“确认步骤”验收，或在工作台调整计划。';
    const replace = ['completed', 'stopped'].includes(plan.status);
    if (replace || plan.adjust || text) {
      need(!replace || text, '上一份计划已结束，请发送“继续开发：具体修改要求”。');
      const revision = plan.revision;
      const goal = (
        replace
          ? `继续修改，保留工作区已有成果。\n原任务：${plan.goal.slice(0, 2500)}\n前次结果：${plan.steps
              .map((s) => s.summary)
              .join('\n')
              .slice(-2500)}\n修改要求：${text}`
          : plan.goal + (text ? '\n新要求：' + text : '')
      ).slice(0, 8000);
      const draft = await this.workbench.generatePlan(
        chat,
        this.history.page(chat.id, null, 30).messages,
        { goal, replace },
        chat.id
      );
      need(!options.signal?.aborted && this.allowed(contextOf(input), options), '操作已取消或授权变化，请重试。');
      const current = this.plans.get(chat.id);
      need(
        current.revision === revision && this.chat(chat.id, chat.projectId),
        '计划已被其他操作更改，请查看进度后重试。'
      );
      const priorCheck = plan.steps.at(-1)?.verify;
      if (priorCheck) {
        const currentCheck = require('./workbench-verify').verificationConfig(this.store, chat.projectId, priorCheck.name);
        need(JSON.stringify(priorCheck) === JSON.stringify(currentCheck), '验收命令已更改，请先在工作台重新确认。');
        draft.steps.at(-1).verifyName = priorCheck.name;
      }
      this.store.db.transaction(() => {
        const issueStore = require('./workbench-issues');
        const issue = plan.issueId && issueStore.readIssue(this.store.db, this.profile, chat.projectId, plan.issueId);
        if (issue) need(issue.run?.planId === plan.id && issue.run.chatId === chat.id, '需求已由其他会话接续，请在任务列表中重新选择。');
        const saved = this.plans.change(chat.id, { ...draft, action: 'save', replace, revision });
        if (replace && issue) {
          delete issue.acceptedAt;
          issue.feedback = text;
          issue.run = { chatId: chat.id, planId: saved.id };
          issueStore.writeIssue(this.store.db, this.profile, chat.projectId, issue);
          saved.issueId = issue.id;
          this.plans.save(saved);
        }
      })();
    }
    const next = this.plans.get(chat.id);
    this.bind(chat, session, input, options);
    const progress = this.changePlanAndDescribe(chat, next.status === 'failed' ? 'retry' : 'run', next.revision);
    return '已接续开发。\n\n' + progress;
  }

  taskId(chat) {
    return (
      this.plans.live.get(chat.id)?.plan.taskId ||
      (this.background.get(chat.id)?.status === 'running' ? this.background.get(chat.id).id : '')
    );
  }

  confirmations(chat, remember = true) {
    const items = this.store.listAssistantInteractions({
      chatId: chat.id,
      taskId: this.taskId(chat),
      status: 'pending',
    });
    const binding = this.read('task:' + chat.id);
    if (binding && remember) {
      binding.interactions = items.map((i) => ({ id: i.id, expiresAt: i.expiresAt }));
      this.write('task:' + chat.id, binding);
    }
    if (!items.length) return '';
    return (
      '\n\n待确认事项\n' +
      items
        .map(
          (i, n) => i.type === 'claude-permission'
            ? `${n + 1}. Claude Code 请求操作权限，请到在线助手核对具体命令并授权。`
            : `${n + 1}. ${i.title}\n${i.message}\n${i.options.map((o, k) => `  ${k + 1}. ${o.label}`).join('\n')}`
        )
        .join('\n') +
      (items.some(item => item.type !== 'claude-permission') ? '\n回复“选择确认 事项序号 选项序号”。' : '')
    );
  }

  async tick() {
    if (this.closed || this.polling) return;
    if (!this.store.db.open) { this.close(); return; }
    this.polling = true;
    try {
      const rows = this.store.db
        .prepare(
          "SELECT id FROM robot_development WHERE profile=? AND id LIKE 'task:%' AND json_extract(value,'$.enabled')=1 AND coalesce(json_extract(value,'$.watching'),1)=1"
        )
        .all(this.profile);
      for (const row of rows) {
        if (this.closed) break;
        const binding = this.read(row.id);
        if (!binding?.enabled || binding.readyAfter > this.now()) continue;
        const chat = this.chat(binding.chatId, binding.projectId);
        if (!chat) {
          this.remove(row.id);
          continue;
        }
        if (!this.allowed(binding.context, binding.policy)) continue;
        const state = this.snapshot(chat);
        // A different run started later in the web UI is not subscribed by an
        // old robot task. An explicit robot continuation binds its new run.
        if (binding.execution?.kind !== state.kind || binding.execution?.id !== state.id) {
          binding.enabled = false;
          this.write(row.id, binding);
          continue;
        }
        const interactions = this.taskId(chat)
          ? this.store.listAssistantInteractions({ chatId: chat.id, taskId: this.taskId(chat), status: 'pending' })
          : [];
        const event = this.eventKey(state, interactions);
        if (event === binding.baseline) continue;
        const urgent =
          TERMINAL.has(state.status) ||
          state.status === 'review' ||
          interactions.length > 0 ||
          state.status === 'paused';
        // Back off retries for the failed event, never a new request for user input.
        if (binding.retryAfter > this.now() && (!urgent || binding.failedEvent === event)) continue;
        if (!urgent && binding.lastSent && this.now() - binding.lastSent < 30000) continue;
        const notification = {
          ...binding,
          noticeId: digest([binding.chatId, binding.owner, event]),
          interactions: interactions.map((i) => ({ id: i.id, expiresAt: i.expiresAt })),
        };
        const result = (this.confirmations(chat, false) + '\n\n' + this.describe(chat, state, urgent && state.status !== 'review'))
          .trim()
          .slice(0, 7900);
        try {
          await this.notify(notification, result);
          if (this.closed) return;
          const latest = this.read(row.id);
          if (!latest || latest.owner !== binding.owner || latest.enabled !== true || latest.execution?.id !== binding.execution?.id || latest.baseline !== binding.baseline) continue;
          latest.baseline = event;
          latest.lastStatus = state.status;
          latest.lastId = state.id;
          latest.lastSent = this.now();
          latest.failures = 0;
          latest.interactions = notification.interactions;
          delete latest.lastError;
          delete latest.retryAfter;
          delete latest.failedEvent;
          if (TERMINAL.has(state.status)) latest.watching = false;
          this.write(row.id, latest);
        } catch (error) {
          if (this.closed) return;
          const latest = this.read(row.id);
          if (!latest || latest.owner !== binding.owner || latest.execution?.id !== binding.execution?.id || latest.baseline !== binding.baseline) continue;
          latest.failures = latest.failedEvent === event ? (latest.failures || 0) + 1 : 1;
          latest.failedEvent = event;
          latest.lastError = String(error.message).slice(0, 300);
          const delay = urgent ? Math.min(60000, 5000 * 2 ** Math.min(latest.failures - 1, 4))
            : Math.min(15 * 60 * 1000, 30000 * 2 ** Math.min(latest.failures, 5));
          latest.retryAfter = this.now() + delay;
          this.write(row.id, latest);
        }
      }
    } finally {
      this.polling = false;
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
  }
}

module.exports = { RobotDevelopment, contextOf, routeKey };
