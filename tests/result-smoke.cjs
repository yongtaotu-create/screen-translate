const assert = require('node:assert/strict');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

const sent = [];
ipcMain.on('capture', () => sent.push('capture'));
ipcMain.handle('get-hotkey', () => ({ value: 'Control+Shift+T', label: 'Ctrl + Shift + T' }));
ipcMain.handle('get-translation-settings', () => ({ provider: 'mymemory', hasApiKey: false, cs2Mode: true }));
ipcMain.handle('set-hotkey', (_event, value) => ({ ok: true, value, label: value }));

async function run() {
  const win = new BrowserWindow({
    show: false, width: 620, height: 580,
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  await win.loadFile(path.join(__dirname, '..', 'result.html'));
  const state = await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('capture').click();
      document.getElementById('settings').click();
      const dialogOpened=document.getElementById('hotkeyDialog').open;
      const input=document.getElementById('hotkeyInput');
      input.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyK',ctrlKey:true,bubbles:true}));
      document.getElementById('saveHotkey').click();
      return {dialogOpened,shortcutRows:document.querySelectorAll('.shortcut-row').length,
        screenshotButton:!!document.getElementById('screenshot'),screenshotSetting:!!document.getElementById('screenshotSettings')};
    })()
  `);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(state, { dialogOpened: true, shortcutRows: 3, screenshotButton: false, screenshotSetting: false });
  assert.deepEqual(sent, ['capture']);
  assert.equal(await win.webContents.executeJavaScript(`document.getElementById('hotkeyLabel').textContent`), 'Control+K');
  win.destroy();
  console.log('RESULT_SMOKE_OK');
}

app.whenReady().then(run).then(() => app.quit()).catch(error => { console.error(error); app.exit(1); });
