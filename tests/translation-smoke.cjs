const assert = require('node:assert/strict');
const { translate } = require('../translation');

async function run() {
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
  global.fetch = async () => { const error = new Error('timed out'); error.name = 'TimeoutError'; throw error; };
  await assert.rejects(() => translate('Go B', { provider: 'mymemory' }), /翻译服务连接超时/);
  console.log('TRANSLATION_SMOKE_OK');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
