'use strict';

(() => {
  const dialog = document.getElementById('site-dialog');
  const form = document.getElementById('site-dialog-form');
  const icon = document.getElementById('site-dialog-icon');
  const title = document.getElementById('site-dialog-title');
  const message = document.getElementById('site-dialog-message');
  const inputField = document.getElementById('site-dialog-input-field');
  const inputLabel = document.getElementById('site-dialog-input-label');
  const input = document.getElementById('site-dialog-input');
  const actions = document.getElementById('site-dialog-actions');
  const close = document.getElementById('site-dialog-close');
  let finishCurrent = null;
  let queue = Promise.resolve();

  function open(options) {
    return new Promise((resolve) => {
      const tone = ['danger', 'warning', 'success'].includes(options.tone) ? options.tone : 'default';
      dialog.dataset.tone = tone;
      title.textContent = options.title || '提示';
      message.textContent = options.message || '';
      message.hidden = !options.message;
      icon.textContent = tone === 'danger' ? '!' : tone === 'warning' ? 'i' : tone === 'success' ? '✓' : 'i';
      inputField.hidden = !options.input;
      if (options.input) {
        inputLabel.textContent = options.input.label || '内容';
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
        dialog.close();
        resolve(value);
      };
      finishCurrent = finish;

      for (const item of actionItems) {
        const button = document.createElement('button');
        button.type = item.submit ? 'submit' : 'button';
        button.className = `site-dialog-action ${item.style || 'secondary'}`;
        button.textContent = item.label;
        button.dataset.dialogValue = String(item.value);
        button.addEventListener('click', (event) => {
          if (item.submit) event.preventDefault();
          finish(options.input && item.submit ? input.value : item.value);
        });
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

  close.addEventListener('click', () => finishCurrent?.(null));
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    finishCurrent?.(null);
  });
  form.addEventListener('submit', (event) => event.preventDefault());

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
      input: { label: options.inputLabel || '内容', value, readOnly: options.readOnly === true },
      actions: [
        { value: null, label: options.cancelLabel || '取消', style: 'secondary' },
        { value: true, label: options.confirmLabel || '确定', style: 'primary', submit: true },
      ],
    }),
  };
})();
