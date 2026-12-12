(() => {
  'use strict';
  const endpoint = id => `/api/assistant/attachments/${encodeURIComponent(id)}`;
  const preview = (item, chatId) => `${endpoint(item.id)}?preview=1&chatId=${encodeURIComponent(chatId)}`;
  window.AiPanelAttachments = {
    async clearChat(chatId) { if (chatId) await fetch(`/api/assistant/attachments?chatId=${encodeURIComponent(chatId)}`, { method: 'DELETE' }); },
    renderMessage(host, attachments, chatId) {
      if (!attachments?.length) return;
      const list = document.createElement('div'); list.className = 'ai-panel-message-attachments';
      for (const item of attachments) {
        const link = document.createElement('a'); link.className = 'ai-panel-message-attachment'; link.href = preview(item, chatId); link.target = '_blank'; link.rel = 'noopener';
        if (item.mimeType?.startsWith('image/')) { const image = document.createElement('img'); image.src = link.href; image.alt = item.filename; link.append(image); }
        else link.textContent = item.filename;
        list.append(link);
      }
      host.append(list);
    },
    create({ input, fileInput, button, list, form, getChatId, onChange = () => {}, onStatus = () => {}, disabled = () => false }) {
    let items = []; let uploads = 0; let currentChatId = '';
    const notifyChange = () => onChange(items.map(item => ({ ...item })), uploads > 0);
    const draw = () => {
      list.replaceChildren(); list.hidden = items.length === 0;
      for (const item of items) {
        const row = document.createElement('div'); row.className = 'ai-panel-attachment';
        const link = document.createElement('a'); link.className = 'ai-panel-attachment-preview'; link.href = preview(item, currentChatId); link.target = '_blank'; link.rel = 'noopener'; link.title = `预览 ${item.filename}`;
        if (item.mimeType?.startsWith('image/')) { const image = document.createElement('img'); image.src = link.href; image.alt = ''; link.append(image); }
        else { const mark = document.createElement('span'); mark.className = 'ai-panel-attachment-mark'; mark.textContent = 'FILE'; link.append(mark); }
        const name = document.createElement('span'); name.className = 'ai-panel-attachment-name'; name.textContent = item.filename;
        const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '×'; remove.title = `移除 ${item.filename}`; remove.setAttribute('aria-label', remove.title); remove.disabled = disabled();
        remove.addEventListener('click', async () => {
          remove.disabled = true;
          try {
            const response = await fetch(`${endpoint(item.id)}?chatId=${encodeURIComponent(currentChatId)}`, { method: 'DELETE' });
            if (!response.ok) throw new Error('移除失败');
            items = items.filter(candidate => candidate.id !== item.id); draw(); notifyChange();
          } catch { onStatus('移除附件失败，请重试。', true); remove.disabled = false; }
        });
        row.append(link, name, remove); list.append(row);
      }
      button.disabled = disabled() || uploads > 0 || items.length >= 5;
      fileInput.disabled = button.disabled;
    };
    const set = (next, chatId = getChatId()) => { currentChatId = chatId || ''; items = (Array.isArray(next) ? next : []).slice(0, 5); draw(); };
    const upload = async filesLike => {
      if (disabled() || uploads) return;
      const files = [...(filesLike || [])].filter(Boolean).slice(0, Math.max(0, 5 - items.length));
      if (!files.length) { onStatus(items.length >= 5 ? '每条消息最多添加 5 个附件。' : '没有可添加的文件。', true); return; }
      const ownerChatId = getChatId(); currentChatId = ownerChatId; uploads += files.length; draw(); notifyChange();
      const errors = [];
      await Promise.all(files.map(async (file, index) => {
        try {
          if (file.size > 10 * 1024 * 1024) throw new Error(`${file.name || '附件'}超过 10 MB`);
          const filename = file.name || `pasted-image-${Date.now()}-${index + 1}.png`;
          const response = await fetch(`/api/assistant/attachments?chatId=${encodeURIComponent(ownerChatId)}`, { method: 'POST', headers: { 'content-type': file.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(filename) }, body: await file.arrayBuffer() });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(payload.error || `上传失败 (${response.status})`);
          if (currentChatId !== ownerChatId) {
            await fetch(`${endpoint(payload.attachment.id)}?chatId=${encodeURIComponent(ownerChatId)}`, { method: 'DELETE' });
            return;
          }
          items.push(payload.attachment);
        } catch (error) { errors.push(error.message); }
        finally { uploads -= 1; }
      }));
      draw(); notifyChange(); onStatus(errors.join('；') || `已添加 ${files.length} 个附件。`, errors.length > 0);
    };
    const transferFiles = transfer => {
      const files = [...(transfer?.files || [])];
      return files.length ? files : [...(transfer?.items || [])].filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);
    };
    button.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', event => { void upload(event.currentTarget.files); event.currentTarget.value = ''; });
    input.addEventListener('paste', event => { const files = transferFiles(event.clipboardData); if (files.length) { event.preventDefault(); void upload(files); } });
    form.addEventListener('dragover', event => { if (![...(event.dataTransfer?.types || [])].includes('Files')) return; event.preventDefault(); form.classList.add('ai-attachment-drag-active'); });
    form.addEventListener('dragleave', event => { if (!form.contains(event.relatedTarget)) form.classList.remove('ai-attachment-drag-active'); });
    form.addEventListener('drop', event => { form.classList.remove('ai-attachment-drag-active'); const files = transferFiles(event.dataTransfer); if (files.length) { event.preventDefault(); void upload(files); } });
    return { get: () => items.map(item => ({ ...item })), set, upload, busy: () => uploads > 0, clear() { items = []; draw(); notifyChange(); }, setDisabled(value) { disabled = () => Boolean(value); draw(); } };
  } };
})();
