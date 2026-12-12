(() => {
  'use strict';
  window.AiPanelResizer = { attach({ panel, handle, storageKey, defaultWidth, minWidth, maxWidth }) {
    const limits = () => {
      const max = Math.max(260, Math.min(maxWidth, window.innerWidth - 16));
      const min = Math.min(minWidth, max);
      return { min, max };
    };
    const clamp = value => { const range = limits(); return Math.max(range.min, Math.min(range.max, value)); };
    let savedWidth = 0; try { savedWidth = Number(localStorage.getItem(storageKey)) || 0; } catch {}
    let width = savedWidth || (typeof defaultWidth === 'function' ? defaultWidth() : defaultWidth);
    const setWidth = value => {
      width = clamp(value);
      panel.style.setProperty('--ai-panel-width', `${Math.round(width)}px`);
      const range = limits();
      handle.setAttribute('aria-valuemin', String(Math.round(range.min)));
      handle.setAttribute('aria-valuemax', String(Math.round(range.max)));
      handle.setAttribute('aria-valuenow', String(Math.round(width)));
      handle.setAttribute('aria-valuetext', `${Math.round(width)} 像素`);
    };
    const persist = () => { try { localStorage.setItem(storageKey, String(Math.round(width))); } catch {} };
    setWidth(width);
    let drag = null;
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      event.preventDefault();
      drag = { x: event.clientX, width: panel.getBoundingClientRect().width || width, id: event.pointerId };
      handle.setPointerCapture(event.pointerId);
      panel.classList.add('ai-panel-resizing');
    });
    handle.addEventListener('pointermove', event => {
      if (!drag || drag.id !== event.pointerId) return;
      setWidth(drag.width - (event.clientX - drag.x));
    });
    const finish = event => {
      if (!drag || event.pointerId !== drag.id) return;
      drag = null; panel.classList.remove('ai-panel-resizing'); persist();
    };
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
    handle.addEventListener('keydown', event => {
      if (event.key === 'ArrowLeft') { event.preventDefault(); setWidth(width + 24); persist(); }
      else if (event.key === 'ArrowRight') { event.preventDefault(); setWidth(width - 24); persist(); }
      else if (event.key === 'Home') { event.preventDefault(); setWidth(limits().min); persist(); }
      else if (event.key === 'End') { event.preventDefault(); setWidth(limits().max); persist(); }
    });
    window.addEventListener('resize', () => setWidth(width));
  } };
})();
