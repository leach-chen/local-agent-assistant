'use strict';

(() => {
  const storageKey = 'local-agent-assistant-theme-v1';
  const preferences = ['system', 'light', 'dark'];
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  let preference = 'system';
  try {
    const saved = localStorage.getItem(storageKey);
    if (preferences.includes(saved)) preference = saved;
  } catch {}

  function apply() {
    const theme = preference === 'system' ? (system.matches ? 'dark' : 'light') : preference;
    const changed = document.documentElement.dataset.theme !== theme;
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = theme === 'dark' ? '#000000' : '#f5f7f8';
    const select = document.getElementById('theme-select');
    if (select) select.value = preference;
    if (changed) window.dispatchEvent(new CustomEvent('themechange', { detail: { theme } }));
  }

  // Apply before styles and page content load, so a saved dark theme never flashes light.
  apply();
  system.addEventListener('change', () => { if (preference === 'system') apply(); });
  window.addEventListener('storage', (event) => {
    if (event.key !== storageKey && event.key !== null) return;
    preference = preferences.includes(event.newValue) ? event.newValue : 'system';
    apply();
  });
  document.addEventListener('DOMContentLoaded', () => {
    apply();
    document.getElementById('theme-select')?.addEventListener('change', (event) => {
      preference = preferences.includes(event.target.value) ? event.target.value : 'system';
      try { localStorage.setItem(storageKey, preference); } catch {}
      apply();
    });
  }, { once: true });
})();
