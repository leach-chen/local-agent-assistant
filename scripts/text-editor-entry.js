import { EditorState, Compartment } from '@codemirror/state';
import { EditorView, ViewPlugin, Decoration, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, dropCursor, rectangularSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { search, SearchQuery, getSearchQuery, setSearchQuery, findNext, findPrevious, replaceNext, replaceAll, highlightSelectionMatches } from '@codemirror/search';
import iconv from 'iconv-lite';
import { resolveTextSearch, encodeTextEscapes } from '../web/text-search.js';

const theme = EditorView.theme({
  '&': { height: '100%', color: 'var(--theme-text, #344448)', backgroundColor: 'var(--theme-surface, #fff)' },
  '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Microsoft YaHei", monospace', fontSize: '12px', lineHeight: '24px', overflow: 'auto' },
  '.cm-content': { padding: '4px 0', caretColor: 'var(--theme-text, #344448)' },
  '.cm-line': { padding: '0 12px' },
  '.cm-gutters': { backgroundColor: 'var(--theme-surface-muted, #f4f7f6)', color: 'var(--theme-text-muted, #87958f)', borderRight: '1px solid var(--theme-border, #dce5e2)' },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '52px', padding: '0 10px 0 5px' },
  // The selection layer sits behind the text, so the active line must let it show through.
  '.cm-activeLine': { backgroundColor: 'rgb(93 143 190 / 10%)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--theme-tint-blue, #edf3fa)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'var(--theme-border-teal, #b7dcd4) !important' },
  '.cm-searchMatch': { backgroundColor: 'var(--theme-tint-amber, #fff0b9)', outline: '1px solid var(--theme-border-amber, #d3a247)' },
  '.cm-searchMatch-selected': { backgroundColor: 'var(--theme-border-amber, #dfc183)' },
  '.cm-cursor': { borderLeftColor: 'var(--theme-text, #344448)' },
  '&.cm-focused': { outline: 'none' },
});

// CodeMirror's built-in highlighter is active only while its own search panel
// is open. Our toolbar and floating dialog share the query without that panel.
const queryHighlights = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.build(view); }
  update(update) {
    if (update.docChanged || update.viewportChanged || update.selectionSet || update.transactions.some(transaction => transaction.effects.some(effect => effect.is(setSearchQuery)))) {
      this.decorations = this.build(update.view);
    }
  }
  build(view) {
    const query = getSearchQuery(view.state);
    if (!query.search || !query.valid) return Decoration.none;
    const marks = [];
    const selection = view.state.selection.main;
    for (const { from, to } of view.visibleRanges) {
      const cursor = query.getCursor(view.state, from, to);
      while (!cursor.next().done) {
        const { from: start, to: end } = cursor.value;
        if (start < end) marks.push(Decoration.mark({ class: start === selection.from && end === selection.to ? 'cm-searchMatch cm-searchMatch-selected' : 'cm-searchMatch' }).range(start, end));
      }
    }
    return Decoration.set(marks, true);
  }
}, { decorations: plugin => plugin.decorations });

function create(parent, { text = '', wrap = false, onChange, onSelection, onScroll } = {}) {
  const wrapping = new Compartment();
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: text,
      extensions: [theme, lineNumbers(), highlightActiveLine(), highlightActiveLineGutter(), drawSelection(), dropCursor(), rectangularSelection(),
        history(), search({ top: true }), queryHighlights, highlightSelectionMatches(), keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
        wrapping.of(wrap ? EditorView.lineWrapping : []),
        EditorView.contentAttributes.of({ 'aria-label': '文本编辑区', spellcheck: 'false' }),
        EditorView.updateListener.of(update => {
          if (update.docChanged) onChange?.(view);
          if (update.selectionSet || update.docChanged) onSelection?.(view.state.doc.lineAt(view.state.selection.main.head).number);
        }),
      ],
    }),
  });
  view.scrollDOM.addEventListener('scroll', () => onScroll?.());
  let query = new SearchQuery({ search: '' });
  const api = {
    view,
    get text() { return view.state.doc.toString(); },
    get lineCount() { return view.state.doc.lines; },
    selectedText() { const range = view.state.selection.main; return view.state.sliceDoc(range.from, range.to); },
    setWrap(enabled) { view.dispatch({ effects: wrapping.reconfigure(enabled ? EditorView.lineWrapping : []) }); },
    setQuery(settings) {
      settings = resolveTextSearch(settings);
      query = new SearchQuery({ search: settings.keyword || '', replace: settings.replacement || '', caseSensitive: Boolean(settings.caseSensitive), regexp: Boolean(settings.regex), wholeWord: Boolean(settings.wholeWord), literal: true });
      if (settings.keyword && !query.valid) throw new Error('搜索表达式无效，请检查正则表达式。');
      view.dispatch({ effects: setSearchQuery.of(query) });
    },
    find(reverse = false) { return (reverse ? findPrevious : findNext)(view); },
    count() { let count = 0; const cursor = query.getCursor(view.state); while (!cursor.next().done) count += 1; return count; },
    replaceOne() { return replaceNext(view); },
    replaceAll() { const count = api.count(); if (count) replaceAll(view); return count; },
    jump(line, { focus = true } = {}) {
      const target = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, Number(line) || 1)));
      view.dispatch({ selection: { anchor: target.from }, effects: EditorView.scrollIntoView(target.from, { y: 'center' }) });
      if (focus) view.focus();
    },
    snapshot() { return { anchor: view.state.selection.main.anchor, head: view.state.selection.main.head, scrollTop: view.scrollDOM.scrollTop }; },
    restore(position = {}) {
      view.dispatch({ selection: { anchor: Math.min(view.state.doc.length, position.anchor || 0), head: Math.min(view.state.doc.length, position.head || 0) } });
      view.scrollDOM.scrollTop = position.scrollTop || 0;
      view.requestMeasure({ key: 'restore-text-position', read: () => 0, write: () => { view.scrollDOM.scrollTop = position.scrollTop || 0; } });
    },
    focus() { view.focus(); view.requestMeasure(); },
    destroy() { view.destroy(); },
    utf8Blob(eol = '\n') { return new Blob([view.state.doc.sliceString(0, view.state.doc.length, eol)], { type: 'text/plain;charset=utf-8' }); },
    encodedBlob({ encoding = 'utf-8', eol = '\n', bom = false } = {}) {
      const text = view.state.doc.sliceString(0, view.state.doc.length, eol);
      const bytes = iconv.encode(text, encoding, { addBOM: bom });
      // Refuse a lossy conversion rather than silently replacing characters with '?'.
      if (iconv.decode(bytes, encoding) !== text.replace(/^\ufeff/, '')) throw new Error('当前编码无法完整保存这些字符，请另存为 UTF-8。');
      return new Blob([bytes], { type: 'text/plain' });
    },
  };
  return api;
}

window.TextEditor = { create, encodeTextEscapes };
