(() => {
  'use strict';
  // Some editors replace table separators with full-width bars and long dashes.
  // Run inside the block lexer so fenced and indented code stays literal.
  window.marked?.use({ extensions: [{
    name: 'localizedTable', level: 'block',
    tokenizer(source) {
      const head = /^ {0,3}[|｜][^\n]*\n( {0,3}[|｜][|｜:：—–－\- \t]+)(?:\n|$)/.exec(source);
      if (!head || !/[｜：—–－]/.test(head[1])) return;
      const body = /^(?: {0,3}[|｜][^\n]*(?:\n|$))*/.exec(source.slice(head[0].length))[0];
      const raw = head[0] + body;
      const normalized = (head[0].replace(head[1], line => line.replace(/[—–－]/g, '-').replaceAll('：', ':')) + body).replaceAll('｜', '|');
      const token = this.lexer.tokenizer.table(normalized);
      if (token) return { ...token, raw: raw.slice(0, token.raw.length) };
    },
  }] });
  let sequence = 0, chain = Promise.resolve();
  function render(container, changed = () => {}) {
    for (const table of container.querySelectorAll('table')) {
      if (table.parentElement.classList.contains('md-table-scroll')) continue;
      const wrap = document.createElement('div');
      wrap.className = 'md-table-scroll';
      wrap.tabIndex = 0;
      table.replaceWith(wrap);
      wrap.append(table);
    }
    window.MarkdownMath?.render(container, changed);
    if (!window.mermaid) return Promise.resolve();
    const diagrams = [...container.querySelectorAll('pre > code.language-mermaid')].slice(0, 20).map(code => {
      const node = document.createElement('div'); node.className = 'markdown-mermaid-diagram';
      const source = code.textContent; node.textContent = source; code.parentElement.replaceWith(node); return { node, source };
    });
    const task = async () => {
      window.mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'neutral' });
      for (const { node, source } of diagrams) {
        if (!container.contains(node)) continue;
        try {
          if (source.length > 30000) throw new Error('图表内容过长');
          const result = await window.mermaid.render(`document-diagram-${++sequence}`, source);
          if (!container.contains(node)) continue;
          node.innerHTML = result.svg; result.bindFunctions?.(node); changed();
        } catch { if (container.contains(node)) { node.classList.add('diagram-error'); node.textContent = `图表暂时无法渲染，请检查 Mermaid 语法：\n${source}`; } }
      }
    };
    chain = chain.catch(() => {}).then(task); return chain;
  }
  window.MarkdownDiagrams = { render };
})();
