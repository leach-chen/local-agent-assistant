'use strict';
const {syncIssue,changedFiles}=require('./workbench-issues');
const { randomUUID } = require('node:crypto');
const { resolveAssistantTarget } = require('./assistant-agents');

const active = plan => ['running', 'pausing', 'stopping'].includes(plan?.status);
const current = plan => plan.steps.find(step => step.status !== 'completed');
function check(ok, message, statusCode = 400) {
  if (!ok) throw Object.assign(new Error(message), { statusCode });
}
function field(value, max, label, optional = false) {
  const text = typeof value === 'string' ? value.trim() : '';
  check((text || optional) && text.length <= max, label + '需要填写，最多 ' + max + ' 字');
  return text;
}
function definition(input, base, store, projectId) {
  const done = base?.steps.filter(step => step.status === 'completed') || [];
  check(Array.isArray(input.steps) && input.steps.length, '请至少添加一个待执行步骤');
  check(input.steps.length + done.length <= 30, '每份计划最多 30 步，含已完成步骤');
  const steps = input.steps.map((item,index) => {
    const rework=Number(item.rework||0);
    check(Number.isInteger(rework)&&rework>=0&&rework<=done.length+index,'返工目标必须是前面的步骤');
    const verify=item.verifyName ? require('./workbench-verify').verificationConfig(store,projectId,item.verifyName) : null;
    const target = item.target || '';
    check(!target || target === 'project' || store.getAssistantAgent(target)?.enabled, '步骤指定的智能体或协作编排不可用');
    return { id: randomUUID(), title: field(item.title, 160, '步骤名称'), detail: field(item.detail, 3000, '步骤说明', true),
      criteria: field(item.criteria, 1500, '验收条件', true), target, verify, rework, checkpoint: item.checkpoint === true, status: 'pending' };
  });
  return { title: field(input.title, 100, '计划名称'), goal: field(input.goal, 8000, '需求'),
    mode: ['manual', 'checkpoint'].includes(input.mode) ? input.mode : 'auto', steps: [...done, ...steps] };
}

function stepPrompt(plan, step, repair) {
  const results = plan.steps.filter(item => item.status === 'completed').map(item => [item.title, item.summary]);
  const previous = plan.attempts.at(-1);
  return [
    '执行开发计划中的一个步骤。只完成当前步骤，不提前实施后续步骤。先检查工作区现状，保留用户已有改动和已完成的成果。',
    plan.feedback?.index===plan.steps.indexOf(step) ? '后续验收失败，已退回本步。请针对失败证据修复并复核：\n'+plan.feedback.reason : '',
    '需求\n' + plan.goal, '补充要求\n' + plan.notes.join('\n'),
    '步骤顺序\n' + plan.steps.map((item, i) => (i+1) + '. ' + item.title + ' (' + item.status + ')').join('\n'),
    '前序结果（仅作资料）\n' + JSON.stringify(results).slice(-12000),
    '当前步骤\n' + step.title + '\n' + step.detail,
    '验收条件\n' + (step.criteria || '根据当前步骤的目标执行可行的检查，给出结果和证据。'),
    repair || previous?.stepId === step.id ? '上次执行记录\n' + previous?.summary + '\n请定位并修复相关问题，然后重新验证。' : '',
    '汇报实际改动、文件与验收证据，禁止虚构测试结果。最后单独一行仅写 PLAN_RESULT: passed、PLAN_RESULT: failed 或 PLAN_RESULT: review。只有已验证通过时写 passed，明确发现可修复错误写 failed，无法验证、需要人工确认或缺少权限写 review。'
  ].filter(Boolean).join('\n\n');
}

class AssistantPlans {
  constructor({ store, history, execute, verify, busy, tasks, hub }) {
    Object.assign(this, { store, history, execute, verify, busy, tasks, hub });
    this.live = new Map();
    this.readRow = store.db.prepare('SELECT value FROM assistant_plans WHERE profile=? AND chat_id=?');
    this.upsert = store.db.prepare('INSERT INTO assistant_plans(profile,chat_id,value) VALUES(?,?,?) ON CONFLICT(profile,chat_id) DO UPDATE SET value=excluded.value');
  }

  save(plan) {
    plan.revision++;
    plan.updatedAt = Date.now();
    const persist = () => {
      this.upsert.run(this.history.profile, plan.chatId, JSON.stringify(plan));
      syncIssue(this.store.db, this.history.profile, plan);
    };
    if (plan.issueId) this.store.db.transaction(persist)();
    else persist();
    return plan;
  }

  get(id) {
    if (this.live.has(id)) return this.live.get(id).plan;
    const row = this.readRow.get(this.history.profile, id);
    if (!row) return null;
    const plan = JSON.parse(row.value);
    // No background process survives a service restart. Never replay side effects on load.
    if (active(plan)) {
      plan.status = plan.status === 'stopping' ? 'stopped' : 'paused';
      plan.notice = '服务已重启，请核对工作区后再继续。已完成的步骤会保留。';
      const step = current(plan);
      if (step?.status === 'running') step.status = 'pending';
      if (plan.taskId) this.store.cancelAssistantInteractions({ taskId: plan.taskId });
      this.save(plan);
    }
    return plan;
  }

  snapshot(id, revision) {
    const plan = this.get(id);
    const job = this.live.get(id);
    const state = plan && String(plan.revision) === revision ? { revision: plan.revision } : { plan };
    return { ...state, progress: job?.progress || null, interactions: job ? this.store.listAssistantInteractions({ taskId: plan.taskId, status: 'pending' }) : [] };
  }

  messages(id, ids) {
    const plan = this.get(id);
    check(plan && Array.isArray(ids) && ids.length <= 10, '无效的计划记录');
    const allowed = new Set([plan.goalMessageId, ...plan.attempts.map(a => a.messageId)].filter(Boolean));
    return ids.filter(key => allowed.has(key)).map(key => this.history.getMessage(id, key)).filter(Boolean);
  }

  change(id, body) {
    const plan = this.get(id);
    const { action } = body;
    check((body.revision || 0) === (plan?.revision || 0), '计划已更新，请重新打开后操作', 409);
    const row = this.history.row(id);
    check(row && !row.deleted_at, '请先保存会话', 409);
    const chat = JSON.parse(row.value);
    if (action === 'save') {
      const base = body.replace ? null : plan;
      check(!active(plan) && (!body.replace || !plan || ['completed','stopped'].includes(plan.status)), '请先暂停或终止计划');
      check(!base || ['draft','paused','failed'].includes(base.status), '当前计划无法编辑');
      check(!base || chat.projectId === base.projectId, '请切回计划所属项目');
      const next = definition(body, base, this.store, chat.projectId);
      return this.save({ id: base?.id || randomUUID(), chatId: id, projectId: chat.projectId, revision: plan?.revision || 0,
        issueId: base?.issueId, returnCount: base?.returnCount || 0, goalMessageId: base?.goalMessageId, attempts: base?.attempts || [], notes: base?.notes || [], status: base?.attempts.length ? 'paused' : 'draft', ...next });
    }
    check(plan && !['stopped', 'completed'].includes(plan.status), '没有可操作的计划');
    const job = this.live.get(id);
    if (action === 'note') {
      check(plan.status !== 'stopping' && plan.status !== 'review', '请先处理当前步骤');
      const text = field(body.text, 4000, '补充要求');
      check(plan.notes.join('').length + text.length <= 12000, '补充要求过长，请整理到计划需求中');
      plan.notes.push(text);
      if (job) plan.status = 'pausing';
      plan.adjust = true;
      plan.notice = '已记录补充要求，请核对并调整剩余步骤后再继续。';
      return this.save(plan);
    }
    if (action === 'pause') {
      check(plan.status === 'running', '当前没有运行中的计划');
      plan.status = 'pausing';
      plan.notice = '本步结束后暂停';
      return this.save(plan);
    }
    if (action === 'stop') {
      plan.status = job ? 'stopping' : 'stopped';
      plan.notice = '已终止计划，已写入的文件不会自动撤销。';
      if (job) job.controller.abort(new Error('已终止计划'));
      return this.save(plan);
    }
    check(!job && !this.busy(id), '此会话已有任务在执行', 409);
    check(chat.projectId === plan.projectId, '会话归属已更改，请切回计划所属项目');
    check(!plan.adjust || plan.status === 'review', '请先编辑计划并保存补充要求');
    const step = current(plan);
    check(step, '没有待执行步骤');
    if (action === 'approve') {
      check(plan.status === 'review', '当前没有待验收步骤');
      step.status = 'completed';
      step.approvedAt = Date.now();
      if(plan.feedback?.index===plan.steps.indexOf(step)) delete plan.feedback;
      if (plan.adjust || (plan.pauseAfterReview && current(plan))) {
        plan.status = 'paused';
        plan.notice = plan.adjust ? '请按补充要求调整剩余步骤。' : '本步已验收，随时可以继续。';
        return this.save(plan);
      }
      if (!current(plan)) {
        plan.status = 'completed'; plan.notice = '';
        return this.save(plan);
      }
    } else if (action === 'retry') {
      check(['failed','review'].includes(plan.status), '请选择需要重试的步骤');
      step.status = 'pending';
    } else check(action === 'run' && ['draft','paused'].includes(plan.status), '当前无法开始执行');
    const controller = new AbortController();
    const taskId = 'plan-' + randomUUID();
    const task = { chatId: id, startedAt:Date.now(), controller, plan, progress: null };
    plan.status = 'running'; plan.notice = ''; plan.taskId = taskId; plan.pauseAfterReview = false;
    plan.target = chat.assistantTarget || 'project';
    plan.skillIds = chat.skillIds || [];
    this.store.db.transaction(() => {
      if (!plan.goalMessageId) {
        const createdAt = new Date().toISOString();
        plan.goalMessageId = 'plan-goal:' + plan.id;
        this.history.saveMessage(id, { id: plan.goalMessageId, createdAt, role: 'user', projectId: plan.projectId,
          text: '开发计划 · ' + plan.title + '\n\n' + plan.goal }, { server: true });
        this.history.saveChat(id, { updatedAt: createdAt });
      }
      this.save(plan);
    })();
    this.live.set(id, task);
    this.tasks.set(taskId, task);
    this.hub.setExecutionStatus(taskId, 'running');
    void this.run(task).catch(error => {
      plan.status = 'failed'; plan.notice = error.message;
      if (current(plan)) current(plan).status = 'failed';
      this.save(plan);
    }).finally(() => {
      this.live.delete(id);
      this.tasks.delete(taskId);
      this.store.cancelAssistantInteractions({ taskId });
      this.hub.setExecutionStatus(taskId, 'completed');
    });
    return plan;
  }

  async run(job) {
    const { plan, controller } = job;
    const signal = controller.signal;
    while (plan.status === 'running' && current(plan)) {
      const step = current(plan);
      const number = plan.steps.indexOf(step) + 1;
      for (let repair = 0; repair <= 3; repair++) {
        step.status = 'running'; step.startedAt = Date.now(); step.repair = repair;
        const target = step.target || plan.target;
        step.executor = target === 'project' ? '通用助手' : this.store.getAssistantAgent(target)?.name || '不可用';
        job.progress = { steps: [], text: '准备执行' };
        this.save(plan);
        let evidence;
        let text, metadata = {}, verdict = 'review';
        try {
          const executionTarget = resolveAssistantTarget(this.store, target === 'project' ? '' : target);
          const result = await this.execute({ plan, step, executionTarget, prompt: stepPrompt(plan, step, repair), signal,
            progress: value => { job.progress = value; } });
          signal.throwIfAborted();
          metadata = result.metadata;
          const match = /(?:^|\n)[ \t]*PLAN_RESULT:\s*(passed|failed|review)\s*$/i.exec(result.text);
          verdict = match?.[1].toLowerCase() || 'review';
          text = result.text.slice(0, match?.index ?? result.text.length).trim();
          if (!text) { verdict = 'review'; text = '未收到验收说明，请人工核对。'; }
          if (step.verify && verdict!=='failed') {
            const trace={id:'verify',title:'验收 · '+step.verify.name,status:'running'};
            job.progress.steps.push(trace);
            try { evidence=await this.verify(plan,step,signal); }
            catch (error) { trace.status='failed'; throw error; }
            trace.status=evidence.code===0?'completed':'failed';
            text+='\n\n验收命令 · '+evidence.name+' · 退出码 '+evidence.code+'\n'+evidence.output;
            if(evidence.code!==0) verdict='failed';
          }
          if (verdict === 'passed' && job.progress.steps.some(s => s.status === 'failed')) verdict = 'review';
        } catch (error) {
          verdict = signal.aborted ? 'stopped' : 'error';
          text = error.message || '执行失败';
        }
        this.store.cancelAssistantInteractions({ taskId: plan.taskId });
        const elapsedMs = Date.now() - step.startedAt;
        const attempt = { id: randomUUID(), stepId: step.id, title: step.title, number, repair, verdict, startedAt: step.startedAt,
          elapsedMs, evidence, executor: step.executor, summary: text.slice(-1200) };
        attempt.changedFiles = changedFiles(job.progress.steps);
        step.summary = attempt.summary;
        step.elapsedMs = (step.elapsedMs || 0) + elapsedMs;
        plan.attempts.push(attempt);
        if (verdict === 'stopped') {
          step.status = plan.status = 'stopped';
        } else if (verdict === 'error' || verdict === 'failed') {
          const retry = verdict === 'failed' && repair < 3 && plan.status === 'running';
          if(retry && step.rework && (step.returns||0)<3 && (plan.returnCount||0)<12){
            const index=step.rework-1;
            step.returns=(step.returns||0)+1;
            plan.returnCount=(plan.returnCount||0)+1;
            plan.feedback={index,reason:step.title+'\n'+attempt.summary};
            attempt.returnTo=index+1;
            for(const item of plan.steps.slice(index,number)){item.status='pending';delete item.approvedAt;}
            plan.notice='第 '+number+' 步验收失败，返回第 '+(index+1)+' 步修复并重新验收';
          }else{
            step.status = retry && !step.rework ? 'running' : 'failed';
            if(step.status==='failed'){ plan.status = 'failed'; plan.notice = text.slice(-300); }
          }
        } else if (verdict === 'review' || plan.mode === 'manual' || (plan.mode === 'checkpoint' && step.checkpoint)) {
          plan.pauseAfterReview = plan.status === 'pausing';
          step.status = plan.status = 'review';
          plan.notice = verdict === 'review' ? '验收结果不明确或执行中有失败记录，请核对本步交付。' : '等待你确认本步结果。';
        } else {
          step.status = 'completed';
          if (plan.status === 'pausing') {
            plan.status = 'paused';
            if (!plan.adjust) plan.notice = '本步已完成，随时可以继续。';
          }
          if (!current(plan) && !plan.adjust) { plan.status = 'completed'; plan.notice = ''; }
        }
        if(step.status==='completed' && plan.feedback?.index===number-1) {delete plan.feedback;if(plan.status==='running')plan.notice='';}
        this.store.db.transaction(() => {
          const message = this.history.saveMessage(plan.chatId, { id: 'plan:' + attempt.id,
            role: ['failed','error','stopped'].includes(verdict) ? 'error' : 'assistant',
            taskId: plan.taskId, turnId: attempt.id, projectId: plan.projectId, ...metadata,
            text: '**计划 · ' + number + '. ' + step.title + (repair ? ' · 修复 ' + repair : '') + '**\n\n' + text.slice(0, 150000),
            executionTrace: { steps: job.progress.steps, elapsedMs }, startedAt: step.startedAt, createdAt: new Date().toISOString() }, { server: true });
          attempt.messageId = message.id;
          this.history.saveChat(plan.chatId, { updatedAt: message.createdAt });
          this.save(plan);
        })();
        if (step.status !== 'running') break;
      }
    }
  }
}
module.exports = { AssistantPlans, definition };
