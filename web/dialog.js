'use strict';

(() => {
  const dialog = document.getElementById('site-dialog');
  const form = document.getElementById('site-dialog-form');
  const icon = document.getElementById('site-dialog-icon');
  const title = document.getElementById('site-dialog-title');
  const message = document.getElementById('site-dialog-message');
  const inputField = document.getElementById('site-dialog-input-field');
  const inputLabel = document.getElementById('site-dialog-input-label');
  let input = document.getElementById('site-dialog-input');
  const errorMessage = document.getElementById('site-dialog-error');
  const actions = document.getElementById('site-dialog-actions');
  const close = document.getElementById('site-dialog-close');
  let finishCurrent = null;
  let submitCurrent = null;
  let busy = false;
  let queue = Promise.resolve();

  function open(options) {
    return new Promise((resolve) => {
      const tone = ['danger', 'warning', 'success'].includes(options.tone) ? options.tone : 'default';
      dialog.dataset.tone = tone;
      title.textContent = options.title || '提示';
      message.textContent = options.message || '';
      message.hidden = !options.message;
      errorMessage.textContent = '';
      errorMessage.hidden = true;
      const multiline = options.input?.multiline === true;
      if ((input.tagName === 'TEXTAREA') !== multiline) {
        const nextInput = document.createElement(multiline ? 'textarea' : 'input');
        nextInput.id = input.id;
        nextInput.autocomplete = 'off';
        if (multiline) nextInput.rows = 6;
        input.replaceWith(nextInput);
        input = nextInput;
      }
      input.removeAttribute('aria-invalid');
      icon.textContent = tone === 'danger' ? '!' : tone === 'warning' ? 'i' : tone === 'success' ? '✓' : 'i';
      inputField.hidden = !options.input;
      if (options.input) {
        inputLabel.textContent = options.input.label || '内容';
        if (!multiline) input.type = options.input.inputType === 'password' ? 'password' : 'text';
        input.value = options.input.value || '';
        input.placeholder = options.input.placeholder || '';
        input.readOnly = options.input.readOnly === true;
      }
      actions.replaceChildren();
      const actionItems = Array.isArray(options.actions) && options.actions.length
        ? options.actions
        : [{ value: true, label: '知道了', style: 'primary' }];

      const finish = (value) => {
        if (!finishCurrent) return;
        finishCurrent = null;
        submitCurrent = null;
        input.value = '';
        dialog.close();
        resolve(value);
      };
      finishCurrent = finish;

      const submit = async (item, button) => {
        if (busy) return;
        const value = options.input && item.submit ? input.value : item.value;
        if (!item.submit || !options.onSubmit) { finish(value); return; }
        busy = true;
        errorMessage.hidden = true;
        errorMessage.textContent = '';
        input.removeAttribute('aria-invalid');
        input.disabled = true;
        close.disabled = true;
        dialog.setAttribute('aria-busy', 'true');
        for (const action of actions.children) action.disabled = true;
        button.textContent = options.submitBusyLabel || '正在处理…';
        try {
          await options.onSubmit(value);
          finish(value);
        } catch (error) {
          errorMessage.textContent = error.message || '操作失败，请重试';
          errorMessage.hidden = false;
          input.setAttribute('aria-invalid', 'true');
        } finally {
          busy = false;
          input.disabled = false;
          close.disabled = false;
          dialog.removeAttribute('aria-busy');
          for (const action of actions.children) action.disabled = false;
          button.textContent = item.label;
          if (dialog.open) { input.focus(); input.select(); }
        }
      };

      for (const item of actionItems) {
        const button = document.createElement('button');
        button.type = item.submit ? 'submit' : 'button';
        button.className = `site-dialog-action ${item.style || 'secondary'}`;
        button.textContent = item.label;
        button.dataset.dialogValue = String(item.value);
        button.addEventListener('click', (event) => {
          if (item.submit) event.preventDefault();
          void submit(item, button);
        });
        if (item.submit) submitCurrent = () => void submit(item, button);
        actions.append(button);
      }
      dialog.showModal();
      requestAnimationFrame(() => {
        if (options.input) {
          input.focus();
          input.select();
          return;
        }
        const preferred = actions.querySelector(`.${options.initialFocus || 'secondary'}`) || actions.lastElementChild;
        preferred?.focus();
      });
    });
  }

  function enqueue(options) {
    const result = queue.then(() => open(options), () => open(options));
    queue = result.then(() => undefined, () => undefined);
    return result;
  }

  close.addEventListener('click', () => { if (!busy) finishCurrent?.(null); });
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (!busy) finishCurrent?.(null);
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submitCurrent?.();
  });

  window.siteDialog = {
    choose: (options) => enqueue(options),
    confirm: async (messageText, options = {}) => (await enqueue({
      title: options.title || '请确认',
      message: messageText,
      tone: options.tone || 'warning',
      initialFocus: 'secondary',
      actions: [
        { value: false, label: options.cancelLabel || '取消', style: 'secondary' },
        { value: true, label: options.confirmLabel || '确定', style: options.danger ? 'danger' : 'primary' },
      ],
    })) === true,
    alert: async (messageText, options = {}) => {
      await enqueue({
        title: options.title || '提示',
        message: messageText,
        tone: options.tone || 'default',
        actions: [{ value: true, label: options.confirmLabel || '知道了', style: 'primary' }],
      });
    },
    prompt: (messageText, value = '', options = {}) => enqueue({
      title: options.title || '请输入',
      message: messageText,
      tone: options.tone || 'default',
      input: { label: options.inputLabel || '内容', value, readOnly: options.readOnly === true, inputType: options.inputType, multiline: options.multiline === true },
      onSubmit: options.onSubmit,
      submitBusyLabel: options.submitBusyLabel,
      actions: [
        { value: null, label: options.cancelLabel || '取消', style: 'secondary' },
        { value: true, label: options.confirmLabel || '确定', style: 'primary', submit: true },
      ],
    }),
  };
})();
