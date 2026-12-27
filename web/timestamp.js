'use strict';

(() => {
  if (window.embeddedTool && window.embeddedTool !== 'timestamp') return;
  const byId = (id) => document.getElementById(id);
  const currentDate = byId('timestamp-current-date');
  const currentSeconds = byId('timestamp-current-seconds');
  const currentMilliseconds = byId('timestamp-current-milliseconds');
  const dateInput = byId('timestamp-date-input');
  const dateSeconds = byId('timestamp-date-seconds');
  const dateMilliseconds = byId('timestamp-date-milliseconds');
  const timestampInput = byId('timestamp-value-input');
  const unitSelect = byId('timestamp-unit');
  const dateResult = byId('timestamp-date-result');
  const isoResult = byId('timestamp-iso-result');
  const status = byId('timestamp-status');

  const pad = (value) => String(value).padStart(2, '0');

  function formatLocal(date) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function toInputValue(date) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function setStatus(message, kind = '') {
    status.textContent = message;
    status.className = `timestamp-status${kind ? ` ${kind}` : ''}`;
  }

  function updateCurrent() {
    const now = new Date();
    const milliseconds = now.getTime();
    currentDate.textContent = formatLocal(now);
    currentSeconds.textContent = String(Math.floor(milliseconds / 1000));
    currentMilliseconds.textContent = String(milliseconds);
  }

  function convertDate() {
    if (!dateInput.value) {
      setStatus('请选择需要转换的日期和时间。', 'error-text');
      dateInput.focus();
      return;
    }
    const date = new Date(dateInput.value);
    if (Number.isNaN(date.getTime())) {
      setStatus('日期时间格式无效。', 'error-text');
      return;
    }
    const milliseconds = date.getTime();
    dateSeconds.textContent = String(Math.floor(milliseconds / 1000));
    dateMilliseconds.textContent = String(milliseconds);
    setStatus('日期时间已转换。', 'success');
  }

  function convertTimestamp() {
    const source = timestampInput.value.trim();
    if (!source || !/^-?\d+(?:\.\d+)?$/.test(source)) {
      setStatus('请输入有效的数字时间戳。', 'error-text');
      timestampInput.focus();
      return;
    }
    const value = Number(source);
    let unit = unitSelect.value;
    if (unit === 'auto') unit = Math.abs(value) >= 100_000_000_000 ? 'milliseconds' : 'seconds';
    const milliseconds = unit === 'seconds' ? value * 1000 : value;
    const date = new Date(milliseconds);
    if (!Number.isFinite(milliseconds) || Number.isNaN(date.getTime())) {
      setStatus('时间戳超出可转换范围。', 'error-text');
      return;
    }
    dateResult.textContent = formatLocal(date);
    isoResult.textContent = date.toISOString();
    setStatus(`已按${unit === 'seconds' ? '秒' : '毫秒'}级时间戳转换。`, 'success');
  }

  async function copyTarget(button) {
    const target = byId(button.dataset.copyTarget);
    const text = target?.textContent?.trim() || '';
    if (!text || text === '--') {
      setStatus('当前没有可复制的结果。', 'error-text');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setStatus('已复制到剪贴板。', 'success');
    } catch {
      setStatus('复制失败，请手动选择内容复制。', 'error-text');
    }
  }

  byId('timestamp-date-convert').addEventListener('click', convertDate);
  byId('timestamp-value-convert').addEventListener('click', convertTimestamp);
  timestampInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') convertTimestamp();
  });
  for (const button of document.querySelectorAll('.timestamp-copy')) {
    button.addEventListener('click', () => void copyTarget(button));
  }

  const now = new Date();
  dateInput.value = toInputValue(now);
  byId('timestamp-zone').textContent = Intl.DateTimeFormat().resolvedOptions().timeZone || '本地时区';
  updateCurrent();
  window.setInterval(updateCurrent, 1000);
})();
