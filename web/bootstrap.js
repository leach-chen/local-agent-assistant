'use strict';

// Set the initial route before the page is painted. The root URL opens the
// workbench, while explicit routes and embedded tools keep their destination.
const bootstrapParams = new URLSearchParams(window.location.search);
// Cached drawers share the app shell. Only restore the workspace that owns this frame.
window.embeddedTool = bootstrapParams.get('embedded') === '1' ? bootstrapParams.get('tool') : '';
if (!window.location.hash && bootstrapParams.get('embedded') !== '1') {
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#assistant`);
}
document.documentElement.classList.add('app-preload');
window.setTimeout(() => document.documentElement.classList.remove('app-preload'), 6000);
if (window.location.hash.toLowerCase() === '#assistant' || bootstrapParams.get('embedded') === '1') {
  document.documentElement.classList.add('assistant-preload');
}
