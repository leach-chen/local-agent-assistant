(() => {
  'use strict';
  if (!window.marked) return;
  // Tokenize before Markdown consumes backslashes, underscores and line breaks.
  // The source stays escaped text through DOMPurify. Only KaTeX creates math DOM.
  const escape = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  function extension(level) {
    const block = level === 'block';
    const name = block ? 'displayFormula' : 'inlineFormula';
    return {
      name, level,
      start(source) {
        const pos = source.search(block ? /\n(?=\$\$|\\\[)/ : /\$|\\[([]/);
        if (pos >= 0) return block ? pos + 1 : pos;
      },
      tokenizer(source) {
        const open = source.startsWith('$$') ? '$$' : source.startsWith('\\[') ? '\\[' :
          !block && source.startsWith('\\(') ? '\\(' : !block && source[0] === '$' ? '$' : '';
        if (!open || (open === '$' && /^\s/.test(source[1]))) return;
        const close = open === '\\[' ? '\\]' : open === '\\(' ? '\\)' : open;
        const display = open === '$$' || open === '\\[';
        for (let i = open.length; i < source.length && i < 12000; i++) {
          if (!display && (source[i] === '\n' || source[i] === '`')) return;
          if (source.startsWith(close, i)) {
            const end = i + close.length;
            if (open === '$' && (/\s/.test(source[i-1]) || /\d/.test(source[end]))) return;
            if (block && end < source.length && source[end] !== '\n') return;
            const text = source.slice(open.length, i).trim();
            if (!text) return;
            return { type: name, raw: source.slice(0, end), display, text };
          }
          if (source[i] === '\\') i++;
        }
      },
      renderer(token) {
        const tag = block ? 'div' : 'span';
        return '<' + tag + ' class="markdown-math' + (token.display ? ' math-display' : '') +
          '">' + escape(token.text) + '</' + tag + '>';
      },
    };
  }
  window.marked.use({ extensions: [extension('block'), extension('inline')] });
  let loading;
  function load() {
    if (!loading) loading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/vendor/katex.js';
      script.onload = resolve;
      script.onerror = () => { loading = null; reject(new Error('公式组件加载失败')); };
      document.head.append(script);
    });
    return loading;
  }
  async function render(container, changed = () => {}) {
    const nodes = container.querySelectorAll('.markdown-math, pre > code.language-math, pre > code.language-latex');
    if (!nodes.length) return;
    try { if (!window.katex) await load(); } catch { return; }
    for (let node of nodes) {
      if (!container.contains(node) || node.querySelector('.katex')) continue;
      const source = node.textContent;
      if (node.matches('code')) {
        const display = document.createElement('div');
        display.className = 'markdown-math math-display';
        node.parentElement.replaceWith(display);
        node = display;
      } else if (node.closest('code, pre')) continue;
      try {
        if (source.length > 12000) throw new Error();
        window.katex.render(source, node, {
          displayMode: node.classList.contains('math-display'), trust: false,
          throwOnError: true, strict: 'ignore', maxSize: 20, maxExpand: 500,
        });
      } catch {
        node.textContent = source;
        node.classList.add('math-invalid');
        node.title = '公式无法渲染，请检查 LaTeX 语法';
      }
    }
    changed();
  }
  window.MarkdownMath = { render };
})();
