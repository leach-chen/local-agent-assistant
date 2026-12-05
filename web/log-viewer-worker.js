'use strict';

if (typeof module === 'undefined' || !module.exports) importScripts('/text-search.js');
const { resolveTextSearch } = typeof module !== 'undefined' && module.exports ? require('./text-search') : globalThis.TextSearch;

// Keep only byte offsets and level codes; file text is read in bounded chunks.
const LOG_CHUNK_BYTES = 1024 * 1024;
const LOG_LEVELS = ['OTHER', 'TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'];
const MAX_LOG_LINE_PREVIEW = 32768;

function logLevel(text, inherited = 0) {
  const match = text.slice(0, 512).match(/(?:^|[\s\[({:|,])(?:"?level"?\s*[:=]\s*"?)?\b(TRACE|DEBUG|INFO|NOTICE|WARN(?:ING)?|ERROR|ERR|FATAL|CRITICAL)\b/i);
  if (!match) return /^\s|^(?:Caused by:|\.\.\. \d+ more)/.test(text) ? inherited : 0;
  const name = match[1].toUpperCase();
  return ({ WARNING: 4, WARN: 4, ERR: 5, ERROR: 5, NOTICE: 3, CRITICAL: 6 })[name] ?? LOG_LEVELS.indexOf(name);
}

function logPattern({ keyword = '', regex = false, wholeWord = false } = {}) {
  const text = regex ? keyword : keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return wholeWord ? `(?<![\\p{L}\\p{N}_])(?:${text})(?![\\p{L}\\p{N}_])` : text;
}

function logMatcher({ keyword = '', regex = false, caseSensitive = false, wholeWord = false } = {}) {
  if (!keyword) return () => false;
  if (regex || wholeWord) {
    // Each line is independent, so anchors and matching behave like a text editor.
    const expression = new RegExp(logPattern({ keyword, regex, wholeWord }), `${caseSensitive ? '' : 'i'}${wholeWord ? 'u' : ''}`);
    return (text) => expression.test(text);
  }
  const target = caseSensitive ? keyword : keyword.toLocaleLowerCase();
  return (text) => (caseSensitive ? text : text.toLocaleLowerCase()).includes(target);
}

class LogFileReader {
  constructor() {
    this.file = null;
    this.starts = [];
    this.levels = [];
    this.visible = null;
    this.matches = [];
    this.encoding = 'utf-8';
    this.bom = 0;
    this.operation = 0;
    this.boundary = '';
    this.prefix = '';
    this.queryOptions = {};
    this.multilineRanges = null;
  }

  check(operation) {
    if (operation !== this.operation) throw Object.assign(new Error('操作已取消'), { name: 'AbortError' });
  }

  async signature(file, end = file.size) {
    const bytes = new Uint8Array(await file.slice(Math.max(0, end - 256), end).arrayBuffer());
    return Array.from(bytes).join(',');
  }

  async open(file, requestedEncoding = 'auto', onProgress = () => {}, { append = false } = {}) {
    const operation = ++this.operation;
    const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    this.check(operation);
    let encoding = requestedEncoding;
    let bom = 0;
    if (encoding === 'auto') {
      if (head[0] === 255 && head[1] === 254) { encoding = 'utf-16le'; bom = 2; }
      else if (head[0] === 254 && head[1] === 255) { encoding = 'utf-16be'; bom = 2; }
      else { encoding = 'utf-8'; if (head[0] === 239 && head[1] === 187 && head[2] === 191) bom = 3; }
    } else {
      if (encoding === 'utf-8' && head[0] === 239 && head[1] === 187 && head[2] === 191) bom = 3;
      if (encoding === 'utf-16le' && head[0] === 255 && head[1] === 254) bom = 2;
      if (encoding === 'utf-16be' && head[0] === 254 && head[1] === 255) bom = 2;
    }
    new TextDecoder(encoding); // Validate before changing the current view.
    let incremental = append && this.file && file.size > this.file.size && encoding === this.encoding;
    if (incremental) {
      incremental = this.boundary === await this.signature(file, this.file.size)
        && this.prefix === Array.from(new Uint8Array(await file.slice(0, Math.min(256, this.file.size)).arrayBuffer())).join(',');
    }
    this.check(operation);
    const resumeLine = incremental ? Math.max(0, this.starts.length - 1) : 0;
    const offset = incremental ? this.starts[resumeLine] : bom;
    const starts = incremental ? this.starts.slice(0, resumeLine + 1) : [bom];
    const levels = incremental ? this.levels.slice(0, resumeLine) : [];
    const decoder = new TextDecoder(encoding);
    const utf16 = encoding.startsWith('utf-16');
    let pending = '';
    let inherited = levels.at(-1) || 0;
    const classify = (text) => { inherited = logLevel(text, inherited); levels.push(inherited); };
    for (let position = offset; position < file.size; position += LOG_CHUNK_BYTES) {
      const bytes = new Uint8Array(await file.slice(position, Math.min(file.size, position + LOG_CHUNK_BYTES)).arrayBuffer());
      this.check(operation);
      if (utf16) {
        for (let i = 0; i + 1 < bytes.length; i += 2) {
          if (encoding === 'utf-16le' ? bytes[i] === 10 && bytes[i + 1] === 0 : bytes[i] === 0 && bytes[i + 1] === 10) starts.push(position + i + 2);
        }
      } else {
        for (let i = 0; i < bytes.length; i += 1) if (bytes[i] === 10) starts.push(position + i + 1);
      }
      const decoded = decoder.decode(bytes, { stream: true });
      const lines = decoded.split('\n');
      if (lines.length === 1) pending = (pending + lines[0]).slice(0, 512);
      else {
        classify(pending + lines[0]);
        for (let i = 1; i < lines.length - 1; i += 1) classify(lines[i]);
        pending = lines.at(-1).slice(0, 512);
      }
      onProgress({ phase: 'index', progress: file.size ? Math.min(1, (position + bytes.length) / file.size) : 1 });
    }
    classify(pending + decoder.decode());
    const boundary = await this.signature(file);
    const prefix = Array.from(new Uint8Array(await file.slice(0, 256).arrayBuffer())).join(',');
    this.check(operation);
    this.file = file;
    this.encoding = encoding;
    this.bom = bom;
    this.starts = starts;
    this.levels = levels;
    this.boundary = boundary;
    this.prefix = prefix;
    this.visible = null;
    this.matches = [];
    this.queryOptions = {};
    this.multilineRanges = null;
    return { name: file.name || '日志文件', size: file.size, lastModified: file.lastModified || 0, encoding, lineCount: starts.length, incremental: Boolean(incremental) };
  }

  async *lines(operation) {
    let pending = '';
    let line = 0;
    const decoder = new TextDecoder(this.encoding);
    for (let position = this.bom; position < this.file.size; position += LOG_CHUNK_BYTES) {
      const bytes = await this.file.slice(position, position + LOG_CHUNK_BYTES).arrayBuffer();
      this.check(operation);
      const parts = (pending + decoder.decode(bytes, { stream: true })).split('\n');
      pending = parts.pop();
      for (const text of parts) yield { line: line++, text: text.replace(/\r$/, '') };
    }
    this.check(operation);
    yield { line, text: (pending + decoder.decode()).replace(/\r$/, '') };
  }

  async query(options = {}, onProgress = () => {}) {
    if (!this.file) throw new Error('请先打开日志文件');
    options = resolveTextSearch(options);
    const operation = ++this.operation;
    const matcher = logMatcher(options);
    const hasKeyword = Boolean(options.keyword);
    const levelCode = LOG_LEVELS.indexOf(options.level || 'ALL');
    const onlyMatches = hasKeyword && options.onlyMatches !== false;
    const context = onlyMatches ? Math.max(0, Math.min(20, Number(options.context) || 0)) : 0;
    const matches = [];
    const multiline = !options.regex && options.keyword.includes('\n');
    const windowSize = multiline ? options.keyword.split('\n').length : 1;
    const windowLines = [];
    const multilineRanges = multiline ? new Map() : null;
    const matchedLines = multiline ? new Uint8Array(this.starts.length) : null;
    const expression = multiline ? new RegExp(logPattern(options), `g${options.caseSensitive ? '' : 'i'}${options.wholeWord ? 'u' : ''}`) : null;
    const counts = Object.fromEntries(LOG_LEVELS.map((level) => [level, 0]));
    for (const code of this.levels) counts[LOG_LEVELS[code] || 'OTHER'] += 1;
    let allowed = null;
    if (hasKeyword) {
      allowed = onlyMatches ? new Uint8Array(this.starts.length) : null;
      let lastProgress = 0;
      for await (const { line, text } of this.lines(operation)) {
        if (multiline) {
          windowLines.push(text); if (windowLines.length > windowSize) windowLines.shift();
          if (windowLines.length === windowSize) {
            const joined = windowLines.join('\n');
            for (const match of joined.matchAll(expression)) {
              let offset = 0;
              for (let i = 0; i < windowLines.length; i += 1) {
                const number = line - windowSize + 1 + i;
                if (levelCode < 0 || this.levels[number] === levelCode) {
                  if (!matchedLines[number]) {
                    matchedLines[number] = 1; matches.push(number);
                    if (allowed) allowed.fill(1, Math.max(0, number - context), Math.min(allowed.length, number + context + 1));
                  }
                  const from = Math.max(0, match.index - offset);
                  const to = Math.min(windowLines[i].length, match.index + match[0].length - offset);
                  if (from < to) {
                    const ranges = multilineRanges.get(number) || [];
                    if (ranges.length < 300 && !ranges.some(range => range[0] === from && range[1] === to)) ranges.push([from, to]);
                    multilineRanges.set(number, ranges);
                  }
                }
                offset += windowLines[i].length + 1;
              }
            }
          }
        } else if ((levelCode < 0 || this.levels[line] === levelCode) && matcher(text)) {
          matches.push(line);
          if (allowed) allowed.fill(1, Math.max(0, line - context), Math.min(allowed.length, line + context + 1));
        }
        if (line - lastProgress >= 20000) { onProgress({ phase: 'search', progress: line / this.starts.length }); lastProgress = line; }
      }
    }
    this.check(operation);
    let visible = null;
    if (onlyMatches || levelCode >= 0) {
      visible = [];
      for (let line = 0; line < this.starts.length; line += 1) {
        if (onlyMatches ? allowed[line] : this.levels[line] === levelCode) visible.push(line);
      }
    }
    this.visible = visible;
    if (multiline) matches.sort((left, right) => left - right);
    this.matches = matches;
    this.multilineRanges = multilineRanges;
    this.queryOptions = options;
    return { total: this.starts.length, visible: visible ? visible.length : this.starts.length, firstLine: visible ? (visible[0] ?? -1) + 1 : 1, matches: matches.length, counts };
  }

  analysisLines(count = 120) {
    const limit = Math.max(1, Math.min(400, Number(count) || 120));
    if (this.starts.length <= limit) return this.starts.map((_, index) => index + 1);
    const quota = Math.max(1, Math.floor(limit / 12));
    const buckets = [{ first: [], recent: [], count: 0 }, { first: [], recent: [], count: 0 }];
    for (let index = 0; index < this.levels.length; index += 1) {
      const bucket = this.levels[index] >= 5 ? buckets[0] : this.levels[index] === 4 ? buckets[1] : null;
      if (!bucket) continue;
      if (bucket.count < quota) bucket.first.push(index);
      else bucket.recent[(bucket.count - quota) % quota] = index;
      bucket.count += 1;
    }
    const selected = new Set();
    const add = index => { if (index >= 0 && index < this.starts.length && selected.size < limit) selected.add(index + 1); };
    // Keep file boundaries, then favor the earliest/latest failures and warnings.
    for (let index = 0; index < 3; index += 1) { add(index); add(this.starts.length - 1 - index); }
    for (const bucket of buckets) {
      for (const index of [...bucket.first, ...bucket.recent].sort((left, right) => left - right)) {
        add(index); add(index - 1); add(index + 1);
      }
    }
    for (let index = 0; index < limit && selected.size < limit; index += 1) add(Math.round(index * (this.starts.length - 1) / Math.max(1, limit - 1)));
    return [...selected];
  }

  async rows(start, count = 100, { full = false, source = false, wrap = false } = {}) {
    if (!this.file) return [];
    const visible = source ? null : this.visible;
    const total = visible ? visible.length : this.starts.length;
    const result = [];
    const first = Math.max(0, Math.floor(Number(start) || 0));
    const limit = Math.min(total, first + Math.max(0, Math.min(full ? 2000 : 300, Number(count) || 0)));
    const file = this.file;
    // Group adjacent lines to avoid one disk read per visible line.
    let index = first;
    while (index < limit) {
      const line = visible ? visible[index] : index;
      let endIndex = index + 1;
      let lastLine = line;
      while (endIndex < limit) {
        const next = visible ? visible[endIndex] : endIndex;
        if (next !== lastLine + 1 || this.starts[next] - this.starts[line] > LOG_CHUNK_BYTES) break;
        lastLine = next; endIndex += 1;
      }
      const endOffset = this.starts[lastLine + 1] ?? file.size;
      const startOffset = this.starts[line];
      const readEnd = full || wrap ? endOffset : Math.min(endOffset, startOffset + Math.max(LOG_CHUNK_BYTES, MAX_LOG_LINE_PREVIEW * 4));
      const text = new TextDecoder(this.encoding).decode(await file.slice(startOffset, readEnd).arrayBuffer());
      const parts = text.split('\n');
      for (let entry = index; entry < endIndex; entry += 1) {
        const number = line + entry - index;
        const value = (parts[entry - index] || '').replace(/\r$/, '');
        const preview = full || wrap ? value : value.slice(0, MAX_LOG_LINE_PREVIEW);
        const ranges = [];
        const settings = this.queryOptions;
        if (!full && this.multilineRanges) {
          for (const [from, to] of (this.multilineRanges.get(number) || []).slice().sort((left, right) => left[0] - right[0])) {
            if (from >= preview.length) continue;
            const last = ranges.at(-1);
            if (last && from <= last[1]) last[1] = Math.max(last[1], Math.min(to, preview.length));
            else ranges.push([from, Math.min(to, preview.length)]);
          }
        } else if (!full && settings.keyword) {
          const expression = new RegExp(logPattern(settings), `g${settings.caseSensitive ? '' : 'i'}${settings.wholeWord ? 'u' : ''}`);
          for (const match of preview.matchAll(expression)) {
            if (match[0].length) ranges.push([match.index, match.index + match[0].length]);
            if (ranges.length >= 300) break;
          }
        }
        result.push({ index: entry, line: number + 1, level: LOG_LEVELS[this.levels[number]] || 'OTHER', text: preview, ranges, truncated: !full && !wrap && (value.length > MAX_LOG_LINE_PREVIEW || (number === lastLine && readEnd < endOffset)), match: this.hasMatch(number) });
      }
      index = endIndex;
    }
    return result;
  }

  hasMatch(line) {
    let low = 0; let high = this.matches.length;
    while (low < high) { const mid = (low + high) >>> 1; if (this.matches[mid] < line) low = mid + 1; else high = mid; }
    return this.matches[low] === line;
  }

  locate(line, matchDirection = 0, { source = false } = {}) {
    const target = Math.max(0, (Number(line) || 1) - 1);
    let number = target;
    if (matchDirection && this.matches.length) {
      let low = 0; let high = this.matches.length;
      while (low < high) { const mid = (low + high) >>> 1; if (this.matches[mid] <= target) low = mid + 1; else high = mid; }
      number = matchDirection > 0 ? this.matches[low % this.matches.length]
        : this.matches[(low - (this.matches[low - 1] === target ? 2 : 1) + this.matches.length) % this.matches.length];
    }
    if (source || !this.visible) return { index: Math.min(number, this.starts.length - 1), line: Math.min(number + 1, this.starts.length) };
    let low = 0; let high = this.visible.length;
    while (low < high) { const mid = (low + high) >>> 1; if (this.visible[mid] < number) low = mid + 1; else high = mid; }
    return low < this.visible.length && this.visible[low] === number ? { index: low, line: number + 1 } : null;
  }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { LogFileReader, logMatcher, logLevel, LOG_LEVELS, LOG_CHUNK_BYTES };
else {
  const reader = new LogFileReader();
  self.onmessage = async ({ data }) => {
    const { id, type, ...options } = data;
    const progress = (value) => self.postMessage({ id, progress: value });
    try {
      let result;
      if (type === 'open') result = await reader.open(options.file, options.encoding, progress, { append: options.append });
      else if (type === 'query') result = await reader.query(options, progress);
      else if (type === 'rows') result = await reader.rows(options.start, options.count, { full: options.full, source: options.source, wrap: options.wrap });
      else if (type === 'analysis-lines') result = reader.analysisLines(options.count);
      else if (type === 'locate') result = reader.locate(options.line, options.direction, { source: options.source });
      else if (type === 'cancel') { reader.operation += 1; result = true; }
      else throw new Error('未知日志操作');
      self.postMessage({ id, result });
    } catch (error) { self.postMessage({ id, error: error.message, name: error.name }); }
  };
}
