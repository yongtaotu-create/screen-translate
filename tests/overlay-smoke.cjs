const assert = require('node:assert/strict');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, nativeImage } = require('electron');

const messages = [];
for (const channel of ['selection', 'copy-selection-image', 'cancel-selection', 'copy']) {
  ipcMain.on(channel, (_event, payload) => messages.push({ channel, payload }));
}

async function run() {
  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
  });
  await win.loadFile(path.join(__dirname, '..', 'overlay.html'));
  const screenImage = await win.webContents.executeJavaScript(`
    (() => { const c=document.createElement('canvas'); c.width=800; c.height=600;
      const x=c.getContext('2d'); x.fillStyle='white'; x.fillRect(0,0,800,600); return c.toDataURL('image/png'); })()
  `);
  win.webContents.send('screen', { image: screenImage, mode: 'screenshot' });
  await new Promise(resolve => setTimeout(resolve, 200));
  const state = await win.webContents.executeJavaScript(`
    (() => {
      const c=document.getElementById('canvas'); c.setPointerCapture=()=>{};
      const send=(type,x,y)=>c.dispatchEvent(new PointerEvent(type,{bubbles:true,pointerId:1,clientX:x,clientY:y}));
      send('pointerdown',20,20); send('pointerup',220,180);
      const opened=!document.getElementById('toolbar').hidden;
      document.querySelector('[data-tool="arrow"]').click();
      send('pointerdown',40,40); send('pointermove',170,130); send('pointerup',170,130);
      return {opened};
    })()
  `);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(state.opened, true);
  assert.deepEqual(messages.map(message => message.channel), ['selection', 'copy-selection-image', 'copy-selection-image']);
  assert.equal(messages[0].payload.originalImage, messages[1].payload, 'selection should copy the original screenshot');
  assert.equal(messages[0].payload.ocrScale, 2, 'small text should be enlarged for OCR');
  const originalSize = nativeImage.createFromDataURL(messages[0].payload.originalImage).getSize();
  assert.deepEqual(nativeImage.createFromDataURL(messages[0].payload.image).getSize(), { width: originalSize.width * 2, height: originalSize.height * 2 });
  assert.notEqual(messages[1].payload, messages[2].payload, 'drawing should update the copied screenshot');
  const undoState = await win.webContents.executeJavaScript(`
    (() => {
      const hidden = document.getElementById('undo').hidden;
      dispatchEvent(new KeyboardEvent('keydown',{key:'v',ctrlKey:true,bubbles:true}));
      dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      return { hidden };
    })()
  `);
  assert.equal(undoState.hidden, true, 'undo button should be hidden from the toolbar');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(messages.map(message => message.channel), ['selection', 'copy-selection-image', 'copy-selection-image', 'copy-selection-image', 'cancel-selection']);
  const urls = messages.slice(0,4).map(message => message.channel === 'selection' ? message.payload.image : message.payload);
  for (const url of urls) assert.equal(nativeImage.createFromDataURL(url).isEmpty(), false);
  assert.equal(urls[1], urls[3], 'Ctrl+V undo should restore the original image');
  const translationWindow = new BrowserWindow({
    show: false, width: 800, height: 600,
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
  });
  await translationWindow.loadFile(path.join(__dirname, '..', 'overlay.html'));
  translationWindow.webContents.send('screen', { image: screenImage, mode: 'translate' });
  await new Promise(resolve => setTimeout(resolve, 200));
  const before = await translationWindow.webContents.executeJavaScript(`
    (() => {const c=document.getElementById('canvas');c.setPointerCapture=()=>{};
      const send=(type,x,y)=>c.dispatchEvent(new PointerEvent(type,{bubbles:true,pointerId:1,clientX:x,clientY:y}));
      send('pointerdown',20,20);send('pointerup',220,180);
      return {cardHidden:document.getElementById('card').hidden,detailsVisible:!document.getElementById('details').hidden,original:cropData()};})()
  `);
  assert.equal(before.cardHidden, true);
  assert.equal(before.detailsVisible, true);
  assert.deepEqual(messages.slice(5).map(message => message.channel), ['selection', 'copy-selection-image']);
  assert.equal(messages[6].payload, before.original);
  translationWindow.webContents.send('translated', { text: '你好', label: '英译中', lines: [{ text: '你好', sourceText: 'Hello', bbox: { x0: 10, y0: 10, x1: 90, y1: 35 } }] });
  translationWindow.webContents.send('original', 'Hello');
  await new Promise(resolve => setTimeout(resolve, 100));
  const translatedImage = await translationWindow.webContents.executeJavaScript('cropData()');
  assert.deepEqual(messages.slice(7).map(message => message.channel), ['copy-selection-image']);
  assert.equal(messages[7].payload, translatedImage, 'finished translation should copy the translated screenshot');
  const selectionState = await translationWindow.webContents.executeJavaScript(`
    (() => {const line=document.querySelector('#textLayer .text-line');
      const range=document.createRange();range.selectNodeContents(line);getSelection().removeAllRanges();getSelection().addRange(range);
      line.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:2}));
      return {text:line.textContent,tool:document.querySelector('[data-tool="select"]').classList.contains('active')};})()
  `);
  assert.deepEqual(selectionState, { text: '你好', tool: true });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(messages.slice(8).map(message => message.channel), ['copy']);
  assert.equal(messages[8].payload, '你好');
  translationWindow.webContents.send('translated', {
    text: Array.from({ length: 8 }, (_, i) => `translated ${i}`).join('\n'), label: '中译英',
    lines: Array.from({ length: 8 }, (_, i) => ({
      text: `translated row ${i} with extra words`, sourceText: `原文${i}`,
      bbox: { x0: 10, y0: i * 19, x1: 65, y1: i * 19 + 16 }
    }))
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  const pageLayout = await translationWindow.webContents.executeJavaScript(`
    (() => {const lines=[...document.querySelectorAll('#textLayer .text-line')];
      return {count:lines.length,firstWidth:lines[0].getBoundingClientRect().width,
        lastTop:lines.at(-1).getBoundingClientRect().top,scrollable:lines[0].scrollHeight>=lines[0].clientHeight};})()
  `);
  assert.equal(pageLayout.count, 8, 'a full page should keep every positioned text region');
  assert.ok(pageLayout.firstWidth > 100, 'translations may use available width beside their source text');
  assert.ok(pageLayout.lastTop > 130, 'later translations should remain near their original rows');
  assert.equal(pageLayout.scrollable, true);
  translationWindow.webContents.send('translated', { text: '你好', label: '英译中' });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(messages.length, 9, 'new translation must not overwrite manually selected text');
  const after = await translationWindow.webContents.executeJavaScript(`
    (() => {const translated=cropData();
      document.getElementById('toggleTranslation').click();
      const restored=cropData(),sourceText=document.querySelector('#textLayer .text-line').textContent;
      document.getElementById('details').click();
      const detailsOpened=!document.getElementById('card').hidden;
      document.getElementById('close').click();
      return {translated,restored,sourceText,detailsOpened,detailsClosed:document.getElementById('card').hidden,
        hiddenButtons:['copyOriginalImage','copyTranslatedImage','copyOriginalText','copyTranslationText'].every(id=>!document.getElementById(id))};})()
  `);
  assert.notEqual(after.translated, before.original, 'translated words should be drawn on the screenshot');
  assert.equal(after.restored, before.original, 'original toggle should restore the screenshot');
  assert.equal(after.sourceText, 'Hello', 'original words should remain selectable');
  assert.equal(after.detailsOpened, true);
  assert.equal(after.detailsClosed, true);
  assert.equal(after.hiddenButtons, true);
  await translationWindow.webContents.executeJavaScript(`
    (() => {const c=document.getElementById('canvas');c.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:3,clientX:500,clientY:500}))})()
  `);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(messages.at(-1).channel, 'cancel-selection', 'clicking outside the selection should finish without another copy');
  assert.equal(messages.filter(message => message.channel === 'copy-selection-image').length, 5);
  translationWindow.destroy();
  win.destroy();
  console.log('OVERLAY_SMOKE_OK');
}

app.whenReady().then(run).then(() => app.quit()).catch(error => { console.error(error); app.exit(1); });
