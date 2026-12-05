'use strict';

// Sparse prefix sums keep wrapped rows virtualized without rendering the whole file.
class LogRowLayout {
  constructor(count, { rowHeight = 24, maxHeight = 8000000, width = 0, wrap = false } = {}) {
    this.count = Math.max(0, Math.floor(count));
    this.rowHeight = rowHeight;
    this.maxHeight = maxHeight;
    this.width = width;
    this.wrap = wrap;
    this.tree = new Map();
    this.heights = new Map();
  }

  offset(index) {
    const end = Math.max(0, Math.min(this.count, Math.floor(index)));
    let extra = 0;
    for (let i = end; i > 0; i -= i & -i) extra += this.tree.get(i) || 0;
    return end * this.rowHeight + extra;
  }

  measure(index, height) {
    if (!this.wrap || index < 0 || index >= this.count || !Number.isFinite(height)) return false;
    const next = Math.max(this.rowHeight, height);
    const previous = this.heights.get(index) || this.rowHeight;
    const delta = next - previous;
    if (Math.abs(delta) < .5) return false;
    this.heights.set(index, next);
    for (let i = index + 1; i <= this.count; i += i & -i) this.tree.set(i, (this.tree.get(i) || 0) + delta);
    return true;
  }

  get totalHeight() { return this.offset(this.count); }
  get trackHeight() { return Math.min(this.totalHeight, this.maxHeight); }

  indexAt(offset) {
    let low = 0; let high = this.count;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (this.offset(mid + 1) <= offset) low = mid + 1;
      else high = mid;
    }
    return Math.max(0, Math.min(this.count - 1, low));
  }

  logicalScroll(scrollTop, viewportHeight) {
    if (this.totalHeight <= this.maxHeight) return scrollTop;
    return scrollTop / Math.max(1, this.trackHeight - viewportHeight) * Math.max(0, this.totalHeight - viewportHeight);
  }

  scrollForOffset(offset, viewportHeight) {
    const value = Math.max(0, Math.min(Math.max(0, this.totalHeight - viewportHeight), offset));
    if (this.totalHeight <= this.maxHeight) return value;
    return value / Math.max(1, this.totalHeight - viewportHeight) * Math.max(0, this.trackHeight - viewportHeight);
  }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { LogRowLayout };
else window.LogRowLayout = LogRowLayout;
