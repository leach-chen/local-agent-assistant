(() => {
  'use strict';
  let sequence = 0, chain = Promise.resolve();
  function render(container, changed = () => {}) {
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
