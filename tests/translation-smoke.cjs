const assert = require('node:assert/strict');
const { translate, translateBatch, resetBingSession } = require('../translation');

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

  // 2. 必应国内直连翻译 + 批量合并 + CS2 术语优先命中
  resetBingSession();
  let bingInitCalls = 0;
  let bingTransCalls = 0;
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('cn.bing.com/translator')) {
      bingInitCalls++;
      return {
        ok: true,
        headers: { getSetCookie: () => ['MUID=abc123; path=/'] },
        text: async () => '<html><div data-iid="translator.5023"></div><script>IG:"TESTIG123";params_AbusePreventionHelper=[170000,"TOK999",3600000];</script></html>'
      };
    }
    if (u.includes('cn.bing.com/ttranslatev3')) {
      bingTransCalls++;
      const text = new URLSearchParams(opts.body).get('text');
      const translated = text
        .replace('Open settings menu', '打开设置菜单')
        .replace('Save changes now', '立即保存更改');
      return { ok: true, json: async () => ([{ translations: [{ text: translated }] }]) };
    }
    throw new Error('Unexpected URL: ' + u);
  };
  const batch = await translateBatch(['rotate b', 'Open settings menu', 'Save changes now'], { provider: 'bing', cs2Mode: true });
  assert.equal(batch[0].text, '转 B', 'CS2 callout should hit local glossary without network');
  assert.equal(batch[1].text, '打开设置菜单');
  assert.equal(batch[2].text, '立即保存更改');
  assert.equal(bingInitCalls, 1);
  assert.equal(bingTransCalls, 1, 'multiple non-glossary regions should be batched in a single Bing request');

  // 3. 必应失败时自动降级 MyMemory 兜底
  resetBingSession();
  global.fetch = async url => {
    const u = String(url);
    if (u.includes('cn.bing.com')) return { ok: false, status: 503 };
    if (u.includes('api.mymemory.translated.net')) {
      return { ok: true, json: async () => ({ responseStatus: 200, responseData: { translatedText: '购买护甲' } }) };
    }
    throw new Error('Unexpected URL: ' + u);
  };
  const fallbackRes = await translate('Buy Armor', { provider: 'bing', cs2Mode: false });
  assert.equal(fallbackRes.text, '购买护甲');

  // 4. 超时错误提示
  global.fetch = async () => { const error = new Error('timed out'); error.name = 'TimeoutError'; throw error; };
  await assert.rejects(() => translate('Go B', { provider: 'mymemory' }), /翻译服务连接超时/);

  console.log('TRANSLATION_SMOKE_OK');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
