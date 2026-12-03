'use strict';

(() => {
  function bind(editor, preview, enabled) {
    const expected = new WeakMap();
    let frame = 0;
    let source = editor;
    let disposed = false;

    function sync() {
      frame = 0;
      if (disposed || !enabled() || !editor.clientHeight || !preview.clientHeight) return;
      const target = source === editor ? preview : editor;
      const range = source.scrollHeight - source.clientHeight;
      const ratio = range > 0 ? Math.max(0, Math.min(1, source.scrollTop / range)) : 0;
      const top = ratio * Math.max(0, target.scrollHeight - target.clientHeight);
      if (Math.abs(target.scrollTop - top) < 1) return;
      target.scrollTop = top;
      expected.set(target, target.scrollTop);
    }

    function schedule(node = source) {
      source = node;
      if (!frame && !disposed) frame = requestAnimationFrame(sync);
    }
    function onScroll(event) {
      const node = event.currentTarget;
      const top = expected.get(node);
      expected.delete(node);
      if (top !== undefined && Math.abs(node.scrollTop - top) < 1) return;
      schedule(node);
    }
    function onUserInput(event) { expected.delete(event.currentTarget); }
    for (const node of [editor, preview]) {
      node.addEventListener('scroll', onScroll, { passive: true });
      for (const type of ['wheel', 'pointerdown', 'touchstart', 'keydown']) node.addEventListener(type, onUserInput, { passive: true });
    }
    // Images can change preview height after Markdown has already rendered.
    const onLoad = () => schedule();
    preview.addEventListener('load', onLoad, true);
    const observer = window.ResizeObserver ? new ResizeObserver(() => schedule()) : null;
    observer?.observe(editor);
    observer?.observe(preview);
    return {
      refresh: () => schedule(),
      dispose() {
        disposed = true;
        cancelAnimationFrame(frame);
        observer?.disconnect();
        preview.removeEventListener('load', onLoad, true);
        for (const node of [editor, preview]) {
          node.removeEventListener('scroll', onScroll);
          for (const type of ['wheel', 'pointerdown', 'touchstart', 'keydown']) node.removeEventListener(type, onUserInput);
        }
      },
    };
  }
  window.markdownScroll = { bind };
})();
