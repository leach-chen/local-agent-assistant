'use strict';

((root, factory) => {
  const references = factory();
  if (typeof module === 'object' && module.exports) module.exports = references;
  else root.AssistantFileReferences = references;
})(typeof window === 'object' ? window : this, () => {
  function parse(value) {
    if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u001f\u007f]/u.test(value)) return null;
    let file = value.trim().replace(/^<|>$/g, '');
    if (!file || /^(?:https?|data|javascript|mailto|codex):/i.test(file) || file.startsWith('//')) return null;
    let line = 1;
    const position = file.match(/(?:#L(\d+)(?:C\d+)?(?:-L?\d+)?|:(\d+)(?::\d+)?|\s*\(line\s*:?[ ]*(\d+)\))$/i);
    if (position) { line = Number(position[1] || position[2] || position[3]); file = file.slice(0, position.index); }
    if (!Number.isSafeInteger(line) || line < 1 || line > 10_000_000) return null;
    if (/^file:\/\//i.test(file)) {
      try {
        const url = new URL(file);
        if (url.hostname && url.hostname !== 'localhost') return null;
        file = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:[\/\\])/, '$1');
      } catch { return null; }
    }
    const filename = file.split(/[\/\\]/).at(-1);
    const looksLikeFile = /\.[A-Za-z\d_+-]{1,16}$/u.test(file) || /[\/\\]/.test(file)
      || /^(?:Dockerfile|Containerfile|Makefile|Gemfile|Procfile|LICENSE|README|CHANGELOG)$/i.test(filename);
    if (!looksLikeFile || !filename || /[<>|"`{};\u0000-\u001f]/u.test(file)
      || /:/.test(file.replace(/^[A-Za-z]:/, '')) || file.includes('://')) return null;
    return { path: file, line };
  }

  function normalizeFiles(value) {
    if (!Array.isArray(value)) return [];
    return value.slice(0, 30).flatMap(item => {
      const reference = parse(item?.path);
      if (!reference) return [];
      return [{ path: reference.path, line: Number.isSafeInteger(item.line) && item.line > 0 && item.line <= 10_000_000 ? item.line : reference.line,
        action: ['add', 'update', 'delete', 'rename', 'read'].includes(item.action) ? item.action : 'update' }];
    });
  }
  return { parse, normalizeFiles };
});
