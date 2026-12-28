'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { videoReader, controlPacket } = require('../src/android-mirroring');

test('scrcpy preserves H.264 packet boundaries on fragmented and combined reads', () => {
  const packets = [];
  const read = videoReader(packet => packets.push(packet));
  const config = Buffer.from('800000000000000000000008000000016742001e', 'hex');
  const keyframe = Buffer.from('4000000000000123000000050000000165', 'hex');
  const stream = Buffer.concat([config, keyframe, keyframe]);
  read(stream.subarray(0, 2));
  read(stream.subarray(2, 14));
  read(stream.subarray(14));
  assert.deepEqual(packets, [config, keyframe, keyframe]);
  assert.throws(() => read(Buffer.alloc(12)), /无效/);
});

test('scrcpy touch and navigation commands use video dimensions and reject invalid actions', () => {
  const point = { type: 'touch', x: 287, y: 640, width: 576, height: 1280 };
  for (const [action, id] of [['down', 0], ['move', 2], ['up', 1], ['cancel', 3]]) {
    const packet = controlPacket({ ...point, action });
    assert.equal(packet.length, 32);
    assert.equal(packet[0], 2);
    assert.equal(packet[1], id);
    assert.equal(packet.readUInt32BE(10), 287);
    assert.equal(packet.readUInt32BE(14), 640);
    assert.equal(packet.readUInt16BE(18), 576);
    assert.equal(packet.readUInt16BE(20), 1280);
    assert.equal(packet.readUInt16BE(22), id % 2 ? 0 : 65535);
  }
  assert.equal(controlPacket({ ...point, action: 'down', x: 576 }), null);
  assert.equal(controlPacket({ type: 'key', action: 'unknown' }), null);
  for (const [action, key] of [['back', 4], ['home', 3], ['recents', 187]]) {
    const packet = controlPacket({ type: 'key', action });
    assert.equal(packet.length, 28);
    assert.equal(packet[1], 0);
    assert.equal(packet[15], 1);
    assert.equal(packet.readUInt32BE(2), key);
    assert.equal(packet.readUInt32BE(16), key);
  }
});

const fs = require('node:fs');
const executablePath = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(fs.existsSync);
async function setup(t) {
  const { chromium } = require('playwright-core');
  const { ConfigStore } = require('../src/config-store');
  const { createApp } = require('./helpers/create-app');
  const path = require('node:path');
  const os = require('node:os');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-test-'));
  const app = createApp({ store: new ConfigStore(directory) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  let browser;
  t.after(async () => {
    await browser?.close();
    app.androidMirroringStream.close();
    app.terminal.close();
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  page.on('pageerror', error => t.diagnostic(error.message));
  await page.addInitScript(() => {
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    window.draws = [];
    CanvasRenderingContext2D.prototype.drawImage = function(...args) {
      const result = draw.apply(this, args);
      if (this.canvas.id === 'android-mirroring-screen') window.draws.push(performance.now());
      return result;
    };
  });
  await page.goto('http://127.0.0.1:' + app.server.address().port + '/#assistant');
  return page;
}

test('workbench fits a narrow drawer and refreshes after USB authorization', { skip: !executablePath, timeout: 30000 }, async t => {
  const page = await setup(t);
  let authorized = false;
  await page.route('**/api/android-mirroring/devices', route => route.fulfill({ json: { devices: [
    { serial: 'sample-serial', label: 'Android device', state: authorized ? 'device' : 'unauthorized' },
  ] } }));
  await page.evaluate(() => openAssistantToolDrawer('android-mirroring'));
  await page.locator('#assistant-tool-drawer').evaluate(el => el.style.setProperty('--assistant-tool-drawer-width', '360px'));
  const frame = page.frameLocator('#assistant-mirroring-frame');
  await frame.locator('#android-mirroring-notice').waitFor({ state: 'visible' });
  assert.ok(await frame.locator('#android-mirroring-start').isDisabled());
  authorized = true;
  await frame.locator('#android-mirroring-start:enabled').waitFor({ state: 'visible' });
  assert.equal(await frame.locator('#android-mirroring-device').inputValue(), 'sample-serial');
  const dimensions = await frame.locator('#android-mirroring-page').evaluate(el => [el.clientWidth, el.scrollWidth, el.clientHeight, el.scrollHeight]);
  assert.ok(dimensions[0] <= 360 && dimensions[1] === dimensions[0] && dimensions[2] === dimensions[3], JSON.stringify(dimensions));
});

const serial = process.env.MIRROR_TEST_SERIAL;
test('workbench renders real scrcpy video and responds to navigation on a connected device', { skip: !serial, timeout: 45000 }, async t => {
  const page = await setup(t);
  await page.evaluate(() => openAssistantToolDrawer('android-mirroring'));
  const frame = page.frameLocator('#assistant-mirroring-frame');
  await frame.locator('#android-mirroring-device').selectOption(serial, { timeout: 8000 });
  const start = frame.locator('#android-mirroring-start');
  const screen = frame.locator('#android-mirroring-screen');
  const began = Date.now();
  await start.click();
  const notice = frame.locator('#android-mirroring-notice');
  await screen.or(notice.filter({ hasText: /.+/ })).first().waitFor({ timeout: 22000 });
  assert.ok(await screen.isVisible(), await notice.textContent());
  const dimensions = await screen.evaluate(el => [el.width, el.height, el.clientWidth, el.clientHeight, innerHeight]);
  t.diagnostic(JSON.stringify({ firstFrameMs: Date.now() - began, dimensions }));
  assert.ok(dimensions[3] > 100 && dimensions[3] < dimensions[4]);
  await page.locator('#assistant-tool-drawer').evaluate(el => el.style.setProperty('--assistant-tool-drawer-width', '360px'));
  const fits = await frame.locator('#android-mirroring-page').evaluate(el =>
    el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth && el.clientWidth <= 360);
  assert.ok(fits, '投屏工具在最小抽屉宽度下应完整显示');
  const originalFrame = await screen.elementHandle();
  await page.locator('#assistant-tool-close').click();
  assert.ok(await screen.isHidden());
  await page.evaluate(() => openAssistantToolDrawer('android-mirroring'));
  assert.ok(await originalFrame.isVisible(), '收起后重新打开应复用同一画面');
  await page.evaluate(() => openAssistantToolDrawer('json'));
  assert.ok(await screen.isHidden());
  await page.evaluate(() => openAssistantToolDrawer('android-mirroring'));
  assert.ok(await originalFrame.isVisible(), '切换工具后应复用同一画面');
  assert.equal(await frame.locator('#android-mirroring-status').textContent(), '投屏中');
  for (const action of ['recents', 'home']) {
    const result = await screen.evaluate(async (canvas, action) => {
      const ctx = canvas.getContext('2d');
      const sample = () => {
        const { width, height } = canvas;
        const data = ctx.getImageData(width / 2 - 8, height / 2 - 8, 16, 16).data;
        return data.reduce((a, b) => a + b, 0);
      };
      // Let initial and previous animations settle before sampling the next change.
      await new Promise(resolve => setTimeout(resolve, 600));
      const before = sample();
      const count = window.draws.length;
      const now = performance.now();
      document.querySelector('[data-android-key="' + action + '"]').click();
      let changedMs = null;
      while (performance.now() - now < 1100) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        if (changedMs === null && sample() !== before) changedMs = Math.round(performance.now() - now);
      }
      return { changedMs, draws: window.draws.length - count };
    }, action);
    t.diagnostic(JSON.stringify({ action, ...result, notice: await notice.textContent() }));
    assert.ok(result.draws > 0, '导航后应收到新画面');
  }
  await frame.locator('#android-mirroring-stop').click();
  assert.ok(await start.isVisible());
  await page.locator('#assistant-tool-close').click();
  assert.ok(await page.locator('#assistant-tool-drawer').isHidden());
  await page.evaluate(() => openAssistantToolDrawer('android-mirroring'));
  assert.ok(await start.isVisible(), '手动停止后重新打开不自动连接');
});

test('scrcpy keyboard packets support backspace, forward delete, typing and UTF-8 clipboard paste', () => {
  for (const [action, code] of [['Backspace',67],['Delete',112],['ArrowLeft',21],['Enter',66]]) {
    const packet = controlPacket({type:'key',action});
    assert.equal(packet.readUInt32BE(2),code);
    assert.equal(packet.readUInt32BE(16),code);
  }
  assert.equal(controlPacket({type:'text',text:'abc'}).toString('hex'),'0100000003616263');
  const packet=controlPacket({type:'paste',text:'输入'});
  assert.equal(packet[0],9);
  assert.equal(packet[9],1);
  assert.equal(packet.readUInt32BE(10),6);
  assert.equal(packet.subarray(14).toString(),'输入');
  assert.equal(controlPacket({type:'paste',text:'x'.repeat(2049)}),null);
});
