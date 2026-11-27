const assert = require('node:assert/strict');
const { translate, translateBatch } = require('../translation');

async function run() {
  // 1. MyMemory 兼容性 + HTML 实体解码 + 缓存
  const requests = [];
  global.fetch = async url => {
    requests.push(new URL(url));
    return { ok: true, json: async () => ({ responseStatus: 200, responseData: { translatedText: '去 B 点 &amp; 控制中路' } }) };
  };
  const result = await translate('Go B now\nTake mid', { provider: 'mymemory', cs2Mode: false });
  assert.equal(requests.length, 1, 'the full callout should retain context in one request');
  assert.equal(requests[0].searchParams.get('q'), 'Go B now\nTake mid');
  assert.equal(requests[0].searchParams.get('langpair'), 'en|zh-CN');
  assert.equal(result.text, '去 B 点 & 控制中路');
  assert.equal((await translate('Go B now\nTake mid', { provider: 'mymemory', cs2Mode: false })).text, result.text);
  assert.equal(requests.length, 1, 'repeated callouts should reuse the successful translation');

  // 2. Google 免费通道 + 批量合并翻译 + CS2 术语优先命中
  let googleCalls = 0;
  global.fetch = async (url, opts) => {
    googleCalls++;
    const u = String(url);
    assert.ok(u.includes('translate.googleapis.com/translate_a/single'));
    const body = new URLSearchParams(opts.body).get('q');
    const translated = body
      .replace('Open settings menu', '打开设置菜单')
      .replace('Save changes now', '立即保存更改');
    return { ok: true, json: async () => ([[[translated, body]]]) };
  };
  const batch = await translateBatch(['rotate b', 'Open settings menu', 'Save changes now'], { provider: 'google-free', cs2Mode: true });
  assert.equal(batch[0].text, '转 B', 'CS2 callout should hit local glossary without network');
  assert.equal(batch[1].text, '打开设置菜单');
  assert.equal(batch[2].text, '立即保存更改');
  assert.equal(googleCalls, 1, 'multiple non-glossary regions should be batched in a single request');

  // 3. 超时错误提示
  global.fetch = async () => { const error = new Error('timed out'); error.name = 'TimeoutError'; throw error; };
  await assert.rejects(() => translate('Go B', { provider: 'mymemory' }), /翻译服务连接超时/);

  console.log('TRANSLATION_SMOKE_OK');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
