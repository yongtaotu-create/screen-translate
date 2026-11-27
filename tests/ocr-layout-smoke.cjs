const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { createWorker } = require('tesseract.js');

async function run() {
  const win = new BrowserWindow({ show: false });
  await win.loadURL('about:blank');
  const url = await win.webContents.executeJavaScript(`
    (() => {const c=document.createElement('canvas');c.width=500;c.height=160;
      const x=c.getContext('2d');x.fillStyle='white';x.fillRect(0,0,500,160);
      x.fillStyle='black';x.font='38px Arial';x.fillText('Hello world',20,55);x.fillText('Rotate B',20,110);
      return c.toDataURL('image/png');})()
  `);
  const worker = await createWorker('eng', 1, { langPath: path.join(__dirname, '..', 'assets', 'tessdata'), gzip: false, cacheMethod: 'none' });
  const { data } = await worker.recognize(Buffer.from(url.split(',')[1], 'base64'), {}, { text: true, blocks: true });
  console.log(JSON.stringify({ text: data.text, blocks: data.blocks }, null, 2).slice(0, 6000));
  await worker.terminate();
  win.destroy();
}
app.whenReady().then(run).then(() => app.quit()).catch(error => { console.error(error); app.exit(1); });
