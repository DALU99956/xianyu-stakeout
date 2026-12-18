'use strict';
/**
 * extract/snapshot-parser.js —— "text ||| href" 文本行 → 结构化商品列表（兜底管线）
 * 原parser.js 迁移。模式A（ego anchor 格式）保留为死代码兼容，开源版实际只走模式B。
 */

const EXTRACT_DEFAULTS = {
  priceRegex: '(?:¥|￥|￥|价格\\s*)\\s*([0-9]+(?:\\.[0-9]{1,2})?)',
  itemIdRegex: '[?&]id=([0-9]+)',
  urlRegex: "https?://[^\\s\"'<>]+",
  titleMinLength: 6,
  titleMaxLength: 120,
  blockWindowSize: 260,
  titleNoiseWords: ['人想要', '回复超快', '包邮', '秒杀', '猜你喜欢', '广告'],
};

function stableHash(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return 'hash' + h.toString(36);
}

function normalizeSnapshot(snap) {
  if (typeof snap === 'string') return snap;
  if (snap && typeof snap.text === 'string') return snap.text;
  return String(snap || '');
}

function parseSnapshot(snap, cfg, meta) {
  meta = meta || {};
  const ex = Object.assign({}, EXTRACT_DEFAULTS, (cfg && cfg.extract) || {});
  const text = normalizeSnapshot(snap);
  return parseGenericSnapshot(text, ex, meta);
}

/* ================= 模式B：通用 "text ||| href" 文本行 ================= */

/** 统计正则捕获组数量（0=无捕获组；-1=正则本身非法） */
function groupCount(pattern) {
  try {
    const m = new RegExp(pattern + '|').exec('');
    return m ? m.length - 1 : 0;
  } catch (_) { return -1; }
}

/**
 * 编译用户自定义正则（config.extract.*）：非法正则或缺少必需捕获组时回退默认值并告警，
 * 防止"改坏一个字符 → 整条兜底管线静默归零"（2026-11-23 审查 P1-8）
 */
function compileRe(pattern, flags, fallbackPattern, name, minGroups) {
  const invalid = groupCount(pattern) < (minGroups || 0);
  if (invalid) {
    console.warn(`[extract] 自定义 ${name} 正则无效或缺少捕获组（${name} 至少需要 ${minGroups} 个捕获组），已回退默认值 —— 请检查 config.extract`);
    return new RegExp(fallbackPattern, flags);
  }
  try {
    return new RegExp(pattern, flags);
  } catch (e) {
    console.warn(`[extract] 自定义 ${name} 正则编译失败（${String(e.message || e).slice(0, 60)}），已回退默认值`);
    return new RegExp(fallbackPattern, flags);
  }
}

function parseGenericSnapshot(text, ex, meta) {
  const items = [];
  const seenIds = new Set();
  const urlRe = compileRe(ex.urlRegex, 'g', EXTRACT_DEFAULTS.urlRegex, 'urlRegex', 0);
  const idRe = compileRe(ex.itemIdRegex, '', EXTRACT_DEFAULTS.itemIdRegex, 'itemIdRegex', 1);
  const priceRe = compileRe(ex.priceRegex, '', EXTRACT_DEFAULTS.priceRegex, 'priceRegex', 1);
  const priceGlobalRe = compileRe(ex.priceRegex, 'g', EXTRACT_DEFAULTS.priceRegex, 'priceRegex', 1);
  const noise = ex.titleNoiseWords || [];
  const W = ex.blockWindowSize;

  const anchors = [];
  let m;
  while ((m = urlRe.exec(text)) !== null) {
    const url = m[0];
    const idMatch = url.match(idRe);
    if (idMatch) anchors.push({ url, itemId: idMatch[1], index: m.index, end: m.index + url.length });
  }

  if (anchors.length > 0) {
    for (const a of anchors) {
      if (seenIds.has(a.itemId)) continue;
      let price = null;
      const after = text.slice(a.end, a.end + W).match(priceRe);
      if (after) {
        price = parseFloat(after[1]);
      } else {
        const before = text.slice(Math.max(0, a.index - W), a.index);
        const prices = [];
        let pm;
        const pg = new RegExp(ex.priceRegex, 'g');
        while ((pm = pg.exec(before)) !== null) prices.push({ v: parseFloat(pm[1]), i: pm.index });
        if (prices.length) price = prices[prices.length - 1].v;
      }
      if (price == null || !Number.isFinite(price)) continue;
      const title = pickGenericTitle(text, a.index, a.end, noise, ex);
      if (!title) continue;
      seenIds.add(a.itemId);
      items.push({ itemId: a.itemId, title, price, url: a.url, page: meta.page ?? null, taskId: meta.taskId ?? null });
    }
  } else {
    const found = [];
    while ((m = priceGlobalRe.exec(text)) !== null) found.push({ price: parseFloat(m[1]), index: m.index, end: m.index + m[0].length });
    for (const p of found) {
      const title = pickGenericTitle(text, p.index, p.end, noise, ex);
      if (!title) continue;
      const itemId = stableHash(title + '|' + p.price);
      if (seenIds.has(itemId)) continue;
      seenIds.add(itemId);
      items.push({ itemId, title, price: p.price, url: '', page: meta.page ?? null, taskId: meta.taskId ?? null });
    }
  }
  return items;
}

function pickGenericTitle(text, anchorStart, anchorEnd, noiseWords, ex) {
  const lineStart = text.lastIndexOf('\n', anchorStart) + 1;
  const lineEnd = text.indexOf('\n', anchorEnd) === -1 ? text.length : text.indexOf('\n', anchorEnd);
  const line = text.slice(lineStart, lineEnd);
  const sameLine = line.split('|||')[0].trim();
  if (isUsableTitle(sameLine, noiseWords, ex)) return cleanTitle(sameLine, ex);
  const beforeText = text.slice(Math.max(0, anchorStart - ex.blockWindowSize * 2), anchorStart);
  const lines = beforeText.split('\n').map(l => l.trim()).filter(Boolean).reverse();
  for (const l of lines) {
    if (isUsableTitle(l, noiseWords, ex)) return cleanTitle(l, ex);
  }
  return null;
}

function isUsableTitle(s, noiseWords, ex) {
  if (!s || s.length < ex.titleMinLength || s.length > ex.titleMaxLength) return false;
  if (/^https?:/.test(s)) return false;
  if (noiseWords.some(w => s.includes(w))) return false;
  return true;
}

function cleanTitle(s, ex) {
  return s.replace(new RegExp(ex.priceRegex), '').replace(ex.urlRegex, '').trim();
}

export { parseSnapshot, normalizeSnapshot };
