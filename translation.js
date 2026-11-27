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

async function fetchTranslation(url, options) {
  try { return await fetch(url, options); }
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

async function translateGoogleFreePart(part, direction) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(direction.source)}&tl=${encodeURIComponent(direction.target)}&dt=t`;
  const response = await fetchTranslation(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: new URLSearchParams({ q: part }).toString(),
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error(`Google 翻译返回 ${response.status}`);
  const data = await response.json();
  if (!Array.isArray(data?.[0])) throw new Error('Google 翻译未返回有效结果');
  const translated = data[0].map(segment => (Array.isArray(segment) && typeof segment[0] === 'string' ? segment[0] : '')).join('');
  if (!translated.trim()) throw new Error('Google 翻译返回空结果');
  return decodeTranslation(translated);
}

async function translateMyMemoryPart(part, direction) {
  const url = new URL('https://api.mymemory.translated.net/get');
  url.search = new URLSearchParams({ q: part, langpair: `${direction.source}|${direction.target}` }).toString();
  const response = await fetchTranslation(url, { signal: AbortSignal.timeout(12000) });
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

async function translateUncached(text, options = {}) {
  if (!text.trim()) return { text: '', ...detectDirection(text) };
  const direction = options.direction || detectDirection(text);
  const provider = options.provider || 'google-free';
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
  const maxBytes = provider === 'mymemory' ? 450 : 2800;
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
    // 默认 google-free，失败时自动降级到 MyMemory 兜底
    try {
      result.push(await translateGoogleFreePart(part, direction));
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
  const provider = options.provider || 'google-free';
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

// 批量翻译多个文本区域：Google 免费通道下自动合并打包成单次请求，失败自动降级并发单条翻译
async function translateBatch(texts, options = {}, onProgress) {
  const provider = options.provider || 'google-free';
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
    // 先查缓存
    const key = cacheKey(raw, { ...options, direction });
    if (key && translationCache.has(key)) {
      results[i] = { ...translationCache.get(key) };
      completed++;
      continue;
    }
    // 再查单行 CS2 术语表（命中直接秒出，不发网络请求）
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

  // 对 google-free 按同方向分批打包翻译，一次请求翻完一整页
  if (provider === 'google-free' && pendingIndices.length > 1) {
    const byDir = new Map();
    for (const idx of pendingIndices) {
      const dir = options.direction || detectDirection(texts[idx]);
      const dirKey = `${dir.source}>${dir.target}`;
      if (!byDir.has(dirKey)) byDir.set(dirKey, { dir, indices: [] });
      byDir.get(dirKey).indices.push(idx);
    }

    const remaining = [];
    for (const { dir, indices } of byDir.values()) {
      // 按字节切分批次，每批不超过 2400 字节
      let batch = [];
      let batchBytes = 0;
      const batches = [];
      for (const idx of indices) {
        const len = Buffer.byteLength(texts[idx], 'utf8') + 20;
        if (batch.length && batchBytes + len > 2400) {
          batches.push(batch);
          batch = [];
          batchBytes = 0;
        }
        batch.push(idx);
        batchBytes += len;
      }
      if (batch.length) batches.push(batch);

      for (const group of batches) {
        if (group.length === 1) {
          remaining.push(group[0]);
          continue;
        }
        // 使用不容易被翻译改写的数字编号分隔行
        const sep = '\n@@@\n';
        const combined = group.map(idx => texts[idx].replace(/\r?\n/g, ' ')).join(sep);
        try {
          const translatedCombined = await translateGoogleFreePart(combined, dir);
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
    }
    pendingIndices.length = 0;
    pendingIndices.push(...remaining);
  }

  // 剩余项使用并发单条翻译（最多 4 并发）
  let cursor = 0;
  const concurrency = Math.min(provider === 'mymemory' ? 2 : 4, pendingIndices.length);
  const worker = async () => {
    while (cursor < pendingIndices.length) {
      const idx = pendingIndices[cursor++];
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

module.exports = { detectDirection, translate, translateBatch };
