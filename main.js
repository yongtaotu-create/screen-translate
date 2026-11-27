const { app, BrowserWindow, desktopCapturer, screen, globalShortcut, ipcMain, Tray, Menu, nativeImage, clipboard, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const { translate, detectDirection } = require('./translation');
const { collectRegions } = require('./ocr-regions');

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) app.quit();
else app.on('second-instance', () => { if (app.isReady()) showResult(); });

const DEFAULT_HOTKEY = 'Control+Shift+T';
let hotkey = DEFAULT_HOTKEY;
let overlays = [];
let resultWindow;
let tray;
let workerPromise;
let workerIdleTimer;
let workerReleasePromise;
let busy = false;
let capturePending = false;
let recognizing = false;
let activeJobId = 0;
let translationSettings = { provider: 'mymemory', apiKey: '', cs2Mode: true };

function settingsPath() { return path.join(app.getPath('userData'), 'settings.json'); }
function recordFailure(stage, error) {
  try {
    const log = path.join(app.getPath('userData'), 'errors.log');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    if (fs.existsSync(log) && fs.statSync(log).size > 128 * 1024) fs.writeFileSync(log, '');
    fs.appendFileSync(log, `${new Date().toISOString()} ${stage}: ${error?.message || String(error)}\n`, 'utf8');
  } catch (_) {}
}
function saveSettings() {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  const temp = `${settingsPath()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ hotkey, ...translationSettings }), 'utf8');
  fs.renameSync(temp, settingsPath());
}
function validHotkey(value) {
  return typeof value === 'string' && /^(?:(?:Control|Alt|Shift|Super)\+){1,4}(?:[A-Z]|[0-9]|F(?:[1-9]|1[0-2]))$/.test(value)
    && new Set(value.split('+').slice(0, -1)).size === value.split('+').length - 1;
}
function hotkeyLabel(value) { return value.replaceAll('+', ' + ').replace('Control', 'Ctrl').replace('Super', 'Win'); }
function updateTray() {
  if (!tray) return;
  tray.setToolTip(`截屏翻译 (${hotkeyLabel(hotkey)})`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `截屏翻译 (${hotkeyLabel(hotkey)})`, click: () => capture().catch(error => dialog.showErrorBox('截屏失败', error.message)) },
    { label: '显示窗口', click: showResult },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() }
  ]));
}
function registerHotkey(value) {
  return globalShortcut.register(value, () => capture().catch(error => dialog.showErrorBox('截屏失败', error.message)));
}

function asset(name) { return path.join(__dirname, 'assets', name); }

function closeOverlays() {
  activeJobId++;
  busy = false;
  if (recognizing) resetOcrWorker();
  recognizing = false;
  const windows = overlays;
  overlays = [];
  for (const win of windows) if (!win.isDestroyed()) win.close();
}
function sendToOverlay(win, channel, value) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, value);
}

async function loadOverlay(win) {
  const source = path.join(__dirname, 'overlay.html');
  try {
    await win.loadFile(source);
  } catch (error) {
    recordFailure('overlay-load', error);
    const fallback = path.join(app.getPath('userData'), 'overlay.html');
    fs.mkdirSync(path.dirname(fallback), { recursive: true });
    fs.copyFileSync(source, fallback);
    await win.loadURL(pathToFileURL(fallback).href);
  }
}

async function capture() {
  overlays = overlays.filter(win => !win.isDestroyed());
  if (overlays.length) {
    const cursor = screen.getCursorScreenPoint();
    const current = overlays.find(win => {
      const b = win.getBounds();
      return cursor.x >= b.x && cursor.x < b.x + b.width && cursor.y >= b.y && cursor.y < b.y + b.height;
    }) || overlays.at(-1);
    current.show();
    current.setAlwaysOnTop(true, 'screen-saver');
    current.moveTop();
    current.focus();
    return;
  }
  if (capturePending) return;
  capturePending = true;
  // Capture the actual desktop, including this app's window when it is visible.
  try {
  const displays = screen.getAllDisplays();
  const cursor = screen.getCursorScreenPoint();
  const maxWidth = Math.max(...displays.map(d => Math.round(d.bounds.width * d.scaleFactor)));
  const maxHeight = Math.max(...displays.map(d => Math.round(d.bounds.height * d.scaleFactor)));
  const sources = await withTimeout(desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: maxWidth, height: maxHeight } }), 15000, '获取游戏画面超时，请重试');
  let focusWindow;
  for (const [index, display] of displays.entries()) {
    const source = sources.find(s => s.display_id === String(display.id)) || (sources.length === displays.length ? sources[index] : undefined);
    if (!source || source.thumbnail.isEmpty()) continue;
    const win = new BrowserWindow({
      x: display.bounds.x, y: display.bounds.y,
      width: display.bounds.width, height: display.bounds.height,
      frame: false, transparent: false, alwaysOnTop: true, skipTaskbar: true,
      fullscreenable: false, show: false,
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
    });
    win.setMenuBarVisibility(false);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.on('closed', () => {
      overlays = overlays.filter(item => item !== win);
      if (!overlays.length && busy) {
        activeJobId++;
        busy = false;
        if (recognizing) resetOcrWorker();
        recognizing = false;
      }
    });
    win.webContents.on('render-process-gone', () => { if (!win.isDestroyed()) win.close(); });
    overlays.push(win);
    await loadOverlay(win);
    win.webContents.send('screen', { image: source.thumbnail.toDataURL(), displayId: display.id, mode: 'translate' });
    win.show();
    if (cursor.x >= display.bounds.x && cursor.x < display.bounds.x + display.bounds.width && cursor.y >= display.bounds.y && cursor.y < display.bounds.y + display.bounds.height) focusWindow = win;
  }
  if (focusWindow || overlays.length) {
    const win = focusWindow || overlays[0];
    win.moveTop();
    win.focus();
  }
  if (!overlays.length) {
    closeOverlays();
    dialog.showErrorBox('截屏失败', '无法获取屏幕画面。请检查系统的屏幕录制权限。');
  }
  } catch (error) { recordFailure('capture', error); closeOverlays(); throw error; }
  finally { capturePending = false; }
}

function showResult() {
  if (!resultWindow || resultWindow.isDestroyed()) {
    resultWindow = new BrowserWindow({
      width: 620, height: 580, minWidth: 420, minHeight: 420,
      title: '截屏翻译', autoHideMenuBar: true,
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
    });
    resultWindow.loadFile('result.html');
  }
  resultWindow.show();
  resultWindow.focus();
}

function ocrWorker() {
  if (workerIdleTimer) { clearTimeout(workerIdleTimer); workerIdleTimer = undefined; }
  if (!workerPromise) {
    workerPromise = Promise.resolve(workerReleasePromise).then(() => {
      const { createWorker } = require('tesseract.js');
      return createWorker('chi_sim+eng', 1, {
        langPath: asset('tessdata'),
        gzip: false,
        cacheMethod: 'none'
      });
    }).catch(error => { workerPromise = undefined; throw error; });
  }
  return workerPromise;
}

function resetOcrWorker() {
  if (workerIdleTimer) { clearTimeout(workerIdleTimer); workerIdleTimer = undefined; }
  const stale = workerPromise;
  workerPromise = undefined;
  workerReleasePromise = undefined;
  if (stale) stale.then(worker => worker.terminate()).catch(error => console.warn('重启识字线程失败：', error));
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })
  ]).finally(() => clearTimeout(timer));
}

function releaseIdleWorker() {
  if (workerIdleTimer) clearTimeout(workerIdleTimer);
  workerIdleTimer = setTimeout(() => {
    workerIdleTimer = undefined;
    const idleWorker = workerPromise;
    workerPromise = undefined;
    if (idleWorker) workerReleasePromise = idleWorker.then(worker => worker.terminate()).catch(error => console.warn('释放识字线程失败：', error)).finally(() => { workerReleasePromise = undefined; });
  }, 30000);
  workerIdleTimer.unref?.();
}

ipcMain.on('cancel-selection', closeOverlays);
ipcMain.on('selection', async (event, payload) => {
  if (busy) return;
  const selectedWindow = BrowserWindow.fromWebContents(event.sender);
  if (!selectedWindow || !overlays.includes(selectedWindow)) return;
  busy = true;
  const jobId = ++activeJobId;
  for (const win of overlays) if (win !== selectedWindow && !win.isDestroyed()) win.close();
  overlays = [selectedWindow];
  sendToOverlay(selectedWindow, 'status', '正在识别文字…');
  try {
    const image = Buffer.from(payload.image.split(',')[1], 'base64');
    recognizing = true;
    const worker = await withTimeout(ocrWorker(), 25000, '识字引擎启动超时，请重试');
    let ocrScale = payload.ocrScale === 2 ? 2 : 1;
    let { data } = await withTimeout(worker.recognize(image, {}, { text: true, blocks: true }), 25000, '识字超时，请重新截取较小区域');
    if (jobId !== activeJobId || selectedWindow.isDestroyed()) return;
    if ((!data.text.trim() || data.confidence < 45) && ocrScale === 2 && typeof payload.originalImage === 'string') {
      sendToOverlay(selectedWindow, 'status', '文字较模糊，正在再次识别…');
      const originalImage = Buffer.from(payload.originalImage.split(',')[1], 'base64');
      const retry = await withTimeout(worker.recognize(originalImage, {}, { text: true, blocks: true }), 20000, '再次识字超时，请重试');
      if (retry.data.text.trim() && (retry.data.confidence > data.confidence || !data.text.trim())) {
        data = retry.data;
        ocrScale = 1;
      }
    }
    recognizing = false;
    if (jobId !== activeJobId || selectedWindow.isDestroyed()) return;
    const original = data.text.trim();
    sendToOverlay(selectedWindow, 'original', original);
    if (!original) {
      sendToOverlay(selectedWindow, 'error', '未识别到文字。请扩大选区或选择更清晰的画面。');
      return;
    }
    sendToOverlay(selectedWindow, 'status', '正在翻译…');
    const regions = collectRegions(data, ocrScale);
    let translated;
    if (!regions.length) {
      translated = await translate(original, translationSettings);
    } else {
      const settings = { ...translationSettings };
      const results = new Array(regions.length);
      let next = 0, completed = 0;
      const translateNext = async () => {
        while (jobId === activeJobId && next < regions.length) {
          const index = next++;
          try { results[index] = await translate(regions[index].text, settings); }
          catch (error) { results[index] = { error }; }
          completed++;
          sendToOverlay(selectedWindow, 'status', `正在翻译 ${completed}/${regions.length}…`);
        }
      };
      await Promise.all(Array.from({ length: Math.min(2, regions.length) }, () => translateNext()));
      if (jobId !== activeJobId || selectedWindow.isDestroyed()) return;
      const succeeded = results.filter(result => result?.text);
      if (!succeeded.length) throw results.find(result => result?.error)?.error || new Error('翻译服务没有返回结果');
      const failed = results.length - succeeded.length;
      translated = {
        ...detectDirection(original),
        text: regions.map((region, index) => results[index]?.text || `【未翻译】${region.text}`).join('\n'),
        lines: regions.map((region, index) => ({
          bbox: region.bbox, sourceText: region.text,
          text: results[index]?.text || '未翻译 · 可在文字详情中重试'
        })),
        failed
      };
    }
    if (jobId !== activeJobId || selectedWindow.isDestroyed()) return;
    sendToOverlay(selectedWindow, 'translated', translated);
    sendToOverlay(selectedWindow, 'status', translated.failed ? `完成，${translated.failed} 处未翻译` : '完成');
  } catch (error) {
    if (jobId === activeJobId) {
      recordFailure(recognizing ? 'ocr' : 'translation', error);
      if (recognizing) resetOcrWorker();
      sendToOverlay(selectedWindow, 'error', error.message || String(error));
    }
  } finally {
    if (jobId === activeJobId) {
      recognizing = false;
      busy = false;
      if (workerPromise) releaseIdleWorker();
    }
  }
});
function copySelectedImage(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,') || dataUrl.length > 100_000_000) throw new Error('截图数据无效或过大');
  const image = nativeImage.createFromDataURL(dataUrl);
  if (image.isEmpty()) throw new Error('无法读取截图');
  clipboard.writeImage(image);
}
ipcMain.on('copy-selection-image', (event, dataUrl) => {
  const source = BrowserWindow.fromWebContents(event.sender);
  if (!source || !overlays.includes(source)) return;
  try { copySelectedImage(dataUrl); sendToOverlay(source, 'image-copied', true); }
  catch (error) { sendToOverlay(source, 'error', error.message || String(error)); }
});
ipcMain.handle('translate-text', async (_event, value) => translate(value, translationSettings));
ipcMain.handle('get-translation-settings', () => ({ provider: translationSettings.provider, hasApiKey: !!translationSettings.apiKey, cs2Mode: translationSettings.cs2Mode }));
ipcMain.handle('set-cs2-mode', (_event, enabled) => {
  if (typeof enabled !== 'boolean') return { ok: false, error: '无效的开关状态' };
  const previous = translationSettings.cs2Mode;
  translationSettings.cs2Mode = enabled;
  try { saveSettings(); return { ok: true, cs2Mode: enabled }; }
  catch (error) { translationSettings.cs2Mode = previous; return { ok: false, error: `保存失败：${error.message}` }; }
});
ipcMain.handle('set-translation-settings', (_event, value) => {
  if (!['mymemory', 'google'].includes(value?.provider)) return { ok: false, error: '无效的翻译服务' };
  const previous = translationSettings;
  translationSettings = { provider: value.provider, apiKey: typeof value.apiKey === 'string' && value.apiKey.trim() ? value.apiKey.trim() : previous.apiKey, cs2Mode: value.cs2Mode === true };
  if (translationSettings.provider === 'google' && !translationSettings.apiKey) { translationSettings = previous; return { ok: false, error: '请填写 Google Cloud Translation API Key' }; }
  try { saveSettings(); return { ok: true }; }
  catch (error) { translationSettings = previous; return { ok: false, error: `保存失败：${error.message}` }; }
});
ipcMain.handle('get-hotkey', () => ({ value: hotkey, label: hotkeyLabel(hotkey) }));
ipcMain.handle('set-hotkey', (_event, value) => {
  if (!validHotkey(value)) return { ok: false, error: '请按一个修饰键（Ctrl、Alt、Shift 或 Win）加字母、数字或 F1–F12。' };
  if (value === hotkey) {
    if (!globalShortcut.isRegistered(hotkey) && !registerHotkey(hotkey)) return { ok: false, error: '快捷键已被其他程序占用，请换一个组合。' };
    return { ok: true, value: hotkey, label: hotkeyLabel(hotkey) };
  }
  if (!registerHotkey(value)) return { ok: false, error: '快捷键已被其他程序占用，请换一个组合。' };
  try {
    const previousHotkey = hotkey;
    hotkey = value;
    try { saveSettings(); } finally { hotkey = previousHotkey; }
  } catch (error) {
    globalShortcut.unregister(value);
    return { ok: false, error: `保存失败：${error.message}` };
  }
  globalShortcut.unregister(hotkey);
  hotkey = value;
  updateTray();
  return { ok: true, value: hotkey, label: hotkeyLabel(hotkey) };
});
ipcMain.on('copy', (event, value) => {
  if (typeof value !== 'string') return;
  try {
    clipboard.writeText(value);
    const source = BrowserWindow.fromWebContents(event.sender);
    if (source && overlays.includes(source)) sendToOverlay(source, 'text-copied', true);
  } catch (error) {
    const source = BrowserWindow.fromWebContents(event.sender);
    if (source && overlays.includes(source)) sendToOverlay(source, 'error', error.message || String(error));
  }
});
ipcMain.on('capture', () => capture().catch(error => dialog.showErrorBox('截屏失败', error.message)));

app.whenReady().then(() => {
  if (!singleInstance) return;
  try {
    os.setPriority(0, os.constants.priority.PRIORITY_HIGH);
  } catch (error) {
    console.warn('无法设置高进程优先级：', error.message);
  }
  try {
    const saved = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    if (validHotkey(saved.hotkey)) hotkey = saved.hotkey;
    if (['mymemory', 'google'].includes(saved.provider)) translationSettings.provider = saved.provider;
    if (typeof saved.apiKey === 'string') translationSettings.apiKey = saved.apiKey;
    if (typeof saved.cs2Mode === 'boolean') translationSettings.cs2Mode = saved.cs2Mode;
  } catch (_) {}
  const icon = nativeImage.createFromPath(asset('icon.png'));
  tray = new Tray(icon);
  updateTray();
  tray.on('double-click', showResult);
  if (!registerHotkey(hotkey)) {
    dialog.showErrorBox('快捷键被占用', `${hotkeyLabel(hotkey)} 已被其他程序使用。可通过托盘菜单启动截屏，并在窗口中更改快捷键。`);
  }
  showResult();
});
app.on('window-all-closed', () => {});
app.on('will-quit', () => { globalShortcut.unregisterAll(); if (workerIdleTimer) clearTimeout(workerIdleTimer); if (workerPromise) workerPromise.then(w => w.terminate()).catch(() => {}); });
