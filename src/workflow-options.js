'use strict';
const {setTimeout: wait} = require('node:timers/promises');

function normalizeOptions(body, steps) {
  const names = new Set();
  const params = body.parameters || [];
  if (!Array.isArray(params) || params.length > 12) throw Error('最多配置 12 个参数');
  const parameters = params.map(p => {
    if (typeof p?.name !== 'string' || !/^[a-zA-Z_\u4e00-\u9fff][\w\u4e00-\u9fff]{0,31}$/.test(p.name) || names.has(p.name)) throw Error('参数名需唯一，可使用中文、字母、数字和下划线，不能以数字开头');
    names.add(p.name);
    if (typeof p.value !== 'string' || p.value.length > 500) throw Error('参数默认值最多 500 字');
    return {name:p.name, value:p.value, required:p.required === true};
  });
  steps.forEach((step,i) => {
    const {retries = 0, condition, continueOnError} = body.steps[i];
    if (!Number.isInteger(retries) || retries < 0 || retries > 3) throw Error('重试次数应为 0 到 3');
    if (retries) step.retries = retries;
    if (continueOnError === true) step.continueOnError = true;
    if (condition) {
      const {source, op, value} = condition;
      if (!['message', ...Array.from({length:i},(_,n)=>'step'+(n+1)), ...parameters.map(p=>'param.'+p.name)].includes(source) ||
          !['contains','excludes','equals','failed','passed'].includes(op) || typeof value !== 'string' || value.length > 300 ||
          (['failed','passed'].includes(op) ? !source.startsWith('step') : !value)) throw Error('请检查第 '+(i+1)+' 步的条件和引用');
      step.condition = {source,op,value};
    }
  });
  return parameters.length ? {parameters} : {};
}

function resolve(key,input,results) {
  if (key === 'message') return input.text;
  if (key.startsWith('param.')) return input.params?.[key.slice(6)];
  return results[Number(key.slice(4))-1];
}
function expand(text,input,results) {
  return String(text || '').replace(/\{\{(message|param\.[^{}]+|step\d+)\}\}/g,(_,k)=>resolve(k,input,results) ?? '');
}
function matches(condition,input,results,states) {
  if (!condition) return true;
  const {source,op,value} = condition;
  const actual = String(resolve(source,input,results) ?? '');
  if (op === 'passed' || op === 'failed') return states[Number(source.slice(4))-1] === op;
  if (op === 'equals') return actual === value;
  return actual.includes(value) === (op === 'contains');
}
async function retry(step, execute, signal, notify) {
  for (let i=0; ; i++) {
    signal?.throwIfAborted();
    try { return await execute(); }
    catch (e) {
      if (i >= (step.retries || 0) || signal?.aborted) throw e;
      notify(i+1);
      await wait(1000 * (i+1), undefined, {signal});
    }
  }
}
module.exports = {normalizeOptions,expand,matches,retry};
