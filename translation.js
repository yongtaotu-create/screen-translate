const initialGlobalFetch = globalThis.fetch;
const BING_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
let bingSession = null;

function detectDirection(text) {
  const chinese = (text.match(/\p{Script=Han}/gu) || []).length;
  const english = (text.match(/[A-Za-z]/g) || []).length;
  if (chinese > 0 && chinese * 3 >= english) {
    return { source: 'zh-CN', target: 'en', label: '英文翻译' };
  }
  return { source: 'en', target: 'zh-CN', label: '中文翻译' };
}

// Whole-callout matches only: ordinary sentences still use the selected translator.
const CS2_TERMS = [
  ['eco', '经济局'], ['eco round', '经济局'], ['full eco', '纯经济局'],
  ['force', '强起'], ['force buy', '强起'], ['half buy', '半起'], ['full buy', '全起'],
  ['save', '保枪'], ['save the gun', '保枪'], ['save guns', '保枪'],
  ['rotate', '转点'], ['rotate a', '转 A'], ['rotate b', '转 B'],
  ['rush a', '快攻 A'], ['rush b', '快攻 B'], ['go a', '去 A'], ['go b', '去 B'],
  ['a site', 'A 包点'], ['b site', 'B 包点'], ['bombsite a', 'A 包点'], ['bombsite b', 'B 包点'],
  ['plant', '下包'], ['plant the bomb', '下包'], ['defuse', '拆包'], ['defuse the bomb', '拆包'],
  ['fake', '假打'], ['fake a', '假打 A'], ['fake b', '假打 B'],
  ['retake', '回防'], ['hold', '架住'], ['hold a', '守 A'], ['hold b', '守 B'],
  ['peek', '拉枪'], ['dont peek', '别拉枪'], ["don't peek", '别拉枪'],
  ['flash', '闪光弹'], ['smoke', '烟雾弹'], ['molly', '燃烧弹'], ['nade', '手雷'],
  ['drop', '发枪'], ['drop me', '给我发枪'], ['buy me', '给我发枪'],
  ['one tap', '一发爆头'], ['wallbang', '穿墙击杀'], ['trade', '补枪'],
  ['clutch', '残局'], ['ace', '五杀'], ['entry', '突破手'], ['lurker', '自由人'],
  ['ct spawn', '警家'], ['t spawn', '匪家'], ['mid', '中路'], ['long', '大道'], ['short', '小道'],
  ['heaven', '高台'], ['connector', '连接'], ['ramp', '斜坡']
];
const EN_TO_ZH = new Map(CS2_TERMS);
const ZH_TO_EN = new Map();
for (const [en, zh] of CS2_TERMS) if (!ZH_TO_EN.has(zh.toLowerCase())) ZH_TO_EN.set(zh.toLowerCase(), en);
const translationCache = new Map();

function resetBingSession() {
  bingSession = null;
}

function lookupCs2Callout(line, direction) {
  const match = line.match(/^(\s*(?:[^\n:：]{1,24}[:：]\s*)?)(.*?)([.!?。！？…\s]*)$/u);
  if (!match) return null;
  const key = match[2].trim().toLowerCase().replace(/\s+/g, ' ');
  const value = direction.source === 'en' ? EN_TO_ZH.get(key) : ZH_TO_EN.get(key);
  return value ? `${match[1]}${value}${match[3]}` : null;
}

function decodeTranslation(value) {
  return value.replace(/&(?:amp|lt|gt|quot|apos|#39|#x[0-9a-f]+|#[0-9]+);/gi, entity => {
    const named = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&#39;': "'" };
    const normalized = entity.toLowerCase();
    if (named[normalized]) return named[normalized];
    const code = normalized.startsWith('&#x') ? parseInt(normalized.slice(3, -1), 16) : parseInt(normalized.slice(2, -1), 10);
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

function resolveFetchImpl() {
  if (globalThis.fetch !== initialGlobalFetch) return globalThis.fetch;
  try {
    const electron = require('electron');
    if (electron?.app?.isReady?.() && typeof electron.net?.fetch === 'function') {
      return electron.net.fetch.bind(electron.net);
    }
  } catch (_) {}
  return globalThis.fetch;
}

async function fetchTranslation(url, options) {
  const fetchImpl = resolveFetchImpl();
  try { return await fetchImpl(url, options); }
  catch (error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') throw new Error('翻译服务连接超时，请重试');
    throw error;
  }
}

function splitChunks(text, maxBytes) {
  const chunks = [];
  let chunk = '';
  for (const char of text) {
    if (Buffer.byteLength(chunk + char, 'utf8') > maxBytes) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += char;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function extractCookies(headers) {
  if (!headers) return '';
  if (typeof headers.getSetCookie === 'function') {
    const list = headers.getSetCookie();
    if (Array.isArray(list) && list.length) {
      return list.map(item => String(item).split(';')[0]).filter(Boolean).join('; ');
    }
  }
  const raw = typeof headers.get === 'function' ? headers.get('set-cookie') : '';
  if (!raw) return '';
  return raw.split(/,(?=\s*[^;=,\s]+=[^;,]+)/).map(item => item.split(';')[0].trim()).filter(Boolean).join('; ');
}

async function getBingSession(forceRefresh = false) {
  if (!forceRefresh && bingSession && Date.now() < bingSession.expiresAt) {
    return bingSession;
  }
  const response = await fetchTranslation('https://cn.bing.com/translator', {
    headers: { 'User-Agent': BING_UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error(`必应翻译初始化返回 ${response.status}`);
  const cookies = extractCookies(response.headers);
  const html = await response.text();
  const ig = html.match(/IG:"([^"]+)"/)?.[1];
  const iid = html.match(/data-iid="([^"]+)"/)?.[1] || 'translator.5023';
  const params = html.match(/params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)"/)
    || html.match(/params_RichTranslateHelper\s*=\s*\[(\d+),"([^"]+)"/);
  if (!ig || !params) throw new Error('必应翻译会话参数解析失败');
  bingSession = {
    ig,
    iid,
    key: params[1],
    token: params[2],
    cookies,
    reqCount: 0,
    expiresAt: Date.now() + 8 * 60_000
  };
  return bingSession;
}

function toBingLang(code) {
  if (code === 'zh-CN') return 'zh-Hans';
  return code;
}

async function translateBingPart(part, direction, retry = true) {
  const session = await getBingSession(false);
  session.reqCount += 1;
  const url = `https://cn.bing.com/ttranslatev3?isVertical=1&&IG=${encodeURIComponent(session.ig)}&IID=${encodeURIComponent(session.iid)}.${session.reqCount}`;
  const body = new URLSearchParams({
    fromLang: toBingLang(direction.source),
    to: toBingLang(direction.target),
    text: part,
    token: session.token,
    key: session.key,
    tryFetchingGenderDebiasedTranslations: 'true'
  });
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    'User-Agent': BING_UA,
    Referer: 'https://cn.bing.com/translator',
    Origin: 'https://cn.bing.com'
  };
  if (session.cookies) headers.Cookie = session.cookies;

  const response = await fetchTranslation(url, {
    method: 'POST',
    headers,
    body: body.toString(),
    signal: AbortSignal.timeout(6000)
  });

  if (response.status === 401 || response.status === 403) {
    resetBingSession();
    if (retry) return translateBingPart(part, direction, false);
    throw new Error(`必应翻译返回 ${response.status}`);
  }
  if (!response.ok) throw new Error(`必应翻译返回 ${response.status}`);

  const data = await response.json();
  if (data?.ShowCaptcha || data?.statusCode === 401 || data?.statusCode === 403) {
    resetBingSession();
    if (retry) return translateBingPart(part, direction, false);
    throw new Error('必应翻译会话已失效');
  }
  const translated = data?.[0]?.translations?.[0]?.text;
  if (!translated || !translated.trim()) {
    resetBingSession();
    if (retry) return translateBingPart(part, direction, false);
    throw new Error('必应翻译未返回结果');
  }
  return decodeTranslation(translated);
}

async function translateMyMemoryPart(part, direction) {
  const url = new URL('https://api.mymemory.translated.net/get');
  url.search = new URLSearchParams({ q: part, langpair: `${direction.source}|${direction.target}` }).toString();
  const response = await fetchTranslation(url, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`翻译服务返回 ${response.status}`);
  const data = await response.json();
  if (data.responseStatus !== 200 || !data.responseData?.translatedText) {
    throw new Error(data.responseDetails || '翻译服务暂时不可用');
  }
  return decodeTranslation(data.responseData.translatedText);
}

async function translateGoogleCloudPart(part, direction, apiKey) {
  if (!apiKey) throw new Error('请先设置 Google Cloud Translation API Key');
  const response = await fetchTranslation('https://translation.googleapis.com/language/translate/v2', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-goog-api-key': apiKey },
    body: JSON.stringify({ q: part, source: direction.source, target: direction.target, format: 'text' }),
    signal: AbortSignal.timeout(12000)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || `谷歌翻译返回 ${response.status}`);
  const value = data.data?.translations?.[0]?.translatedText;
  if (!value) throw new Error('谷歌翻译未返回结果');
  return decodeTranslation(value);
}

function normalizeProvider(value) {
  if (value === 'mymemory' || value === 'google' || value === 'bing') return value;
  return 'bing';
}

async function translateUncached(text, options = {}) {
  if (!text.trim()) return { text: '', ...detectDirection(text) };
  const direction = options.direction || detectDirection(text);
  const provider = normalizeProvider(options.provider);
  if (options.cs2Mode) {
    const lines = text.split(/\r?\n/);
    const matched = lines.map(line => lookupCs2Callout(line, direction));
    if (matched.some(value => value !== null)) {
      const translated = [];
      for (let i = 0; i < lines.length; i++) {
        translated.push(matched[i] ?? (lines[i].trim() ? (await translate(lines[i], { ...options, cs2Mode: false, direction })).text : lines[i]));
      }
      return { text: translated.join('\n'), ...direction };
    }
  }
  const maxBytes = provider === 'mymemory' ? 450 : 2400;
  const chunks = splitChunks(text, maxBytes);
  const result = [];
  for (const part of chunks) {
    if (provider === 'google') {
      result.push(await translateGoogleCloudPart(part, direction, options.apiKey));
      continue;
    }
    if (provider === 'mymemory') {
      result.push(await translateMyMemoryPart(part, direction));
      continue;
    }
    // 默认必应国内直连翻译，失败时自动降级到 MyMemory 兜底
    try {
      result.push(await translateBingPart(part, direction));
    } catch (primaryError) {
      if (options.allowFallback === false) throw primaryError;
      try {
        const fallbackParts = splitChunks(part, 450);
        const fallbackRes = [];
        for (const sub of fallbackParts) fallbackRes.push(await translateMyMemoryPart(sub, direction));
        result.push(fallbackRes.join(''));
      } catch (_) {
        throw primaryError;
      }
    }
  }
  return { text: result.join(''), ...direction };
}

function cacheKey(text, options) {
  const provider = normalizeProvider(options.provider);
  if (provider === 'google') return null;
  const dir = options.direction ? `${options.direction.source}>${options.direction.target}` : '';
  return `${provider}\u0000${options.cs2Mode === true}\u0000${dir}\u0000${text}`;
}

function setCache(key, value) {
  if (!key || !value?.text) return;
  if (translationCache.size >= 200) translationCache.delete(translationCache.keys().next().value);
  translationCache.set(key, { ...value });
}

async function translate(text, options = {}) {
  const key = cacheKey(text, options);
  if (key && translationCache.has(key)) return { ...translationCache.get(key) };
  const value = await translateUncached(text, options);
  setCache(key, value);
  return value;
}

function groupByDirectionAndBytes(texts, indices, maxBatchBytes, sepBytes, options) {
  const byDir = new Map();
  for (const idx of indices) {
    const dir = options.direction || detectDirection(texts[idx]);
    const dirKey = `${dir.source}>${dir.target}`;
    if (!byDir.has(dirKey)) byDir.set(dirKey, { dir, indices: [] });
    byDir.get(dirKey).indices.push(idx);
  }
  const jobs = [];
  for (const { dir, indices: dirIndices } of byDir.values()) {
    let batch = [];
    let batchBytes = 0;
    for (const idx of dirIndices) {
      const len = Buffer.byteLength(texts[idx], 'utf8') + sepBytes;
      if (batch.length && batchBytes + len > maxBatchBytes) {
        jobs.push({ dir, group: batch });
        batch = [];
        batchBytes = 0;
      }
      batch.push(idx);
      batchBytes += len;
    }
    if (batch.length) jobs.push({ dir, group: batch });
  }
  return jobs;
}

// 批量翻译多个文本区域：必应国内直连按 850 字节打包翻完一整屏，失败自动降级 MyMemory 兜底
async function translateBatch(texts, options = {}, onProgress) {
  const provider = normalizeProvider(options.provider);
  const results = new Array(texts.length);
  const pendingIndices = [];
  let completed = 0;

  for (let i = 0; i < texts.length; i++) {
    const raw = texts[i];
    if (!raw || !raw.trim()) {
      results[i] = { text: '', ...detectDirection('') };
      completed++;
      continue;
    }
    const direction = options.direction || detectDirection(raw);
    const key = cacheKey(raw, { ...options, direction });
    if (key && translationCache.has(key)) {
      results[i] = { ...translationCache.get(key) };
      completed++;
      continue;
    }
    if (options.cs2Mode && !raw.includes('\n')) {
      const hit = lookupCs2Callout(raw, direction);
      if (hit) {
        results[i] = { text: hit, ...direction };
        setCache(key, results[i]);
        completed++;
        continue;
      }
    }
    pendingIndices.push(i);
  }
  if (onProgress && completed > 0) onProgress(completed, texts.length);
  if (!pendingIndices.length) return results;

  const sep = '\n@@@\n';
  const runBatchPass = async (indices, activeProvider, maxBatchBytes) => {
    const remaining = [];
    const jobs = groupByDirectionAndBytes(texts, indices, maxBatchBytes, 12, options);
    for (const { dir, group } of jobs) {
      if (group.length === 1) {
        remaining.push(group[0]);
        continue;
      }
      const combined = group.map(idx => texts[idx].replace(/\r?\n/g, ' ')).join(sep);
      try {
        const translatedCombined = activeProvider === 'mymemory'
          ? await translateMyMemoryPart(combined, dir)
          : await translateBingPart(combined, dir);
        const parts = translatedCombined.split(/\s*@+\s*/);
        if (parts.length === group.length && parts.every(p => p.trim().length > 0)) {
          for (let k = 0; k < group.length; k++) {
            const idx = group[k];
            const res = { text: parts[k].trim(), ...dir };
            results[idx] = res;
            setCache(cacheKey(texts[idx], { ...options, direction: dir }), res);
            completed++;
          }
          if (onProgress) onProgress(completed, texts.length);
        } else {
          remaining.push(...group);
        }
      } catch (_) {
        remaining.push(...group);
      }
    }
    return remaining;
  };

  let remaining = pendingIndices;
  if (provider === 'bing' && remaining.length > 1) {
    remaining = await runBatchPass(remaining, 'bing', 850);
  }
  if ((provider === 'mymemory' || (provider === 'bing' && remaining.length > 1 && options.allowFallback !== false)) && remaining.length > 1) {
    // 若 bing 批量整批失败，再用 mymemory 小批量补翻未完成部分；若只是分隔符未对齐则下面并发单条
    if (provider === 'mymemory') {
      remaining = await runBatchPass(remaining, 'mymemory', 380);
    }
  }

  let cursor = 0;
  const concurrency = Math.min(provider === 'mymemory' ? 2 : 3, remaining.length);
  const worker = async () => {
    while (cursor < remaining.length) {
      const idx = remaining[cursor++];
      try {
        results[idx] = await translate(texts[idx], options);
      } catch (error) {
        results[idx] = { error };
      }
      completed++;
      if (onProgress) onProgress(completed, texts.length);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

module.exports = { detectDirection, translate, translateBatch, resetBingSession };
