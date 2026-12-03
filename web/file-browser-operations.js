'use strict';

// Shared by the browser and filesystem behaviour tests; no server filesystem access.
((root, factory) => {
  const operations = factory();
  if (typeof module === 'object' && module.exports) module.exports = operations;
  else root.fileBrowserOperations = operations;
})(typeof window === 'object' ? window : this, () => {
  function validateFileName(name) {
    if (typeof name !== 'string' || !name || name === '.' || name === '..'
      || /[<>:"/\\|?*\u0000-\u001f]/u.test(name) || /[. ]$/.test(name)
      || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
      throw new Error('文件名无效，请勿包含路径、特殊字符或以空格、句点结尾。');
    }
    return name;
  }

  async function requireWritePermission(handle) {
    if (!handle) throw new Error('当前目录仅支持读取，请使用“选择目录”重新打开并授权读写。');
    if (handle.queryPermission && await handle.queryPermission({ mode: 'readwrite' }) === 'granted') return;
    if (!handle.queryPermission && !handle.requestPermission) return; // Origin-private filesystem handles need no prompt.
    if (handle.requestPermission && await handle.requestPermission({ mode: 'readwrite' }) === 'granted') return;
    throw new Error('未获得目录写入权限，操作未执行。');
  }

  async function currentSource(parent, handle, expectedFile) {
    const current = await parent.getFileHandle(handle.name);
    if (!await current.isSameEntry(handle)) throw new Error('原文件已被替换，请刷新目录后重试。');
    const file = await current.getFile();
    if (expectedFile && (file.size !== expectedFile.size || file.lastModified !== expectedFile.lastModified)) {
      throw new Error('文件已被其他程序修改，请重新打开后再操作，避免覆盖更新。');
    }
    return file;
  }

  async function ensureAbsent(parent, name) {
    let found = false;
    try { await parent.getFileHandle(name); found = true; }
    catch (error) { if (error.name !== 'NotFoundError') {
      if (error.name === 'TypeMismatchError') found = true;
      else throw error;
    } }
    if (found) throw new Error('目标目录已有同名文件或文件夹，请更换名称或目录。');
  }

  async function writeFile(handle, data) {
    if (typeof handle.createWritable !== 'function') throw new Error('当前浏览器不支持保存本机文件，请使用最新版 Chrome 或 Edge。');
    const writable = await handle.createWritable({ mode: 'exclusive' });
    try { await writable.write(data); await writable.close(); }
    catch (error) { try { await writable.abort(); } catch {} throw error; }
  }

  async function saveText({ parent, handle, expectedFile, text, bom = false, crlf = false }) {
    await currentSource(parent, handle, expectedFile);
    const normalized = crlf ? text.replace(/\r?\n/g, '\r\n') : text;
    await writeFile(handle, new Blob([bom ? '\ufeff' : '', normalized], { type: 'text/plain;charset=utf-8' }));
    return handle.getFile();
  }

  async function relocateFile({ parent, handle, destination, name = handle.name, expectedFile }) {
    validateFileName(name);
    if (await parent.isSameEntry(destination) && name === handle.name) return handle;
    const file = await currentSource(parent, handle, expectedFile);
    await ensureAbsent(destination, name);
    if (handle.localRoot && destination.localRoot) return handle.move(destination, name, expectedFile || file);
    const target = await destination.getFileHandle(name, { create: true });
    try { await writeFile(target, file); }
    catch (error) {
      // Delete only the new, failed copy. The source has not been touched.
      try {
        const current = await destination.getFileHandle(name);
        if (await current.isSameEntry(target)) await destination.removeEntry(name);
      } catch {}
      throw error;
    }
    try {
      await currentSource(parent, handle, file);
      await parent.removeEntry(handle.name);
    } catch (error) {
      throw new Error(`新文件已保存到“${name}”，但原文件未删除：${error.message}。请刷新目录查看两份文件。`);
    }
    return target;
  }

  async function deleteFile({ parent, handle, expectedFile }) {
    await currentSource(parent, handle, expectedFile);
    if (handle.localRoot) return handle.remove(expectedFile);
    // No recursive deletion: the file must still be the originally selected entry.
    await parent.removeEntry(handle.name);
  }

  return { validateFileName, requireWritePermission, saveText, relocateFile, deleteFile };
});
