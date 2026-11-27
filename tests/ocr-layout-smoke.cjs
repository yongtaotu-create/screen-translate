const assert = require('node:assert/strict');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { PaddleOcrEngine } = require('../ocr-engine');

async function run() {
  const win = new BrowserWindow({ show: false });
  await win.loadURL('about:blank');
  const url = await win.webContents.executeJavaScript(`
    (() => {
      const c = document.createElement('canvas'); c.width = 760; c.height = 320;
      const x = c.getContext('2d');
      // 上半部分深色游戏 UI 白字 + 蓝灰小字
      x.fillStyle = '#141a24'; x.fillRect(0, 0, 760, 160);
      x.fillStyle = '#ffffff'; x.font = 'bold 22px Microsoft YaHei';
      x.fillText('Press Enter to accept the match', 24, 52);
      x.fillStyle = '#9ec5ff'; x.font = '16px Microsoft YaHei';
      x.fillText('Enemy spotted at B site, rotate now!', 24, 108);
      // 下半部分白底黑字中英混排 + 灰色小字
      x.fillStyle = '#ffffff'; x.fillRect(0, 160, 760, 160);
      x.fillStyle = '#111111'; x.font = '24px Microsoft YaHei';
      x.fillText('截屏翻译测试：支持深色背景与中英混排', 24, 220);
      x.fillStyle = '#555555'; x.font = '15px Arial';
      x.fillText('Small subtle gray UI caption text 2026', 24, 276);
      return c.toDataURL('image/png');
    })()
  `);
  const engine = new PaddleOcrEngine(path.join(__dirname, '..'));
  const t0 = Date.now();
  const data = await engine.recognize(Buffer.from(url.split(',')[1], 'base64'));
  const elapsed = Date.now() - t0;
  console.log(`OCR elapsed: ${elapsed}ms, lines: ${data.lines.length}`);
  console.log(JSON.stringify(data.lines, null, 2));
  assert.ok(data.lines.length >= 4, 'should detect all 4 lines across dark and light backgrounds');
  assert.match(data.text, /Press\s*Enter/i);
  assert.match(data.text, /rotate/i);
  assert.match(data.text, /截屏翻译测试/);
  assert.match(data.text, /2026/);
  // 验证精确坐标在对应区域内
  const first = data.lines[0];
  assert.ok(first.bbox.y0 < 60 && first.bbox.x0 < 40, 'first line bbox should match top-left dark region');
  const third = data.lines.find(l => l.text.includes('截屏翻译'));
  assert.ok(third && third.bbox.y0 > 170 && third.bbox.y1 < 250, 'Chinese line bbox should match lower white region');
  win.destroy();
  console.log('OCR_LAYOUT_SMOKE_OK');
}

app.whenReady().then(run).then(() => app.quit()).catch(error => { console.error(error); app.exit(1); });
