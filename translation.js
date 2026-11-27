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

async function translateUncached(text, options = {}) {
  if (!text.trim()) return { text: '', ...detectDirection(text) };
  const direction = detectDirection(text);
  if (options.cs2Mode) {
    const lines = text.split(/\r?\n/);
    const matched = lines.map(line => lookupCs2Callout(line, direction));
    if (matched.some(value => value !== null)) {
      const translated = [];
      for (let i = 0; i < lines.length; i++) {
        translated.push(matched[i] ?? (lines[i].trim() ? (await translate(lines[i], { ...options, cs2Mode: false })).text : lines[i]));
      }
      return { text: translated.join('\n'), ...direction };
    }
  }
  const chunks = [];
  let chunk = '';
  for (const char of text) {
    if (Buffer.byteLength(chunk + char, 'utf8') > 450) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += char;
  }
  if (chunk) chunks.push(chunk);
  const result = [];
  for (const part of chunks) {
    if (options.provider === 'google') {
      if (!options.apiKey) throw new Error('请先设置 Google Cloud Translation API Key');
      const response = await fetchTranslation('https://translation.googleapis.com/language/translate/v2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-goog-api-key': options.apiKey },
        body: JSON.stringify({ q: part, source: direction.source, target: direction.target, format: 'text' }),
        signal: AbortSignal.timeout(12000)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error?.message || `谷歌翻译返回 ${response.status}`);
      const value = data.data?.translations?.[0]?.translatedText;
      if (!value) throw new Error('谷歌翻译未返回结果');
      result.push(decodeTranslation(value));
      continue;
    }
    const url = new URL('https://api.mymemory.translated.net/get');
    url.search = new URLSearchParams({ q: part, langpair: `${direction.source}|${direction.target}` }).toString();
    const response = await fetchTranslation(url, { signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error(`翻译服务返回 ${response.status}`);
    const data = await response.json();
    if (data.responseStatus !== 200 || !data.responseData?.translatedText) {
      throw new Error(data.responseDetails || '翻译服务暂时不可用');
    }
    result.push(decodeTranslation(data.responseData.translatedText));
  }
  return { text: result.join(''), ...direction };
}

async function translate(text, options = {}) {
  const key = options.provider === 'google' ? null : `${options.cs2Mode === true}\u0000${text}`;
  if (key && translationCache.has(key)) return { ...translationCache.get(key) };
  const value = await translateUncached(text, options);
  if (key && value.text) {
    if (translationCache.size >= 100) translationCache.delete(translationCache.keys().next().value);
    translationCache.set(key, { ...value });
  }
  return value;
}

module.exports = { detectDirection, translate };
