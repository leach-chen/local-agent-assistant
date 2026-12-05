'use strict';

(() => {

// Decode once so that a doubled backslash keeps the following escape literal.
function decodeTextEscapes(text = '') {
  const characters = { n: '\n', r: '\r', t: '\t', '0': '\0', '\\': '\\' };
  return text.replace(/\\(x[\da-fA-F]{2}|u[\da-fA-F]{4}|[nrt0\\])/g, (match, escape) => {
    if (escape[0] === 'x' || escape[0] === 'u') return String.fromCharCode(parseInt(escape.slice(1), 16));
    return characters[escape] ?? match;
  });
}

function encodeTextEscapes(text = '') {
  const characters = { '\n': '\\n', '\r': '\\r', '\t': '\\t', '\0': '\\0', '\\': '\\\\' };
  return text.replace(/[\n\r\t\0\\]/g, character => characters[character]);
}

function resolveTextSearch(settings = {}) {
  const mode = settings.searchMode || (settings.regex ? 'regex' : 'normal');
  return { ...settings, searchMode: mode, regex: mode === 'regex',
    keyword: mode === 'extended' ? decodeTextEscapes(settings.keyword || '').replace(/\r\n?/g, '\n') : settings.keyword || '',
    replacement: mode === 'normal' ? settings.replacement || '' : decodeTextEscapes(settings.replacement || '') };
}

const textSearch = { decodeTextEscapes, encodeTextEscapes, resolveTextSearch };
if (typeof module !== 'undefined' && module.exports) module.exports = textSearch;
else globalThis.TextSearch = textSearch;
})();
